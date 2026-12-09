import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join, relative, sep, win32 } from "node:path";
import { guardedEnv } from "./guard.ts";
import type { ManagedHome } from "./managed-home.ts";
import { DSH_PIN } from "./pin.ts";
import { collectTree, isAborted, launchTree, OUTPUT_LIMIT_BYTES, type Collected, type CollectLimits, type TreeChild, type TreeExit, type TreeState } from "./process.ts";
import { redact } from "./redact.ts";
import { containedDestinations } from "./snapshot.ts";

export const DSH_PACKAGE = "@deepseek-ai/dsh";
export const RUNTIME_DIR = "runtime";
export const STAGING_PREFIX = ".staging-";
/** Marks a staged candidate whose writer was not confirmed gone; only an operator may remove it. */
export const UNCONFIRMED_MARKER = ".mstar-unconfirmed-tree";
export const OLD_PREFIX = "runtime.old-";
export const NPM_CACHE_DIR = ".npm-cache";
export const INSTALL_LOCK = ".install.lock";
export const RUNTIME_PACKAGE_JSON = '{"name":"mstar-dsh-runtime","private":true,"version":"0.0.0"}\n';

export type InstallCode =
  | "DSH_INSTALL_CANCELLED"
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
  /** The owned interpreter every downstream launch of this runtime must use. */
  readonly node: string;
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
  /** Observed at the leader exit; a reclaimed survivor still forbids accepting the candidate. */
  readonly descendants: TreeState;
  /** Post-reclaim proof; defaults to `descendants` for simple seams. */
  readonly descendantsAfterReclaim?: TreeState;
  readonly timedOut: boolean;
  readonly forced: boolean;
  readonly stdoutOversized: boolean;
  /** The install signal fired; the tree was terminated and the candidate must be discarded. */
  readonly aborted?: boolean;
}

/** The npm command seam: production is the `launchTree` child; tests replace it. */
export type InstallRun = (
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  deadlineMs: number,
  signal?: AbortSignal,
) => Promise<InstallOutcome>;

export interface InstallOptions {
  /** The owned Node interpreter: npm CLI, npm child and version probe all run under it. */
  readonly node: string;
  /** Tests only: an isolated local registry; production leaves it undefined. */
  readonly registry?: string;
  /** Default 10 minutes. */
  readonly installDeadlineMs?: number;
  /** Aborts the npm child and the probe: the tree is terminated, joined and refused as cancelled. */
  readonly signal?: AbortSignal;
  /** The npm command seam; production is `launchTree` + `collectTree`. */
  readonly run?: InstallRun;
  /** Deterministic cleanup-failure seam; production is `rmSync`. */
  readonly remove?: (path: string) => void;
  /** Tests only: the token write after the exclusive lease create; production writes the token. */
  readonly writeToken?: (fd: number, token: string) => void;
  /** Tests only: the `--version` probe; production is `probeVersion`. */
  readonly probe?: typeof probeVersion;
}

/** The publication and lease seams; production is `renameSync` and `readFileSync`. */
export interface InstallSeams {
  readonly rename?: (from: string, to: string) => void;
  /** Tests only: the owner-token read before release; production is `readFileSync`. */
  readonly readLock?: (path: string) => string;
  /** Tests only: the home entry listing used for leftovers and recovery; production is `readdirSync`. */
  readonly listHome?: (path: string) => string[];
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
  node: string,
  platform: NodeJS.Platform = process.platform,
  canonicalize: (path: string) => string = realpathSync,
): string {
  if (platform === "win32") {
    return win32.join(win32.dirname(canonicalize(node)), "node_modules", "npm", "bin", "npm-cli.js");
  }
  return join(dirname(dirname(canonicalize(node))), "lib", "node_modules", "npm", "bin", "npm-cli.js");
}

