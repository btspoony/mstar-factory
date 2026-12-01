import { cp } from "node:fs/promises";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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

export interface PublishOptions extends TransactionPaths {
  /** Seam for the incomplete-generation case; production writes through `writeAtomic`. */
  readonly write?: (dir: string, name: string, content: string) => void;
  /** Seam for the step-5 failure case; production removes the backup with `rmSync`. */
  readonly removeBackup?: (dir: string) => void;
  /** Seam for the rename repair cases; production renames with `renameSync`. */
  readonly io?: { readonly rename?: (from: string, to: string) => void };
}

export type PublishFailure = "RENAME_FAILED" | "RENAME_FAILED_THEN_PROMOTED" | "CURRENT_ABSENT";

export type PublishSnapshotsResult =
  | { readonly ok: true; readonly warning?: string }
  | { readonly ok: false; readonly failure: PublishFailure; readonly cause: string };

export type PublishResult = { readonly ok: true; readonly warning?: string } | { readonly ok: false; readonly reason: string };

/** The evidence marker that keeps a stale go report from being published by an aborted validation. */
export const PUBLISH_BLOCK = ".publish-block";

/** Writes one file through a temporary sibling, and removes that sibling whenever it still exists. */
export function writeAtomic(dir: string, name: string, content: string): void {
  const target = join(dir, name);
  const temp = `${target}.tmp`;
  try {
    writeFileSync(temp, content);
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}

/**
 * Startup recovery. A publication stopped between its two renames leaves a backup and no current;
 * a completed one leaves both. Staging is never consumed as current.
 */
export function recoverSnapshots({ base = HERE }: TransactionPaths = {}): void {
  const current = join(base, SNAPSHOTS);
  const backup = join(base, BACKUP);
  if (!existsSync(current) && existsSync(backup)) renameSync(backup, current);
  else if (existsSync(current) && existsSync(backup)) rmSync(backup, { recursive: true, force: true });
  rmSync(join(base, STAGING), { recursive: true, force: true });
}

/**
 * Publishes one complete generation as a whole directory: stage all four files, verify the staged
 * generation, then rename it into place. A failed second rename is repaired so the caller always
 * sees either the old or the new complete current generation.
 */
export function publishSnapshots(files: Generation, options: PublishOptions = {}): PublishSnapshotsResult {
  const base = options.base ?? HERE;
  const write = options.write ?? writeAtomic;
  const removeBackup = options.removeBackup ?? ((dir: string) => rmSync(dir, { recursive: true, force: true }));
  const rename = options.io?.rename ?? renameSync;
  const causeOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
  const current = join(base, SNAPSHOTS);
  const staging = join(base, STAGING);
  const backup = join(base, BACKUP);

  recoverSnapshots({ base });
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  for (const name of GENERATION_FILES) write(staging, name, files[name]);

  const staged = readdirSync(staging).sort();
  const expected = [...GENERATION_FILES].sort();
  if (staged.join() !== expected.join()) {
    throw new Error(`INCOMPLETE_GENERATION: expected ${expected.join(", ")}, found ${staged.join(", ") || "nothing"}`);
  }

  if (existsSync(current)) {
    try {
      rename(current, backup);
    } catch (error) {
      return { ok: false, failure: "RENAME_FAILED", cause: causeOf(error) };
    }
  }

  try {
    rename(staging, current);
  } catch (error) {
    const cause = causeOf(error);
    if (existsSync(backup)) {
      try {
        rename(backup, current);
        rmSync(staging, { recursive: true, force: true });
        return { ok: false, failure: "RENAME_FAILED", cause };
      } catch (restoreError) {
        try {
          rename(staging, current);
          return { ok: false, failure: "RENAME_FAILED_THEN_PROMOTED", cause: `${cause}; restore failed: ${causeOf(restoreError)}` };
        } catch (promoteError) {
          return { ok: false, failure: "CURRENT_ABSENT", cause: `${cause}; restore failed: ${causeOf(restoreError)}; promote failed: ${causeOf(promoteError)}` };
        }
      }
    }
    try {
      rename(staging, current);
      return { ok: false, failure: "RENAME_FAILED_THEN_PROMOTED", cause };
    } catch (promoteError) {
      return { ok: false, failure: "CURRENT_ABSENT", cause: `${cause}; promote failed: ${causeOf(promoteError)}` };
    }
  }

  try {
    removeBackup(backup);
  } catch (error) {
    return { ok: true, warning: `BACKUP_CLEANUP_FAILED: ${causeOf(error)}` };
  }
  return { ok: true };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readPinned(file: string, name: GenerationFile): string {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`cannot read ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (error) {
    throw new Error(`cannot parse ${name}: ${error instanceof Error ? error.message : String(error)}`);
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

/**
 * The `--publish` gate: a validated evidence directory may be published, and nothing else may.
 * It reads the report and the candidate and never writes either of them.
 */
export function publishCandidate(evidenceDir: string, options: PublishOptions = {}): PublishResult {
  if (existsSync(join(evidenceDir, PUBLISH_BLOCK))) {
    return { ok: false, reason: "PUBLISH_REFUSED: .publish-block is present (a validation run is in progress or did not complete)" };
  }
  let report: unknown;
  try {
    report = JSON.parse(readFileSync(join(evidenceDir, "phase0-report.json"), "utf8"));
  } catch (error) {
    return { ok: false, reason: `PUBLISH_REFUSED: no readable validation report: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!isPlainObject(report) || report["go"] !== true) return { ok: false, reason: "PUBLISH_REFUSED: the validation report is not go: true" };
  const candidate = report["candidate"];
  if (!isPlainObject(candidate) || candidate["complete"] !== true) {
    return { ok: false, reason: "PUBLISH_REFUSED: the validation report does not mark a complete candidate" };
  }

  const dir = join(evidenceDir, "candidate");
  const names = existsSync(dir) ? readdirSync(dir).sort() : [];
  const expected = [...GENERATION_FILES].sort();
  if (names.join() !== expected.join()) {
    return { ok: false, reason: `PUBLISH_REFUSED: candidate holds ${names.join(", ") || "nothing"}` };
  }

  const files = {} as Generation;
  for (const name of GENERATION_FILES) {
    try {
      files[name] = readPinned(join(dir, name), name);
    } catch (error) {
      return { ok: false, reason: `PUBLISH_REFUSED: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  try {
    const published = publishSnapshots(files, options);
    if (!published.ok) return { ok: false, reason: `PUBLISH_FAILED: ${published.failure}: ${published.cause}` };
    return published.warning === undefined ? { ok: true } : { ok: true, warning: published.warning };
  } catch (error) {
    return { ok: false, reason: `PUBLISH_FAILED: ${error instanceof Error ? error.message : String(error)}` };
  }
}
