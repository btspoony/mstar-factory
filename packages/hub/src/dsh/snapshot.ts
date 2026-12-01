import { cp, mkdir, writeFile } from "node:fs/promises";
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

/** Writes the frozen snapshot for one profile; only a go run calls this. */
export async function generateSnapshot(profile: ProfileId, normalized: string): Promise<string> {
  const file = join(HERE, "snapshots", `${profile}.json`);
  const document = { $snapshot: { pin: DSH_PIN.version, profile }, config: JSON.parse(normalized) as NormalizedTree };
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, serializeTree(document));
  return file;
}
