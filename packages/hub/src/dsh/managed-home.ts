import { chmodSync, existsSync, fstatSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
  accountHome,
  canonicalPath,
  containedDestinations,
  hasParentSegment,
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
  /** The directory as the resolver observed it; absent when the path did not exist. */
  readonly identity?: HomeIdentity;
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

/** A marker that is not a regular file or does not hold exactly the Hub's text proves no ownership. */
function markerValid(dir: string): boolean {
  const marker = join(dir, MANAGED_HOME_MARKER);
  try {
    if (!lstatSync(marker).isFile()) return false;
    return readFileSync(marker, "utf8") === MANAGED_HOME_MARKER_TEXT;
  } catch {
    return false;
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

/**
 * The managed production home: pure, so every refusal returns before any mutation. `stateDir` is the
 * absolute directory `resolveStateDir` accepted; the home must be disjoint from it in both directions.
 */
export function resolveManagedHome(
  value: string | undefined,
  stateDir: string,
): ManagedHomeResolution | ManagedHomeRefusal {
  if (value === undefined || value.length === 0 || !isAbsolute(value) || hasParentSegment(value)) {
    return refuse(
      "DSH_HOME_INVALID",
      `MSTAR_DSH_HOME must be an absolute path without "..", got ${value === undefined ? "undefined" : JSON.stringify(value)}`,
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

  if (path === realHome) return refuse("DSH_HOME_FORBIDDEN", `the managed home cannot be the account home: ${path}`);
  if (path === dotDsh || path.startsWith(`${dotDsh}${sep}`)) {
    return refuse("DSH_HOME_FORBIDDEN", `the managed home cannot be dsh's default home: ${path}`);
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
    let names: string[];
    try {
      names = readdirSync(path);
    } catch (error) {
      return refuse("DSH_HOME_INVALID", `${path}: ${causeOf(error)}`);
    }
    if (names.length > 0 && !markerValid(path)) {
      return refuse(
        "DSH_HOME_NOT_MANAGED",
        `the directory is not empty and carries no valid ${MANAGED_HOME_MARKER}: ${path}`,
      );
    }
  }

  if (entry === undefined) return { ok: true, path };
  return { ok: true, path, identity: { path, dev: entry.dev, ino: entry.ino } };
}

/** The managed-home failure callers branch on; `code` carries the spec's DSH_HOME_* name. */
export class ManagedHomeError extends Error {
  // A field, not a parameter property: `node cli.ts` imports this graph under strip-only type stripping.
  readonly code: ManagedHomeCode;

  constructor(code: ManagedHomeCode, message: string) {
    super(message);
    this.name = "ManagedHomeError";
    this.code = code;
  }
}

/** The created, marked home and the descriptor that pins it. */
export interface ManagedHome {
  readonly identity: HomeIdentity;
  readonly handle: HomeHandle;
  /** `verifyHomePath(identity)`; a path that no longer names the bound directory throws DSH_HOME_CHANGED. */
  verify(): void;
  /** Idempotent; releases the held descriptor. */
  close(): void;
}

export interface ManagedHomeSeams {
  /** The seam a test uses to observe the handle lifetime; production is `openHome`. */
  readonly open?: (approved: HomeIdentity) => HomeHandle;
}

function changed(path: string): ManagedHomeError {
  return new ManagedHomeError("DSH_HOME_CHANGED", `DSH_HOME_CHANGED: ${path} no longer names the resolved directory`);
}

function unwritable(path: string, error: unknown): ManagedHomeError {
  return new ManagedHomeError("DSH_HOME_UNWRITABLE", `DSH_HOME_UNWRITABLE: ${path}: ${causeOf(error)}`);
}

/** The directory as it exists now; absent or unreadable is no identity at all. */
function observedIdentity(path: string): HomeIdentity | undefined {
  try {
    return homeIdentity(path);
  } catch {
    return undefined;
  }
}

/**
 * Whether an entry that appeared after resolution may still be this Hub's own creation: our marker,
 * or nothing at all. Anything else is foreign and is never chmod'ed or marked.
 */
function adoptable(dir: string): boolean {
  if (markerValid(dir)) return true;
  try {
    return readdirSync(dir).length === 0;
  } catch {
    return false;
  }
}

/**
 * Creates, marks and tightens the resolved home, then binds it to a held descriptor. A directory
 * resolved but no longer present under that spelling is refused before anything is written.
 */
export function openManagedHome(resolved: ManagedHomeResolution, seams: ManagedHomeSeams = {}): ManagedHome {
  const path = resolved.path;
  const before = observedIdentity(path);
  const approved = resolved.identity;
  if (approved === undefined) {
    if (before !== undefined && !adoptable(path)) throw changed(path);
  } else if (before === undefined || before.dev !== approved.dev || before.ino !== approved.ino) {
    throw changed(path);
  }

  try {
    // mkdir's mode never applies to an existing directory, so the chmod is unconditional.
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
    const marker = join(path, MANAGED_HOME_MARKER);
    if (!existsSync(marker)) writeFileSync(marker, MANAGED_HOME_MARKER_TEXT, { flag: "wx", mode: 0o600 });
  } catch (error) {
    throw unwritable(path, error);
  }

  let identity: HomeIdentity;
  let handle: HomeHandle;
  try {
    identity = homeIdentity(path);
    handle = (seams.open ?? openHome)(identity);
  } catch (error) {
    throw error instanceof TargetInvalidError ? changed(path) : unwritable(path, error);
  }
  try {
    const stats = fstatSync(handle.fd);
    if (stats.dev !== identity.dev || stats.ino !== identity.ino) throw changed(path);
  } catch (error) {
    handle.close();
    throw error instanceof ManagedHomeError ? error : changed(path);
  }

  let closed = false;
  return {
    identity,
    handle,
    verify: () => {
      try {
        verifyHomePath(identity);
      } catch {
        throw changed(path);
      }
    },
    close: () => {
      if (closed) return;
      closed = true;
      handle.close();
    },
  };
}
