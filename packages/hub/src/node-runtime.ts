import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  createReadStream,
  existsSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
  type Stats,
} from "node:fs";
import { createGunzip } from "node:zlib";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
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
export const NODE_INSTALL_DIR = "node";
/** Stored by the installer and re-read on every install; a marker alone never reports satisfied. */
export const NODE_MARKER = ".mstar-node-runtime.json";
export const NODE_LOCK = ".node-install.lock";
export const NODE_STAGING_PREFIX = ".node-staging-";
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
  | "NODE_RUNTIME_CLEANUP_FAILED"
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
  /** Atomic-publication seam; production is `renameSync`. */
  readonly rename?: (from: string, to: string) => void;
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

function readable(error: unknown, path: string): string {
  return `${path}: ${causeOf(error)}`;
}

function statsOf(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if (codeOf(error) === "ENOENT") return undefined;
    throw error;
  }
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

interface Lock {
  readonly token: string;
}

/** The runtime parent holds one exclusive install lease; `EEXIST` means another installer owns it. */
function acquireLock(
  runtimeParent: string,
  remove: (path: string) => void,
): Lock | NodeRuntimeRefusal {
  const path = join(runtimeParent, NODE_LOCK);
  const token = randomUUID();
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    if (codeOf(error) === "EEXIST") {
      return refuse(
        "NODE_RUNTIME_BUSY",
        `${path} is held by another installer; verify that no installer is running before removing a confirmed stale lock`,
      );
    }
    return refuse("NODE_RUNTIME_FAILED", `creating ${path} failed: ${causeOf(error)}`);
  }
  try {
    writeFileSync(fd, token);
  } catch (error) {
    closeSync(fd);
    try {
      remove(path);
    } catch {
      // The lease remains as the caller's residue; the primary refusal is the write failure.
    }
    return refuse("NODE_RUNTIME_FAILED", `initializing ${path} failed: ${causeOf(error)}`);
  }
  closeSync(fd);
  return { token };
}

/** Removes only the lease this call proves it owns; a foreign lock is left untouched. */
function releaseLock(runtimeParent: string, token: string, remove: (path: string) => void): string | undefined {
  const path = join(runtimeParent, NODE_LOCK);
  let current: string;
  try {
    current = readFileSync(path, "utf8");
  } catch (error) {
    return codeOf(error) === "ENOENT" ? undefined : path;
  }
  if (current !== token) return undefined;
  try {
    remove(path);
    return undefined;
  } catch {
    return path;
  }
}

function withLeaseResidue(result: NodeRuntimeResult, path: string | undefined): NodeRuntimeResult {
  if (path === undefined) return result;
  const cleanup = result.cleanup ?? [];
  const merged = cleanup.includes(path) ? cleanup : [...cleanup, path];
  if (result.ok) return { ...result, cleanup: merged };
  return { ...result, message: `${result.message}; releasing the owner lease failed`, cleanup: merged };
}

/** Best-effort removal of this call's own paths; the survivors are the reported cleanup. */
function removeOwned(
  paths: readonly string[],
  remove: (path: string) => void,
): readonly string[] {
  const kept: string[] = [];
  for (const path of paths) {
    try {
      remove(path);
    } catch {
      kept.push(path);
    }
  }
  return kept;
}

interface Downloaded {
  readonly ok: true;
  readonly sha256: string;
}

