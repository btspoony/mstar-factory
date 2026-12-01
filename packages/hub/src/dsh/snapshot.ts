import { cp } from "node:fs/promises";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DSH_PIN, type DshTarget, type ProfileId, type RunDsh } from "./pin.ts";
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
}

export type PublishResult =
  | { readonly ok: true; readonly warning?: string }
  | { readonly ok: false; readonly reason: string; readonly warning?: string };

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

/** The external validation lock path for one evidence directory. */
export function lockPath(evidenceDir: string): string {
  const key = createHash("sha256").update(resolve(evidenceDir)).digest("hex");
  return join(tmpdir(), `mstar-phase0-${key}.lock`);
}

export interface LockSeams {
  readonly kill?: (pid: number, signal: 0) => unknown;
  readonly readLock?: (path: string) => string;
  readonly writeLock?: (path: string, content: string) => void;
}

export type LockResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * The first validation operation: one lock per evidence directory in the OS temp directory. A lock
 * whose recorded pid is proven dead (ESRCH only) is replaced; anything unverifiable refuses.
 */
export function acquireValidationLock(evidenceDir: string | undefined, seams: LockSeams = {}): LockResult {
  if (evidenceDir === undefined || evidenceDir.length === 0 || !isAbsolute(evidenceDir)) {
    return { ok: false, reason: "VALIDATION_REFUSED: INPUT_INVALID" };
  }
  const lock = lockPath(evidenceDir);
  const readLock = seams.readLock ?? ((path: string) => readFileSync(path, "utf8"));
  const writeLock = seams.writeLock ?? ((path: string, content: string) => writeFileAtomic(path, content));

  if (existsSync(lock)) {
    let recorded: unknown;
    try {
      recorded = JSON.parse(readLock(lock));
    } catch {
      return { ok: false, reason: "VALIDATION_REFUSED: LOCK_UNVERIFIED: unreadable lock content" };
    }
    if (!isPlainObject(recorded) || typeof recorded["pid"] !== "number") {
      return { ok: false, reason: "VALIDATION_REFUSED: LOCK_UNVERIFIED: lock carries no pid" };
    }
    const state = childState(recorded["pid"], seams.kill ?? process.kill);
    if (state === "alive") return { ok: false, reason: "VALIDATION_REFUSED: LOCK_HELD" };
    if (state === "unverified") return { ok: false, reason: "VALIDATION_REFUSED: LOCK_UNVERIFIED: the recorded pid is not proven dead" };
  }

  try {
    writeLock(lock, `${JSON.stringify({ pid: process.pid, startedAt: Date.now() })}\n`);
  } catch (error) {
    return { ok: false, reason: `VALIDATION_REFUSED: LOCK_UNVERIFIED: cannot write the lock: ${causeOf(error)}` };
  }
  return { ok: true };
}

/** Released under the same report-installed rule as the publish marker. */
export function releaseValidationLock(evidenceDir: string): void {
  rmSync(lockPath(evidenceDir), { force: true });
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

/**
 * Startup recovery. Backup-only restores the old generation; an interrupted first publication promotes
 * a verified staging and discards an unverified one; staging is never consumed as current otherwise.
 */
export function recoverSnapshots({ base = HERE }: TransactionPaths = {}): void {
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
 * Publishes one complete generation as a whole directory: stage all four files, verify the staged
 * generation, then rename it into place. A failed second rename is repaired so the caller always
 * sees either the old or the new complete current generation.
 */
export function publishSnapshots(files: Generation, options: TransactionOptions = {}): PublishResult {
  const base = options.base ?? HERE;
  const io = { ...defaultIo, ...options.io };
  const current = join(base, SNAPSHOTS);
  const staging = join(base, STAGING);
  const backup = join(base, BACKUP);

  recoverSnapshots({ base });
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
  if (existsSync(lockPath(evidenceDir))) return { ok: false, reason: "PUBLISH_REFUSED: VALIDATION_LOCKED" };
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
  const pin =
    name === "sdk-closure.json"
      ? document["pin"]
      : isPlainObject(document["$snapshot"])
        ? document["$snapshot"]["pin"]
        : undefined;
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
