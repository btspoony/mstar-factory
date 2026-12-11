import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { lstat as lstatAsync, mkdir as mkdirAsync, readFile as readFileAsync, rmdir as rmdirAsync, unlink as unlinkAsync, writeFile as writeFileAsync } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { rowsOf } from "./compare.ts";
import { DSH_PIN, PROFILE_IDS, type ProfileId } from "./pin.ts";
import { collectTree, isAborted, launchTree, type TreeChild } from "./process.ts";
import { serializeTree, type NormalizedTree } from "./yaml.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

/** The dsh profile each guard profile boots. */
export const DSH_PROFILES: Readonly<Record<ProfileId, string>> = {
  headless: "headless",
  sdk: "sdk",
  console: "factory-console",
};

/** A foreman profile's normative `--patch` overlay; the console profile carries its own patch. */
export const PROFILE_PATCHES: Readonly<Record<ProfileId, string | null>> = {
  headless: join(HERE, "profiles", "foreman-headless.yml"),
  sdk: join(HERE, "profiles", "foreman-sdk.yml"),
  console: null,
};

export function dumpArgs(profile: ProfileId): string[] {
  const patch = PROFILE_PATCHES[profile];
  return patch === null
    ? ["--profile", DSH_PROFILES[profile], "--dump-config"]
    : ["--profile", DSH_PROFILES[profile], "--patch", patch, "--dump-config"];
}

/** A guard-owned destination that canonicalizes outside the isolated home. */
export class TargetInvalidError extends Error {
  /** Artifacts this run could not remove; rendered beside the primary refusal, never instead of it. */
  readonly cleanup?: readonly string[];
  /** Paths retained because a writer was not confirmed gone: recovery evidence, not disposables. */
  readonly recovery?: readonly string[];
  /** Non-disposable ownership or identity evidence: no enclosing root may be deleted recursively. */
  readonly retainHome?: boolean;

  constructor(
    message: string,
    diagnostics: {
      readonly cleanup?: readonly string[];
      readonly recovery?: readonly string[];
      readonly retainHome?: boolean;
    } = {},
  ) {
    super(message);
    this.name = "TargetInvalidError";
    if (diagnostics.cleanup !== undefined && diagnostics.cleanup.length > 0) this.cleanup = diagnostics.cleanup;
    if (diagnostics.recovery !== undefined && diagnostics.recovery.length > 0) this.recovery = diagnostics.recovery;
    if (diagnostics.retainHome === true) this.retainHome = true;
  }
}

/**
 * An ordinary descriptor-open failure on an approved directory. Extends `TargetInvalidError` so the
 * guard's outward `TARGET_INVALID` shape is unchanged, while `cause` survives for the managed caller.
 */
export class HomeOpenError extends TargetInvalidError {
  constructor(path: string, cause: unknown) {
    super(`TARGET_INVALID: HOME_UNWRITABLE: ${path}: ${causeOf(cause)}`);
    this.name = "HomeOpenError";
    this.cause = cause;
  }
}

/** The stable account home: the user database, never the process-local `HOME`. */
export function accountHome(): string {
  let home: string;
  try {
    home = userInfo().homedir;
  } catch (error) {
    throw new Error(`ACCOUNT_HOME_UNRESOLVED: ${causeOf(error)}`);
  }
  if (!isAbsolute(home)) throw new Error(`ACCOUNT_HOME_UNRESOLVED: the account home is not absolute: ${home}`);
  return home;
}

/**
 * Real path of the nearest existing ancestor plus the remaining segments. Only an absent entry may
 * be appended; an entry that exists but cannot resolve (a dangling link, EACCES, ELOOP) is refused
 * instead of being treated as absent.
 */
export function canonicalPath(path: string): string {
  let current = resolve(path);
  const missing: string[] = [];
  for (;;) {
    let exists = false;
    try {
      lstatSync(current);
      exists = true;
    } catch (error) {
      // ENOENT/ENOTDIR mean the remainder cannot exist; any other failure is an unresolvable entry.
      const code = errorCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") throw new Error(`CANONICALIZE_FAILED: ${current}: ${causeOf(error)}`);
    }
    if (exists) {
      try {
        return join(realpathSync(current), ...[...missing].reverse());
      } catch (error) {
        throw new Error(`UNRESOLVABLE: ${current}: ${causeOf(error)}`);
      }
    }
    const parent = dirname(current);
    if (parent === current) throw new Error(`UNRESOLVABLE: ${current}`);
    missing.push(basename(current));
    current = parent;
  }
}

export type EvidenceDirResolution =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly cause: string };

/**
 * Whether a path spelling contains a parent component. Windows `isAbsolute`/`resolve` accept both
 * separators, so the detector must too; POSIX treats a backslash as a filename character.
 */
export function hasParentSegment(path: string, platform: NodeJS.Platform = process.platform): boolean {
  const separators = platform === "win32" ? /[\\/]+/ : /\/+/;
  return path.split(separators).includes("..");
}

/**
 * Normalizes the evidence root once, before the lock: a `..` spelling is ambiguous, a final entry
 * that is a symlink or not a directory is refused, and an unresolvable existing ancestor is refused.
 * The returned canonical path is what every later operation must use.
 */
export function resolveEvidenceDir(evidenceDir: string): EvidenceDirResolution {
  if (evidenceDir.length === 0 || !isAbsolute(evidenceDir)) return { ok: false, cause: "the evidence directory must be absolute" };
  if (hasParentSegment(evidenceDir)) return { ok: false, cause: `ambiguous spelling: ${evidenceDir}` };
  const normalized = resolve(evidenceDir);
  let parent: string;
  try {
    parent = canonicalPath(dirname(normalized));
  } catch (error) {
    return { ok: false, cause: causeOf(error) };
  }
  const path = join(parent, basename(normalized));
  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { ok: true, path };
    return { ok: false, cause: causeOf(error) };
  }
  if (stats.isSymbolicLink()) return { ok: false, cause: `the evidence directory is a symbolic link: ${path}` };
  if (!stats.isDirectory()) return { ok: false, cause: path };
  return { ok: true, path };
}

export type DestinationCheck = { readonly ok: true } | { readonly ok: false; readonly path: string; readonly canonical: string };

/** Each destination must canonicalize to the home itself or a descendant of it; unresolvable is refused. */
export function containedDestinations(dshHome: string, ...paths: readonly string[]): DestinationCheck {
  let home: string;
  try {
    home = canonicalPath(dshHome);
  } catch (error) {
    return { ok: false, path: dshHome, canonical: `UNRESOLVED: ${causeOf(error)}` };
  }
  for (const path of paths) {
    let canonical: string;
    try {
      canonical = canonicalPath(path);
    } catch (error) {
      return { ok: false, path, canonical: `UNRESOLVED: ${causeOf(error)}` };
    }
    if (canonical !== home && !canonical.startsWith(home.endsWith(sep) ? home : `${home}${sep}`)) return { ok: false, path, canonical };
  }
  return { ok: true };
}

/** The filesystem identity of an approved home, read once: its canonical path and that directory. */
export interface HomeIdentity {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

/**
 * An approval bound to an open directory. The fd keeps the inode allocated, so a replacement cannot
 * inherit its device/inode while the handle is open; every write that follows is made by a child
 * whose cwd is this directory, never by a path this process resolves again.
 */
export interface HomeHandle {
  readonly identity: HomeIdentity;
  readonly fd: number;
  /** Idempotent: a second close is a no-op, so one `finally` can own the lifetime. */
  close(): void;
}

/** POSIX flags; a platform that omits one falls back to the fstat comparison for the same facts. */
const HOME_OPEN_FLAGS: number = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);

/** Captures a home's identity; an unresolvable or non-directory root is refused. */
export function homeIdentity(path: string): HomeIdentity {
  let canonical: string;
  try {
    canonical = canonicalPath(path);
  } catch (error) {
    throw new TargetInvalidError(`TARGET_INVALID: HOME_CHANGED: ${causeOf(error)}`);
  }
  let stats;
  try {
    stats = statSync(canonical);
  } catch (error) {
    throw new TargetInvalidError(`TARGET_INVALID: HOME_CHANGED: ${causeOf(error)}`);
  }
  if (!stats.isDirectory()) throw new TargetInvalidError(`TARGET_INVALID: HOME_CHANGED: ${canonical} is not a directory`);
  return { path: canonical, dev: stats.dev, ino: stats.ino };
}

/**
 * The approved path must still canonicalize to itself and name the approved directory. A rename, a
 * symlink alias or a re-created directory at that name is HOME_CHANGED, whatever the device/inode say.
 */
