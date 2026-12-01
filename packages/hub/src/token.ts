import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TOKEN_FILE } from "./state-dir.ts";

const BEARER = "Bearer ";

/** 32 random bytes, base64url without padding: 43 characters over the URL-safe alphabet. */
export function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Writes the token the shell will read. `mode` only applies at creation, so the explicit `chmod`
 * is what re-tightens a file left behind by an earlier run.
 */
export function writeToken(dir: string, token: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, TOKEN_FILE);
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** The trimmed token; `undefined` when no Hub has written one yet or the file is empty. */
export function readToken(dir: string): string | undefined {
  let raw: string;
  try {
    raw = readFileSync(join(dir, TOKEN_FILE), "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw cause;
  }
  const token = raw.trim();
  return token === "" ? undefined : token;
}

/**
 * `Bearer <token>` only, compared in constant time. A wrong length never reaches the comparison,
 * and a wrong scheme or absent header is just as false as wrong bytes.
 */
export function tokenMatches(expected: string, presented: string | undefined): boolean {
  if (presented === undefined || !presented.startsWith(BEARER)) return false;
  const want = Buffer.from(expected);
  const got = Buffer.from(presented.slice(BEARER.length));
  return got.length === want.length && timingSafeEqual(got, want);
}
