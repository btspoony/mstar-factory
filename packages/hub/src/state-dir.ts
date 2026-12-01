import { chmodSync, mkdirSync } from "node:fs";
import { isAbsolute } from "node:path";

export type StateDirResult =
  | { readonly ok: true; readonly dir: string }
  | { readonly ok: false; readonly code: "HUB_STATE_DIR_INVALID"; readonly message: string };

/** The lease DB and the bearer token live side by side under the state directory (A-28). */
export const TOKEN_FILE = "hub.token";

/**
 * `MSTAR_HUB_STATE_DIR` as given, or the one startup error: there is no default. A cwd-relative or
 * home-relative guess would let the Hub, the CLI and the shell resolve different directories, so
 * the value is the whole contract — absolute, one shared path for every process.
 */
export function resolveStateDir(value: string | undefined): StateDirResult {
  if (value !== undefined && value !== "" && isAbsolute(value)) return { ok: true, dir: value };
  return {
    ok: false,
    code: "HUB_STATE_DIR_INVALID",
    message: `MSTAR_HUB_STATE_DIR must be an absolute path, got ${
      value === undefined ? "undefined" : JSON.stringify(value)
    }`,
  };
}

/**
 * Creates the state directory 0o700, or tightens an existing one: `mkdir`'s mode never applies to a
 * directory that already exists, and the lease DB and token must never land in a directory this
 * process did not make private. Throws when the path exists and is not a directory.
 */
export function ensureStateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}
