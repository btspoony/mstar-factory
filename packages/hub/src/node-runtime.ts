import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type Stats,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { collectTree, isAborted, launchTree, OUTPUT_LIMIT_BYTES, type TreeChild } from "./dsh/process.ts";
import { redact } from "./dsh/redact.ts";

/** The one shared release manifest; `bin/hub` reads the same file, so launcher and installer agree. */
const NODE_RUNTIME_RELEASE = new URL("./node-runtime-release.txt", import.meta.url);

/** The targets a committed manifest may name. A different host is unsupported, never a fallback. */
const NODE_RUNTIME_TARGET_NAMES = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"] as const;

export type NodeRuntimeTarget = (typeof NODE_RUNTIME_TARGET_NAMES)[number];

export const NODE_RUNTIME_TARGETS: readonly NodeRuntimeTarget[] = NODE_RUNTIME_TARGET_NAMES;

export interface NodeRuntimeManifest {
  readonly version: string;
  readonly archives: Readonly<Record<NodeRuntimeTarget, string>>;
  /** The official `bin/node` digest inside each target's archive. */
  readonly executables: Readonly<Record<NodeRuntimeTarget, string>>;
}

/**
 * Parses the one exact Node release: a `version <x.y.z>` line, one `<target> <archive sha256>` line
 * and one `<target>.node <executable sha256>` line per committed target. An unknown or repeated
 * name, a digest that is not 64 lowercase hex characters and a missing line are defects that stop
 * the module, so a half-read pin can never stand in for the committed release. Exported because the
 * launcher and the installer must read this one file.
 */
export function parseReleaseManifest(text: string, source = "node-runtime-release.txt"): NodeRuntimeManifest {
  let version: string | undefined;
  const archives = new Map<NodeRuntimeTarget, string>();
  const executables = new Map<NodeRuntimeTarget, string>();
  const executableSuffix = ".node";
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const [name, value, ...extra] = line.split(/\s+/);
    const where = `${source}:${index + 1}`;
    if (name === undefined || value === undefined || extra.length > 0) {
      throw new Error(`${where}: expected "<name> <value>"`);
    }
    if (name === "version") {
      if (version !== undefined) throw new Error(`${where}: a second version line`);
      if (!/^\d+\.\d+\.\d+$/.test(value)) throw new Error(`${where}: ${JSON.stringify(value)} is not an x.y.z version`);
      version = value;
      continue;
    }
    const executable = name.endsWith(executableSuffix);
    const targetName = executable ? name.slice(0, -executableSuffix.length) : name;
    if (!(NODE_RUNTIME_TARGET_NAMES as readonly string[]).includes(targetName)) {
      throw new Error(`${where}: ${JSON.stringify(targetName)} is not a committed target`);
    }
    const target = targetName as NodeRuntimeTarget;
    const digests = executable ? executables : archives;
    if (digests.has(target)) throw new Error(`${where}: a second line for ${name}`);
    if (!/^[0-9a-f]{64}$/.test(value)) throw new Error(`${where}: ${target} digest is not 64 lowercase hex characters`);
    digests.set(target, value);
  }
  if (version === undefined) throw new Error(`${source}: no version line`);
  for (const target of NODE_RUNTIME_TARGET_NAMES) {
    if (!archives.has(target)) throw new Error(`${source}: no line for ${target}`);
    if (!executables.has(target)) throw new Error(`${source}: no line for ${target}${executableSuffix}`);
  }
  return {
    version,
    archives: Object.fromEntries(archives) as Record<NodeRuntimeTarget, string>,
    executables: Object.fromEntries(executables) as Record<NodeRuntimeTarget, string>,
  };
}

/** The one exact Node release the Hub installs and runs, parsed from the shared manifest. */
export const NODE_RUNTIME_PIN: NodeRuntimeManifest = parseReleaseManifest(
  readFileSync(fileURLToPath(NODE_RUNTIME_RELEASE), "utf8"),
);

const NODE_DIST_BASE = `https://nodejs.org/dist/v${NODE_RUNTIME_PIN.version}`;

/** The install unit inside `<state dir>/runtime`, beside the dsh runtime. */
export const NODE_RUNTIME_DIR = "runtime";
/** The public path: an owned link into one complete `releases/<version>-<digest>` directory. */
export const NODE_INSTALL_DIR = "node";
export const NODE_RELEASES_DIR = "releases";
/** Stored by the installer and re-read on every install; a marker alone never reports satisfied. */
export const NODE_MARKER = ".mstar-node-runtime.json";
export const NODE_STAGING_PREFIX = ".node-staging-";
export const NODE_SWITCH_PREFIX = ".node-current-";
/** Legacy recovery directories: preserved and reported, never removed by filename. */
export const NODE_OLD_PREFIX = "node.old-";
export const NODE_EXECUTABLE = "bin/node";
/** The bundled npm dsh onboarding runs from the release; a release without it cannot onboard. */
const NPM_CLI = "lib/node_modules/npm/bin/npm-cli.js";

export function nodeRuntimeRoot(stateDir: string): string {
  return join(stateDir, NODE_RUNTIME_DIR, NODE_INSTALL_DIR);
}

export function nodeRuntimeExecutable(stateDir: string): string {
  return join(nodeRuntimeRoot(stateDir), NODE_EXECUTABLE);
}

export function nodeArchiveName(target: NodeRuntimeTarget): string {
  return `node-v${NODE_RUNTIME_PIN.version}-${target}.tar.gz`;
}

export function nodeArchiveUrl(target: NodeRuntimeTarget): string {
  return `${NODE_DIST_BASE}/${nodeArchiveName(target)}`;
}

/**
 * The release name a publication claims on its own: the exact version and the archive digest it was
 * built from. A name outside this shape is never selected, probed or removed.
 */
function publishedName(name: string): { readonly version: string; readonly archiveSha256: string } | undefined {
  const match = /^(\d+\.\d+\.\d+)-([0-9a-f]{64})(?:-g\d+)?$/.exec(name);
  if (match === null) return undefined;
  const [, version, archiveSha256] = match;
  return version === undefined || archiveSha256 === undefined ? undefined : { version, archiveSha256 };
}

/** The canonical release name of one exact build. */
function releaseName(archiveSha256: string): string {
  return `${NODE_RUNTIME_PIN.version}-${archiveSha256}`;
}

/**
 * The release the public link selects, and the only one an install may reuse. A target outside
 * `releases/<name>`, or a name outside the exact pin, selects nothing: the caller rebuilds.
 */
function selectedReleaseName(current: CurrentEntry, archiveSha256: string): string | undefined {
  if (current.kind !== "link") return undefined;
  const name = releaseNameOf(current.target);
  const published = name === undefined ? undefined : publishedName(name);
  return published?.version === NODE_RUNTIME_PIN.version && published.archiveSha256 === archiveSha256
    ? name
    : undefined;
}

/**
 * The name this publication takes: the canonical one when it is free, otherwise the next free
 * generation. An occupied name is never cleared, because only its content proves ownership, and a
 * distinct verified tree is what keeps a consumer of the occupied one working.
 */
function publicationName(releasesParent: string, archiveSha256: string): string | undefined {
  if (statsOf(join(releasesParent, releaseName(archiveSha256))) === undefined) return releaseName(archiveSha256);
  for (let generation = 1; generation <= 99; generation += 1) {
    const candidate = `${releaseName(archiveSha256)}-g${generation}`;
    if (statsOf(join(releasesParent, candidate)) === undefined) return candidate;
  }
  return undefined;
}

/** The exact build for one OS/arch pair, or `undefined` when no official archive is committed. */
export function resolveNodeTarget(platform: string, arch: string): NodeRuntimeTarget | undefined {
  const candidate = `${platform}-${arch}`;
  return (NODE_RUNTIME_TARGETS as readonly string[]).includes(candidate)
    ? (candidate as NodeRuntimeTarget)
    : undefined;
}

