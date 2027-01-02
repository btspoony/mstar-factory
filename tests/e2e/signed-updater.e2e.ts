import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * The app `nsh package --target macos --sign -` builds locally: its exact file set (one executable, two
 * plists, three JSON configs, the app's bytecode, its Dock icon and one imported runtime asset),
 * the updater config and public key a
 * release is verified with, and the unchanged TSX capabilities.
 *
 * The release workflow re-signs, notarizes and staples this bundle and builds its own archive
 * from the stapled copy, so this is not the published artifact. The signed manifest's signature
 * and patch checks stay in `tests/release/update-manifest.test.ts`; this file additionally proves
 * the packaged archive is keyed as `macos-<arch>` in a manifest built with a throwaway key.
 */
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DESKTOP = fileURLToPath(new URL("../../apps/desktop/", import.meta.url));
const OUT = join(DESKTOP, ".nsh/out");
const APP = join(OUT, "Morning Star Factory.app");
const RESOURCES = join(APP, "Contents/Resources/nsh");
/** The updater's platform key for this host: `nsh` maps `arm64` to `aarch64`, `x64` to `x86_64`. */
const ARCH = ({ arm64: "aarch64", x64: "x86_64" } as Record<string, string | undefined>)[process.arch] ?? process.arch;
/** The first run builds the release host around this app (up to 30 minutes); a later one reuses it. */
const PACKAGE_TIMEOUT_MS = 1_800_000;
/** It runs asynchronously: a synchronous child blocks the worker until Vitest gives up on it. */
const execFileAsync = promisify(execFile);

/** Streams live logs without `maxBuffer`; a non-zero exit, signal or spawn error rejects clearly. */
// The e2e tsconfig lib predates ES2024, so `Promise.withResolvers` is unavailable here.
function packageApp(): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("nsh", ["package", "--target", "macos", "--sign", "-"], { cwd: DESKTOP, stdio: "inherit" });
    child.on("error", (error) => reject(new Error(`nsh package failed to spawn: ${error.message}`)));
    child.on("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(signal ? `nsh package killed by signal ${signal}` : `nsh package exited with code ${code}`));
    });
  });
}

interface PackagedUpdater {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly build: number;
  readonly github: string;
  readonly publicKey: string;
}

interface DesktopManifest {
  readonly name: string;
  readonly id: string;
  readonly version: string;
  readonly build: number;
  readonly updater: { readonly github: string; readonly publicKey: string };
}