export function verifyHomePath(approved: HomeIdentity): void {
  let canonical: string;
  let stats;
  try {
    canonical = realpathSync(approved.path);
    stats = statSync(canonical);
  } catch {
    throw new TargetInvalidError(`TARGET_INVALID: HOME_CHANGED: ${approved.path}`);
  }
  if (canonical !== approved.path || !stats.isDirectory() || stats.dev !== approved.dev || stats.ino !== approved.ino) {
    throw new TargetInvalidError(`TARGET_INVALID: HOME_CHANGED: ${approved.path}`);
  }
}

/**
 * The caller's own post-copy revalidation. A detected identity change withdraws recursive disposal:
 * the refusal names the path and carries the veto, so no enclosing owner deletes the rejected name.
 */
export function verifyRetainedHomePath(approved: HomeIdentity): void {
  try {
    verifyHomePath(approved);
  } catch (error) {
    const detail = causeOf(error);
    throw new TargetInvalidError(detail, { cleanup: [detail], retainHome: true });
  }
}

/** The test seam for descriptor acquisition; production is `openSync` with the home flags. */
export interface HomeOpenSeams {
  readonly open?: (path: string, flags: number) => number;
  readonly close?: (fd: number) => void;
}

/** Opens the approved directory and pins it: a symlink, an alias or a different directory at the path is HOME_CHANGED. */
export function openHome(approved: HomeIdentity, seams: HomeOpenSeams = {}): HomeHandle {
  verifyHomePath(approved);
  let fd: number;
  try {
    fd = (seams.open ?? openSync)(approved.path, HOME_OPEN_FLAGS);
  } catch (error) {
    // The failure may itself be the replacement: a path that no longer verifies is an identity change,
    // while a still-bound directory keeps its ordinary open failure and cause.
    try {
      verifyHomePath(approved);
    } catch {
      throw new TargetInvalidError(`TARGET_INVALID: HOME_CHANGED: ${approved.path}`);
    }
    throw new HomeOpenError(approved.path, error);
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isDirectory() || stats.dev !== approved.dev || stats.ino !== approved.ino) {
      throw new TargetInvalidError(`TARGET_INVALID: HOME_CHANGED: ${approved.path}`);
    }
  } catch (error) {
    closeSync(fd);
    throw error instanceof TargetInvalidError ? error : new TargetInvalidError(`TARGET_INVALID: HOME_CHANGED: ${approved.path}`);
  }
  let open = true;
  return {
    identity: approved,
    fd,
    close: () => {
      if (!open) return;
      try {
        (seams.close ?? closeSync)(fd);
      } catch (error) {
        // A descriptor the OS already closed is terminal; other failures stay retryable.
        if (errorCode(error) !== "EBADF") throw error;
      }
      open = false;
    },
  };
}

/** The child that performs the copy; plain .mjs so no build step stands between it and the guard. */
const MATERIALIZER = join(HERE, "materialize-console.mjs");
/** A console copy has no reason to outlive the dump stage: the bound keeps cleanup from waiting on it. */
const MATERIALIZE_TIMEOUT_MS = 30_000;
/** The child's stderr carries one refusal line; the cap keeps a runaway child out of the report. */
const MATERIALIZE_STDERR_BYTES = 8_192;
/** The single materialization lock inside the approved home; the child creates it, this process reads it. */
const MATERIALIZE_LOCK = ".guard-materialize.lock";

/** Test seams: a shorter bound, extra child environment and a replaced collector, never used by the guard. */
export interface MaterializeSeams {
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  /** Replaces the shared collector, so a test can settle without a leader `exit` event. */
  readonly collect?: typeof collectTree;
  /** Replaces the owner-record close, so a test can prove a secondary close failure stays secondary. */
  readonly closeRecord?: (fd: number) => void;
}

/** The refusals the child reports; anything else is a materializer failure. */
const MATERIALIZE_REFUSAL = /^(HOME_CHANGED|HOME_BUSY|PROFILE_DESTINATION_OUTSIDE_HOME|PROFILE_DESTINATION_CONFLICT): /;
/** The child's secondary stderr line: its own cleanup could not finish, beside the primary cause. */
const MATERIALIZE_CLEANUP = "MATERIALIZE_CLEANUP: ";

/** A lock record is one short line (the owner token); anything longer is not this run's record. */
const MATERIALIZE_LOCK_BYTES = 256;
/** The witness the child writes inside its run temp directory; the name alone is not ownership. */
const MATERIALIZE_TEMP_OWNER = ".owner";

/**
 * One bounded no-follow read of an owner record, classified against this run's token before any
 * close outcome is folded in. `absent` is no entry at all; `owned` is a regular file within the byte
 * bound carrying exactly this run's token; `foreign` is everything else (a link, a FIFO, a
 * directory, an oversized entry, a read failure, another run's token, a close that left ownership
 * unproven), which is never a deletion authority and is reported instead. The token itself is never
 * carried out of this function.
 */
type OwnerRecord =
  | { readonly kind: "absent" }
  | { readonly kind: "owned" }
  | { readonly kind: "foreign"; readonly detail: string };

function readOwnerRecord(
  path: string,
  owner: string,
  maxBytes: number,
  close: (fd: number) => void = closeSync,
): OwnerRecord {
  let fd: number | undefined;
  let outcome: OwnerRecord;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) outcome = { kind: "foreign", detail: "not a regular file" };
    else {
      const buffer = Buffer.alloc(maxBytes + 1);
      const read = readSync(fd, buffer, 0, buffer.length, 0);
      // The record is compared with this run's token here, before the close outcome is known, so a
      // readable foreign token is foreign evidence even when its close later fails.
      if (read <= 0 || read > maxBytes) outcome = { kind: "foreign", detail: "not a bounded owner record" };
      else if (buffer.subarray(0, read).toString("utf8") !== owner) outcome = { kind: "foreign", detail: "not this run's acquisition" };
      else outcome = { kind: "owned" };
    }
  } catch (error) {
    const code = errorCode(error);
    // A final symlink (ELOOP) or any other refusal is somebody else's entry: retained, never deleted.
    outcome = code === "ENOENT" || code === "ENOTDIR" ? { kind: "absent" } : { kind: "foreign", detail: causeOf(error) };
  }
  // A close failure is secondary to the read, but it leaves ownership unproven: even a matching
  // record becomes foreign evidence instead of a deletion authority. The already selected read or
  // ownership reason is kept and the close is appended to it, never replaced by it.
  if (fd !== undefined) {
    try {
      close(fd);
    } catch (error) {
      const detail = `close failed: ${causeOf(error)}`;
      outcome = { kind: "foreign", detail: outcome.kind === "foreign" ? `${outcome.detail}; ${detail}` : detail };
    }
  }
  return outcome;
}

/** Every artifact this run's token can name inside the home. */
function ownedArtifacts(homePath: string, owner: string): { readonly lock: string; readonly staged: string; readonly temp: string } {
  const lock = join(homePath, MATERIALIZE_LOCK);
  return { lock, staged: `${lock}.${owner}`, temp: join(homePath, `.guard-materialize.tmp-${owner}`) };
}

/**
 * Removes the artifacts this run owns, and only those: the final lock and the staging name only with
 * this run's token in a bounded no-follow regular-file read, the temp directory only when it is a
 * real directory whose `.owner` witness carries the token. Anything else at a token-named path is a
 * collision or a replacement and is returned as retained evidence, never deleted by spelling.
 */
function removeOwnedArtifacts(homePath: string, owner: string, close?: (fd: number) => void): string[] {
  const { lock, staged, temp } = ownedArtifacts(homePath, owner);
  const retained: string[] = [];
  const remove = (path: string, recursive = false): void => {
    try {
      rmSync(path, { recursive, force: true });
    } catch (error) {
      retained.push(`${path}: ${causeOf(error)}`);
    }
  };

  // The shared lock name is not token-named: the reader only calls it owned when its record carries
  // this run's token. A foreign holder (or a replaced entry) is another run's business and is left
  // alone; the token itself is never echoed.
  const lockRecord = readOwnerRecord(lock, owner, MATERIALIZE_LOCK_BYTES, close);
  if (lockRecord.kind === "owned") remove(lock);
  else if (lockRecord.kind === "foreign") retained.push(`${lock}: ${lockRecord.detail}; retained`);

  const stagedRecord = readOwnerRecord(staged, owner, MATERIALIZE_LOCK_BYTES, close);
  if (stagedRecord.kind === "owned") remove(staged);
  else if (stagedRecord.kind === "foreign") retained.push(`${staged}: ${stagedRecord.detail}; retained`);

  let tempStats;
  try {
    tempStats = lstatSync(temp);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") retained.push(`${temp}: ${causeOf(error)}; retained`);
    tempStats = undefined;
  }
  if (tempStats !== undefined) {
    // A symlink, file or FIFO at the temp name was never this run's directory.
    if (!tempStats.isDirectory() || tempStats.isSymbolicLink()) retained.push(`${temp}: not this run's directory; retained`);
    else {
      const witness = readOwnerRecord(join(temp, MATERIALIZE_TEMP_OWNER), owner, MATERIALIZE_LOCK_BYTES, close);
      if (witness.kind === "owned") remove(temp, true);
      // A foreign witness (including a close that left the read unproven) is evidence under the
      // retained temp path: the reason is forwarded without ever echoing the recorded token.
      else if (witness.kind === "foreign")
        retained.push(`${join(temp, MATERIALIZE_TEMP_OWNER)}: ${witness.detail}; retained`);
      else retained.push(`${temp}: no acquisition witness for this run; retained`);
    }
  }
  return retained;
}

