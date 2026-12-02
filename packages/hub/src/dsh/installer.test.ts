import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { dirname, join, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DSH_PACKAGE,
  NPM_CACHE_DIR,
  OLD_PREFIX,
  RUNTIME_DIR,
  STAGING_PREFIX,
  npmCliPath,
  removeResidue,
  runtimeExecutable,
} from "./installer.ts";
import { MANAGED_HOME_MARKER, openManagedHome, resolveManagedHome, type ManagedHome } from "./managed-home.ts";
import { containedDestinations } from "./snapshot.ts";

let base: string;
let home: ManagedHome | undefined;

function managedHome(): ManagedHome {
  if (home === undefined) throw new Error("the managed home was not opened");
  return home;
}

function identityOf(path: string): { readonly dev: number; readonly ino: number; readonly mode: number } {
  const stats = statSync(path);
  return { dev: stats.dev, ino: stats.ino, mode: stats.mode };
}

beforeEach(() => {
  base = mkdtempSync(join(os.tmpdir(), "dsh-installer-"));
  const stateDir = join(base, "state");
  mkdirSync(stateDir);
  const resolved = resolveManagedHome(join(base, "home"), stateDir);
  if (!resolved.ok) throw new Error(resolved.message);
  home = openManagedHome(resolved);
});

afterEach(() => {
  home?.close();
  home = undefined;
  rmSync(base, { recursive: true, force: true });
});

describe("npmCliPath", () => {
  it("derives the POSIX npm CLI from the Node distribution", () => {
    expect(npmCliPath("/opt/node-v24.22.3/bin/node", "linux", (path) => path)).toBe(
      "/opt/node-v24.22.3/lib/node_modules/npm/bin/npm-cli.js",
    );
  });

  it("derives the Windows npm CLI from the Node distribution", () => {
    expect(npmCliPath("C:\\node\\node.exe", "win32", (path) => path)).toBe("C:\\node\\node_modules\\npm\\bin\\npm-cli.js");
  });

  it("derives from the canonical Windows distribution, not a symlinked executable", () => {
    const canonicalize = (path: string): string =>
      path === "C:\\link\\node.exe" ? "C:\\node-v24.22.3\\node.exe" : path;
    expect(npmCliPath("C:\\link\\node.exe", "win32", canonicalize)).toBe(
      "C:\\node-v24.22.3\\node_modules\\npm\\bin\\npm-cli.js",
    );
  });

  it("defaults to the running Node distribution", () => {
    const node = realpathSync(process.execPath);
    const expected =
      process.platform === "win32"
        ? win32.join(win32.dirname(node), "node_modules", "npm", "bin", "npm-cli.js")
        : join(dirname(dirname(node)), "lib", "node_modules", "npm", "bin", "npm-cli.js");
    expect(npmCliPath()).toBe(expected);
  });

  // The real-filesystem fixture assumes the POSIX npm layout; Windows creation also needs privileges.
  it.skipIf(process.platform === "win32")("resolves a symlinked Node executable to its distribution", () => {
    mkdirSync(join(base, "dist", "bin"), { recursive: true });
    writeFileSync(join(base, "dist", "bin", "node"), "");
    symlinkSync(join(base, "dist", "bin", "node"), join(base, "node-link"));

    const node = realpathSync(join(base, "dist", "bin", "node"));
    expect(npmCliPath(join(base, "node-link"))).toBe(
      join(dirname(dirname(node)), "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    );
  });
});

describe("runtimeExecutable", () => {
  it("names the pinned bin.js inside the managed home", () => {
    const executable = runtimeExecutable(managedHome());
    expect(executable).toBe(
      join(managedHome().identity.path, RUNTIME_DIR, "node_modules", DSH_PACKAGE, "lib", "bin.js"),
    );
    expect(containedDestinations(managedHome().identity.path, executable).ok).toBe(true);
  });
});

describe("removeResidue", () => {
  it("removes only staging and old-runtime residue and preserves every other entry", () => {
    const dir = managedHome().identity.path;
    for (const name of [RUNTIME_DIR, NPM_CACHE_DIR, "profiles"]) mkdirSync(join(dir, name));
    writeFileSync(join(dir, ".credentials.yaml"), "token: secret\n", { mode: 0o600 });
    mkdirSync(join(dir, `${STAGING_PREFIX}999`));
    mkdirSync(join(dir, `${OLD_PREFIX}999`));

    const preserved = [".credentials.yaml", NPM_CACHE_DIR, "profiles", RUNTIME_DIR];
    const before = preserved.map((name) => identityOf(join(dir, name)));

    removeResidue(managedHome());

    expect(readdirSync(dir).sort()).toEqual([MANAGED_HOME_MARKER, ...preserved].sort());
    expect(preserved.map((name) => identityOf(join(dir, name)))).toEqual(before);
  });
});