interface UpdateManifest {
  readonly platforms: Record<string, { readonly sha256: string; readonly size: number }>;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

/**
 * The files a packaged app may hold: the one executable, the two plists, the three JSON configs,
 * the app's bytecode, the Dock icon and the status-helmet asset the app imports. An extra path
 * is a payload — a renamed runtime, a bundled JS tool, a script or an archive — and fails the
 * comparison.
 */
const EXPECTED_FILES = [
  "Contents/Info.plist", "Contents/MacOS/MorningStarFactory", "Contents/Resources/AppIcon.icns",
  "Contents/Resources/nsh/app.json", "Contents/Resources/nsh/assets/assets/status-helmet.svg", "Contents/Resources/nsh/assets/nsh-updater.json",
  "Contents/Resources/nsh/bundle.nshc", "Contents/Resources/nsh/capabilities.json", "Contents/_CodeSignature/CodeResources",
];

describe.skipIf(process.platform !== "darwin")("the signed updater's packaged app", () => {
  beforeAll(async () => {
    if (process.env.MSTAR_E2E_SKIP_PACKAGE === "1") {
      // The workflow packaged the app and archive in an earlier step; fail loudly if either is missing.
      const manifest = readJson<DesktopManifest>(join(DESKTOP, "nsh.json"));
      const archive = join(OUT, `Morning-Star-Factory-${manifest.version}-macos-${ARCH}.tar.gz`);
      if (!existsSync(APP) || !existsSync(archive)) {
        throw new Error(`MSTAR_E2E_SKIP_PACKAGE=1 but the packaged app or archive is missing (expected ${APP} and ${archive})`);
      }
      return;
    }
    await packageApp();
  }, PACKAGE_TIMEOUT_MS);

  it("holds one executable and only its plists, JSON configs and bytecode", () => {
    const all = files(APP).map((file) => relative(APP, file)).sort();
    expect(all).toEqual([...EXPECTED_FILES].sort());

    // Content, not names: a renamed binary is still a Mach-O, and only the app's own may exist.
    const macho = all.filter((name) =>
      execFileSync("/usr/bin/file", ["-b", join(APP, name)], { encoding: "utf8" }).includes("Mach-O"),
    );
    expect(macho).toEqual(["Contents/MacOS/MorningStarFactory"]);

    for (const name of ["Contents/Resources/nsh/app.json", "Contents/Resources/nsh/capabilities.json", "Contents/Resources/nsh/assets/nsh-updater.json"]) {
      expect(() => readJson(join(APP, name))).not.toThrow();
    }
    for (const name of ["Contents/Info.plist", "Contents/_CodeSignature/CodeResources"]) {
      execFileSync("/usr/bin/plutil", ["-lint", join(APP, name)]);
    }
    expect(statSync(join(APP, "Contents/Resources/nsh/bundle.nshc")).size).toBeGreaterThan(0);

    for (const name of all.filter((name) => name !== "Contents/MacOS/MorningStarFactory")) {
      expect(statSync(join(APP, name)).mode & 0o111, name).toBe(0);
    }
    expect(all.filter((name) => /(?:^|\/)(?:node|dsh|hc)(?:$|[-._/])/.test(name))).toEqual([]);
  });

  it("carries the updater config and public key a release is verified with", () => {
    const manifest = readJson<DesktopManifest>(join(DESKTOP, "nsh.json"));
    const updater = readJson<PackagedUpdater>(join(RESOURCES, "assets/nsh-updater.json"));
    const app = readJson<{ readonly version: string }>(join(RESOURCES, "app.json"));
    const lock = readJson<{ readonly appVersion: string }>(join(DESKTOP, "../../packages/hub/src/release-lock.json"));

    expect(updater).toEqual({
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      build: manifest.build,
      github: manifest.updater.github,
      publicKey: manifest.updater.publicKey,
    });
    // The key clients trust is the one committed, and the lock names the same app release.
    expect(readFileSync(join(DESKTOP, "keys/update.pub"), "utf8").trim()).toBe(manifest.updater.publicKey);
    expect(app.version).toBe(manifest.version);
    expect(lock.appVersion).toBe(manifest.version);

    // The local archive `nsh package` writes carries the same identity in its name (the release
    // workflow rebuilds its own from the stapled app; nothing here proves that artifact).
    expect(existsSync(join(OUT, `Morning-Star-Factory-${manifest.version}-macos-${ARCH}.tar.gz`))).toBe(true);
  });

  it(`generates a signed manifest keyed by macos-${ARCH} from the packaged archive`, async () => {
    const manifest = readJson<DesktopManifest>(join(DESKTOP, "nsh.json"));
    const archive = join(OUT, `Morning-Star-Factory-${manifest.version}-macos-${ARCH}.tar.gz`);
    expect(existsSync(archive)).toBe(true);

    const temp = mkdtempSync(join(tmpdir(), "mstar-updater-"));
    try {
      // A test-only key: never the release key, which this suite must not need.
      await execFileAsync("nsh", ["keygen", join(temp, "test")]);
      // nsh update-manifest requires --key to match the entry's updater.publicKey, so the
      // throwaway key is paired with a temp copy of the desktop entry.
      const entry = join(temp, "entry");
      mkdirSync(entry);
      copyFileSync(join(DESKTOP, "App.tsx"), join(entry, "App.tsx"));
      const publicKey = readFileSync(join(temp, "test.pub"), "utf8").trim();
      writeFileSync(join(entry, "nsh.json"), JSON.stringify({ ...manifest, updater: { ...manifest.updater, publicKey } }, null, 2));
      const notes = join(temp, "notes.md");
      writeFileSync(notes, `- Test notes for ${manifest.version}\n`);
      const out = join(temp, "out");
      const args = [
        "update-manifest", archive, "--entry", entry, "--notes", notes,
        "--base-url", `https://github.com/btspoony/mstar-factory/releases/download/v${manifest.version}`,
        "--key", join(temp, "test.secret"), "-o", out,
      ];
      await execFileAsync("nsh", args, { cwd: ROOT });

      const generated = readJson<UpdateManifest>(join(out, "latest.json"));
      // Only the archive's platform key exists; a `uname -m` name would break updater lookup.
      expect(Object.keys(generated.platforms)).toEqual([`macos-${ARCH}`]);
      const platform = generated.platforms[`macos-${ARCH}`];
      if (!platform) throw new Error(`latest.json has no macos-${ARCH} platform`);
      expect(platform.sha256).toBe(createHash("sha256").update(readFileSync(archive)).digest("hex"));
      expect(platform.size).toBe(statSync(archive).size);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }, 120_000);

  it("keeps the TSX capabilities", () => {
    expect(readJson(join(RESOURCES, "capabilities.json"))).toEqual({
      network: { hosts: [], http: [] },
      process: { execute: [], exit: false, env: [] },
      fs: { read: ["${dataDir}"], write: ["${dataDir}"] },
      statusBar: false,
      clipboard: true,
      picker: false,
      application: true,
      openUrl: { schemes: ["http", "https"] },
      windows: { kinds: ["normal", "overlay"], levels: ["normal", "aboveDock"], max: 2, overlay: true },
    });
  });
});
