import { cp } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rowsOf } from "./compare.ts";
import { DSH_PIN, PROFILE_IDS, type DshTarget, type ProfileId, type RunDsh } from "./pin.ts";
import { normalizeDump, serializeTree, type NormalizedTree } from "./yaml.ts";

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

/** Dumps one profile through the `run` seam and returns its normalized tree as JSON text. */
export async function dumpConfig(target: DshTarget, profile: ProfileId, run: RunDsh): Promise<string> {
  return serializeTree(normalizeDump(await run("dump", dumpArgs(profile)), target.dshHome));
}

/** Copies the console profile and its local plug-in fixture into `<dshHome>/profiles/`; idempotent. */
export async function materializeConsoleProfile(dshHome: string): Promise<void> {
  const profile = join(dshHome, "profiles", "factory-console");
  await cp(join(HERE, "profiles", "factory-console"), profile, { recursive: true });
  await cp(join(HERE, "profiles", "factory-console-signin"), join(profile, "signin"), { recursive: true });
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
  readonly readFile: (path: string) => string;
  readonly lock?: SnapshotsLockSeams;
}

export interface SnapshotsLockSeams {
  readonly lockRoot?: string;
  /** Exclusive creation; must throw `EEXIST` when the lock already exists. */
  readonly open?: (path: string) => number;
  readonly writeLock?: (fd: number, text: string) => void;
  readonly close?: (fd: number) => void;
  readonly readLock?: (path: string) => string;
  readonly rm?: (path: string) => void;
}

export type SnapshotsLockPurpose = "load" | "publish" | "recover";

export type SnapshotsLockRelease = { readonly released: boolean; readonly reason?: string };

export type SnapshotsLockOutcome<T> =
  | { readonly ok: true; readonly value: T; readonly release: SnapshotsLockRelease }
  | { readonly ok: false; readonly reason: "SNAPSHOTS_LOCKED"; readonly path: string };

/**
 * The shared lock root: an absolute `MSTAR_LOCK_DIR`, else the passwd home's cache directory.
 * `os.userInfo()` reads the user database, not the process-local `HOME`, so two processes of one
 * user meet on one root; a relative override or an unresolvable user fails closed.
 */
export function lockRoot(): string {
  const override = process.env["MSTAR_LOCK_DIR"];
  if (override !== undefined && override !== "") {
    if (!isAbsolute(override)) throw new Error(`MSTAR_LOCK_DIR must be an absolute path: ${override}`);
    return override;
  }
  let home: string;
  try {
    home = userInfo().homedir;
  } catch (error) {
    throw new Error(`SNAPSHOTS_LOCK_ROOT_UNRESOLVED: ${causeOf(error)}`);
  }
  if (!isAbsolute(home)) throw new Error(`SNAPSHOTS_LOCK_ROOT_UNRESOLVED: the user home is not absolute: ${home}`);
  return join(home, ".cache", "mstar");
}

/**
 * The lock of one transaction slot: the canonical parent directory plus the literal `snapshots`
 * segment, so parent-directory aliases share one slot and every state of `snapshots/` (absent, real,
 * symlink) maps to the same lock. A parent that cannot be resolved fails closed.
 */
export function snapshotsLockPath(snapshotsDir: string, root: string = lockRoot()): string {
  let canonicalParent: string;
  try {
    canonicalParent = realpathSync(dirname(resolve(snapshotsDir)));
  } catch (error) {
    throw new Error(`SNAPSHOTS_LOCK_PATH_UNRESOLVED: ${causeOf(error)}`);
  }
  const key = createHash("sha256").update(join(canonicalParent, SNAPSHOTS)).digest("hex");
  return join(root, `dsh-snapshots-${key}.lock`);
}

/**
 * Runs `body` under the shared snapshots lock. An existing lock always refuses — it is never inspected,
 * deleted or replaced in-process, so a dead holder still blocks until an operator removes it by hand.
 * The lock is released owner-only on every exit path.
 */
export function withSnapshotsLock<T>(
  snapshotsDir: string,
  purpose: SnapshotsLockPurpose,
  body: () => T,
  seams: SnapshotsLockSeams = {},
): SnapshotsLockOutcome<T> {
  const root = seams.lockRoot ?? lockRoot();
  const path = snapshotsLockPath(snapshotsDir, root);
  const owner = randomBytes(16).toString("hex");
  const open = seams.open ?? ((file: string) => openSync(file, "wx"));
  const writeLock = seams.writeLock ?? ((fd: number, text: string) => writeFileSync(fd, text));
  const close = seams.close ?? ((fd: number) => closeSync(fd));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  let fd: number;
  try {
    fd = open(path);
  } catch (error) {
    if (errorCode(error) === "EEXIST") return { ok: false, reason: "SNAPSHOTS_LOCKED", path };
    throw error;
  }
  try {
    writeLock(fd, `${JSON.stringify({ purpose, pid: process.pid, owner })}\n`);
  } catch {
    close(fd);
    // The created lock stays: removing it would let a second writer win after the failed operation.
    return { ok: false, reason: "SNAPSHOTS_LOCKED", path };
  }
  close(fd);
  let value: T;
  try {
    value = body();
  } catch (error) {
    releaseSnapshotsLock(path, owner, seams);
    throw error;
  }
  return { ok: true, value, release: releaseSnapshotsLock(path, owner, seams) };
}

