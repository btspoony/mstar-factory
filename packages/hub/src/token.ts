import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { TOKEN_FILE } from "./state-dir.ts";

const BEARER = "Bearer ";

/** 32 random bytes, base64url without padding: 43 characters over the URL-safe alphabet. */
export function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

/** The file operations `publishToken` performs, in the order the security contract fixes. */
export type TokenOp = "open" | "fchmod" | "write" | "fsync" | "close" | "rename";

/** The seam the ordering test records through: operation names only, never arguments or values. */
export interface TokenIo {
  readonly record?: (op: TokenOp) => void;
  /** Failure seams: the real call unless a test replaces it. */
  readonly write?: (fd: number, text: string) => void;
  readonly fsync?: (fd: number) => void;
  readonly close?: (fd: number) => void;
  readonly rename?: (from: string, to: string) => void;
  readonly unlink?: (path: string) => void;
}

/**
 * Publishes the token into a fresh file that is renamed over `hub.token`. A descriptor opened while
 * an earlier file was permissive keeps the old bytes and mode, so it can never read the new bearer;
 * the staging file is `0600` before any token byte lands. Any failure before the rename leaves the
 * existing `hub.token` untouched and removes the staging file.
 */
export function publishToken(dir: string, token: string, io: TokenIo = {}): void {
  const record = io.record ?? (() => undefined);
  const write = io.write ?? ((fd: number, text: string): void => void writeSync(fd, text));
  const fsync = io.fsync ?? fsyncSync;
  const close = io.close ?? closeSync;
  const rename = io.rename ?? renameSync;
  const unlink = io.unlink ?? unlinkSync;
  const staging = join(dir, `${TOKEN_FILE}.new-${process.pid}`);
  const target = join(dir, TOKEN_FILE);
  // This pid's own residue from an interrupted start; no other writer's file is touched.
  rmSync(staging, { force: true });
  let fd: number | undefined = openSync(staging, "wx", 0o600);
  record("open");
  try {
    fchmodSync(fd, 0o600);
    record("fchmod");
    write(fd, `${token}\n`);
    record("write");
    fsync(fd);
    record("fsync");
    close(fd);
    fd = undefined;
    record("close");
    rename(staging, target);
    record("rename");
  } catch (cause) {
    // Any failure before the rename, a failed close included, leaves the new bearer in the
    // staging file: remove it and rethrow the original cause rather than a cleanup error.
    if (fd !== undefined) {
      try {
        close(fd);
      } catch {
        // The descriptor is already unusable; the staging path below is what teardown needs.
      }
    }
    try {
      unlink(staging);
    } catch {
      // Best effort: the rename never ran, so `hub.token` still holds the old bytes either way.
    }
    throw cause;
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
 * and a wrong scheme or absent header is just as false as wrong bytes. An empty configured secret
 * authenticates nobody: `Bearer ` alone must not satisfy an empty token.
 */
export function tokenMatches(expected: string, presented: string | undefined): boolean {
  if (expected === "" || presented === undefined || !presented.startsWith(BEARER)) return false;
  const want = Buffer.from(expected);
  const got = Buffer.from(presented.slice(BEARER.length));
  return got.length === want.length && timingSafeEqual(got, want);
}
