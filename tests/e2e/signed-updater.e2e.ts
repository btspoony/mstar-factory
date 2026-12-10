import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * The packaged desktop app as the release ships it: one Mach-O and no Node/dsh/hc payload, the
 * updater config and public key a release is verified with, and the TSX capabilities unchanged.
 *
 * Only `nsh package --target macos` builds it, so the file has nothing to assert elsewhere. The
 * release artifacts themselves — the signed manifest, its patch and signature — stay in
 * `tests/release/update-manifest.test.ts`; this checks the app the manifest installs.
 */
const DESKTOP = fileURLToPath(new URL("../../apps/desktop/", import.meta.url));
const OUT = join(DESKTOP, ".nsh/out");
const APP = join(OUT, "Morning Star Factory.app");
const RESOURCES = join(APP, "Contents/Resources/nsh");
/** The first run builds the release host around this app (minutes); a later one reuses it. */
const PACKAGE_TIMEOUT_MS = 600_000;
/** It runs asynchronously: a synchronous child blocks the worker until Vitest gives up on it. */
const execFileAsync = promisify(execFile);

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

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

describe.skipIf(process.platform !== "darwin")("the signed updater's packaged app", () => {
  beforeAll(async () => {
    await execFileAsync("nsh", ["package", "--target", "macos"], { cwd: DESKTOP });
  }, PACKAGE_TIMEOUT_MS);

  it("is one Mach-O with no Node, dsh or hc payload", () => {
    const all = files(APP);
    const macho = all
      .filter((file) => execFileSync("/usr/bin/file", ["-b", file], { encoding: "utf8" }).includes("Mach-O"))
      .map((file) => relative(APP, file));
    expect(macho).toEqual(["Contents/MacOS/MorningStarFactory"]);

    // A payload is a staged runtime or tool, never a word inside a resource: no file is named as one.
    expect(all.map((file) => relative(APP, file)).filter((name) => /(?:^|\/)(?:node|dsh|hc)(?:$|[-._/])/.test(name))).toEqual([]);
  });

  it("carries the updater config and public key a release is verified with", () => {
    const manifest = JSON.parse(readFileSync(join(DESKTOP, "nsh.json"), "utf8")) as DesktopManifest;
    const updater = JSON.parse(readFileSync(join(RESOURCES, "assets/nsh-updater.json"), "utf8")) as PackagedUpdater;
    const app = JSON.parse(readFileSync(join(RESOURCES, "app.json"), "utf8")) as { readonly version: string };
    const lock = JSON.parse(readFileSync(join(DESKTOP, "../../packages/hub/src/release-lock.json"), "utf8")) as { readonly appVersion: string };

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

    // The archive a release uploads carries this identity in its name.
    const arch = ({ arm64: "aarch64", x64: "x86_64" } as Record<string, string | undefined>)[process.arch] ?? process.arch;
    expect(existsSync(join(OUT, `Morning-Star-Factory-${manifest.version}-macos-${arch}.tar.gz`))).toBe(true);
  });

  it("keeps the TSX capabilities", () => {
    expect(JSON.parse(readFileSync(join(RESOURCES, "capabilities.json"), "utf8"))).toEqual({
      network: { hosts: [], http: [] },
      process: { execute: [], exit: false, env: [] },
      fs: { read: [], write: [] },
      statusBar: false,
      clipboard: false,
      picker: false,
      application: true,
      openUrl: false,
      windows: { kinds: ["normal", "overlay"], levels: ["normal", "aboveDock"], max: 2, overlay: true },
    });
  });
});
