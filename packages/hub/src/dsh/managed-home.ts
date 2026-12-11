import { randomBytes } from "node:crypto";
import { closeSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, opendirSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type Dir, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  accountHome,
  canonicalPath,
  containedDestinations,
  hasParentSegment,
  HomeOpenError,
  homeIdentity,
  openHome,
  TargetInvalidError,
  verifyHomePath,
  type HomeHandle,
  type HomeIdentity,
} from "./snapshot.ts";

export type ManagedHomeCode =
  | "DSH_HOME_INVALID"
  | "DSH_HOME_FORBIDDEN"
  | "DSH_HOME_ALIASES_STATE_DIR"
  | "DSH_HOME_SYMLINK"
  | "DSH_HOME_NOT_DIRECTORY"
  | "DSH_HOME_NOT_MANAGED"
  | "DSH_HOME_UNWRITABLE"
  | "DSH_HOME_CHANGED";

export interface ManagedHomeResolution {
  readonly ok: true;
  /** Canonical spelling; the directory may not exist yet. */
  readonly path: string;
  /** Present iff the final directory existed at resolution. */
  readonly identity?: HomeIdentity;
  /** The exact ownership observed at resolution, enforced unchanged at open. */
  readonly ownership: "absent" | "empty" | "marked";
}

export type ManagedHomeRefusal = { readonly ok: false; readonly code: ManagedHomeCode; readonly message: string };

/** The ownership marker the Hub writes before any installer or runner mutation. */
export const MANAGED_HOME_MARKER = ".mstar-dsh-home";
export const MANAGED_HOME_MARKER_TEXT = '{"owner":"mstar-hub","version":1}\n';

function causeOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function refuse(code: ManagedHomeCode, message: string): ManagedHomeRefusal {
  return { ok: false, code, message: `${code}: ${message}` };
}

type MarkerState = "valid" | "absent" | "invalid";

const MARKER_BYTES = Buffer.byteLength(MANAGED_HOME_MARKER_TEXT);

/** The ownership state a read error proves, or `undefined` when it is an ordinary I/O failure. */
function ownershipEvidence(error: unknown): MarkerState | undefined {
  const code = codeOf(error);
  return code === "ENOENT" ? "absent" : code === "ENOTDIR" ? "invalid" : undefined;
}

/** A marker of another size, not a regular file, or not holding exactly the Hub's text proves no ownership. */
function markerState(dir: string, reads: OwnershipReadSeams): MarkerState {
  const marker = join(dir, MANAGED_HOME_MARKER);
  let entry: Stats;
  try {
    entry = (reads.lstatMarker ?? lstatSync)(marker);
  } catch (error) {
    const state = ownershipEvidence(error);
    if (state === undefined) throw error;
    return state;
  }
  if (!entry.isFile() || entry.size !== MARKER_BYTES) return "invalid";
  let fd: number;
  try {
    fd = (reads.openMarker ?? ((path) => openSync(path, "r")))(marker);
  } catch (error) {
    const state = ownershipEvidence(error);
    if (state === undefined) throw error;
    return state;
  }
  try {
    const bytes = Buffer.alloc(MARKER_BYTES);
    const read = (reads.readMarker ?? ((handle, buffer) => readSync(handle, buffer, 0, MARKER_BYTES, 0)))(fd, bytes);
    return read === MARKER_BYTES && bytes.toString("utf8") === MANAGED_HOME_MARKER_TEXT ? "valid" : "invalid";
  } finally {
    closeSync(fd);
  }
}

/** Reads at most one entry: ownership only asks whether a directory is populated, never how. */
function hasEntries(dir: string, reads: OwnershipReadSeams): boolean {
  const stream = (reads.openDir ?? opendirSync)(dir);
  try {
    return stream.readSync() !== null;
  } finally {
    stream.closeSync();
  }
}

/** The dev/ino of an existing entry; an absent or unreadable level contributes no evidence. */
function identity(path: string): { readonly dev: number; readonly ino: number } | undefined {
  try {
    const stats = statSync(path);
    return { dev: stats.dev, ino: stats.ino };
  } catch {
    return undefined;
  }
}

/**
 * Whether `path` names `target` or a descendant of it, judged by directory identity. The nearest
 * existing ancestors carry the evidence, so a differently cased spelling of that directory is
 * recognized on a filesystem that folds case.
 */