export type NodeRuntimeCode =
  | "NODE_RUNTIME_CANCELLED"
  | "NODE_RUNTIME_PLATFORM_UNSUPPORTED"
  | "NODE_RUNTIME_BUSY"
  | "NODE_RUNTIME_DOWNLOAD_FAILED"
  | "NODE_RUNTIME_CHECKSUM_MISMATCH"
  | "NODE_RUNTIME_EXECUTABLE_MISMATCH"
  | "NODE_RUNTIME_ARCHIVE_UNSAFE"
  | "NODE_RUNTIME_INCOMPLETE"
  | "NODE_RUNTIME_VERSION_MISMATCH"
  | "NODE_RUNTIME_PROBE_FAILED"
  | "NODE_RUNTIME_PATH_UNSAFE"
  | "NODE_RUNTIME_PUBLISH_FAILED"
  | "NODE_RUNTIME_FAILED";

/** The typed owned identity downstream launch boundaries consume; the executable is absolute. */
export interface NodeRuntimeIdentity {
  readonly version: string;
  readonly target: NodeRuntimeTarget;
  readonly platform: string;
  readonly arch: string;
  readonly root: string;
  readonly executable: string;
  readonly archiveSha256: string;
}

export interface NodeRuntimeRefusal {
  readonly ok: false;
  readonly code: NodeRuntimeCode;
  readonly message: string;
  /** Staged paths that survived a failed cleanup; the primary refusal is preserved. */
  readonly cleanup?: readonly string[];
  /** Recovery-critical paths that are never removed automatically. */
  readonly recovery?: readonly string[];
}

export type NodeRuntimeResult =
  | {
      readonly ok: true;
      readonly status: "installed" | "satisfied";
      readonly runtime: NodeRuntimeIdentity;
      readonly cleanup?: readonly string[];
      /** Unconfirmed paths kept on purpose: legacy recovery trees and foreign release entries. */
      readonly recovery?: readonly string[];
    }
  | NodeRuntimeRefusal;

/** The archive source seam; production streams the official URL, tests stream a local archive. */
export type ArchiveFetch = (url: string, signal: AbortSignal | undefined) => Promise<AsyncIterable<Uint8Array>>;

/**
 * The extraction seam: the caller's gunzip stream over the downloaded archive's own descriptor. The
 * application never supplies it — the download and extraction live in `runtime/node-archive.ts`, a
 * module the application does not import (N1) — so a caller without it refuses below.
 */
export type ArchiveOpen = (archivePath: string, fd: number, size: number) => AsyncIterable<Uint8Array>;

export interface NodeRuntimeOptions {
  /** The host-supplied state directory; the runtime root is always `<stateDir>/runtime/node`. */
  readonly stateDir: string;
  readonly signal?: AbortSignal;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly fetchArchive?: ArchiveFetch;
  readonly openArchive?: ArchiveOpen;
  /**
   * Tests only: the digest of a local fixture archive. Production always compares against the
   * committed manifest, which remains the single source of truth for the release.
   */
  readonly expectedSha256?: string;
  /**
   * Internal fixture/bootstrap override: the committed `bin/node` digest is the production default,
   * and only a caller that supplies a synthetic build names another one.
   */
  readonly expectedExecutableSha256?: string;
  /** Deterministic cleanup-failure seam; production is a plain file `unlinkSync`. */
  readonly remove?: (path: string) => void;
  /** Atomic-publication seam; production is `renameSync` (may be awaited so a test can force overlap). */
  readonly rename?: (from: string, to: string) => void | Promise<void>;
  /**
   * Tests only: runs after the archive digest matched and before extraction, to prove extraction
   * consumes the already-open descriptor rather than the pathname.
   */
  readonly afterVerified?: (archivePath: string) => void;
  readonly probeDeadlineMs?: number;
  /** Tests only: one total archive deadline instead of the production constant. */
  readonly downloadDeadlineMs?: number;
  /**
   * Internal: `false` skips reuse of the selected release entirely and rebuilds from the verified
   * archive, for a caller whose own admission has already rejected that selection.
   */
  readonly reuse?: boolean;
}

const PROBE_DEADLINE_MS = 5_000;
/** One total deadline for the archive response and body, so a slow transfer cannot hold the lease. */
const DOWNLOAD_DEADLINE_MS = 120_000;
const STDERR_LIMIT_BYTES = 4_096;
const TAR_BLOCK = 512;
const MAX_ENTRIES = 100_000;
const MAX_EXTRACT_BYTES = 4 * 1024 * 1024 * 1024;

function refuse(code: NodeRuntimeCode, detail: string): NodeRuntimeRefusal {
  return { ok: false, code, message: `${code}: ${detail}` };
}

function causeOf(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}

function codeOf(error: unknown): string | undefined {
  return error !== null && typeof error === "object" && "code" in error
    ? String((error as NodeJS.ErrnoException).code)
    : undefined;
}

const defaultRemove = (path: string): void => unlinkSync(path);

/** Streaming SHA-256 of one file; the bytes are never held as a single buffer. */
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

/** Streaming SHA-256 of the archive through the descriptor extraction will read. */
function digestOfFd(fd: number, size: number): string {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let offset = 0;
  while (offset < size) {
    const read = readSync(fd, chunk, 0, Math.min(chunk.length, size - offset), offset);
    if (read <= 0) break;
    hash.update(chunk.subarray(0, read));
    offset += read;
  }
  return hash.digest("hex");
}

function statsOf(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    // A component that is not a directory cannot hold this entry: it is absent, not a failure.
    const code = codeOf(error);
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** One private directory this installer owns, pinned by device and inode. */
interface Anchor {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

/**
 * Creates a private directory or refuses: a link, a foreign owner or a non-directory at an owned
 * path is never followed, and an existing directory is tightened to 0o700.
 */
function anchorDirectory(path: string, label: string): Anchor | NodeRuntimeRefusal {
  let stats = statsOf(path);
  if (stats === undefined) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      return refuse("NODE_RUNTIME_FAILED", `creating ${label} ${path} failed: ${causeOf(error)}`);
    }
    stats = statsOf(path);
    if (stats === undefined) return refuse("NODE_RUNTIME_FAILED", `creating ${label} ${path} left nothing behind`);
  }
  if (stats.isSymbolicLink()) return refuse("NODE_RUNTIME_PATH_UNSAFE", `${label} ${path} is a symbolic link`);
  if (!stats.isDirectory()) return refuse("NODE_RUNTIME_PATH_UNSAFE", `${label} ${path} is not a directory`);
  const uid = process.getuid?.();
  if (uid !== undefined && stats.uid !== uid) {
    return refuse("NODE_RUNTIME_PATH_UNSAFE", `${label} ${path} belongs to uid ${stats.uid}, not ${uid}`);
  }
  if ((stats.mode & 0o777) !== 0o700) {
    try {
      chmodSync(path, 0o700);
    } catch (error) {
      return refuse("NODE_RUNTIME_PATH_UNSAFE", `tightening ${label} ${path} to 0700 failed: ${causeOf(error)}`);
    }
  }
  return { path, dev: stats.dev, ino: stats.ino };
}

/** The anchor still names the directory it captured; a replacement by another path is refused. */
function anchorMismatch(anchor: Anchor, label: string): NodeRuntimeRefusal | undefined {
  const stats = statsOf(anchor.path);
  if (stats === undefined) return refuse("NODE_RUNTIME_PATH_UNSAFE", `${label} ${anchor.path} disappeared`);
  if (stats.isSymbolicLink() || !stats.isDirectory()) return refuse("NODE_RUNTIME_PATH_UNSAFE", `${label} ${anchor.path} was replaced`);
  if (stats.dev !== anchor.dev || stats.ino !== anchor.ino) {
    return refuse("NODE_RUNTIME_PATH_UNSAFE", `${label} ${anchor.path} was replaced`);
  }
  return undefined;
}