function releaseSnapshotsLock(path: string, owner: string, seams: SnapshotsLockSeams): SnapshotsLockRelease {
  const readLock = seams.readLock ?? ((file: string) => readFileSync(file, "utf8"));
  const rm = seams.rm ?? ((file: string) => rmSync(file, { force: true }));
  let recorded: unknown;
  try {
    recorded = JSON.parse(readLock(path));
  } catch (error) {
    return { released: false, reason: `SNAPSHOTS_LOCK_RELEASE_FAILED: cannot read the lock: ${causeOf(error)}` };
  }
  if (!isPlainObject(recorded) || recorded["owner"] !== owner) return { released: false, reason: "SNAPSHOTS_LOCK_RELEASE_FAILED: NOT_OWNER" };
  try {
    rm(path);
    return { released: true };
  } catch (error) {
    return { released: false, reason: `SNAPSHOTS_LOCK_RELEASE_FAILED: ${causeOf(error)}` };
  }
}

/**
 * Reads the current generation from `snapshots/` only — never staging, never backup — and never writes.
 * The caller must hold the snapshots lock. A missing file, an unreadable one, an invalid composition or
 * a pin other than `DSH_PIN.version` fails closed.
 */
export function readGenerationUnlocked({ base = HERE }: TransactionPaths = {}, io: Partial<GenerationIo> = {}): SnapshotGeneration {
  const readFile = io.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const dir = join(base, SNAPSHOTS);
  const texts = new Map<GenerationFile, string>();
  const missing: GenerationFile[] = [];
  for (const name of GENERATION_FILES) {
    try {
      texts.set(name, readFile(join(dir, name)));
    } catch (error) {
      if (errorCode(error) === "ENOENT") missing.push(name);
      else throw new SnapshotGenerationError("SNAPSHOTS_INVALID", `SNAPSHOTS_INVALID: cannot read ${name}: ${causeOf(error)}`);
    }
  }
  if (missing.length > 0) throw new SnapshotGenerationError("SNAPSHOTS_INCOMPLETE", `SNAPSHOTS_INCOMPLETE: ${missing.join(", ")}`);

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

/**
 * The guard's read: one lock across the four reads, so no publication or recovery can interleave — the
 * ABA and in-place-rewrite windows are removed by exclusion, not detection. A held lock and a failed
 * release fail closed.
 */
export function loadGeneration(paths: TransactionPaths = {}, io: Partial<GenerationIo> = {}): SnapshotGeneration {
  const snapshotsDir = join(paths.base ?? HERE, SNAPSHOTS);
  const locked = withSnapshotsLock(snapshotsDir, "load", () => readGenerationUnlocked(paths, io), io.lock);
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
}

const defaultIo: TransactionIo = {
  rename: (from, to) => renameSync(from, to),
  rm: (path) => rmSync(path, { recursive: true, force: true }),
  mkdir: (path) => mkdirSync(path, { recursive: true }),
  readdir: (path) => (existsSync(path) ? readdirSync(path) : []),
  writeFile: (dir, name, content) => writeAtomic(dir, name, content),
};

export interface TransactionOptions extends TransactionPaths {
  readonly io?: Partial<TransactionIo>;
  readonly lock?: LockSeams;
  readonly snapshotsLock?: SnapshotsLockSeams;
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

/** Writes one file through a temporary sibling, and removes that sibling whenever it still exists. */
function writeFileAtomic(file: string, content: string): void {
  const temp = `${file}.tmp`;
  try {
    writeFileSync(temp, content);
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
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
}

export type LockResult = { readonly ok: true; readonly owner: string } | { readonly ok: false; readonly reason: string };

export type ReleaseResult = { readonly released: boolean; readonly alreadyGone?: boolean; readonly reason?: string };

export type LockKind = "validate" | "publish";

/** The path of the one lock shared by validation and publication, per evidence directory. */
function lockFile(evidenceDir: string): string {
  const key = createHash("sha256").update(resolve(evidenceDir)).digest("hex");
  return join(tmpdir(), `mstar-phase0-${key}.lock`);
}

/** The lock path for one evidence directory; also what the operator inspects by hand. */
export function lockPath(evidenceDir: string): string {
  return lockFile(evidenceDir);
}

const ownedLocks = new Map<string, string>();

function acquireFailure(kind: LockKind, error: unknown): string {
  const prefix = kind === "validate" ? "VALIDATION_REFUSED" : "PUBLISH_REFUSED";
  if (errorCode(error) === "EEXIST") return `${prefix}: ${kind === "validate" ? "LOCK_HELD" : "VALIDATION_LOCKED"}`;
  if (errorCode(error) === "LOCK_METADATA_FAILED") return `${prefix}: LOCK_METADATA_FAILED: ${causeOf(error)}`;
  return `${prefix}: LOCK_UNVERIFIED: ${causeOf(error)}`;
}

/**
 * The first operation of both modes: one atomic exclusive lock (`open(..., "wx")`). An existing lock
 * always refuses; it is never inspected, deleted or replaced here, so two processes cannot both win.
 */
export function acquireLock(evidenceDir: string | undefined, kind: LockKind, seams: LockSeams = {}): LockResult {
  if (evidenceDir === undefined || evidenceDir.length === 0 || !isAbsolute(evidenceDir)) {
    return { ok: false, reason: "VALIDATION_REFUSED: INPUT_INVALID" };
  }
  const lock = lockFile(evidenceDir);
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
 * Owner-only release: the lock is read back and removed only when its recorded owner is this token.
 * A mismatch or an unreadable file removes nothing, and an already-absent lock is `alreadyGone`.
 */
export function releaseLock(owner: string, seams: LockSeams = {}): ReleaseResult {
  const path = ownedLocks.get(owner);
  if (path === undefined) return { released: false, reason: "NOT_OWNER" };
  const readLock = seams.readLock ?? ((file: string) => readFileSync(file, "utf8"));
  const rm = seams.rm ?? ((file: string) => rmSync(file, { force: true }));

  if (!existsSync(path)) {
    ownedLocks.delete(owner);
    return { released: true, alreadyGone: true };
  }
  let recorded: unknown;
  try {
    recorded = JSON.parse(readLock(path));
  } catch {
    return { released: false, reason: "NOT_OWNER" };
  }
  if (!isPlainObject(recorded) || recorded["owner"] !== owner) return { released: false, reason: "NOT_OWNER" };

  try {
    rm(path);
  } catch (error) {
    return { released: false, reason: `RELEASE_FAILED: ${causeOf(error)}` };
  }
  ownedLocks.delete(owner);
  return { released: true };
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
export function recoverSnapshots(paths: TransactionPaths = {}, seams: SnapshotsLockSeams = {}): RecoverResult {
  const base = paths.base ?? HERE;
  const locked = withSnapshotsLock(join(base, SNAPSHOTS), "recover", () => recoverSnapshotsLocked(paths), seams);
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
export function publishSnapshots(files: Generation, options: TransactionOptions = {}): PublishResult {
  const base = options.base ?? HERE;
  const locked = withSnapshotsLock(join(base, SNAPSHOTS), "publish", () => publishSnapshotsLocked(files, options), options.snapshotsLock);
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
export function publishCandidate(evidenceDir: string, options: TransactionOptions = {}): PublishResult {
  const io = { ...defaultIo, ...options.io };
  const lock = acquireLock(evidenceDir, "publish", options.lock);
  if (!lock.ok) return { ok: false, reason: lock.reason };
  let result: PublishResult;
  try {
    result = publishUnderLock(evidenceDir, options, io);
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

function publishUnderLock(evidenceDir: string, options: TransactionOptions, io: TransactionIo): PublishResult {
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
  for (const name of GENERATION_FILES) {
    try {
      files[name] = readPinned(join(candidateDir, name), name);
    } catch (error) {
      return { ok: false, reason: `PUBLISH_REFUSED: ${causeOf(error)}` };
    }
  }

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
    published = publishSnapshots(files, options);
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

function readPinned(file: string, name: GenerationFile): string {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`cannot read ${name}: ${causeOf(error)}`);
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (error) {
    throw new Error(`cannot parse ${name}: ${causeOf(error)}`);
  }
  if (!isPlainObject(document)) throw new Error(`${name} is not a JSON object`);
  const pin = pinOf(document, name);
  if (pin !== DSH_PIN.version) throw new Error(`${name} carries pin ${String(pin)}, expected ${DSH_PIN.version}`);
  return text;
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

export type ChildState = "gone" | "alive" | "unverified";

/** Only `ESRCH` proves a recorded child is gone; a live pid is `alive`, any other error `unverified`. */
export function childState(pid: number, kill: (pid: number, signal: 0) => unknown = process.kill): ChildState {
  try {
    kill(pid, 0);
    return "alive";
  } catch (error) {
    return errorCode(error) === "ESRCH" ? "gone" : "unverified";
  }
}