/**
 * Materializes the console profile through a child whose cwd is the approved directory. This
 * process writes nothing: the child re-opens `.`, refuses unless it is the approved inode, takes an
 * owner-token lock for the whole copy and syncs idempotently, so a replacement cannot receive a
 * write and two runs cannot overwrite each other.
 *
 * The child is supervised by the shared tree owner. Releasing the home is gated on quiescence: the
 * leader's own exit must have been observed and no descendant may survive the reclaim. A bounded
 * stdio settlement is not that proof, so it retains the home and this run's artifacts as recovery
 * evidence beside the primary failure instead of deleting them.
 */
export async function materializeConsoleProfile(
  home: HomeHandle,
  node: string,
  signal?: AbortSignal,
  seams: MaterializeSeams = {},
): Promise<void> {
  const owner = randomUUID();
  const timeoutMs = seams.timeoutMs ?? MATERIALIZE_TIMEOUT_MS;
  const args = [
    MATERIALIZER,
    join(HERE, "profiles"),
    DSH_PIN.version,
    String(home.identity.dev),
    String(home.identity.ino),
    home.identity.path,
  ];
  let child: TreeChild;
  try {
    child = launchTree(node, args, {
      cwd: home.identity.path,
      env: {
        DSH_HOME: home.identity.path,
        DSH_TELEMETRY_DISABLED: "1",
        ...seams.env,
        // The env token is the only channel, and it is not a seam: a test may add environment, never
        // replace the owner identity this process already chose.
        MSTAR_MATERIALIZE_OWNER: owner,
      },
      deadlineMs: timeoutMs,
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    // A launch signal that already fired creates no process, no lock and no temp directory.
    throw new TargetInvalidError(
      isAborted(signal)
        ? "TARGET_INVALID: CANCELLED: the console materialization was cancelled before it started"
        : `TARGET_INVALID: MATERIALIZE_FAILED: ${causeOf(error)}`,
    );
  }
  const collected = await (seams.collect ?? collectTree)(child, { stdoutBytes: 4_096, stderrBytes: MATERIALIZE_STDERR_BYTES });

  // The child writes its primary line first and its own cleanup failures after it, so the
  // classification never depends on whether a secondary cleanup succeeded.
  const stderrLines = collected.stderr
    .split("\n")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const line = stderrLines[0] ?? "";
  const childCleanup = stderrLines
    .filter((entry) => entry.startsWith(MATERIALIZE_CLEANUP))
    .map((entry) => entry.slice(MATERIALIZE_CLEANUP.length));
  let failure: string | undefined;
  if (collected.aborted) failure = "TARGET_INVALID: CANCELLED: the console materialization was cancelled";
  else if (child.spawnError !== undefined) failure = `TARGET_INVALID: MATERIALIZE_FAILED: ${causeOf(child.spawnError)}`;
  else if (child.deadline.expired) failure = `TARGET_INVALID: MATERIALIZE_FAILED: the console materialization did not finish within ${timeoutMs} ms`;
  else if (collected.stdoutOversized || collected.forced) failure = "TARGET_INVALID: MATERIALIZE_FAILED: output closed before EOF";
  else if (collected.exit.signal !== null) failure = `TARGET_INVALID: MATERIALIZE_FAILED: signal ${collected.exit.signal}`;
  else if (collected.exit.code !== 0) {
    failure = MATERIALIZE_REFUSAL.test(line)
      ? `TARGET_INVALID: ${line}`
      : `TARGET_INVALID: MATERIALIZE_FAILED: ${line.length === 0 ? `exit ${String(collected.exit.code)}` : line}`;
  }

  // Quiescence first: no artifact may be removed (and no caller may dispose of this home) while an
  // unconfirmed writer could still be copying into it. A child that never spawned has no writer at
  // all, so it is quiescent by construction.
  const quiescent = child.spawnError !== undefined || (collected.exitedObserved && collected.descendants === "gone");
  if (!quiescent) {
    const { lock, staged, temp } = ownedArtifacts(home.identity.path, owner);
    throw new TargetInvalidError(
      failure ?? "TARGET_INVALID: MATERIALIZE_FAILED: the console materialization was not confirmed reaped",
      {
        cleanup: childCleanup,
        recovery: [home.identity.path, lock, staged, temp],
        retainHome: true,
      },
    );
  }

  // The child is joined, so nothing can write here any more. The name must still resolve to the
  // directory the child wrote into: a rename or a replacement while it ran is refused, and its
  // artifacts stay inside the moved inode rather than being removed from the new one. Both that
  // revalidation and the cleanup are attached beside the primary failure, never substituted for it.
  const cleanup: string[] = [...childCleanup];
  let verified = true;
  try {
    verifyHomePath(home.identity);
  } catch (error) {
    verified = false;
    cleanup.push(causeOf(error));
  }
  // A moved name is not a deletion authority: nothing is removed by a path that no longer binds.
  const retained = verified ? removeOwnedArtifacts(home.identity.path, owner, seams.closeRecord) : [];
  cleanup.push(...retained);
  // Retained artifacts and a home whose name no longer binds are evidence, not disposables: the
  // caller must not delete the enclosing directory over them.
  const diagnostics = { cleanup, retainHome: !verified || retained.length > 0 };
  if (failure !== undefined) {
    throw new TargetInvalidError(cleanup.length === 0 ? failure : `${failure}; cleanup: ${cleanup.join("; ")}`, diagnostics);
  }
  if (cleanup.length > 0) throw new TargetInvalidError(`TARGET_INVALID: MATERIALIZE_FAILED: ${cleanup.join("; ")}`, diagnostics);
}

/** The frozen snapshot document for one profile, as JSON text. */
export function snapshotText(profile: ProfileId, normalized: string): string {
  return serializeTree({ $snapshot: { pin: DSH_PIN.version, profile }, config: JSON.parse(normalized) as NormalizedTree });
}

/** The four files one generation is made of; a generation is complete only when it has exactly these. */
export const GENERATION_FILES = ["headless.json", "sdk.json", "console.json", "sdk-closure.json"] as const;
export type GenerationFile = (typeof GENERATION_FILES)[number];
export type Generation = Record<GenerationFile, string>;

const SNAPSHOTS = "snapshots";
const STAGING = "snapshots.staging";
const BACKUP = "snapshots.backup";

export interface TransactionPaths {
  /** Directory holding `snapshots/`, `snapshots.staging/` and `snapshots.backup/`; defaults to this module's directory. */
  readonly base?: string;
}

export type SdkDisposition = "closed" | "required-enabled";

/** The console profile's frozen composition: exactly these rows. */
export const CONSOLE_ROWS = ["credentials", "authorization", "webserver", "deepseek-account", "factory-console-signin"] as const;

/** The account rows every foreman profile carries, enabled. */
export const CREDENTIAL_ROWS = ["credentials", "authorization", "deepseek-account"] as const;

export const AGENT_PRESET_REGISTRY = "agent-preset-registry";

const FOREMAN_REQUIRED_ROWS = [
  ...CREDENTIAL_ROWS,
  AGENT_PRESET_REGISTRY,
  "tool-bash",
  "tool-pwsh",
  "tool-fs",
  "tool-fs-search",
  "tool-subagent",
  "tool-subagent-control",
  "tool-subagent-fork",
  "tool-workflow",
];

/** The rows each frozen profile must carry; console is also closed to anything else. */
const REQUIRED_PROFILE_ROWS: Readonly<Record<ProfileId, readonly string[]>> = {
  headless: FOREMAN_REQUIRED_ROWS,
  sdk: FOREMAN_REQUIRED_ROWS,
  console: CONSOLE_ROWS,
};

/** One complete generation: the three normalized trees plus the SDK closure classification. */
export interface SnapshotGeneration {
  readonly snapshots: Readonly<Record<ProfileId, NormalizedTree>>;
  readonly closure: Readonly<Record<string, SdkDisposition>>;
}

export type GenerationErrorCode =
  | "SNAPSHOTS_INCOMPLETE"
  | "SNAPSHOTS_INVALID"
  | "SNAPSHOTS_LOCKED"
  | "SNAPSHOTS_LOCK_RELEASE_FAILED"
  | "SNAPSHOT_PIN_MISMATCH";

/** A generation the guard refuses; `found` carries the offending pin when one drifted. */
export class SnapshotGenerationError extends Error {
  readonly code: GenerationErrorCode;
  readonly found: string | null;

  constructor(code: GenerationErrorCode, message: string, found: string | null = null) {
    super(message);
    this.name = "SnapshotGenerationError";
    this.code = code;
    this.found = found;
  }
}

/** The read and lock seams a concurrency regression replaces; production reads `snapshots/` directly. */
export interface GenerationIo {
  readonly readFile: (path: string) => string | Promise<string>;
  readonly lock?: SnapshotsLockSeams;
}

export interface SnapshotsLockSeams {
  readonly lockRoot?: string;
  /** Creates the lock root or the lock directory; `EEXIST` is the held-lock signal. */
  readonly mkdir?: (path: string, options?: { recursive?: boolean; mode?: number }) => Promise<void> | void;
  readonly writeFile?: (path: string, text: string, options?: { mode?: number; flag?: string }) => Promise<void> | void;
  readonly readFile?: (path: string) => Promise<string> | string;
  readonly unlink?: (path: string) => Promise<void> | void;
  readonly rmdir?: (path: string) => Promise<void> | void;
  readonly lstat?: (path: string) => Promise<unknown> | unknown;
}

export type SnapshotsLockPurpose = "load" | "publish" | "recover";

export type SnapshotsLockRelease = { readonly released: boolean; readonly alreadyGone?: boolean; readonly reason?: string };

export type SnapshotsLockOutcome<T> =
  | { readonly ok: true; readonly value: T; readonly release: SnapshotsLockRelease }
  | { readonly ok: false; readonly reason: "SNAPSHOTS_LOCKED"; readonly path: string };

/** The process's one shared lock root, set once by the host before any lock is taken. */
let configuredLockRoot: string | undefined;

/**
 * Binds this process to the host-provided lock root. The application host passes the resolver's
 * `locks/` subpath; a standalone CLI resolves its own flag or environment at its boundary. A
 * relative path is refused, and no account-home or cwd fallback exists.
 */
export function configureLockRoot(root: string): void {
  if (!isAbsolute(root)) throw new Error(`SNAPSHOTS_LOCK_ROOT_UNRESOLVED: the lock root must be absolute: ${root}`);
  configuredLockRoot = root;
}

/** The shared lock root every transaction slot uses; unset is a named refusal, never a guess. */
export function lockRoot(): string {
  if (configuredLockRoot === undefined) {
    throw new Error("SNAPSHOTS_LOCK_ROOT_UNRESOLVED: the host configured no lock directory");
  }
  return configuredLockRoot;
}

const SNAPSHOTS_LOCK_OWNER = "owner.json";

/**
 * The lock of one transaction slot: the resolved parent directory plus the literal `snapshots`
 * segment. Callers pass canonical app-data paths; a symlinked component is refused by the host
 * boundary rather than collapsed, so two spellings cannot silently share or split one slot.
 */
export function snapshotsLockPath(snapshotsDir: string, root: string = lockRoot()): string {
  const canonicalParent = resolve(dirname(resolve(snapshotsDir)));
  const key = createHash("sha256").update(join(canonicalParent, SNAPSHOTS)).digest("hex");
  return join(root, `dsh-snapshots-${key}.lock.d`);
}

/**
 * Runs `body` under the shared snapshots lock. The lock is an exclusively created directory with an
 * owner record, so it needs no descriptor: an existing directory is the held-lock signal and is
 * never inspected, deleted or replaced in-process. It is released owner-only on every exit path.
 */
export async function withSnapshotsLock<T>(
  snapshotsDir: string,
  purpose: SnapshotsLockPurpose,
  body: () => T | Promise<T>,
  seams: SnapshotsLockSeams = {},
): Promise<SnapshotsLockOutcome<T>> {
  const root = seams.lockRoot ?? lockRoot();
  const path = snapshotsLockPath(snapshotsDir, root);
  const owner = randomBytes(16).toString("hex");
  const mk = seams.mkdir ?? ((dir: string, options?: { recursive?: boolean; mode?: number }) => mkdirAsync(dir, options));
  const write = seams.writeFile ?? ((file: string, text: string, options?: { mode?: number; flag?: string }) => writeFileAsync(file, text, options));
  await mk(root, { recursive: true, mode: 0o700 });
  try {
    await mk(path, { mode: 0o700 });
  } catch (error) {
    if (errorCode(error) === "EEXIST") return { ok: false, reason: "SNAPSHOTS_LOCKED", path };
    throw error;
  }
  try {
    await write(join(path, SNAPSHOTS_LOCK_OWNER), `${JSON.stringify({ purpose, pid: process.pid, owner })}\n`, {
      mode: 0o600,
      flag: "wx",
    });
  } catch {
    // The created lock stays: removing it would let a second writer win after the failed operation.
    return { ok: false, reason: "SNAPSHOTS_LOCKED", path };
  }
  let value: T;
  try {
    value = await body();
  } catch (error) {
    await releaseSnapshotsLock(path, owner, seams);
    throw error;
  }
  return { ok: true, value, release: await releaseSnapshotsLock(path, owner, seams) };
}

async function releaseSnapshotsLock(path: string, owner: string, seams: SnapshotsLockSeams): Promise<SnapshotsLockRelease> {
  const read = seams.readFile ?? ((file: string) => readFileAsync(file, "utf8"));
  const unlink = seams.unlink ?? ((file: string) => unlinkAsync(file));
  const rmdir = seams.rmdir ?? ((dir: string) => rmdirAsync(dir));
  const lstat = seams.lstat ?? ((file: string) => lstatAsync(file));
  const refuse = (detail: string): SnapshotsLockRelease => ({ released: false, reason: `SNAPSHOTS_LOCK_RELEASE_FAILED: ${detail}` });
  const ownerFile = join(path, SNAPSHOTS_LOCK_OWNER);
  let recorded: unknown;
  try {
    recorded = JSON.parse(await read(ownerFile));
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      // A missing owner record with the directory still present is a foreign or damaged lock: it is
      // never removed on a guess. A missing directory is the operation's own successful cleanup.
      try {
        await lstat(path);
        return refuse("NOT_OWNER");
      } catch (probe) {
        if (errorCode(probe) === "ENOENT") return { released: true, alreadyGone: true };
        return refuse(causeOf(probe));
      }
    }
    return refuse(causeOf(error));
  }
  if (!isPlainObject(recorded) || recorded["owner"] !== owner) return refuse("NOT_OWNER");
  try {
    await unlink(ownerFile);
    await rmdir(path);
    return { released: true };
  } catch (error) {
    return refuse(causeOf(error));
  }
}

/**
 * Reads the current generation from `snapshots/` only — never staging, never backup — and never writes.
 * The caller must hold the snapshots lock. A missing file, an unreadable one, an invalid composition or
 * a pin other than `DSH_PIN.version` fails closed.
 */
export async function readGenerationUnlocked({ base = HERE }: TransactionPaths = {}, io: Partial<GenerationIo> = {}): Promise<SnapshotGeneration> {
  const readFile = io.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const dir = join(base, SNAPSHOTS);
  const texts = new Map<GenerationFile, string>();
  const missing: GenerationFile[] = [];
  for (const name of GENERATION_FILES) {
    try {
      texts.set(name, await readFile(join(dir, name)));
    } catch (error) {
      if (errorCode(error) === "ENOENT") missing.push(name);
      else throw new SnapshotGenerationError("SNAPSHOTS_INVALID", `SNAPSHOTS_INVALID: cannot read ${name}: ${causeOf(error)}`);
    }
  }
  if (missing.length > 0) throw new SnapshotGenerationError("SNAPSHOTS_INCOMPLETE", `SNAPSHOTS_INCOMPLETE: ${missing.join(", ")}`);
  return parseGenerationTexts(texts);
}

/** The schema, pin, row and closure checks shared by the current generation and a candidate. */
function parseGenerationTexts(texts: ReadonlyMap<GenerationFile, string>): SnapshotGeneration {
  const snapshots = {} as Record<ProfileId, NormalizedTree>;
  for (const id of PROFILE_IDS) {
    const name = `${id}.json` as GenerationFile;
    const document = generationDocument(texts.get(name) as string, name);
    checkPin(document, name);
    snapshots[id] = configTree(document, name, id);
  }

  const closureName: GenerationFile = "sdk-closure.json";
  const closureDocument = generationDocument(texts.get(closureName) as string, closureName);
  checkPin(closureDocument, closureName);
  const closure = closureTable(closureDocument);
  checkClosureCovers(snapshots, closure);
  return { snapshots, closure };
}

/** Parses one candidate's four texts with the rules the current generation gets. */
export function parseGenerationFiles(files: Generation): SnapshotGeneration {
  return parseGenerationTexts(new Map<GenerationFile, string>(GENERATION_FILES.map((name) => [name, files[name]])));
}

/**
 * The guard's read: one lock across the four reads, so no publication or recovery can interleave — the
 * ABA and in-place-rewrite windows are removed by exclusion, not detection. A held lock and a failed
 * release fail closed.
 */
export async function loadGeneration(paths: TransactionPaths = {}, io: Partial<GenerationIo> = {}): Promise<SnapshotGeneration> {
  const snapshotsDir = join(paths.base ?? HERE, SNAPSHOTS);
  const locked = await withSnapshotsLock(snapshotsDir, "load", () => readGenerationUnlocked(paths, io), io.lock);
  if (!locked.ok) throw new SnapshotGenerationError("SNAPSHOTS_LOCKED", `SNAPSHOTS_LOCKED: ${locked.path}`);
  if (!locked.release.released) {
    throw new SnapshotGenerationError("SNAPSHOTS_LOCK_RELEASE_FAILED", locked.release.reason ?? "SNAPSHOTS_LOCK_RELEASE_FAILED");
  }
  return locked.value;
}

function generationDocument(text: string, name: GenerationFile): Record<string, unknown> {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (error) {
    throw new SnapshotGenerationError("SNAPSHOTS_INVALID", `SNAPSHOTS_INVALID: ${name}: ${causeOf(error)}`);
  }
  if (!isPlainObject(document)) throw new SnapshotGenerationError("SNAPSHOTS_INVALID", `SNAPSHOTS_INVALID: ${name} is not a JSON object`);
  return document;
}

function checkPin(document: Record<string, unknown>, name: GenerationFile): void {
  const pin = pinOf(document, name);
  if (pin !== DSH_PIN.version) {
    throw new SnapshotGenerationError(
      "SNAPSHOT_PIN_MISMATCH",
      `SNAPSHOT_PIN_MISMATCH: ${name} carries pin ${String(pin)}, expected ${DSH_PIN.version}`,
      typeof pin === "string" ? pin : null,
    );
  }
}

function pinOf(document: Record<string, unknown>, name: GenerationFile): unknown {
  if (name === "sdk-closure.json") return document["pin"];
  const header = document["$snapshot"];
  return isPlainObject(header) ? header["pin"] : undefined;
}

/** A snapshot document's row tree; the profile header, unique non-empty ids and required composition must hold. */
function configTree(document: Record<string, unknown>, name: GenerationFile, profile: ProfileId): NormalizedTree {
  const header = document["$snapshot"];
  const reported = isPlainObject(header) ? header["profile"] : undefined;
  if (reported !== profile) {
    throw new SnapshotGenerationError("SNAPSHOTS_INVALID", `SNAPSHOTS_INVALID: ${name} carries profile ${String(reported)}, expected ${profile}`);
  }
  const config = document["config"];
  if (!Array.isArray(config) || config.length === 0) {
    throw new SnapshotGenerationError("SNAPSHOTS_INVALID", `SNAPSHOTS_INVALID: ${name} carries no rows`);
  }
  const ids = new Set<string>();
  for (const row of config) {
    const id = isPlainObject(row) && typeof row["id"] === "string" ? row["id"] : "";
    if (id.length === 0) throw new SnapshotGenerationError("SNAPSHOTS_INVALID", `SNAPSHOTS_INVALID: ${name} carries a row without an id`);
    if (ids.has(id)) throw new SnapshotGenerationError("SNAPSHOTS_INVALID", `SNAPSHOTS_INVALID: ${name} repeats row ${id}`);
    ids.add(id);
  }
  const required = REQUIRED_PROFILE_ROWS[profile];
  const missing = required.filter((id) => !ids.has(id));
  if (missing.length > 0) {
    throw new SnapshotGenerationError("SNAPSHOTS_INVALID", `SNAPSHOTS_INVALID: ${name} does not carry ${missing.join(", ")}`);
  }
  const extra = [...ids].filter((id) => !required.includes(id));
  if (profile === "console" && extra.length > 0) {
    throw new SnapshotGenerationError("SNAPSHOTS_INVALID", `SNAPSHOTS_INVALID: ${name} carries ${extra.join(", ")} outside the console composition`);
  }
  return config as NormalizedTree;
}

function closureTable(document: Record<string, unknown>): Record<string, SdkDisposition> {
  const rows = document["rows"];
  if (!Array.isArray(rows) || rows.length === 0) throw new SnapshotGenerationError("SNAPSHOTS_INVALID", "SNAPSHOTS_INVALID: sdk-closure.json carries no rows");
  const table: Record<string, SdkDisposition> = {};
  for (const row of rows) {
    if (!isPlainObject(row) || typeof row["id"] !== "string" || (row["disposition"] !== "closed" && row["disposition"] !== "required-enabled")) {
      throw new SnapshotGenerationError("SNAPSHOTS_INVALID", "SNAPSHOTS_INVALID: sdk-closure.json carries an unclassified row");
    }
    if (Object.hasOwn(table, row["id"])) {
      throw new SnapshotGenerationError("SNAPSHOTS_INVALID", `SNAPSHOTS_INVALID: sdk-closure.json classifies ${row["id"]} twice`);
    }
    table[row["id"]] = row["disposition"];
  }
  return table;
}

/** The closure table must name exactly the SDK-only rows (`sdkRows − headlessRows`) of the same generation. */
function checkClosureCovers(snapshots: Readonly<Record<ProfileId, NormalizedTree>>, closure: Readonly<Record<string, SdkDisposition>>): void {
  const headless = new Set(rowsOf(snapshots.headless).map((row) => row.id));
  const sdkOnly = new Set(
    rowsOf(snapshots.sdk)
      .map((row) => row.id)
      .filter((id) => !headless.has(id)),
  );
  const missing = [...sdkOnly].filter((id) => !Object.hasOwn(closure, id));
  const extra = Object.keys(closure).filter((id) => !sdkOnly.has(id));
  if (missing.length > 0 || extra.length > 0) {
    throw new SnapshotGenerationError(
      "SNAPSHOTS_INVALID",
      `SNAPSHOTS_INVALID: sdk-closure.json does not classify the SDK-only rows (missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"})`,
    );
  }
}

/** The filesystem seam a forced-failure test replaces; production uses `node:fs`. */
export interface TransactionIo {
  readonly rename: (from: string, to: string) => void;
  readonly rm: (path: string) => void;
  readonly mkdir: (path: string) => void;
  readonly readdir: (path: string) => string[];
  readonly writeFile: (dir: string, name: string, content: string) => void;
  readonly readFile: (path: string) => string;
}

const defaultIo: TransactionIo = {
  rename: (from, to) => renameSync(from, to),
  rm: (path) => rmSync(path, { recursive: true, force: true }),
  mkdir: (path) => mkdirSync(path, { recursive: true }),
  readdir: (path) => (existsSync(path) ? readdirSync(path) : []),
  writeFile: (dir, name, content) => writeAtomic(dir, name, content),
  readFile: (path) => readFileSync(path, "utf8"),
};

export interface TransactionOptions extends TransactionPaths {
  readonly io?: Partial<TransactionIo>;
  readonly lock?: LockSeams;
  readonly snapshotsLock?: SnapshotsLockSeams;
  /** The guard's own baseline rules over a candidate; publication refuses without it. */
  readonly validateCandidate?: (generation: SnapshotGeneration) => readonly string[];
}

export type PublishResult =
  | { readonly ok: true; readonly warning?: string; readonly lockWarning?: string }
  | { readonly ok: false; readonly reason: string; readonly warning?: string; readonly lockWarning?: string };

/** What the `--publish` CLI prints: reason, then warnings, and the lock warning last. */
export function formatPublishResult(result: PublishResult): string[] {
  const lines: string[] = [];
  if (!result.ok) lines.push(result.reason);
  if (result.warning !== undefined) lines.push(`WARN: ${result.warning}`);
  if (result.lockWarning !== undefined) lines.push(`WARN: ${result.lockWarning}`);
  return lines;
}

/** The evidence marker that keeps a stale go report from being published by an aborted validation. */
export const PUBLISH_BLOCK = ".publish-block";

/** Writes one file through a temporary sibling, refusing a pre-existing temp entry (including a symlink). */
function writeFileAtomic(file: string, content: string): void {
  const temp = `${file}.tmp`;
  let created = false;
  try {
    // `wx` (O_CREAT|O_EXCL) rejects an existing path, so a planted leaf symlink cannot redirect the write.
    const fd = openSync(temp, "wx");
    created = true;
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
    // The rename consumed our temp; anything at that pathname now belongs to another writer.
    created = false;
  } finally {
    // Only a file this call created is removed; a pre-existing entry is left for the caller to refuse.
    if (created) rmSync(temp, { force: true });
  }
}

export function writeAtomic(dir: string, name: string, content: string): void {
  writeFileAtomic(join(dir, name), content);
}

export interface LockSeams {
  /** Exclusive creation: throws `EEXIST` when the lock already exists. */
  readonly open?: (path: string, content: string) => void;
  /** The metadata write inside the default creation; a test injects its failure here. */
  readonly write?: (fd: number, text: string) => void;
  readonly readLock?: (path: string) => string;
  readonly rm?: (path: string) => void;
  readonly rename?: (from: string, to: string) => void;
  readonly link?: (from: string, to: string) => void;
  readonly lockRoot?: string;
}

export type LockResult = { readonly ok: true; readonly owner: string } | { readonly ok: false; readonly reason: string };

export type ReleaseResult = { readonly released: boolean; readonly alreadyGone?: boolean; readonly reason?: string };

export type LockKind = "validate" | "publish";

/**
 * The lock of one evidence slot, under the same root as the snapshots lock. The key is the canonical
 * evidence slot, so a parent alias, a trailing slash and a directory that does not exist yet reach
 * one lock; the evidence directory itself may not be a symlink, and the temp directory and `HOME`
 * play no part.
 */
export function evidenceLockPath(evidenceDir: string, root: string = lockRoot()): string {
  const resolved = resolveEvidenceDir(evidenceDir);
  if (!resolved.ok) throw new Error(`EVIDENCE_LOCK_PATH_UNRESOLVED: ${resolved.cause}`);
  const key = createHash("sha256").update(resolved.path).digest("hex");
  return join(root, `dsh-phase0-${key}.lock`);
}

/** The lock path for one evidence directory; also what the operator inspects by hand. */
export function lockPath(evidenceDir: string, root: string = lockRoot()): string {
  return evidenceLockPath(evidenceDir, root);
}

const ownedLocks = new Map<string, string>();

function acquireFailure(kind: LockKind, error: unknown): string {
  const prefix = kind === "validate" ? "VALIDATION_REFUSED" : "PUBLISH_REFUSED";
  if (errorCode(error) === "EEXIST") return `${prefix}: ${kind === "validate" ? "LOCK_HELD" : "VALIDATION_LOCKED"}`;
  if (errorCode(error) === "LOCK_METADATA_FAILED") return `${prefix}: LOCK_METADATA_FAILED: ${causeOf(error)}`;
  return `${prefix}: LOCK_UNVERIFIED: ${causeOf(error)}`;
}

/**
 * The first operation of both modes: one atomic exclusive lock (`open(..., "wx")`) under the shared
 * root, created `0700` first. An existing lock always refuses; it is never inspected, deleted or
 * replaced here, so two processes cannot both win.
 */
export function acquireLock(evidenceDir: string | undefined, kind: LockKind, seams: LockSeams = {}): LockResult {
  const prefix = kind === "validate" ? "VALIDATION_REFUSED" : "PUBLISH_REFUSED";
  if (evidenceDir === undefined || evidenceDir.length === 0 || !isAbsolute(evidenceDir)) {
    return { ok: false, reason: "VALIDATION_REFUSED: INPUT_INVALID" };
  }
  let root: string;
  try {
    root = seams.lockRoot ?? lockRoot();
  } catch (error) {
    return { ok: false, reason: `${prefix}: LOCK_ROOT_UNRESOLVED: ${causeOf(error)}` };
  }
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
  } catch (error) {
    return { ok: false, reason: `${prefix}: LOCK_ROOT_UNRESOLVED: ${causeOf(error)}` };
  }
  let lock: string;
  try {
    lock = evidenceLockPath(evidenceDir, root);
  } catch (error) {
    return { ok: false, reason: `${prefix}: EVIDENCE_LOCK_PATH_UNRESOLVED: ${causeOf(error)}` };
  }
  const owner = randomBytes(16).toString("hex");
  const content = `${JSON.stringify({ kind, pid: process.pid, owner })}\n`;
  const write = seams.write ?? ((fd: number, text: string) => writeFileSync(fd, text));
  const open =
    seams.open ??
    ((path: string, text: string): void => {
      const fd = openSync(path, "wx");
      try {
        write(fd, text);
      } catch (error) {
        closeSync(fd);
        // Keep the created lock: removing it would make the previous go report publishable again.
        const retained = new Error(`${causeOf(error)} (lock kept at ${path}; remove it after verifying no phase0 process holds it)`);
        Object.assign(retained, { code: "LOCK_METADATA_FAILED" });
        throw retained;
      }
      closeSync(fd);
    });

  try {
    open(lock, content);
  } catch (error) {
    return { ok: false, reason: acquireFailure(kind, error) };
  }
  ownedLocks.set(owner, lock);
  return { ok: true, owner };
}