interface Parents {
  readonly state: Anchor;
  readonly runtime: Anchor;
  readonly releases: Anchor;
}

/** `<state dir>`, `<state dir>/runtime` and `<state dir>/runtime/releases`, all anchored and private. */
function prepareParents(stateDir: string): Parents | NodeRuntimeRefusal {
  // A direct caller may pass any spelling: normalize before the first filesystem mutation, and never
  // treat the filesystem root as an owned private directory, whose entries are not this installer's.
  const normalized = resolve(stateDir);
  if (normalized === parse(normalized).root) {
    return refuse("NODE_RUNTIME_PATH_UNSAFE", `the state directory may not be the filesystem root: ${normalized}`);
  }
  try {
    mkdirSync(normalized, { recursive: true, mode: 0o700 });
  } catch (error) {
    return refuse("NODE_RUNTIME_FAILED", `creating the state directory ${normalized} failed: ${causeOf(error)}`);
  }
  const state = anchorDirectory(normalized, "state directory");
  if ("ok" in state) return state;
  const runtimePath = join(state.path, NODE_RUNTIME_DIR);
  const runtime = anchorDirectory(runtimePath, "runtime parent");
  if ("ok" in runtime) return runtime;
  const releases = anchorDirectory(join(runtime.path, NODE_RELEASES_DIR), "releases parent");
  if ("ok" in releases) return releases;
  return { state, runtime, releases };
}

function verifyParents(parents: Parents): NodeRuntimeRefusal | undefined {
  return (
    anchorMismatch(parents.state, "state directory") ??
    anchorMismatch(parents.runtime, "runtime parent") ??
    anchorMismatch(parents.releases, "releases parent")
  );
}

type CurrentEntry =
  | { readonly kind: "none" }
  | { readonly kind: "link"; readonly target: string }
  | { readonly kind: "other"; readonly path: string };

/** The public path is read as a link: never followed, and never trusted for another shape. */
function currentEntry(path: string): CurrentEntry | NodeRuntimeRefusal {
  const stats = statsOf(path);
  if (stats === undefined) return { kind: "none" };
  if (!stats.isSymbolicLink()) return { kind: "other", path };
  try {
    return { kind: "link", target: readlinkSync(path) };
  } catch (error) {
    return refuse("NODE_RUNTIME_PATH_UNSAFE", `reading the current runtime link ${path} failed: ${causeOf(error)}`);
  }
}

/** A previous current-target contributes one release name; anything else is not ours to keep. */
function releaseNameOf(target: string): string | undefined {
  const match = /^releases\/([^/]+)$/.exec(target);
  return match?.[1];
}

/** Legacy `node.old-*` paths: preserved because only their filename claims they are disposable. */
function legacyRecovery(runtimeParent: string): readonly string[] {
  return readdirSync(runtimeParent)
    .filter((name) => name.startsWith(NODE_OLD_PREFIX))
    .map((name) => join(runtimeParent, name));
}

/** Previous switch links: preserved because only their name claims they are this installer's. */
function switchRecovery(runtimeParent: string): readonly string[] {
  return readdirSync(runtimeParent)
    .filter((name) => name.startsWith(NODE_SWITCH_PREFIX))
    .map((name) => join(runtimeParent, name));
}

/**
 * Replaces the public link in one rename. The previous release stays complete and reachable, so a
 * consumer never observes a missing executable and a crash leaves the prior release selected.
 * A failed rename never unlinks the temporary pathname: another writer may have replaced that entry
 * while the rename was pending, so the pathname is reported for an operator to inspect.
 */
async function switchCurrent(
  parents: Parents,
  temporary: string,
  currentPath: string,
  target: string,
  rename: (from: string, to: string) => void | Promise<void>,
): Promise<NodeRuntimeRefusal | undefined> {
  if (statsOf(temporary) !== undefined) {
    return {
      ...refuse("NODE_RUNTIME_PUBLISH_FAILED", `${temporary} is already occupied; it is preserved for review`),
      recovery: [temporary],
    };
  }
  try {
    symlinkSync(target, temporary);
  } catch (error) {
    return refuse("NODE_RUNTIME_PUBLISH_FAILED", `creating ${temporary} failed: ${causeOf(error)}`);
  }
  const before = verifyParents(parents);
  if (before !== undefined) return { ...before, recovery: [temporary] };
  try {
    await rename(temporary, currentPath);
  } catch (error) {
    const after = verifyParents(parents);
    if (after !== undefined) return { ...after, recovery: [temporary] };
    // The pathname is no longer proven to hold this call's link; whatever is there is preserved.
    const residue = statsOf(temporary) === undefined ? [] : [temporary];
    return {
      ...refuse("NODE_RUNTIME_PUBLISH_FAILED", `switching ${currentPath} failed: ${causeOf(error)}`),
      ...(residue.length === 0 ? {} : { recovery: residue }),
    };
  }
  return undefined;
}

/**
 * No symbolic link may sit between the root and the executable: a link would survive `--version` as
 * a different binary than the one whose digest the marker records.
 */
function linkFree(root: string, path: string): boolean {
  const parts = relative(root, path).split(sep);
  if (parts[0] === ".." || isAbsolute(parts[0] ?? "")) return false;
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    const stats = statsOf(current);
    if (stats === undefined) return true;
    if (stats.isSymbolicLink()) return false;
  }
  return true;
}

function executableMode(mode: number): boolean {
  return (mode & 0o111) !== 0;
}

interface NodeMarker {
  readonly version: string;
  readonly target: NodeRuntimeTarget;
  readonly archiveSha256: string;
  readonly executableSha256: string;
}

function readMarker(root: string): NodeMarker | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(root, NODE_MARKER), "utf8")) as Partial<NodeMarker>;
    if (
      typeof parsed.version !== "string" ||
      typeof parsed.target !== "string" ||
      typeof parsed.archiveSha256 !== "string" ||
      typeof parsed.executableSha256 !== "string"
    ) {
      return undefined;
    }
    return parsed as NodeMarker;
  } catch {
    return undefined;
  }
}

/**
 * One supervised `--version` of the owned interpreter in a minimal environment. Only the exact pin is
 * accepted; a spawn failure, timeout or wrong output is a named refusal.
 */
