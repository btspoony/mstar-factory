import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateToken, readToken, tokenMatches, writeToken } from "./token.js";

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

describe("hub token", () => {
  it("generates 32 bytes as 43 base64url characters, a new one each time", () => {
    const token = generateToken();

    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateToken()).not.toBe(token);
  });

  it("creates a 0700 directory holding a 0600 token file", async () => {
    const dir = join(await tempDir(), "state");
    const token = generateToken();

    writeToken(dir, token);

    expect(await modeOf(dir)).toBe(0o700);
    expect(await modeOf(join(dir, "hub.token"))).toBe(0o600);
    expect(await readFile(join(dir, "hub.token"), "utf8")).toBe(`${token}\n`);
  });

  it("re-tightens the mode of a token file left by an earlier run", async () => {
    const dir = await tempDir();
    // A permissive file is what an earlier run (or the user) could leave behind.
    await writeFile(join(dir, "hub.token"), "stale\n", { mode: 0o644 });

    writeToken(dir, "fresh");

    expect(await modeOf(join(dir, "hub.token"))).toBe(0o600);
    expect(await readFile(join(dir, "hub.token"), "utf8")).toBe("fresh\n");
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
});