/**
 * Owner-only release by rename-to-releasing: the unlink can only remove a name this acquisition owns,
 * a foreign owner found after the rename is moved back, and a failure leaves the `.releasing` file
 * for the operator.
 */
export function releaseLock(owner: string, seams: LockSeams = {}): ReleaseResult {
  const path = ownedLocks.get(owner);
  if (path === undefined) return { released: false, reason: "NOT_OWNER" };
  const readLock = seams.readLock ?? ((file: string) => readFileSync(file, "utf8"));
  const rm = seams.rm ?? ((file: string) => rmSync(file, { force: true }));
  const rename = seams.rename ?? ((from: string, to: string) => renameSync(from, to));
  const link = seams.link ?? ((from: string, to: string) => linkSync(from, to));
  const ownerAt = (file: string): string | undefined => {
    try {
      const recorded = JSON.parse(readLock(file));
      return isPlainObject(recorded) && typeof recorded["owner"] === "string" ? recorded["owner"] : undefined;
    } catch {
      return undefined;
    }
  };

  if (!existsSync(path)) {
    ownedLocks.delete(owner);
    return { released: true, alreadyGone: true };
  }
  if (ownerAt(path) !== owner) return { released: false, reason: "NOT_OWNER" };

  // The owner token makes the tombstone unique: overlapping releases can never replace each other.
  const tombstone = `${path}.releasing.${owner}`;
  try {
    rename(path, tombstone);
  } catch (error) {
    if (!existsSync(path)) {
      ownedLocks.delete(owner);
      return { released: true, alreadyGone: true };
    }
    return { released: false, reason: `RELEASE_FAILED: ${causeOf(error)}` };
  }
  if (ownerAt(tombstone) !== owner) {
    // Restore with a no-overwrite link: a lock acquired meanwhile must keep the canonical path.
    try {
      link(tombstone, path);
      rm(tombstone);
    } catch {
      // EEXIST: a new holder owns the canonical path; any other failure leaves the tombstone for the operator.
    }
    return { released: false, reason: "NOT_OWNER" };
  }
  try {
    rm(tombstone);
  } catch (error) {
    return { released: false, reason: `RELEASE_FAILED: ${causeOf(error)}` };
  }
  ownedLocks.delete(owner);
  return { released: true };
}

