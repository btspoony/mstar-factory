import { randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join, relative, sep, win32 } from "node:path";
import { guardedEnv } from "./guard.ts";
import type { ManagedHome } from "./managed-home.ts";
import { DSH_PIN } from "./pin.ts";
import { collectTree, launchTree, OUTPUT_LIMIT_BYTES, type Collected, type CollectLimits, type TreeChild, type TreeExit, type TreeState } from "./process.ts";
import { redact } from "./redact.ts";
import { containedDestinations } from "./snapshot.ts";

export const DSH_PACKAGE = "@deepseek-ai/dsh";
export const RUNTIME_DIR = "runtime";
export const STAGING_PREFIX = ".staging-";
export const OLD_PREFIX = "runtime.old-";
export const NPM_CACHE_DIR = ".npm-cache";
export const INSTALL_LOCK = ".install.lock";
export const RUNTIME_PACKAGE_JSON = '{"name":"mstar-dsh-runtime","private":true,"version":"0.0.0"}\n';

export type InstallCode =
  | "DSH_INSTALL_NPM_MISSING"
  | "DSH_INSTALL_FAILED"
  | "DSH_INSTALL_TIMEOUT"
  | "DSH_INSTALL_INCOMPLETE"
  | "DSH_INSTALL_VERSION_MISMATCH"
  | "DSH_INSTALL_STAGING_POLLUTED"
  | "DSH_INSTALL_PUBLISH_FAILED"
  | "DSH_INSTALL_HOME_CHANGED"
  | "DSH_INSTALL_BUSY"
  | "DSH_INSTALL_PATH_UNSAFE";

export interface InstalledRuntime {
  readonly executable: string;
  readonly version: string;
}

export type InstallStatus = "installed" | "satisfied";

export type InstallResult =
  | {
      readonly ok: true;
      readonly status: InstallStatus;
      readonly runtime: InstalledRuntime;
      /** Paths left behind by a failed cleanup after publication; the runtime is usable. */
      readonly cleanup?: readonly string[];
    }
  | InstallRefusal;

export interface InstallRefusal {
  readonly ok: false;
  readonly code: InstallCode;
  readonly message: string;
  /** Staging paths that survived a failed cleanup; the primary refusal is preserved. */
  readonly cleanup?: readonly string[];
  /** Recovery-critical paths a failed publication preserved; never automatic residue. */
  readonly recovery?: readonly string[];
}

/** One owned path whose removal failed, with the actual filesystem cause. */
export interface ResidueCleanupFailure {
  readonly path: string;
  readonly cause: string;
}

/** One supervised npm child: the exit, a bounded stderr, the reaped tree, the deadline and output flags. */
export interface InstallOutcome {
  readonly exit: TreeExit;
  readonly stderr: string;
  readonly descendants: TreeState;
  readonly timedOut: boolean;
  readonly forced: boolean;
  readonly stdoutOversized: boolean;
}

/** The npm command seam: production is the `launchTree` child; tests replace it. */
export type InstallRun = (argv: readonly string[], env: NodeJS.ProcessEnv, deadlineMs: number) => Promise<InstallOutcome>;

export interface InstallOptions {
  /** Tests only: an isolated local registry; production leaves it undefined. */
  readonly registry?: string;
  /** Default 10 minutes. */
  readonly installDeadlineMs?: number;
  /** The npm command seam; production is `launchTree` + `collectTree`. */
  readonly run?: InstallRun;
  /** Deterministic cleanup-failure seam; production is `rmSync`. */
  readonly remove?: (path: string) => void;
}

/** The publication seam; production is `renameSync`. */
export interface InstallSeams {
  readonly rename?: (from: string, to: string) => void;
}

/** A version probe has no reason to outlive 5 s. */
export const VERSION_PROBE_TIMEOUT_MS = 5_000;