async function probeNode(
  executable: string,
  deadlineMs: number,
  signal: AbortSignal | undefined,
): Promise<{ readonly ok: true } | NodeRuntimeRefusal> {
  if (isAborted(signal)) return refuse("NODE_RUNTIME_CANCELLED", "the version probe was cancelled before it started");
  let child: TreeChild;
  try {
    child = launchTree(executable, ["--version"], {
      env: { PATH: "/usr/bin:/bin" },
      deadlineMs,
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    if (isAborted(signal)) return refuse("NODE_RUNTIME_CANCELLED", "the version probe was cancelled before it started");
    return refuse("NODE_RUNTIME_PROBE_FAILED", `the version probe could not start: ${causeOf(error)}`);
  }
  const collected = await collectTree(child, {
    stdoutBytes: OUTPUT_LIMIT_BYTES,
    stderrBytes: STDERR_LIMIT_BYTES,
    stderrMode: "tail",
  });
  if (collected.aborted) return refuse("NODE_RUNTIME_CANCELLED", "the version probe was cancelled");
  if (collected.descendants !== "gone") {
    return refuse("NODE_RUNTIME_PROBE_FAILED", `the probe tree is still ${collected.descendants}`);
  }
  if (child.spawnError !== undefined) {
    return refuse("NODE_RUNTIME_PROBE_FAILED", `the probe could not start: ${redact(child.spawnError.message)}`);
  }
  if (child.deadline.expired) return refuse("NODE_RUNTIME_PROBE_FAILED", `the probe exceeded ${deadlineMs} ms`);
  if (collected.exit.code !== 0) {
    const detail =
      collected.exit.signal !== null ? `signal ${collected.exit.signal}` : `exit ${String(collected.exit.code)}`;
    return refuse("NODE_RUNTIME_PROBE_FAILED", `the probe ended with ${detail}`);
  }
  const found = collected.stdout.trim().replace(/^v/, "");
  if (found !== NODE_RUNTIME_PIN.version) {
    return refuse("NODE_RUNTIME_VERSION_MISMATCH", `expected ${NODE_RUNTIME_PIN.version}, found ${found === "" ? "nothing" : found}`);
  }
  return { ok: true };
}

/**
 * The install lease is an OS-owned loopback TCP listener, not a file: nothing is created, read or
 * removed, there is no stale entry to interpret, and a killed installer hands the port back to the
 * kernel with its process. One fixed unprivileged port serves every install by this user — never a
 * privileged port and never in the ephemeral range an outbound connection is drawn from — so the
 * lease has no key to derive: no path, hash or case fold, and no way for an alias of one state
 * directory to reach a second lease. The same fixed port therefore also excludes installs for
 * unrelated state directories, which is a deliberate conservative single-user constraint, not a
 * distributed lock. A foreign listener on the port is reported as BUSY; its owner is never
 * inspected, signalled or cleaned up.
 */
const LEASE_HOST = "127.0.0.1";

/** The unprivileged loopback port every Node install by this user leases. */
export const NODE_RUNTIME_LEASE_PORT = 24_357;

/**
 * Binds the lease before the install touches anything. A held port is another installer — in this
 * process or another, for any state directory — and is never a stale entry to clear; a failed listen
 * is a named refusal. The listener only reserves the port: accepted sockets are data nobody asked
 * for, and `close` waits for open sockets, so every connection is destroyed on arrival.
 */
async function acquireLease(): Promise<Server | NodeRuntimeRefusal> {
  const server = createServer((socket) => socket.destroy());
  const refused = await new Promise<NodeRuntimeRefusal | undefined>((settle) => {
    server.once("error", (error) => {
      settle(
        codeOf(error) === "EADDRINUSE"
          ? refuse(
              "NODE_RUNTIME_BUSY",
              `${LEASE_HOST}:${NODE_RUNTIME_LEASE_PORT} is already bound: another Node install by this user is in flight, or a foreign process holds the lease port; its owner is never inspected or cleaned up`,
            )
          : refuse(
              "NODE_RUNTIME_FAILED",
              `binding the install lease ${LEASE_HOST}:${NODE_RUNTIME_LEASE_PORT} failed: ${causeOf(error)}`,
            ),
      );
    });
    // A failed listen destroys its own handle, so only a bound port returns a live server.
    server.listen({ port: NODE_RUNTIME_LEASE_PORT, host: LEASE_HOST, exclusive: true }, () => settle(undefined));
  });
  return refused ?? server;
}

/** Closing the owned handle is the whole release; a crashed process releases it in the kernel. */
function releaseLease(server: Server): Promise<void> {
  return new Promise((closed) => {
    server.close(() => closed());
  });
}

/**
 * The one file a failed install may still remove: the archive it created, pinned by device and inode
 * from the descriptor it wrote through. A copyable transition marker never stands in for that proof.
 */
interface OwnedFile {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

interface Downloaded {
  readonly ok: true;
  readonly sha256: string;
  /** Kept open so hashing and extraction consume the same bytes, not a replaceable pathname. */
  readonly fd: number;
  readonly size: number;
  readonly dev: number;
  readonly ino: number;
}

/** Distinguishes the deadline and a caller cancellation from a chunk while the body is awaited. */
const EXPIRED = Symbol("download-deadline");
const INTERRUPTED = Symbol("download-cancelled");

function downloadExpired(url: string, deadlineMs: number): NodeRuntimeRefusal {
  return refuse("NODE_RUNTIME_DOWNLOAD_FAILED", `${url} did not finish within the ${deadlineMs} ms download deadline`);
}

interface DownloadDeadline {
  /** The caller's cancellation and the deadline, composed into the one signal the fetch sees. */
  readonly composed: AbortSignal;
  readonly timeout: AbortSignal;
  readonly expired: Promise<typeof EXPIRED>;
  /** Settles on the caller's cancellation alone, so a source that ignores the signal cannot block it. */
  readonly cancelled: Promise<typeof INTERRUPTED>;
  readonly ms: number;
}

/**
 * One finite total deadline covers the response and its whole body; the caller's signal is composed
 * with it and still reports as a cancellation, never as an expiry.
 */
function startDownloadDeadline(signal: AbortSignal | undefined, deadlineMs: number): DownloadDeadline {
  const timeout = AbortSignal.timeout(deadlineMs);
  const expired = new Promise<typeof EXPIRED>((resolve) => {
    timeout.addEventListener("abort", () => resolve(EXPIRED), { once: true });
  });
  const cancelled = new Promise<typeof INTERRUPTED>((resolve) => {
    if (signal === undefined) return;
    if (isAborted(signal)) {
      resolve(INTERRUPTED);
      return;
    }
    signal.addEventListener("abort", () => resolve(INTERRUPTED), { once: true });
  });
  return {
    composed: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    timeout,
    expired,
    cancelled,
    ms: deadlineMs,
  };
}

/**
 * Fetches and classifies the initial response itself: a DNS/TLS/HTTP/body failure or an abort while
 * waiting for the first byte is the same named refusal as a failure mid-stream, a response that
 * never arrives is the deadline refusal, and a cancelled caller is reported as cancelled.
 */
async function downloadArchive(
  fetchArchive: ArchiveFetch,
  url: string,
  destination: string,
  signal: AbortSignal | undefined,
  deadlineMs: number,
  onCreate: (owned: OwnedFile) => void,
): Promise<Downloaded | NodeRuntimeRefusal> {
  const deadline = startDownloadDeadline(signal, deadlineMs);
  let source: AsyncIterable<Uint8Array> | typeof EXPIRED | typeof INTERRUPTED;
  try {
    source = await Promise.race([fetchArchive(url, deadline.composed), deadline.expired, deadline.cancelled]);
  } catch (error) {
    if (isAborted(signal)) return refuse("NODE_RUNTIME_CANCELLED", "the download was cancelled before the response arrived");
    if (deadline.timeout.aborted) return downloadExpired(url, deadline.ms);
    return refuse("NODE_RUNTIME_DOWNLOAD_FAILED", `${url}: ${causeOf(error)}`);
  }
  if (source === INTERRUPTED) {
    return refuse("NODE_RUNTIME_CANCELLED", "the download was cancelled before the response arrived");
  }
  if (source === EXPIRED) return downloadExpired(url, deadline.ms);
  return streamArchive(source, destination, url, signal, deadline, onCreate);
}

/**
 * Streams the archive into a private file, then digests that same open descriptor. The exact inode
 * is handed back before the first byte is written, so a later cleanup can prove what it removes.
 * Every read races the deadline and the caller's own cancellation, so a body that keeps trickling,
 * stalls or ignores the composed signal still ends in a named refusal.
 */
async function streamArchive(
  source: AsyncIterable<Uint8Array>,
  destination: string,
  url: string,
  signal: AbortSignal | undefined,
  deadline: DownloadDeadline,
  onCreate: (owned: OwnedFile) => void,
): Promise<Downloaded | NodeRuntimeRefusal> {
  let fd: number;
  try {
    fd = openSync(destination, "wx+", 0o600);
  } catch (error) {
    return refuse("NODE_RUNTIME_FAILED", `creating ${destination} failed: ${causeOf(error)}`);
  }
  let created: Stats;
  try {
    created = fstatSync(fd);
  } catch (error) {
    closeSync(fd);
    return refuse("NODE_RUNTIME_FAILED", `reading ${destination} failed: ${causeOf(error)}`);
  }
  onCreate({ path: destination, dev: created.dev, ino: created.ino });
  let size = 0;
  const iterator = source[Symbol.asyncIterator]();
  // Closing is best effort: a body stuck in a pending read cannot be joined here, and it never
  // writes again because this loop is the only writer.
  const stop = (result: NodeRuntimeRefusal): NodeRuntimeRefusal => {
    void iterator.return?.();
    closeSync(fd);
    return result;
  };
  try {
    for (;;) {
      const step = await Promise.race([iterator.next(), deadline.expired, deadline.cancelled]);
      if (step === INTERRUPTED) return stop(refuse("NODE_RUNTIME_CANCELLED", "the download was cancelled"));
      if (typeof step === "symbol") return stop(downloadExpired(url, deadline.ms));
      if (step.done) break;
      if (isAborted(deadline.composed)) {
        return stop(
          isAborted(signal)
            ? refuse("NODE_RUNTIME_CANCELLED", "the download was cancelled")
            : downloadExpired(url, deadline.ms),
        );
      }
      const bytes = Buffer.isBuffer(step.value) ? step.value : Buffer.from(step.value);
      if (bytes.length === 0) continue;
      writeSync(fd, bytes);
      size += bytes.length;
    }
  } catch (error) {
    void iterator.return?.();
    closeSync(fd);
    if (isAborted(signal)) return refuse("NODE_RUNTIME_CANCELLED", "the download was cancelled");
    return refuse("NODE_RUNTIME_DOWNLOAD_FAILED", `${url}: ${causeOf(error)}`);
  }
  if (isAborted(signal)) {
    closeSync(fd);
    return refuse("NODE_RUNTIME_CANCELLED", "the download was cancelled");
  }
  try {
    return { ok: true, sha256: digestOfFd(fd, size), fd, size, dev: created.dev, ino: created.ino };
  } catch (error) {
    closeSync(fd);
    return refuse("NODE_RUNTIME_DOWNLOAD_FAILED", `${url}: ${causeOf(error)}`);
  }
}

type TarKind = "file" | "directory" | "symlink";

interface TarHeader {
  readonly rel: string;
  readonly kind: TarKind;
  readonly mode: number;
  readonly size: number;
  readonly link: string;
}

function cstring(block: Buffer, offset: number, length: number): string {
  const raw = block.subarray(offset, offset + length).toString("utf8");
  const end = raw.indexOf("\0");
  return end === -1 ? raw : raw.slice(0, end);
}

function octal(block: Buffer, offset: number, length: number): number | undefined {
  const raw = cstring(block, offset, length).trim();
  if (!/^[0-7]+$/.test(raw)) return undefined;
  return Number.parseInt(raw, 8);
}

/**
 * One ustar header reduced to the only entry kinds a Node release archive holds. Any other type
 * (links to devices, FIFOs, pax/GNU headers) and any path that could leave the staging root is unsafe.
 */
function tarHeader(block: Buffer, expectedRoot: string): TarHeader | NodeRuntimeRefusal {
  if (block.subarray(257, 262).toString("ascii") !== "ustar") {
    return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", "the archive is not a ustar archive");
  }
  const stored = octal(block, 148, 8);
  if (stored === undefined) return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", "the archive header has no checksum");
  let sum = 0;
  for (let index = 0; index < TAR_BLOCK; index += 1) {
    sum += index >= 148 && index < 156 ? 0x20 : (block[index] ?? 0);
  }
  if (sum !== stored) return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", "the archive header checksum does not match");

  const name = cstring(block, 0, 100);
  const prefix = cstring(block, 345, 155);
  const full = prefix === "" ? name : `${prefix}/${name}`;
  if (full.includes("\0") || full.includes("\\") || isAbsolute(full) || /^[A-Za-z]:/.test(full)) {
    return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `refusing unsafe archive path ${JSON.stringify(full)}`);
  }
  const parts = full.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.includes("..")) {
    return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `refusing unsafe archive path ${JSON.stringify(full)}`);
  }
  if (parts[0] !== expectedRoot) {
    return refuse(
      "NODE_RUNTIME_ARCHIVE_UNSAFE",
      `expected every entry under ${expectedRoot}/, found ${JSON.stringify(full)}`,
    );
  }
  const rel = parts.slice(1).join("/");

  const size = octal(block, 124, 12);
  const mode = octal(block, 100, 8);
  if (size === undefined || mode === undefined) {
    return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `the header for ${JSON.stringify(full)} has invalid numbers`);
  }
  const type = block.subarray(156, 157).toString("ascii");
  if (type === "5") return { rel, kind: "directory", mode: mode & 0o777, size, link: "" };
  if (type === "0" || type === "\0" || type === "") {
    return { rel, kind: "file", mode: mode & 0o777, size, link: "" };
  }
  if (type === "2") return { rel, kind: "symlink", mode: mode & 0o777, size, link: cstring(block, 157, 100) };
  return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `refusing archive entry ${JSON.stringify(full)} of unsupported type ${JSON.stringify(type)}`);
}