/** The evidence names Phase 0 owns; every other entry in the directory is unrelated and preserved. */
export const EVIDENCE_OWNED: readonly string[] = [
  "phase0-report.json",
  "phase0-report.json.stale",
  "phase0-report.json.publishing",
  "phase0-report.json.published",
  "candidate",
  "candidate.publishing",
  "candidate.published",
  PUBLISH_BLOCK,
  "no-go.txt",
  "version.txt",
  "sdk-only-rows.json",
  "smoke-session.jsonl",
  "smoke-result.txt",
  "smoke-requests.jsonl",
  "layout-result.txt",
  "sdk-wire-shape.json",
  ...PROFILE_IDS.flatMap((id) => [`${id}.1.yml`, `${id}.2.yml`, `${id}.json`]),
];

const OWNED_DIRECTORIES: Record<string, true> = { candidate: true, "candidate.publishing": true, "candidate.published": true };
const CONTROL_FILE = /^control-.+\.json$/;

export type EvidenceCheck = { readonly ok: true } | { readonly ok: false; readonly cause: string };

function ownedName(name: string): boolean {
  return EVIDENCE_OWNED.includes(name) || CONTROL_FILE.test(name);
}

/**
 * Run right after the lock and before the marker: the path must be absent or a real directory, and
 * every owned name present must have its expected type. Nothing is renamed, removed or written.
 */
