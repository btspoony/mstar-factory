import { cp } from "node:fs/promises";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
}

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
 * generation, then rename it into place. `snapshots/` is never written file by file.
 */
export function publishSnapshots(files: Generation, options: PublishOptions = {}): void {
  const base = options.base ?? HERE;
  const write = options.write ?? writeAtomic;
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

  if (existsSync(current)) renameSync(current, backup);
  renameSync(staging, current);
  rmSync(backup, { recursive: true, force: true });
}