/**
 * Creates missing parents one segment at a time, refusing any existing ancestor that is not a
 * directory and any ancestor the archive declared as a link it has not created yet.
 */
function makeParents(root: string, rel: string, linkRels: ReadonlySet<string>): NodeRuntimeRefusal | undefined {
  const parts = rel.split("/");
  parts.pop();
  const prefix: string[] = [];
  let current = root;
  for (const part of parts) {
    prefix.push(part);
    current = join(current, part);
    if (linkRels.has(prefix.join("/"))) {
      return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `${current} is a symbolic link; the archive may not write through it`);
    }
    const stats = statsOf(current);
    if (stats === undefined) {
      mkdirSync(current, { mode: 0o755 });
      continue;
    }
    if (stats.isSymbolicLink()) {
      return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `${current} is a symbolic link; the archive may not write through it`);
    }
    if (!stats.isDirectory()) return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `${current} is not a directory`);
  }
  return undefined;
}

/** Rejects a link whose text cannot be a contained relative path; the graph walk follows. */
function linkText(link: string): string | undefined {
  if (link === "" || link.includes("\0") || link.includes("\\") || isAbsolute(link) || /^[A-Za-z]:/.test(link)) {
    return undefined;
  }
  return link;
}

/**
 * The complete resolution of one archive link: every linked component is followed, so a link whose
 * text is lexically inside the root cannot escape by traversing another link. `undefined` means the
 * walk left the root or revisited a link.
 */
function resolveArchiveLink(rel: string, links: ReadonlyMap<string, string>): readonly string[] | undefined {
  const visiting = new Set<string>([rel]);
  const walk = (start: readonly string[], text: string): string[] | undefined => {
    const parts = [...start];
    for (const part of text.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") {
        if (parts.length === 0) return undefined;
        parts.pop();
        continue;
      }
      parts.push(part);
      const candidate = parts.join("/");
      const nested = links.get(candidate);
      if (nested === undefined) continue;
      if (visiting.has(candidate)) return undefined;
      visiting.add(candidate);
      const resolved = walk(parts.slice(0, -1), nested);
      visiting.delete(candidate);
      if (resolved === undefined) return undefined;
      parts.length = 0;
      parts.push(...resolved);
    }
    return parts;
  };
  const text = links.get(rel);
  if (text === undefined) return undefined;
  return walk(rel.split("/").slice(0, -1), text);
}

/**
 * Extracts the verified archive into an empty staging root, accepting only the expected root
 * directory with regular files, directories and relative links. Extraction reads the descriptor the
 * digest was computed from, so a pathname swap cannot change the consumed bytes. Links are collected
 * and materialised only after the whole graph is proved contained.
 */