export function checkEvidenceDir(evidenceDir: string): EvidenceCheck {
  // Resolve first: the raw spelling can make a trailing separator follow a final symlink, and the
  // preflight must inspect the same canonical directory that cleanup later uses.
  const resolved = resolveEvidenceDir(evidenceDir);
  if (!resolved.ok) return { ok: false, cause: resolved.cause };
  const dir = resolved.path;

  let stats;
  try {
    stats = lstatSync(dir);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { ok: true };
    return { ok: false, cause: causeOf(error) };
  }
  if (!stats.isDirectory()) return { ok: false, cause: dir };

  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    return { ok: false, cause: causeOf(error) };
  }
  for (const name of names) {
    if (!ownedName(name)) continue;
    let entry;
    try {
      entry = lstatSync(join(dir, name));
    } catch {
      continue;
    }
    const expectedDirectory = OWNED_DIRECTORIES[name] === true;
    const wrong = expectedDirectory ? !entry.isDirectory() || entry.isSymbolicLink() : !entry.isFile();
    if (wrong) return { ok: false, cause: name };
  }
  return { ok: true };
}

export interface EvidenceIo {
  readonly rm?: (path: string) => void;
  readonly readdir?: (path: string) => string[];
}

/**
 * Removes only the named owned artifacts that are present; an unrelated entry beside them is never
 * touched. The current run's publish marker is excluded.
 */