/**
 * Removes only this Hub's unmarked `<home>/.staging-*` directories and links, and returns the paths
 * whose removal failed. A `.mstar-unconfirmed-tree` candidate may still have a live writer and
 * `runtime.old-*` is recovery-critical: neither is ever automatic residue.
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
    // Quarantined: the writer was not confirmed gone when this candidate was retained.
    if (existsSync(join(path, UNCONFIRMED_MARKER))) continue;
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

/** Restrict inherited secrets; the npm child's PATH is the owned Node bin plus system defaults. */
export function npmInstallEnv(
  staging: string,
  cacheDir: string,
  env: NodeJS.ProcessEnv,
  node: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {
    HOME: staging,
    npm_config_cache: cacheDir,
    npm_config_update_notifier: "false",
    // Never the inherited user PATH: only the owned interpreter's bin and system defaults resolve.
    PATH:
      platform === "win32"
        ? `${win32.dirname(node)};${win32.join(env["SystemRoot"] ?? "C:\\Windows", "System32")}`
        : `${dirname(node)}:/usr/bin:/bin`,
  };
  if (env.TMPDIR !== undefined) child.TMPDIR = env.TMPDIR;
  if (platform === "win32") {
    for (const key of ["SystemRoot", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "ComSpec", "PATHEXT"]) {
      if (env[key] !== undefined) child[key] = env[key];
    }
  }
  return child;
}

/** The staging root's entries, in `readdir` order. */
export function stagingEntries(staging: string): string[] {
  return readdirSync(staging);
}

/** The production npm child runs under the owned interpreter, never the ambient process. */
function installRun(node: string): InstallRun {
  return async (argv, env, deadlineMs, signal) => {
    const child = launchTree(node, argv, { env, deadlineMs, ...(signal === undefined ? {} : { signal }) });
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
      descendants: collected.descendantsBeforeReclaim,
      descendantsAfterReclaim: collected.descendants,
      timedOut: child.deadline.expired,
      forced: collected.forced,
      stdoutOversized: collected.stdoutOversized,
      aborted: collected.aborted,
    };
  };
}

function refuse(code: InstallCode, detail: string): InstallRefusal {
  return { ok: false, code, message: `${code}: ${detail}` };
}

/**
 * Marker-write failures only the lease owner may act on. The refusal carries the cause in its
 * message; this side channel avoids both widening the installer's interface of record and trusting
 * whatever already exists at the marker path.
 */
const quarantineWriteFailures = new WeakMap<InstallRefusal, string>();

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

/** Streaming SHA-256 of one file; the executable's bytes are never held as a single buffer. */
function fileDigest(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let read: number;
    while ((read = readSync(fd, chunk, 0, chunk.length, null)) > 0) hash.update(chunk.subarray(0, read));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

interface EntrypointIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly digest: string;
}

/**
 * One entrypoint invariant for both probe sites: no link on any real path component, canonical
 * containment, a regular file and, when an identity is supplied, the same inode and content digest.
 */
function entrypointCheck(
  root: string,
  executable: string,
  expected?: EntrypointIdentity,
): { readonly ok: true; readonly identity: EntrypointIdentity } | InstallRefusal {
  const linked = entrypointLinkRefusal(root, executable);
  if (linked !== undefined) return linked;
  const contained = containmentRefusal(root, [executable]);
  if (contained !== undefined) return contained;
  let stats: Stats;
  try {
    stats = lstatSync(executable);
  } catch (error) {
    return refuse("DSH_INSTALL_PATH_UNSAFE", `${executable} disappeared: ${redact(error instanceof Error ? error.message : String(error))}`);
  }
  if (!stats.isFile()) return refuse("DSH_INSTALL_PATH_UNSAFE", `${executable} is not a regular file`);
  if (expected !== undefined && (stats.dev !== expected.dev || stats.ino !== expected.ino)) {
    return refuse("DSH_INSTALL_PATH_UNSAFE", `${executable} changed during the probe`);
  }
  const digest = fileDigest(executable);
  if (expected !== undefined && digest !== expected.digest) {
    return refuse("DSH_INSTALL_PATH_UNSAFE", `${executable} content changed during the probe`);
  }
  return { ok: true, identity: { dev: stats.dev, ino: stats.ino, digest } };
}

interface InstallLock {
  readonly ok: true;
  readonly token: string;
}

/** One owned lease that could not be removed, with the actual filesystem cause. */
interface LeaseResidue {
  readonly path: string;
  readonly cause: string;
}

/** Merges an unresolved owner lease into either result shape without masking the primary outcome. */
function withLeaseResidue(result: InstallResult, residue: LeaseResidue | undefined): InstallResult {
  if (residue === undefined) return result;
  const cleanup = result.cleanup;
  const merged =
    cleanup === undefined ? [residue.path] : cleanup.includes(residue.path) ? cleanup : [...cleanup, residue.path];
  if (result.ok) return { ...result, cleanup: merged };
  return {
    ...result,
    message: `${result.message}; releasing the owner lease failed: ${residue.cause}`,
    cleanup: merged,
  };
}

