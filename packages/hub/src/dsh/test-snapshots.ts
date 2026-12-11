/**
 * Test-only: loads the shipped generation through a temporary snapshot base. `loadGeneration` takes
 * the shared snapshots lock keyed by the `snapshots/` parent, so a test that read the shipped
 * directory would contend with every other parallel worker; copying the four files into the test's
 * own directory keeps the production reader (lock, fail-fast, schema and pin checks) under test while
 * every caller owns a distinct lock slot.
 */
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { configureLockRoot, GENERATION_FILES, loadGeneration, type SnapshotGeneration } from "./snapshot.ts";

const SHIPPED = fileURLToPath(new URL("./snapshots/", import.meta.url));

/** Copies the shipped generation into `<dir>/snapshots` and loads it from there. */
export async function isolatedGeneration(dir: string): Promise<SnapshotGeneration> {
  const snapshots = join(dir, "snapshots");
  const locks = join(dir, "locks");
  mkdirSync(snapshots, { recursive: true });
  mkdirSync(locks, { recursive: true });
  configureLockRoot(locks);
  for (const name of GENERATION_FILES) copyFileSync(join(SHIPPED, name), join(snapshots, name));
  return await loadGeneration({ base: dir });
}