async function extractNodeArchive(
  archivePath: string,
  archiveFd: number,
  archiveSize: number,
  staging: string,
  expectedRoot: string,
  openArchive: ArchiveOpen,
): Promise<{ readonly ok: true } | NodeRuntimeRefusal> {
  let entries = 0;
  let extracted = 0;
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let ended = false;
  let state: "header" | "data" | "pad" = "header";
  let fd: number | undefined;
  let remaining = 0;
  let mode = 0;
  let padding = 0;
  let currentPath = "";
  let size = 0;
  const links = new Map<string, string>();
  const linkRels = new Set<string>();

  const closeOpen = (): void => {
    if (fd === undefined) return;
    try {
      closeSync(fd);
    } catch {
      // An already-closed descriptor needs no second close.
    }
    fd = undefined;
  };

  try {
    const stream = openArchive(archivePath, archiveFd, archiveSize);
    for await (const chunk of stream) {
      if (ended) break;
      buffer = buffer.length === 0 ? (chunk as Buffer<ArrayBufferLike>) : Buffer.concat([buffer, chunk as Buffer<ArrayBufferLike>]);
      for (;;) {
        if (ended) break;
        if (state === "pad") {
          if (buffer.length === 0) break;
          const take = Math.min(padding, buffer.length);
          buffer = buffer.subarray(take);
          padding -= take;
          if (padding === 0) state = "header";
          continue;
        }
        if (state === "data") {
          if (buffer.length === 0) break;
          const take = Math.min(remaining, buffer.length);
          if (fd !== undefined) writeSync(fd, buffer.subarray(0, take));
          buffer = buffer.subarray(take);
          remaining -= take;
          if (remaining === 0) {
            if (fd !== undefined) fchmodSync(fd, mode);
            closeOpen();
            padding = (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK;
            state = padding === 0 ? "header" : "pad";
          }
          continue;
        }
        if (buffer.length < TAR_BLOCK) break;
        if (buffer.subarray(0, TAR_BLOCK).every((byte) => byte === 0)) {
          ended = true;
          break;
        }
        entries += 1;
        if (entries > MAX_ENTRIES) {
          closeOpen();
          return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `the archive holds more than ${MAX_ENTRIES} entries`);
        }
        const header = tarHeader(buffer.subarray(0, TAR_BLOCK), expectedRoot);
        buffer = buffer.subarray(TAR_BLOCK);
        if ("ok" in header) {
          closeOpen();
          return header;
        }
        if (header.rel === "" && header.kind !== "directory") {
          return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", "the archive root entry is not a directory");
        }
        if (header.rel === NODE_MARKER) {
          return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `the archive may not supply ${NODE_MARKER}`);
        }
        if (header.kind !== "file" && header.size !== 0) {
          return refuse(
            "NODE_RUNTIME_ARCHIVE_UNSAFE",
            `the archive entry ${JSON.stringify(header.rel)} carries data its type cannot hold`,
          );
        }
        if (header.rel !== "") {
          const parents = makeParents(staging, header.rel, linkRels);
          if (parents !== undefined) return parents;
          const destination = join(staging, ...header.rel.split("/"));
          if (header.kind === "directory") {
            if (linkRels.has(header.rel)) {
              return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `the archive repeats ${header.rel}`);
            }
            const stats = statsOf(destination);
            if (stats === undefined) {
              mkdirSync(destination, { mode: header.mode });
              chmodSync(destination, header.mode);
            } else if (stats.isSymbolicLink() || !stats.isDirectory()) {
              return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `${destination} is not a directory`);
            } else chmodSync(destination, header.mode);
          } else if (header.kind === "symlink") {
            const text = linkText(header.link);
            if (text === undefined) {
              return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `${header.rel} names an absolute or unreadable link target`);
            }
            if (linkRels.has(header.rel) || statsOf(destination) !== undefined) {
              return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `the archive repeats ${header.rel}`);
            }
            links.set(header.rel, text);
            linkRels.add(header.rel);
          } else {
            if (linkRels.has(header.rel)) {
              return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `the archive repeats ${header.rel}`);
            }
            extracted += header.size;
            if (extracted > MAX_EXTRACT_BYTES) {
              return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `the archive expands beyond ${MAX_EXTRACT_BYTES} bytes`);
            }
            if (statsOf(destination) !== undefined) {
              return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `the archive repeats ${header.rel}`);
            }
            try {
              fd = openSync(destination, "wx", header.mode);
            } catch (error) {
              return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `creating ${destination} failed: ${causeOf(error)}`);
            }
            mode = header.mode;
            remaining = header.size;
            size = header.size;
            currentPath = header.rel;
            state = remaining === 0 ? "header" : "data";
            if (remaining === 0) {
              fchmodSync(fd, mode);
              closeOpen();
            }
          }
        }
      }
    }
  } catch (error) {
    closeOpen();
    return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `${currentPath === "" ? "the archive" : currentPath}: ${causeOf(error)}`);
  }
  closeOpen();
  // A truncated archive ends mid-entry; the entry count alone cannot prove the tree is complete.
  if (state === "data" || state === "pad") {
    return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", "the archive ended inside an entry");
  }
  // One link may be contained lexically while its target traverses another link; only the resolved
  // graph proves containment, so nothing is created until every link resolves inside the root.
  for (const rel of links.keys()) {
    if (resolveArchiveLink(rel, links) === undefined) {
      return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `${rel} links outside the archive root or loops`);
    }
  }
  for (const [rel, text] of links) {
    const destination = join(staging, ...rel.split("/"));
    try {
      symlinkSync(text, destination);
    } catch (error) {
      return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `creating the link ${destination} failed: ${causeOf(error)}`);
    }
  }
  return { ok: true };
}

interface Staged {
  readonly ok: true;
  readonly digest: string;
}

/**
 * The staged tree's interpreter: an exact regular file reached without a link and carrying an
 * executable mode bit. The archive's own mode is preserved by extraction.
 */
function stagedExecutable(staging: string): Staged | NodeRuntimeRefusal {
  const executable = join(staging, ...NODE_EXECUTABLE.split("/"));
  if (!linkFree(staging, executable)) {
    return refuse("NODE_RUNTIME_PATH_UNSAFE", `${executable} is reached through a symbolic link`);
  }
  const stats = statsOf(executable);
  if (stats === undefined) return refuse("NODE_RUNTIME_INCOMPLETE", `${executable} is missing from the archive`);
  if (!stats.isFile()) return refuse("NODE_RUNTIME_INCOMPLETE", `${executable} is not a regular file`);
  if (!executableMode(stats.mode)) {
    return refuse("NODE_RUNTIME_INCOMPLETE", `${executable} is not executable (mode ${(stats.mode & 0o777).toString(8)})`);
  }
  return { ok: true, digest: fileDigest(executable) };
}

/** The bundled npm onboarding runs must be a contained regular file of this release. */
function npmCliRefusal(root: string): NodeRuntimeRefusal | undefined {
  const npmCli = join(root, ...NPM_CLI.split("/"));
  if (!linkFree(root, npmCli)) return refuse("NODE_RUNTIME_INCOMPLETE", `${npmCli} is reached through a symbolic link`);
  const stats = statsOf(npmCli);
  if (stats === undefined) return refuse("NODE_RUNTIME_INCOMPLETE", `${npmCli} is missing`);
  if (!stats.isFile()) return refuse("NODE_RUNTIME_INCOMPLETE", `${npmCli} is not a regular file`);
  return undefined;
}

/** The immutable identity of one verified release: a canonical release path, never the selector. */
function identityOf(release: string, target: NodeRuntimeTarget, archiveSha256: string): NodeRuntimeIdentity {
  const [platform, arch] = target.split("-") as [string, string];
  const root = realpathSync(release);
  return {
    version: NODE_RUNTIME_PIN.version,
    target,
    platform,
    arch,
    root,
    executable: join(root, ...NODE_EXECUTABLE.split("/")),
    archiveSha256,
  };
}

/**
 * Validates an already published runtime by content: the marker must match the pin and record the
 * committed interpreter digest, the executable must be the same regular file whose digest the marker
 * recorded, and it must report the exact version. Any disagreement is `incomplete`, so the caller
 * rebuilds from the same exact build; a forged self-consistent tree is never satisfied.
 */
