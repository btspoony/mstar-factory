import { chmod, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateToken, publishToken, readToken, tokenMatches } from "./token.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mstar-hub-token-"));
  dirs.push(dir);
  return dir;
}

async function modeOf(path: string): Promise<number> {
  return (await stat(path)).mode & 0o777;
}

function staging(dir: string): string {
  return join(dir, `hub.token.new-${process.pid}`);
}

// Security: every expectation below is a boolean, a mode or an operation name. A generated or
// file-read token is only ever an argument, so a failing report cannot print one.

describe("hub token", () => {
  it("generates 32 bytes as 43 base64url characters, a new one each time", () => {
    expect(/^[A-Za-z0-9_-]{43}$/.test(generateToken())).toBe(true);
    expect(generateToken() === generateToken()).toBe(false);
  });

  it("publishes a private file whose bearer matches the written value", async () => {
    const dir = await tempDir();
    const written = generateToken();

    publishToken(dir, written);

    expect(await modeOf(join(dir, "hub.token"))).toBe(0o600);
    expect(tokenMatches(readToken(dir) ?? "", `Bearer ${written}`)).toBe(true);
  });

  it("leaves a stale descriptor on the old bytes and the old mode", async () => {
    const dir = await tempDir();
    const path = join(dir, "hub.token");
    await writeFile(path, "stale-token\n");
    await chmod(path, 0o644);
    const staleFd = openSync(path, "r");
    const inodeBefore = fstatSync(staleFd).ino;
    const fresh = generateToken();

    try {
      publishToken(dir, fresh);

      // A reader that opened the permissive file earlier still sees the old bytes, never the
      // new bearer, because publication wrote a fresh inode and renamed it into place.
      const buffer = Buffer.alloc(64);
      const read = readSync(staleFd, buffer, 0, buffer.length, 0);
      const text = buffer.subarray(0, read).toString("utf8").trim();
      expect(tokenMatches("stale-token", `Bearer ${text}`)).toBe(true);
      expect(tokenMatches(fresh, `Bearer ${text}`)).toBe(false);
      expect(fstatSync(staleFd).mode & 0o777).toBe(0o644);

      // The path itself is the new private file, with no staging residue left behind.
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(path).ino === inodeBefore).toBe(false);
      expect(tokenMatches(fresh, `Bearer ${readToken(dir) ?? ""}`)).toBe(true);
      expect((await readdir(dir)).filter((entry) => entry.startsWith("hub.token.new-"))).toEqual([]);
    } finally {
      closeSync(staleFd);
    }
  });

  it("keeps the published token and removes the staging file when a write throws", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "hub.token"), "stale-token\n");

    expect(() =>
      publishToken(dir, generateToken(), {
        write: () => {
          throw new Error("disk full");
        },
      }),
    ).toThrow("disk full");

    expect(readToken(dir) === "stale-token").toBe(true);
    expect(existsSync(staging(dir))).toBe(false);
  });

  it("keeps the published token, removes the staging file and rethrows when the rename throws", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "hub.token"), "stale-token\n");
    let thrown: unknown;

    try {
      publishToken(dir, generateToken(), {
        rename: () => {
          throw new Error("rename failed");
        },
      });
    } catch (cause) {
      thrown = cause;
    }

    expect(String(thrown)).toContain("rename failed");
    expect(readToken(dir) === "stale-token").toBe(true);
    expect(existsSync(staging(dir))).toBe(false);
  });

  it("removes the staging file and rethrows when close fails after the token was written", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "hub.token"), "stale-token\n");
    const failure = new Error("close failed");
    let owned: number | undefined;
    let thrown: unknown;

    try {
      publishToken(dir, generateToken(), {
        close: (fd) => {
          owned = fd;
          throw failure;
        },
      });
    } catch (cause) {
      thrown = cause;
    } finally {
      // The injected close never closed the real descriptor; this test owns closing it.
      if (owned !== undefined) {
        try {
          closeSync(owned);
        } catch {
          // Already closed by the publication path: nothing left to clean up.
        }
      }
    }

    expect(thrown).toBe(failure);
    expect(readToken(dir) === "stale-token").toBe(true);
    expect(existsSync(staging(dir))).toBe(false);
    // The injected close never closed the real descriptor; the test must close it.
    expect(() => fstatSync(owned as number)).toThrow();
  });

  it("reads the token trimmed, and nothing when it is absent or empty", async () => {
    const dir = await tempDir();
    expect(readToken(dir)).toBeUndefined();

    await writeFile(join(dir, "hub.token"), "  spaced-token \n");
    expect(readToken(dir)).toBe("spaced-token");

    await writeFile(join(dir, "hub.token"), " \n");
    expect(readToken(dir)).toBeUndefined();
  });

  it("accepts only the exact bearer", () => {
    const token = generateToken();

    expect(tokenMatches(token, `Bearer ${token}`)).toBe(true);
    expect(tokenMatches(token, undefined)).toBe(false);
    expect(tokenMatches(token, token)).toBe(false);
    expect(tokenMatches(token, `Basic ${token}`)).toBe(false);
    expect(tokenMatches(token, "bearer " + token)).toBe(false);
    // Same length, one byte off, is the case a timing-safe comparison exists for.
    expect(tokenMatches("abcdefgh", "Bearer abcdefgX")).toBe(false);
    expect(tokenMatches(token, `Bearer ${token.slice(0, -1)}`)).toBe(false);
    expect(tokenMatches(token, `Bearer ${token}x`)).toBe(false);
  });

  it("never matches an empty configured secret", () => {
    expect(tokenMatches("", "Bearer ")).toBe(false);
    expect(tokenMatches("", "Bearer x")).toBe(false);
    expect(tokenMatches("", undefined)).toBe(false);
  });
});