function sharesAncestor(path: string, target: string): boolean {
  const wanted = identity(target);
  if (wanted === undefined) return false;
  let current = path;
  for (;;) {
    const found = identity(current);
    if (found !== undefined && found.dev === wanted.dev && found.ino === wanted.ino) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/** Whether both spellings name the same existing entry, whatever their case. */
function sharesIdentity(path: string, target: string): boolean {
  const first = identity(path);
  const second = identity(target);
  return first !== undefined && second !== undefined && first.dev === second.dev && first.ino === second.ino;
}

function swapCase(segment: string): string {
  return segment.replace(/[a-z]/gi, (letter) => (letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()));
}

/**
 * The only case-fold evidence available when `~/.dsh` does not exist: an alternate-cased spelling of
 * the existing account home that resolves to the same directory. No evidence means no ruling.
 */
function foldsCase(home: string): boolean {
  const alternate = join(dirname(home), swapCase(basename(home)));
  return alternate !== home && sharesIdentity(home, alternate);
}

/**
 * The segment directly under `home` in `path`, found by identity so a differently cased spelling of
 * the account home still locates it. `undefined` when `path` is not inside `home`.
 */
function firstSegmentInside(path: string, home: string): string | undefined {
  const wanted = identity(home);
  if (wanted === undefined) return undefined;
  let current = path;
  let segment: string | undefined;
  for (;;) {
    const found = identity(current);
    if (found !== undefined && found.dev === wanted.dev && found.ino === wanted.ino) return segment;
    const parent = dirname(current);
    if (parent === current) return undefined;
    segment = basename(current);
    current = parent;
  }
}

/**
 * The managed production home: pure, so every refusal returns before any mutation. `stateDir` is the
 * absolute directory `resolveStateDir` accepted; the home must be disjoint from it in both directions.
 */
export function resolveManagedHome(
  value: string | undefined,
  stateDir: string,
  reads: OwnershipReadSeams = {},
): ManagedHomeResolution | ManagedHomeRefusal {
  if (value === undefined || value.length === 0 || !isAbsolute(value) || hasParentSegment(value)) {
    return refuse(
      "DSH_HOME_INVALID",
      `the managed dsh home must be an absolute path without "..", got ${value === undefined ? "undefined" : JSON.stringify(value)}`,
    );
  }

  let realHome: string;
  try {
    realHome = realpathSync(accountHome());
  } catch (error) {
    return refuse("DSH_HOME_INVALID", `the account home cannot be resolved: ${causeOf(error)}`);
  }

  let path: string;
  let state: string;
  let dotDsh: string;
  try {
    path = canonicalPath(value);
    state = canonicalPath(stateDir);
    dotDsh = canonicalPath(join(realHome, ".dsh"));
  } catch (error) {
    return refuse("DSH_HOME_INVALID", causeOf(error));
  }

  if (sharesIdentity(path, realHome)) {
    return refuse("DSH_HOME_FORBIDDEN", `the managed home cannot be the account home: ${path}`);
  }
  // An ancestor of the account home would chmod and mark a shared parent, including the filesystem root.
  if (sharesAncestor(realHome, path)) {
    return refuse("DSH_HOME_FORBIDDEN", `the managed home cannot contain the account home: ${path}`);
  }
  if (sharesIdentity(path, dotDsh) || sharesAncestor(path, dotDsh)) {
    return refuse("DSH_HOME_FORBIDDEN", `the managed home cannot be dsh's default home: ${path}`);
  }
  if (sharesAncestor(dotDsh, path)) {
    return refuse("DSH_HOME_FORBIDDEN", `the managed home cannot contain dsh's default home: ${path}`);
  }
  if (identity(dotDsh) === undefined) {
    // No inode evidence exists for an absent default home; the exact spelling is still refused, and
    // another casing only when the filesystem itself proves it folds case.
    const first = firstSegmentInside(path, realHome);
    if (first === ".dsh" || (first !== undefined && foldsCase(realHome) && first.toLowerCase() === ".dsh")) {
      return refuse("DSH_HOME_FORBIDDEN", `the managed home cannot be dsh's default home: ${path}`);
    }
  }

  if (containedDestinations(path, state).ok || containedDestinations(state, path).ok) {
    return refuse("DSH_HOME_ALIASES_STATE_DIR", `the managed home must not alias the Hub state directory ${state}: ${path}`);
  }
  if (sharesAncestor(path, state) || sharesAncestor(state, path)) {
    return refuse(
      "DSH_HOME_ALIASES_STATE_DIR",
      `the managed home and the Hub state directory ${state} name the same directory: ${path}`,
    );
  }

  const spelling = resolve(value);
  let entry: Stats | undefined;
  try {
    entry = lstatSync(spelling);
  } catch (error) {
    const code = error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code !== "ENOENT") return refuse("DSH_HOME_INVALID", `${spelling}: ${causeOf(error)}`);
  }

  if (entry?.isSymbolicLink()) {
    return refuse("DSH_HOME_SYMLINK", `the managed home cannot be a symbolic link: ${spelling}`);
  }
  if (entry !== undefined && !entry.isDirectory()) {
    return refuse("DSH_HOME_NOT_DIRECTORY", `the managed home must be a directory: ${spelling}`);
  }
  if (entry !== undefined) {
    let populated: boolean;
    try {
      populated = hasEntries(path, reads);
    } catch (error) {
      const code = ownershipEvidence(error) === undefined ? "DSH_HOME_UNWRITABLE" : "DSH_HOME_INVALID";
      return refuse(code, `${path}: ${causeOf(error)}`);
    }
    if (populated) {
      let marker: MarkerState;
      try {
        marker = markerState(path, reads);
      } catch (error) {
        return refuse("DSH_HOME_UNWRITABLE", `${path}: ${causeOf(error)}`);
      }
      if (marker !== "valid") {
        return refuse(
          "DSH_HOME_NOT_MANAGED",
          `the directory is not empty and carries no valid ${MANAGED_HOME_MARKER}: ${path}`,
        );
      }
    }
    const ownership = populated ? "marked" : "empty";
    return { ok: true, path, ownership, identity: { path, dev: entry.dev, ino: entry.ino } };
  }

  return { ok: true, path, ownership: "absent" };
}

/** The managed-home failure callers branch on; `code` carries the spec's DSH_HOME_* name. */
export class ManagedHomeError extends Error {
  // A field, not a parameter property: `node cli.ts` imports this graph under strip-only type stripping.
  readonly code: ManagedHomeCode;
  /** Cleanup failures and the residue each left behind, when a failure handler could not finish. */
  readonly cleanup?: readonly string[];

  constructor(code: ManagedHomeCode, message: string, cleanup?: readonly string[]) {
    super(message);
    this.name = "ManagedHomeError";
    this.code = code;
    if (cleanup !== undefined && cleanup.length > 0) this.cleanup = cleanup;
  }
}

/** The created, marked home and the descriptor that pins it. */
export interface ManagedHome {
  readonly identity: HomeIdentity;
  /** Present only for an in-process open; a facts-based home has already released its descriptor. */
  readonly handle?: HomeHandle;
  /** Residue this open left behind (e.g. an unremoved temporary marker); the home still opened. */
  readonly cleanup?: readonly string[];
  /** `verifyHomePath(identity)`; a path that no longer names the bound directory throws DSH_HOME_CHANGED. */
  verify(): void;
  /** Idempotent; releases the held descriptor. */
  close(): void;
}

/** The ownership reads, injectable so a test can fail one with a chosen errno under any UID. */
export interface OwnershipReadSeams {
  /** Production is `opendirSync`. */
  readonly openDir?: (dir: string) => Dir;
  /** Production is `lstatSync` on the marker. */
  readonly lstatMarker?: (path: string) => Stats;
  /** Production is `openSync(path, "r")` on the marker. */
  readonly openMarker?: (path: string) => number;
  /** Production is `readSync(fd, bytes, 0, MARKER_BYTES, 0)`. */
  readonly readMarker?: (fd: number, bytes: Buffer) => number;
}

export interface ManagedHomeSeams extends OwnershipReadSeams {
  /** The seam a test uses to observe the handle lifetime; production is `openHome`. */
  readonly open?: (approved: HomeIdentity) => HomeHandle;
  /** The seam a test uses to replace the canonical path right after the staging rename. */
  readonly rename?: (from: string, to: string) => void;
  /** The seam a test uses to fail the atomic marker publication; production is `linkSync`. */
  readonly link?: (from: string, to: string) => void;
  /** The seam a test uses to fail cleanup deterministically; production is `rmSync`. */
  readonly remove?: (path: string, options?: { recursive?: boolean; force?: boolean }) => void;
}

function changed(path: string): ManagedHomeError {
  return new ManagedHomeError("DSH_HOME_CHANGED", `DSH_HOME_CHANGED: ${path} no longer names the resolved directory`);
}

function unwritable(path: string, error: unknown): ManagedHomeError {
  return new ManagedHomeError("DSH_HOME_UNWRITABLE", `DSH_HOME_UNWRITABLE: ${path}: ${causeOf(error)}`);
}

function codeOf(error: unknown): string | undefined {
  return error !== null && typeof error === "object" && "code" in error ? String(error.code) : undefined;
}

function notManaged(path: string): ManagedHomeError {
  return new ManagedHomeError("DSH_HOME_NOT_MANAGED", `DSH_HOME_NOT_MANAGED: ${path} carries no valid ${MANAGED_HOME_MARKER}`);
}

/** Runs one cleanup step, recording its failure and residue instead of masking the classified error. */
function cleanupStep(notes: string[], action: () => void, residue: string): void {
  try {
    action();
  } catch (error) {
    notes.push(`${residue}: ${causeOf(error)}`);
  }
}

function withCleanup(error: ManagedHomeError, notes: readonly string[]): ManagedHomeError {
  const cleanup = [...(error.cleanup ?? []), ...notes];
  return cleanup.length === 0 ? error : new ManagedHomeError(error.code, error.message, cleanup);
}

/** Removes operation-owned state; the seam lets a test fail cleanup deterministically. */
function removePath(path: string, seams: ManagedHomeSeams, options: { recursive?: boolean; force?: boolean }): void {
  if (seams.remove !== undefined) seams.remove(path, options);
  else rmSync(path, options);
}

/**
 * Publishes the ownership marker as complete bytes: an operation-owned temporary file, then one
 * atomic hard link. The final name never holds partial bytes and is never replaced. Publication
 * failure and temporary-file cleanup are independent outcomes: a failed write or link throws, while
 * a published marker returns its cleanup residue so success is not reported as a failure.
 */
function publishMarker(path: string, seams: ManagedHomeSeams): readonly string[] {
  const marker = join(path, MANAGED_HOME_MARKER);
  const temporary = join(path, `${MANAGED_HOME_MARKER}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let classified: ManagedHomeError | undefined;
  try {
    writeFileSync(temporary, MANAGED_HOME_MARKER_TEXT, { flag: "wx", mode: 0o600 });
    (seams.link ?? linkSync)(temporary, marker);
  } catch (error) {
    classified = codeOf(error) === "EEXIST" ? notManaged(path) : unwritable(path, error);
  }
  const notes: string[] = [];
  cleanupStep(notes, () => removePath(temporary, seams, { force: true }), temporary);
  if (classified !== undefined) throw withCleanup(classified, notes);
  return notes;
}

/** Whether the canonical spelling already names an entry; used only to refuse, never as ownership proof. */
function entryAt(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (codeOf(error) === "ENOENT") return false;
    throw error;
  }
}

/**
 * Creates the absent home through a pinned staging directory: the inode is opened before the rename,
 * so the approved identity is the one this call created, not whatever later occupies the spelling.
 */
function createHome(path: string, seams: ManagedHomeSeams): { readonly identity: HomeIdentity; readonly handle: HomeHandle } {
  let staging: string;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    staging = mkdtempSync(join(dirname(path), ".mstar-home-"));
  } catch (error) {
    throw unwritable(path, error);
  }

  let pinned: HomeHandle;
  try {
    if (entryAt(path)) throw changed(path);
    pinned = (seams.open ?? openHome)(homeIdentity(staging));
  } catch (error) {
    const notes: string[] = [];
    cleanupStep(notes, () => removePath(staging, seams, { recursive: true, force: true }), staging);
    const classified =
      error instanceof ManagedHomeError
        ? error
        : error instanceof HomeOpenError
          ? unwritable(path, error.cause ?? error)
          : error instanceof TargetInvalidError
            ? changed(path)
            : unwritable(path, error);
    throw withCleanup(classified, notes);
  }

  try {
    (seams.rename ?? renameSync)(staging, path);
  } catch (error) {
    const notes: string[] = [];
    cleanupStep(notes, () => pinned.close(), `${path} (held descriptor)`);
    cleanupStep(notes, () => removePath(staging, seams, { recursive: true, force: true }), staging);
    const code = codeOf(error);
    const classified = code === "EEXIST" || code === "ENOTEMPTY" || code === "ENOTDIR" ? changed(path) : unwritable(path, error);
    throw withCleanup(classified, notes);
  }

  const identity: HomeIdentity = { path, dev: pinned.identity.dev, ino: pinned.identity.ino };
  return { identity, handle: { ...pinned, identity } };
}

/** Opens the approved directory and rejects a descriptor that names another inode. */
function openApproved(identity: HomeIdentity, seams: ManagedHomeSeams): HomeHandle {
  let handle: HomeHandle;
  try {
    handle = (seams.open ?? openHome)(identity);
  } catch (error) {
    if (error instanceof HomeOpenError) throw unwritable(identity.path, error.cause ?? error);
    if (error instanceof TargetInvalidError) throw changed(identity.path);
    throw unwritable(identity.path, error);
  }
  try {
    const stats = fstatSync(handle.fd);
    if (stats.dev !== identity.dev || stats.ino !== identity.ino) throw changed(identity.path);
  } catch (error) {
    const notes: string[] = [];
    cleanupStep(notes, () => handle.close(), `${identity.path} (held descriptor)`);
    throw withCleanup(error instanceof ManagedHomeError ? error : changed(identity.path), notes);
  }
  return handle;
}

/**
 * Enforces the ownership state observed at resolution: `marked` still requires the exact marker,
 * `empty` still requires no marker and an empty directory, and `absent` is proved by the pinned
 * staging creation. A removed or newly appearing marker, foreign content or a conflict is refused.
 */
function validateOwnership(
  path: string,
  ownership: ManagedHomeResolution["ownership"],
  seams: ManagedHomeSeams,
): boolean {
  let state: MarkerState;
  try {
    state = markerState(path, seams);
  } catch (error) {
    throw unwritable(path, error);
  }
  if (ownership === "marked") {
    if (state !== "valid") throw notManaged(path);
    return false;
  }
  if (state !== "absent") throw notManaged(path);
  if (ownership === "empty") {
    let populated: boolean;
    try {
      populated = hasEntries(path, seams);
    } catch (error) {
      if (ownershipEvidence(error) === undefined) throw unwritable(path, error);
      throw notManaged(path);
    }
    if (populated) throw notManaged(path);
  }
  return true;
}

/** A successful open recorded for one resolution object is the only ownership proof an EEXIST may use. */
const openedResolutions = new WeakMap<ManagedHomeResolution, HomeIdentity>();

// shortcut: portable Node has no openat, so the marker pathname write is re-verified after it lands;
// a non-cooperative writer that replaces the path after this open is outside the guarantee, while
// cooperative app-owned writers use the same identity contract.
export async function openManagedHome(resolved: ManagedHomeResolution, seams: ManagedHomeSeams = {}): Promise<ManagedHome> {
  const path = resolved.path;
  const reopened = openedResolutions.has(resolved);
  const recorded = resolved.identity ?? openedResolutions.get(resolved);
  let identity: HomeIdentity;
  let handle: HomeHandle;
  let created = false;

  if (recorded !== undefined) {
    identity = recorded;
    try {
      verifyHomePath(identity);
    } catch {
      throw changed(path);
    }
    handle = openApproved(identity, seams);
  } else {
    ({ identity, handle } = createHome(path, seams));
    created = true;
  }
  const approved = identity;
  let cleanup: readonly string[] | undefined;

  try {
    // The canonical spelling must still name the pinned inode before anything is mutated.
    if (created) verifyHomePath(approved);
    const writeMarker = validateOwnership(path, reopened ? "marked" : resolved.ownership, seams);
    try {
      fchmodSync(handle.fd, 0o700);
    } catch (error) {
      throw unwritable(path, error);
    }
    if (writeMarker) {
      const notes = publishMarker(path, seams);
      if (notes.length > 0) cleanup = notes;
    }
    verifyHomePath(approved);
    const stats = fstatSync(handle.fd);
    if (stats.dev !== approved.dev || stats.ino !== approved.ino) throw changed(path);
  } catch (error) {
    const notes: string[] = [];
    cleanupStep(notes, () => handle.close(), `${path} (held descriptor)`);
    const classified =
      error instanceof ManagedHomeError ? error : error instanceof TargetInvalidError ? changed(path) : unwritable(path, error);
    throw withCleanup(classified, notes);
  }

  openedResolutions.set(resolved, approved);

  let closed = false;
  return {
    identity: approved,
    ...(cleanup === undefined ? {} : { cleanup }),
    handle,
    verify: () => {
      try {
        verifyHomePath(approved);
      } catch {
        throw changed(path);
      }
    },
    close: () => {
      if (closed) return;
      handle.close();
      // Only a released descriptor is closed; a throwing close stays retryable.
      closed = true;
    },
  };
}
