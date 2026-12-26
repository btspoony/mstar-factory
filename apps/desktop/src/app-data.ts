/**
 * The one app-data resolver: every application-owned path is a subpath of the NSH host data
 * directory. The host owns the per-OS location (`process.dataDir`), so this module never reads an
 * environment variable, never constructs an account-home or temporary path and has no cwd-relative
 * fallback. Native modules resolve the same root through `nsh_core::data_dir()`.
 */
interface AppDataPaths {
  /** The host data directory itself. */
  readonly dataDir: string;
  /** Hub state and lease DB. */
  readonly hubState: string;
  /** Shared lock files. */
  readonly locks: string;
  /** Application logs. */
  readonly logs: string;
  /** Application artifacts. */
  readonly artifacts: string;
  /** The signed updater's state. */
  readonly updates: string;
  /** Per-factory roots, workspaces and Mindcore tenants. */
  readonly factories: string;
  /** The persisted driving-engine and model preference. */
  readonly preferences: string;
  /** The persisted work-template envelope. */
  readonly workTemplates: string;
}

/** One factory's app-owned directories, all below the host data directory. */
export interface FactoryPaths {
  readonly root: string;
  readonly workspace: string;
  readonly mind: string;
  /** Optional for fixture compatibility; `factoryPaths` always resolves it. */
  readonly outbox?: string;
}

/** A single path segment: no separators, no parent traversal, bounded length. */
const FACTORY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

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
    locks: `${root}/locks`,
    logs: `${root}/logs`,
    artifacts: `${root}/artifacts`,
    updates: `${root}/updates`,
    factories: `${root}/factories`,
    preferences: `${root}/preferences.json`,
    workTemplates: `${root}/work-templates.json`,
  };
}

/** The directories of one factory, or `null` for an invalid id or a host without app data. */
export function factoryPaths(dataDir: string | null, factoryId: string): FactoryPaths | null {
  if (!FACTORY_ID.test(factoryId)) return null;
  const paths = appDataPaths(dataDir);
  if (paths === null) return null;
  const root = `${paths.factories}/${factoryId}`;
  return { root, workspace: `${root}/workspace`, mind: `${root}/mind`, outbox: `${root}/outbox` };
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
