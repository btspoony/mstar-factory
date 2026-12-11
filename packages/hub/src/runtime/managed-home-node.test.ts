import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { managedHomeFromFacts, prepareManagedHome, runManagedHomeHelper } from "./managed-home-node.ts";

const dirs: string[] = [];

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "mstar-home-node-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("prepares an absent managed home and returns facts, not a descriptor", async () => {
  const root = temp();
  const canonical = realpathSync(root);
  const stateDir = join(canonical, "state");
  mkdirSync(stateDir);
  const dshHome = join(canonical, "home");

  const prepared = await prepareManagedHome({ stateDir, dshHome });

  expect(prepared).toMatchObject({ ok: true, path: dshHome, ownership: "absent" });
  if (!prepared.ok) return;
  expect(prepared.dev).toBeTypeOf("number");
  expect(prepared.ino).toBeTypeOf("number");

  const home = managedHomeFromFacts(prepared);
  expect(home.identity).toEqual({ path: dshHome, dev: prepared.dev, ino: prepared.ino });
  // The facts-based home has no descriptor to release, and verify still checks the bound path.
  expect(home.handle).toBeUndefined();
  expect(() => home.verify()).not.toThrow();
  home.close();
});

it("refuses a symlinked home before creating anything", async () => {
  const root = temp();
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const target = join(root, "target");
  mkdirSync(target);
  const link = join(root, "home");
  symlinkSync(target, link);

  const prepared = await prepareManagedHome({ stateDir, dshHome: link });

  expect(prepared).toMatchObject({ ok: false, code: "DSH_HOME_SYMLINK" });
});

it("runs the boundary as a child process and returns only JSON facts", async () => {
  const root = temp();
  const canonical = realpathSync(root);
  const stateDir = join(canonical, "state");
  mkdirSync(stateDir);
  const dshHome = join(canonical, "home");

  const prepared = await runManagedHomeHelper({ stateDir, dshHome });

  expect(prepared).toMatchObject({ ok: true, path: dshHome, ownership: "absent" });
  if (!prepared.ok) return;
  expect(JSON.parse(JSON.stringify(prepared))).toEqual(prepared);
});