/** Streams the archive to a private staging file while hashing; nothing is extracted before it matches. */
async function streamArchive(
  source: AsyncIterable<Uint8Array>,
  destination: string,
  signal: AbortSignal | undefined,
): Promise<Downloaded | NodeRuntimeRefusal> {
  const hash = createHash("sha256");
  let fd: number;
  try {
    fd = openSync(destination, "wx", 0o600);
  } catch (error) {
    return refuse("NODE_RUNTIME_FAILED", `creating ${destination} failed: ${causeOf(error)}`);
  }
  try {
    for await (const chunk of source) {
      if (isAborted(signal)) return refuse("NODE_RUNTIME_CANCELLED", "the download was cancelled");
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(bytes);
      writeSync(fd, bytes);
    }
  } catch (error) {
    if (isAborted(signal)) return refuse("NODE_RUNTIME_CANCELLED", "the download was cancelled");
    return refuse("NODE_RUNTIME_DOWNLOAD_FAILED", causeOf(error));
  } finally {
    closeSync(fd);
  }
  if (isAborted(signal)) return refuse("NODE_RUNTIME_CANCELLED", "the download was cancelled");
  return { ok: true, sha256: hash.digest("hex") };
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

/** Creates missing parents one segment at a time, refusing any existing ancestor that is not a directory. */
function makeParents(root: string, rel: string): NodeRuntimeRefusal | undefined {
  const parts = rel.split("/");
  parts.pop();
  let current = root;
  for (const part of parts) {
    current = join(current, part);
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

/** A link may only name a target that stays inside the extracted root. */
function linkTarget(rel: string, link: string): string | undefined {
  if (link === "" || link.includes("\0") || link.includes("\\") || isAbsolute(link) || /^[A-Za-z]:/.test(link)) {
    return undefined;
  }
  const resolved = normalize(join(dirname(rel), link));
  if (resolved === ".." || resolved.startsWith("../") || resolved.includes("/../")) return undefined;
  return resolved;
}

/**
 * Extracts the verified archive into an empty staging root, accepting only the expected root
 * directory with regular files, directories and relative links. A streamed gunzip keeps memory flat
 * even for the ~120 MB interpreter; entry bytes are written as they arrive.
 */
async function extractNodeArchive(
  archivePath: string,
  staging: string,
  expectedRoot: string,
): Promise<{ readonly ok: true } | NodeRuntimeRefusal> {
  mkdirSync(staging, { mode: 0o700 });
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
    const stream = createReadStream(archivePath).pipe(createGunzip());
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
          const parents = makeParents(staging, header.rel);
          if (parents !== undefined) return parents;
          const destination = join(staging, ...header.rel.split("/"));
          if (header.kind === "directory") {
            const stats = statsOf(destination);
            if (stats === undefined) {
              mkdirSync(destination, { mode: header.mode });
              chmodSync(destination, header.mode);
            } else if (stats.isSymbolicLink() || !stats.isDirectory()) {
              return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `${destination} is not a directory`);
            } else chmodSync(destination, header.mode);
          } else if (header.kind === "symlink") {
            const target = linkTarget(header.rel, header.link);
            if (target === undefined) {
              return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `${header.rel} links outside the archive root`);
            }
            try {
              symlinkSync(header.link, destination);
            } catch (error) {
              return refuse("NODE_RUNTIME_ARCHIVE_UNSAFE", `creating the link ${destination} failed: ${causeOf(error)}`);
            }
          } else {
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
 * Installs and publishes the one exact Node build under `<stateDir>/runtime/node`. An already valid
 * runtime is reported satisfied without a download; a changed, corrupt or missing one is rebuilt from
 * the same verified archive. The lease, staging and publication are one unit, and no candidate byte
 * is ever executed before its SHA-256 matches the committed value.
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

  const remove = options.remove ?? defaultRemove;
  const rename = options.rename ?? renameSync;
  const deadlineMs = options.probeDeadlineMs ?? PROBE_DEADLINE_MS;
  const runtimeParent = join(options.stateDir, NODE_RUNTIME_DIR);
  const root = join(runtimeParent, NODE_INSTALL_DIR);
  const staging = join(runtimeParent, `${NODE_STAGING_PREFIX}${process.pid}`);
  const archivePath = `${staging}.tar.gz`;
  const own = (): readonly string[] => [staging, archivePath];

  try {
    mkdirSync(runtimeParent, { recursive: true, mode: 0o700 });
  } catch (error) {
    return refuse("NODE_RUNTIME_FAILED", `creating ${runtimeParent} failed: ${causeOf(error)}`);
  }

  const lock = acquireLock(runtimeParent, remove);
  if ("ok" in lock) return lock;
  const expectedSha256 = options.expectedSha256 ?? NODE_RUNTIME_PIN.archives[target];
  const runtimeIdentity = identityOf(root, target, expectedSha256);
  const finish = (result: NodeRuntimeResult): NodeRuntimeResult =>
    withLeaseResidue(result, releaseLock(runtimeParent, lock.token, remove));
  const cancel = (detail: string): NodeRuntimeResult => {
    const cleanup = removeOwned(own(), remove);
    return finish({ ...refuse("NODE_RUNTIME_CANCELLED", detail), ...(cleanup.length === 0 ? {} : { cleanup }) });
  };

  try {
    // A published root that is a link or not a directory is never followed or replaced silently.
    const rootStats = statsOf(root);
    if (rootStats !== undefined) {
      if (rootStats.isSymbolicLink()) {
        return finish(refuse("NODE_RUNTIME_PATH_UNSAFE", `${root} is a symbolic link`));
      }
      if (!rootStats.isDirectory()) {
        return finish(refuse("NODE_RUNTIME_PATH_UNSAFE", `${root} is not a directory`));
      }
    }

    // Any staging entry from a crashed installer is this Hub's own; only this call may remove it.
    const leftovers = readdirSync(runtimeParent).filter((name) => name.startsWith(NODE_STAGING_PREFIX));
    if (leftovers.length > 0) {
      const kept = removeOwned(
        leftovers.map((name) => join(runtimeParent, name)),
        remove,
      );
      if (kept.length > 0) {
        return finish({
          ...refuse("NODE_RUNTIME_CLEANUP_FAILED", `staging residue could not be removed: ${kept.join(", ")}`),
          cleanup: kept,
        });
      }
    }
    if (isAborted(options.signal)) return cancel("the install was cancelled before validation");

    // Idempotence is proved by content, never by the marker or the directory alone.
    if (rootStats !== undefined) {
      const published = await publishedState(root, target, expectedSha256, deadlineMs, options.signal);
      if (typeof published !== "string") return finish(published);
      if (published === "satisfied") {
        const aged = readdirSync(runtimeParent)
          .filter((name) => name.startsWith(NODE_OLD_PREFIX))
          .map((name) => join(runtimeParent, name));
        const cleanup = removeOwned(aged, remove);
        return finish({
          ok: true,
          status: "satisfied",
          runtime: runtimeIdentity,
          ...(cleanup.length === 0 ? {} : { cleanup }),
        });
      }
      if (isAborted(options.signal)) return cancel("the install was cancelled after validation");
    }

    // An old copy with no published root is the only surviving runtime: never automatic residue.
    const awaitingRecovery =
      rootStats === undefined
        ? readdirSync(runtimeParent)
            .filter((name) => name.startsWith(NODE_OLD_PREFIX))
            .map((name) => join(runtimeParent, name))
        : [];
    if (awaitingRecovery.length > 0) {
      return finish({
        ...refuse(
          "NODE_RUNTIME_PUBLISH_FAILED",
          `a previous runtime is awaiting recovery: ${awaitingRecovery.join(", ")}`,
        ),
        recovery: awaitingRecovery,
      });
    }

    const source = (options.fetchArchive ?? defaultFetch)(nodeArchiveUrl(target), options.signal);
    const downloaded = await streamArchive(await source, archivePath, options.signal);
    if (!downloaded.ok) {
      return finish({ ...downloaded, ...(removeOwned(own(), remove).length === 0 ? {} : { cleanup: removeOwned(own(), remove) }) });
    }
    if (downloaded.sha256 !== expectedSha256) {
      const cleanup = removeOwned(own(), remove);
      return finish({
        ...refuse(
          "NODE_RUNTIME_CHECKSUM_MISMATCH",
          `expected ${expectedSha256}, downloaded ${downloaded.sha256}`,
        ),
        ...(cleanup.length === 0 ? {} : { cleanup }),
      });
    }
    if (isAborted(options.signal)) return cancel("the install was cancelled before extraction");

    const archiveRoot = `node-v${NODE_RUNTIME_PIN.version}-${target}`;
    const extracted = await extractNodeArchive(archivePath, staging, archiveRoot);
    if (!extracted.ok) {
      const cleanup = removeOwned(own(), remove);
      return finish({ ...extracted, ...(cleanup.length === 0 ? {} : { cleanup }) });
    }
    const executable = stagedExecutable(staging);
    if (!executable.ok) {
      const cleanup = removeOwned(own(), remove);
      return finish({ ...executable, ...(cleanup.length === 0 ? {} : { cleanup }) });
    }

    // Candidate bytes run only now, after the archive matched its committed digest.
    const probed = await probeNode(join(staging, ...NODE_EXECUTABLE.split("/")), deadlineMs, options.signal);
    if (!probed.ok) {
      const cleanup = removeOwned(own(), remove);
      return finish({ ...probed, ...(cleanup.length === 0 ? {} : { cleanup }) });
    }
    if (isAborted(options.signal)) return cancel("the install was cancelled before publication");

    const marker: NodeMarker = {
      version: NODE_RUNTIME_PIN.version,
      target,
      archiveSha256: expectedSha256,
      executableSha256: executable.digest,
    };
    try {
      writeFileSync(join(staging, NODE_MARKER), `${JSON.stringify(marker)}\n`, { flag: "wx", mode: 0o600 });
    } catch (error) {
      const cleanup = removeOwned(own(), remove);
      return finish({
        ...refuse("NODE_RUNTIME_FAILED", `writing the install marker failed: ${causeOf(error)}`),
        ...(cleanup.length === 0 ? {} : { cleanup }),
      });
    }

    // Publish atomically: the previous root is movable and disposable, the staged tree becomes the root.
    const oldDir = join(runtimeParent, `${NODE_OLD_PREFIX}${process.pid}`);
    let previous = false;
    if (existsSync(root)) {
      try {
        rename(root, oldDir);
        previous = true;
      } catch (error) {
        const cleanup = removeOwned(own(), remove);
        return finish({
          ...refuse("NODE_RUNTIME_PUBLISH_FAILED", `moving the previous runtime failed: ${causeOf(error)}`),
          ...(cleanup.length === 0 ? {} : { cleanup }),
        });
      }
    }
    try {
      rename(staging, root);
    } catch (error) {
      let detail = causeOf(error);
      let recovery: readonly string[] = [];
      if (previous) {
        try {
          rename(oldDir, root);
        } catch (rollback) {
          recovery = [oldDir];
          detail += `; the previous runtime is preserved at ${oldDir}: ${causeOf(rollback)}`;
        }
      }
      const cleanup = removeOwned(own(), remove);
      return finish({
        ...refuse("NODE_RUNTIME_PUBLISH_FAILED", `publishing the staged runtime failed: ${detail}`),
        ...(cleanup.length === 0 ? {} : { cleanup }),
        ...(recovery.length === 0 ? {} : { recovery }),
      });
    }

    // The publication is atomic and complete; an abort can no longer undo a usable runtime.
    const residue = [...removeOwned([archivePath], remove), ...(previous ? removeOwned([oldDir], remove) : [])];
    return finish({
      ok: true,
      status: "installed",
      runtime: runtimeIdentity,
      ...(residue.length === 0 ? {} : { cleanup: residue }),
    });
  } catch (error) {
    const cleanup = removeOwned(own(), remove);
    return finish({
      ...refuse("NODE_RUNTIME_FAILED", causeOf(error)),
      ...(cleanup.length === 0 ? {} : { cleanup }),
    });
  }
}