export function clearEvidence(evidenceDir: string, io: EvidenceIo = {}): void {
  const rm = io.rm ?? ((path: string) => rmSync(path, { recursive: true, force: true }));
  const readdir = io.readdir ?? ((path: string) => readdirSync(path));
  let controls: string[] = [];
  try {
    controls = readdir(evidenceDir).filter((name) => CONTROL_FILE.test(name));
  } catch {
    controls = [];
  }
  const failures: string[] = [];
  for (const name of [...EVIDENCE_OWNED, ...controls]) {
    if (name === PUBLISH_BLOCK) continue;
    try {
      rm(join(evidenceDir, name));
    } catch (error) {
      failures.push(`${name}: ${causeOf(error)}`);
    }
  }
  if (failures.length > 0) throw new Error(`EVIDENCE_CLEANUP_FAILED: ${failures.join("; ")}`);
}

/** The first validation operation: no older go report may be published while this run is incomplete. */
export function writePublishBlock(evidenceDir: string): void {
  writeAtomic(evidenceDir, PUBLISH_BLOCK, `${process.pid}\n`);
}

/** Called only after the new canonical report is installed. */
export function clearPublishBlock(evidenceDir: string): void {
  rmSync(join(evidenceDir, PUBLISH_BLOCK), { force: true });
}

function isComplete(dir: string): boolean {
  const names = existsSync(dir) ? readdirSync(dir).sort() : [];
  return names.join() === [...GENERATION_FILES].sort().join();
}

function causeOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
}

export type RecoverResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * Startup recovery. Backup-only restores the old generation; an interrupted first publication promotes
 * a verified staging and discards an unverified one; staging is never consumed as current otherwise.
 * Runs under the shared lock; a held lock refuses without touching anything.
 */
export async function recoverSnapshots(paths: TransactionPaths = {}, seams: SnapshotsLockSeams = {}): Promise<RecoverResult> {
  const base = paths.base ?? HERE;
  const locked = await withSnapshotsLock(join(base, SNAPSHOTS), "recover", () => recoverSnapshotsLocked(paths), seams);
  if (!locked.ok) return { ok: false, reason: `SNAPSHOTS_LOCKED: ${locked.path}` };
  if (!locked.release.released) return { ok: false, reason: locked.release.reason ?? "SNAPSHOTS_LOCK_RELEASE_FAILED" };
  return { ok: true };
}

/** The recovery state machine; callers must already hold the snapshots lock. */
export function recoverSnapshotsLocked({ base = HERE }: TransactionPaths = {}): void {
  const current = join(base, SNAPSHOTS);
  const backup = join(base, BACKUP);
  const staging = join(base, STAGING);

  if (!existsSync(current)) {
    if (existsSync(backup)) renameSync(backup, current);
    else if (existsSync(staging)) {
      if (isComplete(staging)) renameSync(staging, current);
      else rmSync(staging, { recursive: true, force: true });
    }
  }
  if (existsSync(current) && existsSync(backup)) rmSync(backup, { recursive: true, force: true });
  if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
}

/**
 * Publishes one complete generation as a whole directory under the shared snapshots lock: stage all
 * four files, verify the staged generation, then rename it into place. A failed second rename is
 * repaired so the caller always sees either the old or the new complete current generation.
 */
export async function publishSnapshots(files: Generation, options: TransactionOptions = {}): Promise<PublishResult> {
  const base = options.base ?? HERE;
  const locked = await withSnapshotsLock(join(base, SNAPSHOTS), "publish", () => publishSnapshotsLocked(files, options), options.snapshotsLock);
  if (!locked.ok) return { ok: false, reason: `SNAPSHOTS_LOCKED: ${locked.path}` };
  const result = locked.value;
  if (locked.release.released) return result;
  const warning = locked.release.reason ?? "SNAPSHOTS_LOCK_RELEASE_FAILED";
  if (!result.ok) return { ok: false, reason: result.reason, warning };
  return result.warning === undefined ? { ok: true, warning } : { ok: true, warning: `${result.warning}; ${warning}` };
}

/** The publication transaction; callers must already hold the snapshots lock. */
function publishSnapshotsLocked(files: Generation, options: TransactionOptions): PublishResult {
  const base = options.base ?? HERE;
  const io = { ...defaultIo, ...options.io };
  const current = join(base, SNAPSHOTS);
  const staging = join(base, STAGING);
  const backup = join(base, BACKUP);

  recoverSnapshotsLocked({ base });
  io.rm(staging);
  io.mkdir(staging);
  for (const name of GENERATION_FILES) io.writeFile(staging, name, files[name]);

  if (!isComplete(staging)) {
    throw new Error(`INCOMPLETE_GENERATION: expected ${GENERATION_FILES.join(", ")}, found ${io.readdir(staging).join(", ") || "nothing"}`);
  }

  if (existsSync(current)) {
    try {
      io.rename(current, backup);
    } catch (error) {
      return { ok: false, reason: `RENAME_FAILED: ${causeOf(error)}` };
    }
  }

  try {
    io.rename(staging, current);
  } catch (error) {
    const cause = causeOf(error);
    if (existsSync(backup)) {
      try {
        io.rename(backup, current);
      } catch (restoreError) {
        // Restoration failed: promote the still-complete new generation instead.
        try {
          io.rename(staging, current);
        } catch (promoteError) {
          return {
            ok: false,
            reason: `CURRENT_ABSENT: ${cause}; restore failed: ${causeOf(restoreError)}; promote failed: ${causeOf(promoteError)}`,
          };
        }
        let warning = `RENAME_FAILED_THEN_PROMOTED: ${cause}; restore failed: ${causeOf(restoreError)}`;
        if (existsSync(backup)) {
          try {
            io.rm(backup);
          } catch (backupError) {
            warning = `${warning}; BACKUP_CLEANUP_FAILED: ${causeOf(backupError)}`;
          }
        }
        return { ok: true, warning };
      }
      // The old generation is restored; staging cleanup is a separate outcome.
      try {
        io.rm(staging);
        return { ok: false, reason: `RENAME_FAILED: ${cause}` };
      } catch (cleanupError) {
        return { ok: false, reason: `RENAME_FAILED: ${cause}`, warning: `STAGING_CLEANUP_FAILED: ${causeOf(cleanupError)}` };
      }
    }
    try {
      io.rename(staging, current);
      return { ok: true, warning: `RENAME_FAILED_THEN_PROMOTED: ${cause}` };
    } catch (promoteError) {
      return { ok: false, reason: `CURRENT_ABSENT: ${cause}; promote failed: ${causeOf(promoteError)}` };
    }
  }

  try {
    io.rm(backup);
  } catch (error) {
    return { ok: true, warning: `BACKUP_CLEANUP_FAILED: ${causeOf(error)}` };
  }
  return { ok: true };
}

/**
 * The `--publish` gate: a validated, unconsumed evidence pair may be published, and nothing else may.
 * Consumption happens before `snapshots/` is touched, and a failed publication restores the pair.
 */
