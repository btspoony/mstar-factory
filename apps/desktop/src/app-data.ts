/**
 * The one app-data resolver: every application-owned path is a subpath of the NSH host data
 * directory. The host owns the per-OS location (`process.dataDir`), so this module never reads an
 * environment variable, never constructs an account-home or temporary path and has no cwd-relative
 * fallback. Native modules resolve the same root through `nsh_core::data_dir()`.
 */
export interface AppDataPaths {
  /** The host data directory itself. */
  readonly dataDir: string;
  /** Hub state, lease DB, token and the installed runtime root. */
  readonly hubState: string;
  /** The managed dsh home. */
  readonly dshHome: string;
  /** Shared lock files. */
  readonly locks: string;
  /** Application logs. */
  readonly logs: string;
  /** Application artifacts. */
  readonly artifacts: string;
  /** The signed updater's state. */
  readonly updates: string;
}

/** Absolute POSIX or Windows spelling; a relative path would make two processes disagree. */
const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\/)/;

/**
 * The approved layout under one host data directory, or `null` when the host has none. A trailing
 * separator is dropped so equivalent spellings name one set of paths; `/` is accepted by the host
 * on every platform and the data directory keeps its own native spelling.
 */
export function appDataPaths(dataDir: string | null): AppDataPaths | null {
  if (dataDir === null) return null;
  const root = dataDir.replace(/[\\/]+$/, "");
  if (root === "" || !ABSOLUTE.test(root)) return null;
  return {
    dataDir: root,
    hubState: `${root}/hub-state`,
    dshHome: `${root}/runtime/dsh`,
    locks: `${root}/locks`,
    logs: `${root}/logs`,
    artifacts: `${root}/artifacts`,
    updates: `${root}/updates`,
  };
}

/**
 * The resolver for a caller that cannot start without app data: the named refusal is the only
 * outcome when the host configured no directory.
 */
export function requireAppDataPaths(): AppDataPaths {
  const paths = appDataPaths(process.dataDir);
  if (paths === null) throw new Error("APP_DATA_DIR_UNAVAILABLE: the host configured no app data directory");
  return paths;
}