/**
 * One exclusive lease per managed home; `EEXIST` means another installer owns it. Exclusive creation is
 * separated from the token write so a failed initialization removes only the inode this call created.
 */
function acquireLock(
  homePath: string,
  remove: (path: string) => void,
  writeToken: (fd: number, token: string) => void = (fd, token) => writeFileSync(fd, token),
): InstallLock | InstallRefusal {
  const path = join(homePath, INSTALL_LOCK);
  const token = randomUUID();
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      // A lease is never broken automatically: only an operator who confirms no installer is running may remove it.
      return refuse(
        "DSH_INSTALL_BUSY",
        `${path} is held by another installer; verify that no installer is running before removing a confirmed stale lock`,
      );
    }
    return refuse("DSH_INSTALL_FAILED", `creating ${path} failed: ${redact(error instanceof Error ? error.message : String(error))}`);
  }
  let created: Stats | undefined;
  try {
    created = fstatSync(fd);
    writeToken(fd, token);
    closeSync(fd);
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // A descriptor that is already gone needs no second close.
    }
    const detail = redact(error instanceof Error ? error.message : String(error));
    // Only the entry this call created may be removed; a foreign or unverifiable entry is reported.
    let residue: string[] = [];
    try {
      const current = lstatSync(path);
      if (created === undefined || current.dev !== created.dev || current.ino !== created.ino) {
        residue = [path];
      } else {
        try {
          remove(path);
        } catch {
          residue = [path];
        }
      }
    } catch (errorAfter) {
      if ((errorAfter as NodeJS.ErrnoException).code !== "ENOENT") residue = [path];
    }
    return {
      ...refuse("DSH_INSTALL_FAILED", `initializing ${path} failed: ${detail}`),
      ...(residue.length === 0 ? {} : { cleanup: residue }),
    };
  }
  return { ok: true, token };
}

