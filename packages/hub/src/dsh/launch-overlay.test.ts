import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { contractsFor, overlayRows as parseOverlayRows } from "./contract.ts";
import { materializeOverlay, validateOverlay, type LaunchComposition } from "./launch-overlay.ts";
import { PROFILE_PATCHES } from "./snapshot.ts";
import { isolatedGeneration } from "./test-snapshots.ts";
import { loadOverlay } from "./yaml.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "launch-overlay-"));
  dirs.push(dir);
  return dir;
}

const PLUGIN = fileURLToPath(new URL("./profiles/factory-carrier-plugin.ts", import.meta.url));

/** The tracked headless overlay copied into the test directory and the admission it validates against. */
async function tracked(dir: string): Promise<(plugin: string) => LaunchComposition | null> {
  const patch = PROFILE_PATCHES.headless;
  if (patch === null) throw new Error("the tracked headless profile is missing");
  const overlay = join(dir, "foreman-headless.yml");
  writeFileSync(overlay, readFileSync(patch, "utf8"));
  const generation = await isolatedGeneration(dir);
  const contracts = contractsFor(generation);
  const normative = parseOverlayRows(loadOverlay(readFileSync(patch, "utf8")));
  return (plugin) => validateOverlay(overlay, generation.snapshots.headless, contracts.headless, normative, plugin);
}

describe("overlay plugin row name", () => {
  it("materializes the link at the declared relative name", async () => {
    const dir = newDir();
    const composition = (await tracked(dir))(PLUGIN);
    if (composition === null) throw new Error("the tracked overlay must admit the shipped plugin entry");

    const readyDir = join(dir, "ready");
    mkdirSync(readyDir, { recursive: true, mode: 0o700 });
    expect(materializeOverlay(composition, readyDir)).toEqual({ patch: join(readyDir, "overlay.yml") });

    // The child resolves the row's literal `./factory-carrier-plugin.ts` in this directory.
    const link = join(readyDir, "factory-carrier-plugin.ts");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(link, "utf8")).toBe(readFileSync(PLUGIN, "utf8"));
  });

  it("refuses an entry whose basename cannot satisfy the declared row name", async () => {
    const dir = newDir();
    const validate = await tracked(dir);
    const renamed = join(dir, "carrier.ts");
    writeFileSync(renamed, readFileSync(PLUGIN));
    expect(validate(PLUGIN)).not.toBeNull();
    expect(validate(renamed)).toBeNull();
  });
});
