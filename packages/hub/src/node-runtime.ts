import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  createReadStream,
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
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
  type Stats,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { createGunzip } from "node:zlib";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { collectTree, isAborted, launchTree, OUTPUT_LIMIT_BYTES, type TreeChild } from "./dsh/process.ts";
import { redact } from "./dsh/redact.ts";

/**
 * The one exact Node release the Hub installs and runs. Version and SHA-256 values were read from
 * nodejs.org's official `SHASUMS256.txt` for v24.23.0 on 2026-12-09; a different build is a manifest
 * edit, never a fallback to whatever a host happens to provide.
 */
export const NODE_RUNTIME_PIN = {
  version: "24.23.0",
  archives: {
    "darwin-arm64": "fceeebf57c1f4f18aa6aa92114e60e3a55fa8a31210fffac52a2886b24a957c6",
    "darwin-x64": "fea7684ed898b204119a840a8283e7062eb61c5a185c1965996d2ebfc36ef666",
    "linux-arm64": "bf65da170e4379961830989f2ae8e56cc537797ff836568da955ea66a267a7fd",
    "linux-x64": "87245483164e626bcc267117435d5642609c53df37a26cc51d9545cc9956b49a",
  },
} as const;

export type NodeRuntimeTarget = keyof typeof NODE_RUNTIME_PIN.archives;

export const NODE_RUNTIME_TARGETS = Object.keys(NODE_RUNTIME_PIN.archives) as readonly NodeRuntimeTarget[];

const NODE_DIST_BASE = `https://nodejs.org/dist/v${NODE_RUNTIME_PIN.version}`;

/** The install unit inside `<state dir>/runtime`, beside the dsh runtime. */
export const NODE_RUNTIME_DIR = "runtime";
/** The public path: an owned link into one complete `releases/<version>-<digest>` directory. */
export const NODE_INSTALL_DIR = "node";
export const NODE_RELEASES_DIR = "releases";
/** Stored by the installer and re-read on every install; a marker alone never reports satisfied. */
export const NODE_MARKER = ".mstar-node-runtime.json";
export const NODE_STAGING_PREFIX = ".node-staging-";
/** Written into a staging tree first, so a later install can prove a leftover is this Hub's. */
export const NODE_STAGING_MARKER = ".mstar-node-staging.json";
export const NODE_SWITCH_PREFIX = ".node-current-";
/** Legacy recovery directories: preserved and reported, never removed by filename. */
export const NODE_OLD_PREFIX = "node.old-";
export const NODE_EXECUTABLE = "bin/node";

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

/** Releases of this exact build, canonical first, that may be probed and selected. */
function reusableReleaseNames(releasesParent: string, archiveSha256: string): readonly string[] {
  const canonical = releaseName(archiveSha256);
  return readdirSync(releasesParent)
    .filter((name) => {
      const published = publishedName(name);
      return published?.version === NODE_RUNTIME_PIN.version && published.archiveSha256 === archiveSha256;
    })
    .sort((left, right) => {
      if (left === right) return 0;
      if (left === canonical) return -1;
      if (right === canonical) return 1;
      return left.localeCompare(right, "en", { numeric: true });
    });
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

export interface NodeRuntimeOptions {
  /** `<MSTAR_HUB_STATE_DIR>`; the runtime root is always `<stateDir>/runtime/node`. */
  readonly stateDir: string;
  readonly signal?: AbortSignal;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly fetchArchive?: ArchiveFetch;
  /**
   * Tests only: the digest of a local fixture archive. Production always compares against the
   * committed manifest, which remains the single source of truth for the release.
   */
  readonly expectedSha256?: string;
  /** Deterministic cleanup-failure seam; production is `rmSync`. */
  readonly remove?: (path: string) => void;
  /** Atomic-publication seam; production is `renameSync` (may be awaited so a test can force overlap). */
  readonly rename?: (from: string, to: string) => void | Promise<void>;
  /**
   * Tests only: runs after the archive digest matched and before extraction, to prove extraction
   * consumes the already-open descriptor rather than the pathname.
   */
  readonly afterVerified?: (archivePath: string) => void;
  readonly probeDeadlineMs?: number;
}

const PROBE_DEADLINE_MS = 5_000;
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

const defaultRemove = (path: string): void => rmSync(path, { recursive: true, force: true });

const defaultFetch: ArchiveFetch = async (url, signal) => {
  const response = await fetch(url, signal === undefined ? {} : { signal });
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  if (response.body === null) throw new Error(`${url} answered without a body`);
  return response.body as unknown as AsyncIterable<Uint8Array>;
};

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
    if (codeOf(error) === "ENOENT") return undefined;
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
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    return refuse("NODE_RUNTIME_FAILED", `creating the state directory ${stateDir} failed: ${causeOf(error)}`);
  }
  const state = anchorDirectory(stateDir, "state directory");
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

