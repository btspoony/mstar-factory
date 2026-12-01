import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, fchmodSync, ftruncateSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { TOKEN_FILE } from "./state-dir.ts";

const BEARER = "Bearer ";

/** 32 random bytes, base64url without padding: 43 characters over the URL-safe alphabet. */
export function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

/** The file operations `publishToken` performs, in the order the security contract fixes. */
export type TokenOp = "open" | "fchmod" | "truncate" | "write" | "close";

/** The seam the ordering test records through: operation names only, never arguments or values. */
export interface TokenIo {
  readonly record?: (op: TokenOp) => void;
}

/**
 * Publishes the token. The mode is in force before any new byte lands — `open(…, "a")` never
 * truncates, so `fchmod` runs on the stale file and only then does `ftruncate` cut it; a local
 * reader in between sees the old token at 0600, never the new one at a permissive mode.
 */
export function publishToken(dir: string, token: string, io: TokenIo = {}): void {
  const record = io.record ?? (() => undefined);
  const fd = openSync(join(dir, TOKEN_FILE), "a", 0o600);
  record("open");
  try {
    fchmodSync(fd, 0o600);
    record("fchmod");
    ftruncateSync(fd, 0);
    record("truncate");
    writeSync(fd, `${token}\n`);
    record("write");
  } finally {
    closeSync(fd);
    record("close");
  }
}

/** The trimmed token; `undefined` when no Hub has published one yet or the file is empty. */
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