const INSTALL_DEADLINE_MS = 600_000;
/** Enough of a failed child's stderr to explain it; metered in bytes, like the guard's. */
const STDERR_LIMIT_BYTES = 8_192;
/** The redacted tail a failure message carries. */
const STDERR_TAIL_CHARS = 2_000;
/** The untrusted mismatch detail a refusal may carry, after redaction. */
const MISMATCH_DETAIL_BYTES = 512;
/** The exact entries a verified staging root may hold. */
const STAGING_ALLOWLIST: readonly string[] = [
  "package.json",
  "package-lock.json",
  "node_modules",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
];
const NOTICES: readonly string[] = ["LICENSE", "THIRD_PARTY_NOTICES.md"];

/** The published unit's entry: the `DshTarget.executable` shape with `prefix = <home>/runtime`. */
export function runtimeExecutable(home: ManagedHome): string {
  return join(home.identity.path, RUNTIME_DIR, "node_modules", DSH_PACKAGE, "lib", "bin.js");
}

/**
 * The npm CLI of the Hub's own Node distribution, never a `PATH` lookup. `node` is canonicalized
 * (production `realpathSync`) so a symlinked interpreter resolves to the distribution that owns
 * npm; tests inject an identity or mapping seam for synthetic platform paths.
 */
export function npmCliPath(
  node: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
  canonicalize: (path: string) => string = realpathSync,
): string {
  if (platform === "win32") {
    return win32.join(win32.dirname(canonicalize(node)), "node_modules", "npm", "bin", "npm-cli.js");
  }
  return join(dirname(dirname(canonicalize(node))), "lib", "node_modules", "npm", "bin", "npm-cli.js");
}

/**
 * Removes only this Hub's `<home>/.staging-*` directories and links, and returns the paths whose
 * removal failed. `runtime.old-*` is recovery-critical and is never automatic residue.
 */