export async function publishCandidate(evidenceDir: string, options: TransactionOptions = {}): Promise<PublishResult> {
  const resolved = resolveEvidenceDir(evidenceDir);
  if (!resolved.ok) return { ok: false, reason: `PUBLISH_REFUSED: EVIDENCE_DIR_INCOMPATIBLE: ${resolved.cause}` };
  const dir = resolved.path;
  const io = { ...defaultIo, ...options.io };
  const lock = acquireLock(dir, "publish", options.lock);
  if (!lock.ok) return { ok: false, reason: lock.reason };
  let result: PublishResult;
  try {
    result = await publishUnderLock(dir, options, io);
  } catch (error) {
    result = { ok: false, reason: `PUBLISH_FAILED: ${causeOf(error)}` };
  }
  // A failed release must not discard the transaction outcome or its diagnostics.
  const release = releaseLock(lock.owner, options.lock);
  if (release.released) return result;
  const lockWarning = `LOCK_RELEASE_FAILED: ${release.reason ?? "unknown"}`;
  const diagnostics = result.warning === undefined ? { lockWarning } : { warning: result.warning, lockWarning };
  return result.ok ? { ok: true, ...diagnostics } : { ok: false, reason: result.reason, ...diagnostics };
}

async function publishUnderLock(evidenceDir: string, options: TransactionOptions, io: TransactionIo): Promise<PublishResult> {
  if (existsSync(join(evidenceDir, PUBLISH_BLOCK))) return { ok: false, reason: "PUBLISH_REFUSED: VALIDATION_IN_PROGRESS" };

  const reportFile = join(evidenceDir, "phase0-report.json");
  const publishingReport = `${reportFile}.publishing`;
  const publishedReport = `${reportFile}.published`;
  const candidateDir = join(evidenceDir, "candidate");
  const publishingCandidate = join(evidenceDir, "candidate.publishing");
  const publishedCandidate = join(evidenceDir, "candidate.published");

  if (!existsSync(reportFile)) {
    return {
      ok: false,
      reason: existsSync(publishedReport) || existsSync(publishingReport) ? "PUBLISH_REFUSED: REPORT_CONSUMED" : "PUBLISH_REFUSED: REPORT_MISSING",
    };
  }
  if (!existsSync(candidateDir)) {
    return {
      ok: false,
      reason: existsSync(publishedCandidate) || existsSync(publishingCandidate) ? "PUBLISH_REFUSED: CANDIDATE_CONSUMED" : "PUBLISH_REFUSED: CANDIDATE_MISSING",
    };
  }

  let report: unknown;
  try {
    report = JSON.parse(readFileSync(reportFile, "utf8"));
  } catch (error) {
    return { ok: false, reason: `PUBLISH_REFUSED: unreadable validation report: ${causeOf(error)}` };
  }
  if (!isPlainObject(report) || report["go"] !== true) return { ok: false, reason: "PUBLISH_REFUSED: the validation report is not go: true" };
  const candidate = report["candidate"];
  if (!isPlainObject(candidate) || candidate["complete"] !== true) {
    return { ok: false, reason: "PUBLISH_REFUSED: the validation report does not mark a complete candidate" };
  }

  const names = existsSync(candidateDir) ? readdirSync(candidateDir).sort() : [];
  if (names.join() !== [...GENERATION_FILES].sort().join()) {
    return { ok: false, reason: `PUBLISH_REFUSED: candidate holds ${names.join(", ") || "nothing"}` };
  }

  const files = {} as Generation;
  try {
    // Read once: the validated bytes are the published bytes.
    for (const name of GENERATION_FILES) files[name] = io.readFile(join(candidateDir, name));
  } catch (error) {
    return { ok: false, reason: `PUBLISH_REFUSED: CANDIDATE_INVALID: ${causeOf(error)}` };
  }
  if (options.validateCandidate === undefined) return { ok: false, reason: "PUBLISH_REFUSED: CANDIDATE_VALIDATOR_MISSING" };
  let generation: SnapshotGeneration;
  try {
    generation = parseGenerationFiles(files);
  } catch (error) {
    return { ok: false, reason: `PUBLISH_REFUSED: CANDIDATE_INVALID: ${causeOf(error)}` };
  }
  const lines = options.validateCandidate(generation);
  if (lines.length > 0) return { ok: false, reason: `PUBLISH_REFUSED: CANDIDATE_BASELINE_INVALID: ${lines.join("; ")}` };

  // Consume first: the canonical pair stops being publishable before `snapshots/` is touched.
  const moved: ("report" | "candidate")[] = [];
  try {
    io.rename(reportFile, publishingReport);
    moved.push("report");
    io.rename(candidateDir, publishingCandidate);
    moved.push("candidate");
  } catch (error) {
    if (moved.includes("report")) {
      try {
        io.rename(publishingReport, reportFile);
      } catch {
        // the pair stays under the .publishing names for inspection
      }
    }
    return { ok: false, reason: `CONSUME_FAILED: ${causeOf(error)}` };
  }

  let published: PublishResult;
  try {
    published = await publishSnapshots(files, options);
  } catch (error) {
    published = { ok: false, reason: `PUBLISH_FAILED: ${causeOf(error)}` };
  }
  if (!published.ok) {
    try {
      io.rename(publishingReport, reportFile);
      io.rename(publishingCandidate, candidateDir);
    } catch (restoreError) {
      return { ok: false, reason: `PUBLISH_FAILED_RESTORE_FAILED: ${published.reason}; restore failed: ${causeOf(restoreError)}` };
    }
    return published;
  }

  try {
    io.rename(publishingReport, publishedReport);
    io.rename(publishingCandidate, publishedCandidate);
  } catch (error) {
    const renamed = `CONSUME_RENAME_FAILED: ${causeOf(error)}`;
    return { ok: true, warning: published.warning === undefined ? renamed : `${published.warning}; ${renamed}` };
  }
  return published;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export type RootRemoval = { readonly ok: true; readonly attempts: number } | { readonly ok: false; readonly attempts: number; readonly cause: string };

/**
 * Removes the isolated root with JavaScript filesystem calls only: nothing here can start a process
 * after the hygiene scan. `rm` is the seam a test replaces.
 */
export function removeRoot(root: string, options: { readonly rm?: (path: string) => void; readonly attempts?: number } = {}): RootRemoval {
  const rm = options.rm ?? ((path: string) => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const attempts = options.attempts ?? 3;
  let cause = "";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      rm(root);
      return { ok: true, attempts: attempt };
    } catch (error) {
      cause = causeOf(error);
    }
  }
  return { ok: false, attempts, cause };
}

/** What the owner of an enclosing root did with it after a run. */
export interface RootRelease {
  readonly ok: boolean;
  readonly cause?: string;
  /** The root was kept because the run reported non-disposable evidence. */
  readonly retained: boolean;
  readonly cleanup: readonly string[];
  readonly recovery: readonly string[];
}

/**
 * Releases an enclosing root after a run. Evidence an inner layer retained withdraws this owner's
 * recursive deletion authority: the root is kept and the diagnostics return beside the primary
 * cause. An ordinary failure still disposes of the root.
 */
export function releaseRoot(
  root: string,
  failure: unknown,
  options: { readonly rm?: (path: string) => void; readonly attempts?: number } = {},
): RootRelease {
  const cleanup = failure instanceof TargetInvalidError ? [...(failure.cleanup ?? [])] : [];
  const recovery = failure instanceof TargetInvalidError ? [...(failure.recovery ?? [])] : [];
  if (failure instanceof TargetInvalidError && (failure.retainHome === true || recovery.length > 0)) {
    return { ok: true, retained: true, cleanup, recovery };
  }
  const removal = removeRoot(root, options);
  return removal.ok
    ? { ok: true, retained: false, cleanup, recovery }
    : { ok: false, cause: removal.cause, retained: false, cleanup, recovery };
}

/** What a caller owning both a held descriptor and an enclosing root did with them. */
export interface RootHandoff {
  readonly release?: RootRelease;
  /** A failed holder close: secondary evidence, never a replacement for the primary cause. */
  readonly close?: string;
}

/**
 * Closes the held home first and releases the root unconditionally. A close failure is recorded as
 * secondary evidence, so it can neither skip the release nor replace the primary failure or its
 * retention veto.
 */
export function closeAndRelease(
  home: { readonly identity: HomeIdentity; close(): void } | undefined,
  root: string | undefined,
  failure: unknown,
  options: { readonly rm?: (path: string) => void; readonly attempts?: number } = {},
): RootHandoff {
  let close: string | undefined;
  if (home !== undefined) {
    try {
      home.close();
    } catch (error) {
      close = `${home.identity.path} (held descriptor): ${causeOf(error)}`;
    }
  }
  const release = root === undefined ? undefined : releaseRoot(root, failure, options);
  return {
    ...(release === undefined ? {} : { release }),
    ...(close === undefined ? {} : { close }),
  };
}
