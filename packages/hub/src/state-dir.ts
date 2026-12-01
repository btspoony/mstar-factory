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