/** Inert provenance for an operator; a marker travels with any copy, so it never authorizes deletion. */
interface StagingMarker {
  readonly version: string;
  readonly target: NodeRuntimeTarget;
  readonly archiveSha256: string;
  readonly transaction: string;
  readonly pid: number;
}

function writeStagingMarker(
  staging: string,
  target: NodeRuntimeTarget,
  archiveSha256: string,
  transaction: string,
): void {
  const marker: StagingMarker = {
    version: NODE_RUNTIME_PIN.version,
    target,
    archiveSha256,
    transaction,
    pid: process.pid,
  };
  writeFileSync(join(staging, NODE_STAGING_MARKER), `${JSON.stringify(marker)}\n`, { flag: "wx", mode: 0o600 });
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
 * kernel with its process. The port is derived from the canonical `<state>/runtime` path — SHA-256 of
 * that path, its first 32 bits modulo 12000, offset by 20000 — so every process agrees without a
 * shared file; it is never a privileged port and never in the ephemeral range an outbound connection
 * or a host service is drawn from. Two different runtime paths can hash to the same port: that
 * collision excludes them from installing concurrently and is reported as BUSY, never resolved by
 * inspecting another process or touching its files.
 */
const LEASE_HOST = "127.0.0.1";
const LEASE_PORT_MIN = 20_000;
const LEASE_PORT_SPAN = 12_000;

/** The loopback port one runtime parent's lease binds; exported so tests bind the same derivation. */
export function nodeRuntimeLeasePort(stateDir: string): number {
  const digest = createHash("sha256").update(canonicalRuntimeParent(stateDir)).digest();
  return LEASE_PORT_MIN + (digest.readUInt32BE(0) % LEASE_PORT_SPAN);
}

/** `<state>/runtime` as the OS spells it, resolving whichever leading directories already exist. */
function resolvedRuntimeParent(stateDir: string): string {
  const absolute = resolve(stateDir);
  let probe = absolute;
  const missing = [NODE_RUNTIME_DIR];
  for (;;) {
    try {
      return join(realpathSync(probe), ...missing);
    } catch {
      const parent = dirname(probe);
      if (parent === probe) return join(probe, ...missing);
      missing.unshift(basename(probe));
      probe = parent;
    }
  }
}

/**
 * The lease key for one runtime parent. macOS volumes compare names case-insensitively and
 * normalization-insensitively, so the whole key folds there: `/parent/State` and `/parent/state`
 * derive one lease whether both directories are still missing or one has just been created, which is
 * what stops a first install and its alias from writing one tree at once. A case-sensitive
 * filesystem keeps exact case. The fold can only over-exclude two genuinely distinct directories,
 * which fails closed as BUSY, and never lets an alias through. Exported as the derivation seam
 * because only macOS can exhibit the two-caller case.
 */
export function canonicalRuntimeParent(
  stateDir: string,
  foldCase: boolean = process.platform === "darwin",
): string {
  const parent = resolvedRuntimeParent(stateDir);
  return foldCase ? parent.normalize("NFD").toLowerCase() : parent;
}

/**
 * Binds the lease before the install touches anything. A held port is another installer — in this
 * process or another — and is never a stale entry to clear; a failed listen is a named refusal.
 * The listener only reserves the port: accepted sockets are data nobody asked for, and `close` waits
 * for open sockets, so every connection is destroyed on arrival rather than served or held open.
 */
async function acquireLease(stateDir: string): Promise<Server | NodeRuntimeRefusal> {
  const port = nodeRuntimeLeasePort(stateDir);
  const server = createServer((socket) => socket.destroy());
  const refused = await new Promise<NodeRuntimeRefusal | undefined>((settle) => {
    server.once("error", (error) => {
      settle(
        codeOf(error) === "EADDRINUSE"
          ? refuse(
              "NODE_RUNTIME_BUSY",
              `${LEASE_HOST}:${port} is already bound: an install for ${stateDir} is in flight, or a foreign process holds this derived port; its owner is never inspected or cleaned up`,
            )
          : refuse("NODE_RUNTIME_FAILED", `binding the install lease ${LEASE_HOST}:${port} failed: ${causeOf(error)}`),
      );
    });
    // A failed listen destroys its own handle, so only a bound port returns a live server.
    server.listen({ port, host: LEASE_HOST, exclusive: true }, () => settle(undefined));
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

/**
 * Fetches and classifies the initial response itself: a DNS/TLS/HTTP/body failure or an abort while
 * waiting for the first byte is the same named refusal as a failure mid-stream.
 */
async function downloadArchive(
  fetchArchive: ArchiveFetch,
  url: string,
  destination: string,
  signal: AbortSignal | undefined,
  onCreate: (owned: OwnedFile) => void,
): Promise<Downloaded | NodeRuntimeRefusal> {
  let source: AsyncIterable<Uint8Array>;
  try {
    source = await fetchArchive(url, signal);
  } catch (error) {
    if (isAborted(signal)) return refuse("NODE_RUNTIME_CANCELLED", "the download was cancelled before the response arrived");
    return refuse("NODE_RUNTIME_DOWNLOAD_FAILED", `${url}: ${causeOf(error)}`);
  }
  return streamArchive(source, destination, url, signal, onCreate);
}

/**
 * Streams the archive into a private file, then digests that same open descriptor. The exact inode
 * is handed back before the first byte is written, so a later cleanup can prove what it removes.
 */
async function streamArchive(
  source: AsyncIterable<Uint8Array>,
  destination: string,
  url: string,
  signal: AbortSignal | undefined,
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
  try {
    for await (const chunk of source) {
      if (isAborted(signal)) {
        closeSync(fd);
        return refuse("NODE_RUNTIME_CANCELLED", "the download was cancelled");
      }
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (bytes.length === 0) continue;
      writeSync(fd, bytes);
      size += bytes.length;
    }
  } catch (error) {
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
    const stream = createReadStream(archivePath, {
      fd: archiveFd,
      start: 0,
      end: Math.max(0, archiveSize - 1),
      autoClose: false,
    }).pipe(createGunzip());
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

function identityOf(root: string, target: NodeRuntimeTarget, archiveSha256: string): NodeRuntimeIdentity {
  const [platform, arch] = target.split("-") as [string, string];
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
 * Validates an already published runtime by content: the marker must match the pin, the executable
 * must be the same regular file whose digest the marker recorded, and it must report the exact
 * version. Any disagreement is `incomplete`, so the caller rebuilds from the same exact build.
 */
async function publishedState(
  root: string,
  target: NodeRuntimeTarget,
  archiveSha256: string,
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
    marker.archiveSha256 !== archiveSha256
  ) {
    return "incomplete";
  }
  const executable = join(root, ...NODE_EXECUTABLE.split("/"));
  if (!linkFree(root, executable)) return "incomplete";
  const stats = statsOf(executable);
  if (stats === undefined || !stats.isFile() || !executableMode(stats.mode)) return "incomplete";
  if (fileDigest(executable) !== marker.executableSha256) return "incomplete";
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

  // The lease is bound before anything below creates, renames or removes an entry under the state
  // directory; the finally is the only release path, so even a throw from settlement, an anchor check
  // or report construction leaves the port free for the next install.
  const lease = await acquireLease(options.stateDir);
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
  const expectedSha256 = options.expectedSha256 ?? NODE_RUNTIME_PIN.archives[target];
  const runtimeParent = parents.runtime.path;
  const releasesParent = parents.releases.path;
  const currentPath = nodeRuntimeRoot(options.stateDir);
  // The transaction identity names this publication's own staging tree and switch link. It never
  // authorizes deletion: a pre-existing entry under these names is reported, not cleared or reused.
  const transaction = randomUUID();
  const staging = join(releasesParent, `${NODE_STAGING_PREFIX}${process.pid}-${transaction}`);
  const archivePath = `${staging}.tar.gz`;
  const temporary = join(runtimeParent, `${NODE_SWITCH_PREFIX}${process.pid}-${transaction}`);
  const runtimeIdentity = identityOf(currentPath, target, expectedSha256);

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
    const current = currentEntry(currentPath);
    if (!("kind" in current)) return finish(current);
    if (current.kind === "other") {
      return finish({
        ...refuse("NODE_RUNTIME_PATH_UNSAFE", `${current.path} is not the owned current link; it is preserved for review`),
        recovery: [current.path],
      });
    }

    // Nothing that existed before this run is removed: neither a marker nor a name proves a tree is
    // this installer's residue, and a copied recovery tree carries an authentic marker. Entries this
    // run relies on are filtered from the report; everything else is preserved for an operator.
    const legacy = legacyRecovery(runtimeParent);
    preserved.push(...readdirSync(releasesParent).map((name) => join(releasesParent, name)), ...legacy);
    if (isAborted(options.signal)) return cancel("the install was cancelled before validation");
    const previousPath = current.kind === "link" ? releaseNameOf(current.target) : undefined;
    if (previousPath !== undefined) inUse.add(join(releasesParent, previousPath));

    // Idempotence and crash recovery both read a release's content, never the link or a marker alone,
    // and every probe is followed by an anchor check before its result is reported or selected.
    let reusable: string | undefined;
    for (const name of reusableReleaseNames(releasesParent, expectedSha256)) {
      const candidate = join(releasesParent, name);
      const published = await publishedState(candidate, target, expectedSha256, deadlineMs, options.signal);
      const drift = verify();
      if (drift !== undefined) return finish({ ...drift, recovery: [candidate] });
      if (typeof published !== "string") return finish(published);
      if (published === "satisfied") {
        reusable = name;
        break;
      }
    }

    if (reusable !== undefined) {
      const reusablePath = join(releasesParent, reusable);
      const reusableRelative = join(NODE_RELEASES_DIR, reusable);
      if (current.kind === "link" && current.target === reusableRelative) {
        const drift = verify();
        if (drift !== undefined) return finish({ ...drift, recovery: [currentPath, reusablePath] });
        return finish({ ok: true, status: "satisfied", runtime: runtimeIdentity });
      }
      if (isAborted(options.signal)) return cancel("the install was cancelled after validation");
      const switched = await switchCurrent(parents, temporary, currentPath, reusableRelative, rename);
      if (switched !== undefined) return failed(switched);
      // The switch is the last await: a moved parent now means the public link may point into a tree
      // this install never built, so the run refuses instead of reporting success.
      const drift = verify();
      if (drift !== undefined) return finish({ ...drift, recovery: [currentPath, reusablePath] });
      inUse.add(reusablePath);
      if (previousPath !== undefined) inUse.delete(join(releasesParent, previousPath));
      return finish({ ok: true, status: "installed", runtime: runtimeIdentity });
    }

    // A recovery tree with no usable release is the only surviving runtime: never pathname residue.
    if (current.kind === "none" && legacy.length > 0) {
      return finish({
        ...refuse("NODE_RUNTIME_PUBLISH_FAILED", `a previous runtime is awaiting recovery: ${legacy.join(", ")}`),
        recovery: legacy,
      });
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
    try {
      writeStagingMarker(staging, target, expectedSha256, transaction);
    } catch (error) {
      return failed(refuse("NODE_RUNTIME_FAILED", `writing the staging marker failed: ${causeOf(error)}`));
    }

    const downloaded = await downloadArchive(
      options.fetchArchive ?? defaultFetch,
      nodeArchiveUrl(target),
      archivePath,
      options.signal,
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
      const extracted = await extractNodeArchive(archivePath, downloaded.fd, downloaded.size, staging, archiveRoot);
      if (!extracted.ok) return failed(extracted);
      const afterExtract = verify();
      if (afterExtract !== undefined) return failed(afterExtract);

      const executable = stagedExecutable(staging);
      if (!executable.ok) return failed(executable);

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
      // The release the switch replaced stays complete on disk but is no longer selected; it is
      // operator cleanup now, so it is reported like every other pre-existing entry.
      if (previousPath !== undefined) inUse.delete(join(releasesParent, previousPath));
      const residue = settle();
      return finish({
        ok: true,
        status: "installed",
        runtime: runtimeIdentity,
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
