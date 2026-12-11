import { chmod, lstat, mkdir } from "node:fs/promises";
import { isAbsolute, parse, resolve } from "node:path";

export type StateDirResult =
  | { readonly ok: true; readonly dir: string }
  | { readonly ok: false; readonly code: "HUB_STATE_DIR_INVALID"; readonly message: string };

/** The lease DB and the bearer token live side by side under the state directory (A-28). */
export const TOKEN_FILE = "hub.token";

/**
 * The state directory as the host supplied it, or the one startup error: there is no default. A
 * cwd-relative or home-relative guess would let the Hub, the CLI and the shell resolve different
 * directories, so the value is the whole contract — absolute, one shared path for every process.
 * The standalone CLI may resolve its flag or environment into this value; the application host
 * passes the path its app-data resolver returned. Every accepted value is normalized, so equivalent
 * spellings name one directory, and the filesystem root is refused because it is nobody's private
 * state directory.
 */
export function resolveStateDir(value: string | undefined): StateDirResult {
  if (value === undefined || value === "" || !isAbsolute(value)) {
    return {
      ok: false,
      code: "HUB_STATE_DIR_INVALID",
      message: `the Hub state directory must be an absolute path, got ${
        value === undefined ? "undefined" : JSON.stringify(value)
      }`,
    };
  }
  const dir = resolve(value);
  if (dir === parse(dir).root) {
    return {
      ok: false,
      code: "HUB_STATE_DIR_INVALID",
      message: `the Hub state directory must name a directory below the filesystem root, got ${JSON.stringify(value)}`,
    };
  }
  return { ok: true, dir };
}

/**
 * The state directory must be the real directory the lease, token and control files land in. A link
 * or any other non-directory is refused before `mkdir`/`chmod` can reach through it; an absent path
 * is allowed because nothing can be written through it yet.
 */
export async function assertStateDirPath(dir: string): Promise<void> {
  try {
    const entry = await lstat(dir);
    if (!entry.isDirectory()) throw new Error(`HUB_STATE_DIR_UNSAFE: ${dir} is not a real directory`);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return;
    if (cause instanceof Error && cause.message.startsWith("HUB_STATE_DIR_UNSAFE")) throw cause;
    throw new Error(
      `HUB_STATE_DIR_UNSAFE: ${dir}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

/**
 * Creates the state directory 0o700, or tightens an existing one: `mkdir`'s mode never applies to a
 * directory that already exists, and the lease DB and token must never land in a directory this
 * process did not make private. A linked or non-directory path is refused before either call.
 */
export async function ensureStateDir(dir: string): Promise<void> {
  await assertStateDirPath(dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
}