/** Removes only the lease this call proves it owns; a foreign or unreadable lock is never removed. */
function releaseLock(
  homePath: string,
  token: string,
  remove: (path: string) => void,
  readLock: (path: string) => string = (path) => readFileSync(path, "utf8"),
): LeaseResidue | undefined {
  const path = join(homePath, INSTALL_LOCK);
  let current: string;
  try {
    current = readLock(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return { path, cause: redact(error instanceof Error ? error.message : String(error)) };
  }
  if (current !== token) return undefined;
  try {
    remove(path);
    return undefined;
  } catch (error) {
    return { path, cause: redact(error instanceof Error ? error.message : String(error)) };
  }
}

/**
 * Builds and verifies one candidate in `<home>/.staging-<pid>`; publication and residue preflight
 * belong to `ensureInstalled`. The home is re-verified after every await before any pathname access,
 * so a replaced home is never mutated or cleaned through the stale spelling.
 */
export async function stageRuntime(
  home: ManagedHome,
  options: InstallOptions,
): Promise<{ readonly ok: true; readonly staging: string } | InstallRefusal> {
  // No staging directory is created and no npm process starts for an already-cancelled caller.
  if (isAborted(options.signal)) return refuse("DSH_INSTALL_CANCELLED", "the npm install was cancelled before it started");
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
  // A candidate whose writer was not confirmed gone survives this call: mark it, so a later residue
  // scan refuses it instead of deleting a directory a live tree may still be writing. A failed write
  // is reported so the caller can hold the lease and block the next attempt.
  const quarantineStaging = (): { readonly paths: string[]; readonly cause?: string } => {
    if (!created || staging === undefined) return { paths: [] };
    try {
      // Exclusive create: an existing entry (file, link, directory, FIFO) is a failed marker write,
      // never a target this call may follow, truncate or block on.
      writeFileSync(join(staging, UNCONFIRMED_MARKER), "", { flag: "wx", mode: 0o600 });
      return { paths: [staging] };
    } catch (error) {
      return { paths: [staging], cause: error instanceof Error ? error.message : String(error) };
    }
  };
  const quarantineRefusal = (code: InstallCode, detail: string): InstallRefusal => {
    const quarantined = quarantineStaging();
    const cause =
      quarantined.cause === undefined
        ? undefined
        : `the quarantine marker could not be written: ${redact(quarantined.cause)}`;
    const refusal: InstallRefusal = {
      ...refuse(code, cause === undefined ? detail : `${detail}; ${cause}`),
      ...(quarantined.paths.length === 0 ? {} : { recovery: quarantined.paths }),
    };
    if (quarantined.cause !== undefined) quarantineWriteFailures.set(refusal, quarantined.cause);
    return refusal;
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

    const npmCli = npmCliPath(options.node);
    // The injected seam replaces npm entirely, so only the production child needs the file.
    if (options.run === undefined && !existsSync(npmCli)) return failed("DSH_INSTALL_NPM_MISSING", npmCli);
    writeFileSync(join(staging, "package.json"), RUNTIME_PACKAGE_JSON);

    const deadlineMs = options.installDeadlineMs ?? INSTALL_DEADLINE_MS;
    const run = options.run ?? installRun(options.node);
    let outcome: InstallOutcome;
    try {
      outcome = await run(
        npmInstallArgs(npmCli, staging, options.registry),
        npmInstallEnv(staging, join(home.identity.path, NPM_CACHE_DIR), process.env, options.node),
        deadlineMs,
        options.signal,
      );
    } catch (error) {
      const swapped = verify();
      if (swapped !== undefined) return swapped;
      const replaced = stagingRefusal();
      if (replaced !== undefined) return replaced;
      // The signal can land between the pre-check and `launchTree`; that refusal is a cancellation.
      if (isAborted(options.signal)) return failed("DSH_INSTALL_CANCELLED", "the npm install was cancelled");
      return failed("DSH_INSTALL_FAILED", redact(error instanceof Error ? error.message : String(error)));
    }
    const swappedAfterRun = verify();
    if (swappedAfterRun !== undefined) return swappedAfterRun;
    const replacedAfterRun = stagingRefusal();
    if (replacedAfterRun !== undefined) return replacedAfterRun;
    const afterReclaim = outcome.descendantsAfterReclaim ?? outcome.descendants;
    if (outcome.aborted === true) {
      if (afterReclaim !== "gone") {
        // The writer may still touch the candidate: quarantine and report it, never delete it.
        return quarantineRefusal(
          "DSH_INSTALL_CANCELLED",
          `the npm install was cancelled while its tree is still ${afterReclaim}`,
        );
      }
      return failed("DSH_INSTALL_CANCELLED", "the npm install was cancelled");
    }
    // A tree that is not confirmed gone could still mutate the candidate after verification.
    if (afterReclaim !== "gone") {
      return quarantineRefusal("DSH_INSTALL_FAILED", `the npm install tree is still ${afterReclaim}`);
    }
    if (outcome.timedOut) return failed("DSH_INSTALL_TIMEOUT", `npm install did not finish within ${deadlineMs} ms`);
    if (outcome.forced) return failed("DSH_INSTALL_FAILED", "npm closed before EOF; the candidate may still be in use");
    if (outcome.stdoutOversized) return failed("DSH_INSTALL_FAILED", "npm stdout exceeded the output bound");
    if (outcome.exit.code !== 0 || outcome.exit.signal !== null) {
      const tail = redact(outcome.stderr.trim()).slice(-STDERR_TAIL_CHARS);
      const reason = tail.length > 0 ? tail : outcome.exit.signal !== null ? `signal ${outcome.exit.signal}` : `exit ${String(outcome.exit.code)}`;
      return failed("DSH_INSTALL_FAILED", reason);
    }
    // A survivor at the leader exit is never accepted, even when the reclaim confirmed the tree gone.
    if (outcome.descendants !== "gone") return failed("DSH_INSTALL_FAILED", `the npm install tree outlived its leader (${outcome.descendants})`);

    const packageDir = join(staging, "node_modules", DSH_PACKAGE);
    const executable = join(packageDir, "lib", "bin.js");
    // Link safety outranks missing-file classification: a dangling entrypoint link is unsafe, not absent.
    const linkedEntry = entrypointLinkRefusal(staging, executable);
    if (linkedEntry !== undefined) return withCleanup(linkedEntry);
    // A package missing a required file never reaches the probe or the notice copy.
    for (const name of ["lib/bin.js", ...NOTICES]) {
      if (!existsSync(join(packageDir, name))) return failed("DSH_INSTALL_INCOMPLETE", `${name} is missing from the installed package`);
    }
    // The entrypoint must survive the publication rename: no link on any real path component.
    const ready = entrypointCheck(staging, executable);
    if (!ready.ok) return withCleanup(ready);
    const executableIdentity = ready.identity;

    // The probe executes the candidate's own code and shares the staging root as HOME, so the notice
    // copies are written only after it settles and the entrypoint is revalidated.
    const probe = options.probe ?? probeVersion;
    const probed = await probe(home, staging, executable, options.node, collectTree, options.installDeadlineMs, options.signal);
    const swappedAfterProbe = verify();
    if (swappedAfterProbe !== undefined) return swappedAfterProbe;
    const replacedAfterProbe = stagingRefusal();
    if (replacedAfterProbe !== undefined) return replacedAfterProbe;
    if (!probed.ok) {
      // A probe that could not confirm its tree gone keeps and quarantines the candidate.
      if (probed.recovery !== undefined) {
        const quarantined = quarantineStaging();
        const cancelledNow = isAborted(options.signal);
        const cause =
          quarantined.cause === undefined
            ? undefined
            : `the quarantine marker could not be written: ${redact(quarantined.cause)}`;
        const detail = cancelledNow
          ? `DSH_INSTALL_CANCELLED: the npm install was cancelled; ${probed.message}`
          : probed.message;
        const refusal: InstallRefusal = {
          ...probed,
          ...(cancelledNow ? { code: "DSH_INSTALL_CANCELLED" as const } : {}),
          message: cause === undefined ? detail : `${detail}; ${cause}`,
          ...(quarantined.paths.length === 0 ? {} : { recovery: quarantined.paths }),
        };
        if (quarantined.cause !== undefined) quarantineWriteFailures.set(refusal, quarantined.cause);
        return refusal;
      }
      if (isAborted(options.signal)) return failed("DSH_INSTALL_CANCELLED", "the npm install was cancelled");
      return withCleanup(probed);
    }
    // A cancellation observed at this handoff must not reach the notice copy or a success return.
    if (isAborted(options.signal)) return failed("DSH_INSTALL_CANCELLED", "the npm install was cancelled after the probe");
    const stillValid = entrypointCheck(staging, executable, executableIdentity);
    if (!stillValid.ok) return withCleanup(stillValid);

    // Re-contain the sources at copy time; npm, an install script or the probe may have replaced them.
    const unsafeSources = containmentRefusal(staging, NOTICES.map((name) => join(packageDir, name)));
    if (unsafeSources !== undefined) return withCleanup(unsafeSources);
    // A destination must be a fresh single-link regular file or absent; create each one exclusively.
    for (const name of NOTICES) {
      const source = join(packageDir, name);
      if (!existsSync(source)) return failed("DSH_INSTALL_INCOMPLETE", `${name} is missing from the installed package`);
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
        copyFileSync(source, destination, constants.COPYFILE_EXCL);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          return withCleanup(refuse("DSH_INSTALL_PATH_UNSAFE", `${destination} appeared during the copy`));
        }
        throw error;
      }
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
 * confirmed gone is a failure, a child that cannot start or dies of a signal is `DSH_INSTALL_FAILED`
 * with its cause, the deadline is `DSH_INSTALL_TIMEOUT` and outranks the forced or oversized output it
 * caused, and the untrusted mismatch detail is bounded and redacted. Only stdout that is not the pin is
 * a mismatch, so `ensureInstalled` replaces a runtime only for a genuine version disagreement and never
 * for a timeout or a signal.
 */
export async function probeVersion(
  home: ManagedHome,
  probeHome: string,
  executable: string,
  node: string,
  collect: (child: TreeChild, limits: CollectLimits) => Promise<Collected> = collectTree,
  deadlineMs: number = VERSION_PROBE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<{ readonly ok: true; readonly version: string } | InstallRefusal> {
  void home;
  // An already-cancelled caller starts no probe process.
  if (isAborted(signal)) return refuse("DSH_INSTALL_CANCELLED", "the probe was cancelled before it started");
  let child: TreeChild;
  try {
    child = launchTree(node, [executable, "--version"], {
      env: guardedEnv(probeHome),
      deadlineMs,
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    // The signal can land between the pre-check and the spawn; that refusal is a cancellation.
    if (isAborted(signal)) return refuse("DSH_INSTALL_CANCELLED", "the probe was cancelled before it started");
    throw error;
  }
  const collected = await collect(child, { stdoutBytes: OUTPUT_LIMIT_BYTES, stderrBytes: STDERR_LIMIT_BYTES, stderrMode: "tail" });
  // The operator's cancel outranks every probe verdict; an unconfirmed tree is recovery-critical.
  if (collected.aborted) {
    if (collected.descendants !== "gone") {
      return {
        ...refuse("DSH_INSTALL_CANCELLED", `the probe was cancelled while its tree is still ${collected.descendants}`),
        recovery: [probeHome],
      };
    }
    return refuse("DSH_INSTALL_CANCELLED", "the probe was cancelled");
  }
  // An unconfirmed post-reclaim tree outranks a setup failure and is never masked by it. The probed
  // path may still have a live writer, so it is recovery-critical, never disposable cleanup.
  if (collected.descendants !== "gone") {
    return {
      ...refuse("DSH_INSTALL_FAILED", `the probe tree is still ${collected.descendants}`),
      recovery: [probeHome],
    };
  }
  if (child.spawnError !== undefined) {
    return refuse("DSH_INSTALL_FAILED", `the probe could not start: ${redact(child.spawnError.message)}`);
  }
  // A deadline that already expired explains the forced or oversized output it caused.
  if (child.deadline.expired) return refuse("DSH_INSTALL_TIMEOUT", `the probe did not finish within ${deadlineMs} ms`);
  if (collected.forced) return refuse("DSH_INSTALL_FAILED", "the probe closed before EOF; the output may be incomplete");
  if (collected.stdoutOversized) return refuse("DSH_INSTALL_FAILED", "the probe stdout exceeded the output bound");
  // A non-timeout survivor is a process-tree failure, never a replaceable version mismatch.
  if (collected.descendantsBeforeReclaim !== "gone") {
    return refuse("DSH_INSTALL_FAILED", `the probe tree outlived its leader (${collected.descendantsBeforeReclaim})`);
  }
  if (collected.exit.code !== 0) {
    const detail = collected.exit.signal !== null ? `signal ${collected.exit.signal}` : `exit ${String(collected.exit.code)}`;
    return refuse("DSH_INSTALL_FAILED", `the probe ended with ${detail}`);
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
 * This module lands before its production caller; the P12 `hub serve` layer wires `ensureInstalled`.
 */
export async function ensureInstalled(
  home: ManagedHome,
  options: InstallOptions & InstallSeams,
): Promise<InstallResult> {
  // Cancellation is refused before the first mutation, residue scan or lease: nothing to undo.
  if (isAborted(options.signal)) return refuse("DSH_INSTALL_CANCELLED", "the install was cancelled before it started");
  const remove = options.remove ?? ((path: string) => rmSync(path, { recursive: true, force: true }));
  const rename = options.rename ?? renameSync;
  const listHome = options.listHome ?? ((path: string) => readdirSync(path));
  const probe = options.probe ?? probeVersion;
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
  // The published root itself must stay the same non-symlink directory across the probe; the entrypoint
  // check only walks paths beneath whatever that spelling resolves to afterwards.
  const checkRuntimeRoot = (
    expected?: { readonly dev: number; readonly ino: number },
  ): { readonly ok: true; readonly identity: { readonly dev: number; readonly ino: number } } | InstallRefusal => {
    const linked = symlinkRefusal(runtimeDir);
    if (linked !== undefined) return linked;
    const contained = containmentRefusal(homePath, [runtimeDir]);
    if (contained !== undefined) return contained;
    let stats: Stats;
    try {
      stats = lstatSync(runtimeDir);
    } catch (error) {
      return refuse("DSH_INSTALL_PATH_UNSAFE", `${runtimeDir} disappeared: ${redact(error instanceof Error ? error.message : String(error))}`);
    }
    if (!stats.isDirectory()) return refuse("DSH_INSTALL_PATH_UNSAFE", `${runtimeDir} is not a directory`);
    if (expected !== undefined && (stats.dev !== expected.dev || stats.ino !== expected.ino)) {
      return refuse("DSH_INSTALL_PATH_UNSAFE", `${runtimeDir} changed during the probe`);
    }
    return { ok: true, identity: { dev: stats.dev, ino: stats.ino } };
  };
  // The published entrypoint must still be the exact file this call probed; a link, a swapped entry or
  // a vanished file would leave P12 with an unusable executable once the old runtime is gone.
  try {
    // A replaced home is refused before any owned path is read or mutated.
    const changedBefore = verify();
    if (changedBefore !== undefined) return changedBefore;

    // The lease covers preflight, staging, publication and cleanup, and is released only by its owner.
    const lock = acquireLock(homePath, remove, options.writeToken);
    if (!lock.ok) return lock;
    const lockPath = join(homePath, INSTALL_LOCK);
    // Every leased exit funnels through here; only the residue that actually survives release is reported.
    const finish = (result: InstallResult): InstallResult => {
      const residue =
        verify() === undefined
          ? releaseLock(homePath, lock.token, remove, options.readLock)
          : { path: lockPath, cause: "the managed home no longer verifies" };
      return withLeaseResidue(result, residue);
    };
    try {
      const changedAfterLock = verify();
      if (changedAfterLock !== undefined) return finish(changedAfterLock);

      // A quarantined candidate may still have a live writer: refuse before the residue scan.
      const quarantined = listHome(homePath)
        .filter((name) => name.startsWith(STAGING_PREFIX))
        .map((name) => join(homePath, name))
        .filter((path) => existsSync(join(path, UNCONFIRMED_MARKER)));
      if (quarantined.length > 0) {
        return finish({
          ...refuse(
            "DSH_INSTALL_STAGING_POLLUTED",
            `an unconfirmed install tree is retained until an operator removes it: ${quarantined.join(", ")}`,
          ),
          recovery: quarantined,
        });
      }

      // Two levels: the runtime root belongs to the Hub inside the home, and the executable to runtime/.
      const cacheDir = join(homePath, NPM_CACHE_DIR);
      for (const owned of [runtimeDir, cacheDir]) {
        const linked = symlinkRefusal(owned);
        if (linked !== undefined) return finish(linked);
      }
      const rootsUnsafe = containmentRefusal(homePath, [runtimeDir, cacheDir]);
      if (rootsUnsafe !== undefined) return finish(rootsUnsafe);
      const executableUnsafe = containmentRefusal(runtimeDir, [executable]);
      if (executableUnsafe !== undefined) return finish(executableUnsafe);

      const residue = removeResidue(home, remove);
      if (residue.length > 0) {
        const detail = residue.map((failure) => `${failure.path} (${redact(failure.cause)})`).join(", ");
        return finish({
          ...refuse("DSH_INSTALL_FAILED", `initial residue removal failed: ${detail}`),
          cleanup: residue.map((failure) => failure.path),
        });
      }

      // A healthy published runtime is probed before any recovery directory is judged, so an old
      // cleanup leftover does not block every later install.
      if (existsSync(executable)) {
        const root = checkRuntimeRoot();
        if (!root.ok) return finish(root);
        const ready = entrypointCheck(runtimeDir, executable);
        if (!ready.ok) return finish(ready);
        const identity = ready.identity;
        const probed = await probe(home, runtimeDir, executable, options.node, collectTree, options.installDeadlineMs, options.signal);
        // After any completed probe, a replaced home must not continue into staging or report satisfied.
        const changedDuringProbe = verify();
        if (changedDuringProbe !== undefined) return finish(changedDuringProbe);
        // A cancellation observed at this handoff must not remove leftovers or report satisfied.
        if (isAborted(options.signal)) {
          // Keep the unconfirmed path as recovery while classifying the observed abort as cancellation.
          if (!probed.ok && probed.recovery !== undefined) {
            return finish({
              ...probed,
              code: "DSH_INSTALL_CANCELLED",
              message: `DSH_INSTALL_CANCELLED: the install was cancelled; ${probed.message}`,
            });
          }
          return finish(refuse("DSH_INSTALL_CANCELLED", "the install was cancelled after the runtime probe"));
        }
        if (probed.ok) {
          // A probe can move its own runtime and leave a link at the canonical name; the root must still
          // be the same directory before its leftovers are discarded.
          const rootAfter = checkRuntimeRoot(root.identity);
          if (!rootAfter.ok) return finish(rootAfter);
          // The probe child can remove or rewrite the published entry; only the same file may satisfy.
          const stillUsable = entrypointCheck(runtimeDir, executable, identity);
          if (!stillUsable.ok) return finish(stillUsable);
          // The active runtime matches the pin, so an old copy is disposable; report what stays.
          const leftovers = listHome(homePath)
            .filter((name) => name.startsWith(OLD_PREFIX))
            .map((name) => join(homePath, name));
          const leftoverResidue = leftovers.flatMap(cleanup);
          return finish({
            ok: true,
            status: "satisfied",
            runtime: { executable, node: options.node, version: probed.version },
            ...(leftoverResidue.length === 0 ? {} : { cleanup: leftoverResidue }),
          });
        }
        // Only a mismatch is replaced; every spawn/setup and process-tree failure propagates.
        if (probed.code !== "DSH_INSTALL_VERSION_MISMATCH") return finish(probed);
      }

      // An old runtime is the only surviving copy after a failed publication; it is never residue.
      const awaitingRecovery = listHome(homePath)
        .filter((name) => name.startsWith(OLD_PREFIX))
        .map((name) => join(homePath, name));
      if (awaitingRecovery.length > 0) {
        return finish({
          ...refuse("DSH_INSTALL_PUBLISH_FAILED", `a previous runtime is awaiting recovery: ${awaitingRecovery.join(", ")}`),
          recovery: awaitingRecovery,
        });
      }

      const staged = await stageRuntime(home, options);
      if (!staged.ok) {
        // A candidate whose marker write failed cannot be protected across calls, even if something
        // already sits at the marker path: hold the owner lease so the next attempt is BUSY instead
        // of deleting it or starting npm, and report the lease beside the recovery path.
        if (quarantineWriteFailures.has(staged)) {
          return { ...staged, cleanup: [...(staged.cleanup ?? []), lockPath] };
        }
        return finish(staged);
      }

      // A swapped home is refused before the publication renames; both unresolved paths are reported and
      // the stale spelling is never touched.
      const changedAfterStaging = verify();
      if (changedAfterStaging !== undefined) {
        return finish({ ...changedAfterStaging, cleanup: [...(changedAfterStaging.cleanup ?? []), staged.staging] });
      }

      // A cancellation observed at this handoff must not publish the candidate.
      if (isAborted(options.signal)) {
        const residue = cleanup(staged.staging);
        return finish({
          ...refuse("DSH_INSTALL_CANCELLED", "the install was cancelled before publication"),
          ...(residue.length === 0 ? {} : { cleanup: residue }),
        });
      }

      const oldDir = join(homePath, `${OLD_PREFIX}${process.pid}`);
      let previous = false;
      if (existsSync(runtimeDir)) {
        try {
          rename(runtimeDir, oldDir);
          previous = true;
        } catch (error) {
          const residue = cleanup(staged.staging);
          return finish({
            ...refuse(
              "DSH_INSTALL_PUBLISH_FAILED",
              `moving the previous runtime failed: ${redact(error instanceof Error ? error.message : String(error))}`,
            ),
            ...(residue.length === 0 ? {} : { cleanup: residue }),
          });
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
        return finish({
          ...refuse("DSH_INSTALL_PUBLISH_FAILED", `publishing the staged runtime failed: ${detail}`),
          ...(residue.length === 0 ? {} : { cleanup: residue }),
          ...(preserved.length === 0 ? {} : { recovery: preserved }),
        });
      }
      // The published runtime is usable even when removing this call's old copy fails.
      const cleanupAfterPublish = previous ? cleanup(oldDir) : [];

      const changedAfterPublish = verify();
      if (changedAfterPublish !== undefined) return finish(changedAfterPublish);

      return finish({
        ok: true,
        status: "installed",
        runtime: { executable, node: options.node, version: DSH_PIN.version },
        ...(cleanupAfterPublish.length === 0 ? {} : { cleanup: cleanupAfterPublish }),
      });
    } catch (error) {
      return finish(refuse("DSH_INSTALL_FAILED", redact(error instanceof Error ? error.message : String(error))));
    }
  } catch (error) {
    return refuse("DSH_INSTALL_FAILED", redact(error instanceof Error ? error.message : String(error)));
  }
}