export function removeResidue(
  home: ManagedHome,
  remove: (path: string) => void = (path) => rmSync(path, { recursive: true, force: true }),
): readonly ResidueCleanupFailure[] {
  const residue: ResidueCleanupFailure[] = [];
  for (const entry of readdirSync(home.identity.path, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (!entry.name.startsWith(STAGING_PREFIX)) continue;
    const path = join(home.identity.path, entry.name);
    try {
      remove(path);
    } catch (error) {
      residue.push({ path, cause: error instanceof Error ? error.message : String(error) });
    }
  }
  return residue;
}

/** The exact-pin npm install; a test registry is the only caller-supplied source. */
export function npmInstallArgs(npmCli: string, staging: string, registry?: string): readonly string[] {
  const args = [
    npmCli,
    "install",
    "--prefix",
    staging,
    "--save-exact",
    "--omit=dev",
    "--engine-strict",
    "--no-audit",
    "--no-fund",
    "--loglevel=error",
  ];
  if (registry !== undefined) args.push("--registry", registry);
  args.push(`${DSH_PACKAGE}@${DSH_PIN.version}`);
  return args;
}

/** The npm child's allowlist: no `NODE_OPTIONS`, provider key or Hub bearer is inherited. */
export function npmInstallEnv(staging: string, cacheDir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {
    HOME: staging,
    npm_config_cache: cacheDir,
    npm_config_update_notifier: "false",
  };
  if (env.PATH !== undefined) child.PATH = env.PATH;
  if (env.TMPDIR !== undefined) child.TMPDIR = env.TMPDIR;
  return child;
}

/** The staging root's entries, in `readdir` order. */
export function stagingEntries(staging: string): string[] {
  return readdirSync(staging);
}

const defaultInstallRun: InstallRun = async (argv, env, deadlineMs) => {
  const child = launchTree(process.execPath, argv, { env, deadlineMs });
  const collected = await collectTree(child, {
    stdoutBytes: OUTPUT_LIMIT_BYTES,
    stderrBytes: STDERR_LIMIT_BYTES,
    stderrMode: "tail",
    stdoutMode: "count",
  });
  if (child.spawnError !== undefined) throw child.spawnError;
  return {
    exit: collected.exit,
    stderr: collected.stderr,
    descendants: collected.descendants,
    timedOut: child.deadline.expired,
    forced: collected.forced,
    stdoutOversized: collected.stdoutOversized,
  };
};

function refuse(code: InstallCode, detail: string): InstallRefusal {
  return { ok: false, code, message: `${code}: ${detail}` };
}

/** A canonical path outside the owned root is refused before it is used. */
function containmentRefusal(root: string, paths: readonly string[]): InstallRefusal | undefined {
  const check = containedDestinations(root, ...paths);
  if (check.ok) return undefined;
  return refuse("DSH_INSTALL_PATH_UNSAFE", `${check.path} resolves outside ${root}: ${check.canonical}`);
}

/** A pre-existing final symlink is refused before a copy or an execution can follow it. */
function symlinkRefusal(path: string): InstallRefusal | undefined {
  try {
    if (lstatSync(path).isSymbolicLink()) return refuse("DSH_INSTALL_PATH_UNSAFE", `${path} is a symbolic link`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return undefined;
}

/** No link may sit between the verified root and the entrypoint, or it dangles after the rename. */
function entrypointLinkRefusal(root: string, executable: string): InstallRefusal | undefined {
  let current = root;
  for (const part of relative(root, executable).split(sep)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) {
        return refuse("DSH_INSTALL_PATH_UNSAFE", `${current} is a symbolic link; the entrypoint must be relocatable`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
  return undefined;
}

interface InstallLock {
  readonly ok: true;
  readonly token: string;
}

/** One exclusive lease per managed home; `EEXIST` means another installer owns it. */
function acquireLock(homePath: string): InstallLock | InstallRefusal {
  const path = join(homePath, INSTALL_LOCK);
  const token = randomUUID();
  try {
    writeFileSync(path, token, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return refuse("DSH_INSTALL_BUSY", `${path} is held by another installer`);
    }
    return refuse("DSH_INSTALL_FAILED", `creating ${path} failed: ${redact(error instanceof Error ? error.message : String(error))}`);
  }
  return { ok: true, token };
}

/** Removes only the lease this call created; another installer's lock is never removed. */
function releaseLock(homePath: string, token: string): void {
  const path = join(homePath, INSTALL_LOCK);
  try {
    if (readFileSync(path, "utf8") !== token) return;
    rmSync(path, { force: true });
  } catch {
    // A vanished or unreadable lock needs no action; a foreign token stays in place.
  }
}

/**
 * Builds and verifies one candidate in `<home>/.staging-<pid>`; publication and residue preflight
 * belong to `ensureInstalled`. The home is re-verified after every await before any pathname access,
 * so a replaced home is never mutated or cleaned through the stale spelling.
 */
export async function stageRuntime(
  home: ManagedHome,
  options: InstallOptions = {},
): Promise<{ readonly ok: true; readonly staging: string } | InstallRefusal> {
  let staging: string | undefined;
  let created = false;
  let stagingIdentity: { readonly dev: number; readonly ino: number } | undefined;
  const remove = options.remove ?? ((path: string) => rmSync(path, { recursive: true, force: true }));
  // The candidate is ours only while its pathname still names the directory created here.
  const stagingIsOurs = (): boolean => {
    if (staging === undefined || stagingIdentity === undefined) return false;
    try {
      const current = lstatSync(staging);
      return current.isDirectory() && current.dev === stagingIdentity.dev && current.ino === stagingIdentity.ino;
    } catch {
      return false;
    }
  };
  const cleanupStaging = (): string[] => {
    if (!created || staging === undefined) return [];
    // Never remove a pathname that no longer names the directory this call created.
    if (!stagingIsOurs()) return [staging];
    try {
      remove(staging);
      return [];
    } catch {
      return [staging];
    }
  };
  const withCleanup = (refusal: InstallRefusal): InstallRefusal => {
    const residue = cleanupStaging();
    return residue.length === 0 ? refusal : { ...refusal, cleanup: residue };
  };
  const failed = (code: InstallCode, detail: string): InstallRefusal => withCleanup(refuse(code, detail));
  const stagingRefusal = (): InstallRefusal | undefined => {
    if (!created || staging === undefined || stagingIsOurs()) return undefined;
    return {
      ...refuse("DSH_INSTALL_PATH_UNSAFE", `the staging root ${staging} was replaced or is not the created directory`),
      cleanup: [staging],
    };
  };
  // A replaced home leaves the candidate where it was created; the stale path is reported, not removed.
  const verify = (): InstallRefusal | undefined => {
    try {
      home.verify();
      return undefined;
    } catch (error) {
      return {
        ...refuse("DSH_INSTALL_HOME_CHANGED", redact(error instanceof Error ? error.message : String(error))),
        ...(created && staging !== undefined ? { cleanup: [staging] } : {}),
      };
    }
  };

  try {
    staging = join(home.identity.path, `${STAGING_PREFIX}${process.pid}`);
    mkdirSync(staging);
    created = true;
    const createdDir = lstatSync(staging);
    stagingIdentity = { dev: createdDir.dev, ino: createdDir.ino };

    const npmCli = npmCliPath();
    // The injected seam replaces npm entirely, so only the production child needs the file.
    if (options.run === undefined && !existsSync(npmCli)) return failed("DSH_INSTALL_NPM_MISSING", npmCli);
    writeFileSync(join(staging, "package.json"), RUNTIME_PACKAGE_JSON);

    const deadlineMs = options.installDeadlineMs ?? INSTALL_DEADLINE_MS;
    const run = options.run ?? defaultInstallRun;
    let outcome: InstallOutcome;
    try {
      outcome = await run(
        npmInstallArgs(npmCli, staging, options.registry),
        npmInstallEnv(staging, join(home.identity.path, NPM_CACHE_DIR), process.env),
        deadlineMs,
      );
    } catch (error) {
      const swapped = verify();
      if (swapped !== undefined) return swapped;
      const replaced = stagingRefusal();
      if (replaced !== undefined) return replaced;
      return failed("DSH_INSTALL_FAILED", redact(error instanceof Error ? error.message : String(error)));
    }
    const swappedAfterRun = verify();
    if (swappedAfterRun !== undefined) return swappedAfterRun;
    const replacedAfterRun = stagingRefusal();
    if (replacedAfterRun !== undefined) return replacedAfterRun;
    // A tree that is not confirmed gone could still mutate the candidate after verification.
    if (outcome.descendants !== "gone") return failed("DSH_INSTALL_FAILED", `the npm install tree is still ${outcome.descendants}`);
    if (outcome.timedOut) return failed("DSH_INSTALL_TIMEOUT", `npm install did not finish within ${deadlineMs} ms`);
    if (outcome.forced) return failed("DSH_INSTALL_FAILED", "npm closed before EOF; the candidate may still be in use");
    if (outcome.stdoutOversized) return failed("DSH_INSTALL_FAILED", "npm stdout exceeded the output bound");
    if (outcome.exit.code !== 0 || outcome.exit.signal !== null) {
      const tail = redact(outcome.stderr.trim()).slice(-STDERR_TAIL_CHARS);
      const reason = tail.length > 0 ? tail : outcome.exit.signal !== null ? `signal ${outcome.exit.signal}` : `exit ${String(outcome.exit.code)}`;
      return failed("DSH_INSTALL_FAILED", reason);
    }

    const packageDir = join(staging, "node_modules", DSH_PACKAGE);
    const executable = join(packageDir, "lib", "bin.js");
    // The entrypoint must survive the publication rename: no link on any real path component.
    const linkUnsafe = entrypointLinkRefusal(staging, executable);
    if (linkUnsafe !== undefined) return withCleanup(linkUnsafe);
    const unsafe = containmentRefusal(staging, [executable, ...NOTICES.map((name) => join(packageDir, name))]);
    if (unsafe !== undefined) return withCleanup(unsafe);
    for (const name of ["lib/bin.js", ...NOTICES]) {
      if (!existsSync(join(packageDir, name))) return failed("DSH_INSTALL_INCOMPLETE", `${name} is missing from the installed package`);
    }
    const executableEntry = lstatSync(executable);
    if (!executableEntry.isFile()) return withCleanup(refuse("DSH_INSTALL_PATH_UNSAFE", `${executable} is not a regular file`));
    const executableIdentity = { dev: executableEntry.dev, ino: executableEntry.ino };
    // npm or an install script can leave a symlink, a hard link or another entry at a notice
    // destination; create each one exclusively after rejecting anything but a single-link file.
    for (const name of NOTICES) {
      const destination = join(staging, name);
      try {
        const existing = lstatSync(destination);
        if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink > 1) {
          return withCleanup(refuse("DSH_INSTALL_PATH_UNSAFE", `${destination} is not a writable single-link file`));
        }
        rmSync(destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      try {
        copyFileSync(join(packageDir, name), destination, constants.COPYFILE_EXCL);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          return withCleanup(refuse("DSH_INSTALL_PATH_UNSAFE", `${destination} appeared during the copy`));
        }
        throw error;
      }
    }

    const probed = await probeVersion(home, staging, executable, collectTree, options.installDeadlineMs);
    const swappedAfterProbe = verify();
    if (swappedAfterProbe !== undefined) return swappedAfterProbe;
    const replacedAfterProbe = stagingRefusal();
    if (replacedAfterProbe !== undefined) return replacedAfterProbe;
    if (!probed.ok) return withCleanup(probed);
    // The probe can replace an intermediate directory with a link while keeping the final inode.
    const relinked = entrypointLinkRefusal(staging, executable);
    if (relinked !== undefined) return withCleanup(relinked);
    // The probe child can rewrite its own candidate; accept only the same real entrypoint.
    let entryNow: Stats;
    try {
      entryNow = lstatSync(executable);
    } catch (error) {
      return withCleanup(
        refuse(
          "DSH_INSTALL_PATH_UNSAFE",
          `${executable} disappeared during the probe: ${redact(error instanceof Error ? error.message : String(error))}`,
        ),
      );
    }
    const stillContained = containmentRefusal(staging, [executable]);
    if (stillContained !== undefined) return withCleanup(stillContained);
    if (!entryNow.isFile() || entryNow.dev !== executableIdentity.dev || entryNow.ino !== executableIdentity.ino) {
      return withCleanup(refuse("DSH_INSTALL_PATH_UNSAFE", `${executable} changed during the probe`));
    }

    const entries = stagingEntries(staging);
    const unexpected = entries.filter((name) => !STAGING_ALLOWLIST.includes(name));
    const missing = STAGING_ALLOWLIST.filter((name) => !entries.includes(name));
    if (unexpected.length > 0 || missing.length > 0) {
      return failed(
        "DSH_INSTALL_STAGING_POLLUTED",
        unexpected.length > 0 ? `unexpected ${unexpected.join(", ")}` : `missing ${missing.join(", ")}`,
      );
    }
    return { ok: true, staging };
  } catch (error) {
    return failed("DSH_INSTALL_FAILED", redact(error instanceof Error ? error.message : String(error)));
  }
}

/**
 * One supervised `--version` probe; the trimmed stdout must equal the pin exactly, as in the guard.
 * `probeHome` is the directory the child may write into; `home` is the managed home the probe
 * serves (the interface of record carries it for the caller's binding). A tree that is not
 * confirmed gone is a failure, a child that cannot start is `DSH_INSTALL_FAILED` with its cause,
 * and the untrusted mismatch detail is bounded and redacted.
 */
export async function probeVersion(
  home: ManagedHome,
  probeHome: string,
  executable: string,
  collect: (child: TreeChild, limits: CollectLimits) => Promise<Collected> = collectTree,
  deadlineMs: number = VERSION_PROBE_TIMEOUT_MS,
): Promise<{ readonly ok: true; readonly version: string } | InstallRefusal> {
  void home;
  const child = launchTree(process.execPath, [executable, "--version"], {
    env: guardedEnv(probeHome),
    deadlineMs,
  });
  const collected = await collect(child, { stdoutBytes: OUTPUT_LIMIT_BYTES, stderrBytes: STDERR_LIMIT_BYTES, stderrMode: "tail" });
  // An unconfirmed tree outranks a setup failure and is never masked by it.
  if (collected.descendants !== "gone") return refuse("DSH_INSTALL_FAILED", `the probe tree is still ${collected.descendants}`);
  if (child.spawnError !== undefined) {
    return refuse("DSH_INSTALL_FAILED", `the probe could not start: ${redact(child.spawnError.message)}`);
  }
  if (collected.forced) return refuse("DSH_INSTALL_FAILED", "the probe closed before EOF; the output may be incomplete");
  if (collected.stdoutOversized) return refuse("DSH_INSTALL_FAILED", "the probe stdout exceeded the output bound");
  if (child.deadline.expired) return refuse("DSH_INSTALL_VERSION_MISMATCH", `the probe did not finish within ${deadlineMs} ms`);
  if (collected.exit.code !== 0) {
    const detail = collected.exit.signal !== null ? `signal ${collected.exit.signal}` : `exit ${String(collected.exit.code)}`;
    return refuse("DSH_INSTALL_VERSION_MISMATCH", `the probe ended with ${detail}`);
  }
  const version = collected.stdout.trim();
  if (version !== DSH_PIN.version) {
    const found = Buffer.from(redact(version)).subarray(0, MISMATCH_DETAIL_BYTES).toString("utf8");
    return refuse("DSH_INSTALL_VERSION_MISMATCH", `expected ${DSH_PIN.version}, found ${version.length === 0 ? "nothing" : found}`);
  }
  return { ok: true, version };
}

/**
 * Installs the exact pin and publishes `<home>/runtime` atomically. The home is verified before any
 * path mutation and again after the idempotence probe and the publication renames; the publication
 * unit is `runtime/` alone, so every dsh-owned entry beside it is never opened, renamed or removed.
 */
export async function ensureInstalled(
  home: ManagedHome,
  options: InstallOptions & InstallSeams = {},
): Promise<InstallResult> {
  const remove = options.remove ?? ((path: string) => rmSync(path, { recursive: true, force: true }));
  const rename = options.rename ?? renameSync;
  const homePath = home.identity.path;
  const runtimeDir = join(homePath, RUNTIME_DIR);
  const executable = runtimeExecutable(home);
  const cleanup = (path: string): string[] => {
    try {
      remove(path);
      return [];
    } catch {
      return [path];
    }
  };
  // `home.verify()` throws DSH_HOME_CHANGED for a path that no longer names the bound directory.
  const verify = (): InstallRefusal | undefined => {
    try {
      home.verify();
      return undefined;
    } catch (error) {
      return refuse("DSH_INSTALL_HOME_CHANGED", redact(error instanceof Error ? error.message : String(error)));
    }
  };

  try {
    // A replaced home is refused before any owned path is read or mutated.
    const changedBefore = verify();
    if (changedBefore !== undefined) return changedBefore;

    // The lease covers preflight, staging, publication and cleanup, and is released only by its owner.
    const lock = acquireLock(homePath);
    if (!lock.ok) return lock;
    const lockPath = join(homePath, INSTALL_LOCK);
    // A handled home change strands the lease in a home this call can no longer reach; report the path
    // instead of traversing the stale or replacement directory to remove it.
    const reportLease = (refusal: InstallRefusal): InstallRefusal => ({
      ...refusal,
      cleanup: [...(refusal.cleanup ?? []), lockPath],
    });
    const verifyHeld = (): InstallRefusal | undefined => {
      const refusal = verify();
      return refusal === undefined ? undefined : reportLease(refusal);
    };
    try {
      const changedAfterLock = verifyHeld();
      if (changedAfterLock !== undefined) return changedAfterLock;

      // Two levels: the runtime root belongs to the Hub inside the home, and the executable to runtime/.
      const cacheDir = join(homePath, NPM_CACHE_DIR);
      for (const owned of [runtimeDir, cacheDir]) {
        const linked = symlinkRefusal(owned);
        if (linked !== undefined) return linked;
      }
      const rootsUnsafe = containmentRefusal(homePath, [runtimeDir, cacheDir]);
      if (rootsUnsafe !== undefined) return rootsUnsafe;
      const executableUnsafe = containmentRefusal(runtimeDir, [executable]);
      if (executableUnsafe !== undefined) return executableUnsafe;

      const residue = removeResidue(home, remove);
      if (residue.length > 0) {
        const detail = residue.map((failure) => `${failure.path} (${redact(failure.cause)})`).join(", ");
        return {
          ...refuse("DSH_INSTALL_FAILED", `initial residue removal failed: ${detail}`),
          cleanup: residue.map((failure) => failure.path),
        };
      }

      // A healthy published runtime is probed before any recovery directory is judged, so an old
      // cleanup leftover does not block every later install.
      if (existsSync(executable)) {
        const probed = await probeVersion(home, runtimeDir, executable, collectTree, options.installDeadlineMs);
        // After any completed probe, a replaced home must not continue into staging or report satisfied.
        const changedDuringProbe = verifyHeld();
        if (changedDuringProbe !== undefined) return changedDuringProbe;
        if (probed.ok) {
          // The active runtime matches the pin, so an old copy is disposable; report what stays.
          const leftovers = readdirSync(homePath)
            .filter((name) => name.startsWith(OLD_PREFIX))
            .map((name) => join(homePath, name));
          const leftoverResidue = leftovers.flatMap(cleanup);
          return {
            ok: true,
            status: "satisfied",
            runtime: { executable, version: probed.version },
            ...(leftoverResidue.length === 0 ? {} : { cleanup: leftoverResidue }),
          };
        }
        // Only a mismatch is replaced; every spawn/setup and process-tree failure propagates.
        if (probed.code !== "DSH_INSTALL_VERSION_MISMATCH") return probed;
      }

      // An old runtime is the only surviving copy after a failed publication; it is never residue.
      const awaitingRecovery = readdirSync(homePath)
        .filter((name) => name.startsWith(OLD_PREFIX))
        .map((name) => join(homePath, name));
      if (awaitingRecovery.length > 0) {
        return {
          ...refuse("DSH_INSTALL_PUBLISH_FAILED", `a previous runtime is awaiting recovery: ${awaitingRecovery.join(", ")}`),
          recovery: awaitingRecovery,
        };
      }

      const staged = await stageRuntime(home, options);
      if (!staged.ok) return staged.code === "DSH_INSTALL_HOME_CHANGED" ? reportLease(staged) : staged;

      // A swapped home is refused before the publication renames; the staging tree is left for the
      // next install's residue pass rather than removed from a path another home now owns.
      const changedAfterStaging = verifyHeld();
      if (changedAfterStaging !== undefined) return changedAfterStaging;

      const oldDir = join(homePath, `${OLD_PREFIX}${process.pid}`);
      let previous = false;
      if (existsSync(runtimeDir)) {
        try {
          rename(runtimeDir, oldDir);
          previous = true;
        } catch (error) {
          const residue = cleanup(staged.staging);
          return {
            ...refuse(
              "DSH_INSTALL_PUBLISH_FAILED",
              `moving the previous runtime failed: ${redact(error instanceof Error ? error.message : String(error))}`,
            ),
            ...(residue.length === 0 ? {} : { cleanup: residue }),
          };
        }
      }
      try {
        rename(staged.staging, runtimeDir);
      } catch (error) {
        let detail = redact(error instanceof Error ? error.message : String(error));
        let preserved: readonly string[] = [];
        if (previous) {
          try {
            rename(oldDir, runtimeDir);
          } catch (rollback) {
            preserved = [oldDir];
            detail += `; the previous runtime is preserved at ${oldDir}: ${redact(rollback instanceof Error ? rollback.message : String(rollback))}`;
          }
        }
        const residue = cleanup(staged.staging);
        return {
          ...refuse("DSH_INSTALL_PUBLISH_FAILED", `publishing the staged runtime failed: ${detail}`),
          ...(residue.length === 0 ? {} : { cleanup: residue }),
          ...(preserved.length === 0 ? {} : { recovery: preserved }),
        };
      }
      // The published runtime is usable even when removing this call's old copy fails.
      const cleanupAfterPublish = previous ? cleanup(oldDir) : [];

      const changedAfterPublish = verifyHeld();
      if (changedAfterPublish !== undefined) return changedAfterPublish;

      return {
        ok: true,
        status: "installed",
        runtime: { executable, version: DSH_PIN.version },
        ...(cleanupAfterPublish.length === 0 ? {} : { cleanup: cleanupAfterPublish }),
      };
    } finally {
      // A stale or replacement path is never traversed; the lease is reported in the refusal instead.
      if (verify() === undefined) releaseLock(homePath, lock.token);
    }
  } catch (error) {
    return refuse("DSH_INSTALL_FAILED", redact(error instanceof Error ? error.message : String(error)));
  }
}