async function publishedState(
  root: string,
  target: NodeRuntimeTarget,
  archiveSha256: string,
  expectedExecutableSha256: string,
  deadlineMs: number,
  signal: AbortSignal | undefined,
): Promise<"satisfied" | "incomplete" | NodeRuntimeRefusal> {
  const rootStats = statsOf(root);
  if (rootStats === undefined || rootStats.isSymbolicLink() || !rootStats.isDirectory()) return "incomplete";
  const marker = readMarker(root);
  if (
    marker === undefined ||
    marker.version !== NODE_RUNTIME_PIN.version ||
    marker.target !== target ||
    marker.archiveSha256 !== archiveSha256 ||
    marker.executableSha256 !== expectedExecutableSha256
  ) {
    return "incomplete";
  }
  const executable = join(root, ...NODE_EXECUTABLE.split("/"));
  if (!linkFree(root, executable)) return "incomplete";
  const stats = statsOf(executable);
  if (stats === undefined || !stats.isFile() || !executableMode(stats.mode)) return "incomplete";
  if (fileDigest(executable) !== marker.executableSha256) return "incomplete";
  // A healthy interpreter alone does not onboard: dsh runs the bundled npm next.
  if (npmCliRefusal(root) !== undefined) return "incomplete";
  const probed = await probeNode(executable, deadlineMs, signal);
  if (!probed.ok) return probed.code === "NODE_RUNTIME_CANCELLED" ? probed : "incomplete";
  return "satisfied";
}

/**
 * Installs the one exact Node build as `<stateDir>/runtime/releases/<version>-<digest>` and selects it
 * by atomically renaming the owned `<stateDir>/runtime/node` symlink. An already valid selection is
 * reported satisfied without a download; a changed, corrupt or missing one is rebuilt from the same
 * verified archive into a distinct name, so the selected tree is never removed. A crash before the
 * switch leaves the previous release selected, and no candidate byte is ever executed before its
 * archive SHA-256 matches the committed value.
 */
export async function installNodeRuntime(options: NodeRuntimeOptions): Promise<NodeRuntimeResult> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const target = resolveNodeTarget(platform, arch);
  if (target === undefined) {
    const supported = NODE_RUNTIME_TARGETS.join(", ");
    return refuse(
      "NODE_RUNTIME_PLATFORM_UNSUPPORTED",
      `no Node ${NODE_RUNTIME_PIN.version} archive is committed for ${platform}-${arch} (supported: ${supported})`,
    );
  }
  if (isAborted(options.signal)) return refuse("NODE_RUNTIME_CANCELLED", "the install was cancelled before it started");

  // The lease is bound before anything below creates, renames or removes an entry under any state
  // directory; the finally is the only release path, so even a throw from settlement, an anchor check
  // or report construction leaves the port free for the next install.
  const lease = await acquireLease();
  if ("ok" in lease) return lease;
  try {
    return await installUnderLease(options, target);
  } finally {
    await releaseLease(lease);
  }
}

