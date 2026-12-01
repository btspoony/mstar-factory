import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  generateToken,
  publishToken,
  readToken,
  tokenMatches,
  type TokenOp,
} from "./token.js";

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

  it("makes an existing permissive file private before the stale bytes stop matching", async () => {
    const dir = await tempDir();
    const stale = generateToken();
    const path = join(dir, "hub.token");
    await writeFile(path, `${stale}\n`);
    await chmod(path, 0o644);
    const fresh = generateToken();

    publishToken(dir, fresh);

    expect(await modeOf(path)).toBe(0o600);
    expect(readToken(dir) === stale).toBe(false);
    expect(tokenMatches(fresh, `Bearer ${stale}`)).toBe(false);
    expect(tokenMatches(fresh, `Bearer ${readToken(dir) ?? ""}`)).toBe(true);
  });

  it("sets the mode before the first new byte, in this operation order", async () => {
    const dir = await tempDir();
    const ops: TokenOp[] = [];

    publishToken(dir, generateToken(), { record: (op) => ops.push(op) });

    expect(ops).toEqual(["open", "fchmod", "truncate", "write", "close"]);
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