/** The install itself, run only while this process holds the lease for its state directory. */
async function installUnderLease(
  options: NodeRuntimeOptions,
  target: NodeRuntimeTarget,
): Promise<NodeRuntimeResult> {
  const preserved: string[] = [];
  /** Entries this run relies on; they are not operator cleanup and are not reported. */
  const inUse = new Set<string>();
  const finish = (result: NodeRuntimeResult): NodeRuntimeResult => {
    const recovery = [...new Set([...(result.recovery ?? []), ...preserved.filter((path) => !inUse.has(path))])];
    return recovery.length === 0 ? result : { ...result, recovery };
  };

  let parents: Parents;
  try {
    const prepared = prepareParents(options.stateDir);
    if ("ok" in prepared) return finish(prepared);
    parents = prepared;
  } catch (error) {
    // A parent check that throws is still an exit: the lease is released like every other one.
    return finish(refuse("NODE_RUNTIME_FAILED", `preparing the runtime parent failed: ${causeOf(error)}`));
  }
  const remove = options.remove ?? defaultRemove;
  const rename = options.rename ?? renameSync;
  const deadlineMs = options.probeDeadlineMs ?? PROBE_DEADLINE_MS;
  const downloadDeadlineMs = options.downloadDeadlineMs ?? DOWNLOAD_DEADLINE_MS;
  const expectedSha256 = options.expectedSha256 ?? NODE_RUNTIME_PIN.archives[target];
  const expectedExecutableSha256 = options.expectedExecutableSha256 ?? NODE_RUNTIME_PIN.executables[target];
  const runtimeParent = parents.runtime.path;
  const releasesParent = parents.releases.path;
  const currentPath = nodeRuntimeRoot(parents.state.path);
  // The transaction identity names this publication's own staging tree and switch link. It never
  // authorizes deletion: a pre-existing entry under these names is reported, not cleared or reused.
  const transaction = randomUUID();
  const staging = join(releasesParent, `${NODE_STAGING_PREFIX}${process.pid}-${transaction}`);
  const archivePath = `${staging}.tar.gz`;
  const temporary = join(runtimeParent, `${NODE_SWITCH_PREFIX}${process.pid}-${transaction}`);

  let stagingAnchor: Anchor | undefined;
  let ownArchive: OwnedFile | undefined;
  const verify = (): NodeRuntimeRefusal | undefined =>
    verifyParents(parents) ?? (stagingAnchor === undefined ? undefined : anchorMismatch(stagingAnchor, "staging directory"));
  /**
   * The only removal a failed or cancelled run may do: the archive it created, while every anchor
   * still names the directory this install prepared and the pathname is still that same regular-file
   * inode. The staged tree itself is never removed — a user may have put data in it — and a pathname
   * under a replaced parent is reported as untrusted instead of being touched.
   */
  const settle = (): { readonly cleanup: readonly string[]; readonly recovery: readonly string[] } => {
    const trusted = verify() === undefined;
    const cleanup: string[] = [];
    const recovery: string[] = [];
    if (ownArchive !== undefined) {
      const stats = trusted ? statsOf(ownArchive.path) : undefined;
      if (stats === undefined) {
        if (!trusted) recovery.push(ownArchive.path);
      } else if (
        stats.isSymbolicLink() ||
        !stats.isFile() ||
        stats.dev !== ownArchive.dev ||
        stats.ino !== ownArchive.ino
      ) {
        recovery.push(ownArchive.path);
      } else {
        try {
          remove(ownArchive.path);
        } catch {
          cleanup.push(ownArchive.path);
        }
      }
    }
    if (stagingAnchor !== undefined && (!trusted || statsOf(stagingAnchor.path) !== undefined)) {
      recovery.push(stagingAnchor.path);
    }
    return { cleanup, recovery };
  };
  const cancel = async (detail: string): Promise<NodeRuntimeResult> => {
    const residue = settle();
    return finish({
      ...refuse("NODE_RUNTIME_CANCELLED", detail),
      ...(residue.cleanup.length === 0 ? {} : { cleanup: residue.cleanup }),
      ...(residue.recovery.length === 0 ? {} : { recovery: residue.recovery }),
    });
  };
  const failed = async (result: NodeRuntimeRefusal): Promise<NodeRuntimeResult> => {
    const residue = settle();
    const cleanup = [...new Set([...(result.cleanup ?? []), ...residue.cleanup])];
    const recovery = [...new Set([...(result.recovery ?? []), ...residue.recovery])];
    return finish({
      ...result,
      ...(cleanup.length === 0 ? {} : { cleanup }),
      ...(recovery.length === 0 ? {} : { recovery }),
    });
  };

  try {
    // Nothing that existed before this run is removed: neither a marker nor a name proves a tree is
    // this installer's residue, and a copied recovery tree carries an authentic marker. The inventory
    // is taken before any early refusal, so every outcome reports the same complete recovery set;
    // entries this run relies on are filtered from the report.
    const legacy = legacyRecovery(runtimeParent);
    preserved.push(
      ...readdirSync(releasesParent).map((name) => join(releasesParent, name)),
      ...legacy,
      ...switchRecovery(runtimeParent),
    );

    const current = currentEntry(currentPath);
    if (!("kind" in current)) return finish(current);
    if (current.kind === "other") {
      return finish({
        ...refuse("NODE_RUNTIME_PATH_UNSAFE", `${current.path} is not the owned current link; it is preserved for review`),
        recovery: [current.path],
      });
    }
    if (isAborted(options.signal)) return cancel("the install was cancelled before validation");

    // Idempotence reads only the release the public link names. An unselected generation is never
    // probed, hashed or executed, however healthy its marker claims to be: the selected release's
    // content is the whole reuse decision, and an incomplete one is rebuilt, never replaced. A caller
    // whose own admission already rejected the selection passes `reuse: false`, so nothing of it runs.
    const selected = options.reuse === false ? undefined : selectedReleaseName(current, expectedSha256);
    if (selected !== undefined) {
      const selectedPath = join(releasesParent, selected);
      const published = await publishedState(
        selectedPath,
        target,
        expectedSha256,
        expectedExecutableSha256,
        deadlineMs,
        options.signal,
      );
      const drift = verify();
      if (drift !== undefined) return finish({ ...drift, recovery: [selectedPath] });
      if (typeof published !== "string") return finish(published);
      if (published === "satisfied") {
        inUse.add(selectedPath);
        return finish({
          ok: true,
          status: "satisfied",
          runtime: identityOf(selectedPath, target, expectedSha256),
        });
      }
    }

    // Only a caller that brings the archive source may build a tree; the application keeps the
    // installed-runtime path and refuses here by name (N1, §7.4).
    const fetchArchive = options.fetchArchive;
    const openArchive = options.openArchive;
    if (fetchArchive === undefined || openArchive === undefined) {
      return finish(
        refuse(
          "NODE_RUNTIME_DOWNLOAD_FAILED",
          "no archive source is available to this caller; the owned Node download runs only in the install entry points",
        ),
      );
    }

    // An occupied release name — the selected one included — is preserved: only a distinct, verified
    // tree is switched in, so a consumer never loses the directory it is reading.
    const publication = publicationName(releasesParent, expectedSha256);
    if (publication === undefined) {
      return finish(
        refuse("NODE_RUNTIME_PUBLISH_FAILED", `every release name for ${expectedSha256} is already occupied`),
      );
    }
    const publicationPath = join(releasesParent, publication);
    const publicationRelative = join(NODE_RELEASES_DIR, publication);

    // The transaction names are this run's own, but an existing entry under them is not evidence of
    // that: it is reported rather than adopted, cleared or extracted over.
    if (statsOf(staging) !== undefined || statsOf(archivePath) !== undefined) {
      return finish({
        ...refuse("NODE_RUNTIME_PATH_UNSAFE", `${staging} is already occupied; it is preserved for review`),
        recovery: [staging, archivePath].filter((path) => statsOf(path) !== undefined),
      });
    }

    const anchored = anchorDirectory(staging, "staging directory");
    if ("ok" in anchored) return failed(anchored);
    stagingAnchor = anchored;

    const downloaded = await downloadArchive(
      fetchArchive,
      nodeArchiveUrl(target),
      archivePath,
      options.signal,
      downloadDeadlineMs,
      (owned) => {
        ownArchive = owned;
      },
    );
    if (!downloaded.ok) return failed(downloaded);
    try {
      if (downloaded.sha256 !== expectedSha256) {
        return failed(
          refuse("NODE_RUNTIME_CHECKSUM_MISMATCH", `expected ${expectedSha256}, downloaded ${downloaded.sha256}`),
        );
      }
      if (isAborted(options.signal)) return cancel("the install was cancelled before extraction");

      const beforeExtract = verify();
      if (beforeExtract !== undefined) return failed(beforeExtract);
      options.afterVerified?.(archivePath);
      const afterVerified = verify();
      if (afterVerified !== undefined) return failed(afterVerified);

      const archiveRoot = `node-v${NODE_RUNTIME_PIN.version}-${target}`;
      const extracted = await extractNodeArchive(
        archivePath,
        downloaded.fd,
        downloaded.size,
        staging,
        archiveRoot,
        openArchive,
      );
      if (!extracted.ok) return failed(extracted);
      const afterExtract = verify();
      if (afterExtract !== undefined) return failed(afterExtract);

      const executable = stagedExecutable(staging);
      if (!executable.ok) return failed(executable);
      // The archive digest and the interpreter digest are separate commitments: a correctly fetched
      // archive still cannot execute an interpreter another build supplied.
      if (executable.digest !== expectedExecutableSha256) {
        return failed(
          refuse(
            "NODE_RUNTIME_EXECUTABLE_MISMATCH",
            `expected the committed interpreter ${expectedExecutableSha256}, staged ${executable.digest}`,
          ),
        );
      }
      const npm = npmCliRefusal(staging);
      if (npm !== undefined) return failed(npm);

      // Candidate bytes run only now, after the archive matched its committed digest.
      const probed = await probeNode(join(staging, ...NODE_EXECUTABLE.split("/")), deadlineMs, options.signal);
      if (!probed.ok) return failed(probed);
      if (isAborted(options.signal)) return cancel("the install was cancelled before publication");
      const beforePublish = verify();
      if (beforePublish !== undefined) return failed(beforePublish);

      const marker: NodeMarker = {
        version: NODE_RUNTIME_PIN.version,
        target,
        archiveSha256: expectedSha256,
        executableSha256: executable.digest,
      };
      try {
        writeFileSync(join(staging, NODE_MARKER), `${JSON.stringify(marker)}\n`, { flag: "wx", mode: 0o600 });
      } catch (error) {
        return failed(refuse("NODE_RUNTIME_FAILED", `writing the install marker failed: ${causeOf(error)}`));
      }

      // The publication takes a name that was free when it was chosen; an occupied target is another
      // writer's tree and this call refuses instead of replacing it.
      if (statsOf(publicationPath) !== undefined) {
        return failed(refuse("NODE_RUNTIME_PUBLISH_FAILED", `${publicationPath} was taken by another writer`));
      }
      try {
        await rename(staging, publicationPath);
      } catch (error) {
        return failed(refuse("NODE_RUNTIME_PUBLISH_FAILED", `publishing the verified release failed: ${causeOf(error)}`));
      }
      stagingAnchor = undefined;

      // Revalidate once more after the last await: the rename target must still be the anchored parent.
      const beforeSwitch = verify();
      if (beforeSwitch !== undefined) return failed({ ...beforeSwitch, recovery: [publicationPath] });

      const switched = await switchCurrent(parents, temporary, currentPath, publicationRelative, rename);
      if (switched !== undefined) {
        return failed({
          ...switched,
          recovery: [...new Set([...(switched.recovery ?? []), publicationPath])],
        });
      }

      // Everything below walks the releases parent by pathname, and the switch was the last await:
      // a moved parent now means the public link may name a tree this install never built, so the run
      // refuses, keeps the archive and the release, and reports both instead of reporting success.
      const afterSwitch = verify();
      if (afterSwitch !== undefined) {
        return finish({
          ...afterSwitch,
          recovery: [
            ...new Set([currentPath, publicationPath, ...(ownArchive === undefined ? [] : [ownArchive.path])]),
          ],
        });
      }
      // The release the switch replaced stays complete on disk but is no longer selected; every
      // pre-existing entry is operator cleanup now, so it is reported like the rest.
      const residue = settle();
      return finish({
        ok: true,
        status: "installed",
        runtime: identityOf(publicationPath, target, expectedSha256),
        ...(residue.cleanup.length === 0 ? {} : { cleanup: residue.cleanup }),
        ...(residue.recovery.length === 0 ? {} : { recovery: residue.recovery }),
      });
    } finally {
      try {
        closeSync(downloaded.fd);
      } catch {
        // Extraction never owns the descriptor; a double close is the only failure mode.
      }
    }
  } catch (error) {
    return failed(refuse("NODE_RUNTIME_FAILED", causeOf(error)));
  }
}
