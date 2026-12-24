/**
 * The release pipeline's manifest step, proven locally: two tiny whole-app archives go through
 * `nsh update-manifest` with a generated test key, and the signed manifest, its detached
 * signature and the differential patch are checked without a network, a release or the real
 * update secret.
 */
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it } from "vitest";

/** `nsh updater` signs the manifest bytes behind this context, so the signature cannot be
 * replayed as another signed object of the same key (`nsh-updater-0.9.0` `framed`). */
const CONTEXT = Buffer.from("nsh-updater-manifest\0", "utf8");
const BASE_URL = "https://github.com/btspoony/mstar-factory/releases/download/v0.2.0";
const PLATFORM = "macos-aarch64";

interface Delta {
  from: string;
  base: string;
  url: string;
  sha256: string;
  size: number;
  result: string;
}

interface Manifest {
  id: string;
  version: string;
  notes: string;
  platforms: Record<string, { url: string; sha256: string; size: number; deltas: Delta[] }>;
}

/** Runs `nsh` with its own error text, so a missing binary is not a bare spawn failure. */
function nsh(args: string[], cwd?: string): string {
  try {
    return execFileSync("nsh", args, { cwd, encoding: "utf8", stdio: "pipe" });
  } catch (error) {
    const stderr = error instanceof Error && "stderr" in error && Buffer.isBuffer(error.stderr)
      ? error.stderr.toString().trim()
      : "";
    throw new Error(`nsh ${args.join(" ")} failed: ${stderr || String(error)}`);
  }
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** One whole-app archive, named the way `nsh update-manifest` reads its version and platform. */
function archive(assets: string, version: string): string {
  const stage = join(assets, `stage-${version}`);
  const binary = join(stage, "Morning Star Factory.app", "Contents", "MacOS");
  mkdirSync(binary, { recursive: true });
  writeFileSync(join(binary, "mstar-factory"), `#!/bin/sh\necho ${version}\n`);
  const path = join(assets, `Morning-Star-Factory-${version}-${PLATFORM}.tar.gz`);
  execFileSync("tar", ["-czf", path, "-C", stage, "Morning Star Factory.app"]);
  return path;
}

it("signs latest.json and writes a patch from the previous archive locally", () => {
  const root = mkdtempSync(join(tmpdir(), "mstar-release-"));
  try {
    const keys = join(root, "keys");
    mkdirSync(keys);
    // A test-only key: never the release key, which this suite must not need.
    nsh(["keygen", join(keys, "test")]);
    const publicKey = readFileSync(join(keys, "test.pub"), "utf8").trim();

    const app = join(root, "app");
    mkdirSync(app);
    writeFileSync(
      join(app, "nsh.json"),
      JSON.stringify(
        {
          name: "Morning Star Factory",
          id: "dev.42ch.mstar-factory",
          version: "0.2.0",
          updater: { github: "btspoony/mstar-factory", publicKey },
        },
        null,
        2,
      ),
    );
    writeFileSync(join(app, "App.tsx"), "export default function App() {\n  return null;\n}\n");

    const assets = join(root, "assets");
    mkdirSync(assets);
    const previous = archive(assets, "0.1.0");
    const current = archive(assets, "0.2.0");
    const notes = join(root, "notes.md");
    writeFileSync(notes, "What changed in 0.2.0.\n");

    const out = join(root, "out");
    nsh([
      "update-manifest",
      current,
      "--previous",
      previous,
      "--key",
      join(keys, "test.secret"),
      "--notes",
      notes,
      "--entry",
      app,
      "--base-url",
      BASE_URL,
      "-o",
      out,
    ]);

    const manifestPath = join(out, "latest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
    expect(manifest.id).toBe("dev.42ch.mstar-factory");
    expect(manifest.version).toBe("0.2.0");
    expect(manifest.notes).toBe("What changed in 0.2.0.\n");

    // Only the archive's platform key exists; a `uname -m` name would break updater lookup.
    expect(Object.keys(manifest.platforms)).toEqual([PLATFORM]);
    const platform = manifest.platforms[PLATFORM];
    if (!platform) throw new Error(`latest.json has no ${PLATFORM} platform`);
    expect(platform.url).toBe(`${BASE_URL}/Morning-Star-Factory-0.2.0-${PLATFORM}.tar.gz`);
    expect(platform.sha256).toBe(sha256(current));
    expect(platform.size).toBe(statSync(current).size);

    const patch = join(out, `Morning-Star-Factory-0.2.0-${PLATFORM}.from-0.1.0.patch`);
    const [delta] = platform.deltas;
    if (!delta) throw new Error("latest.json offers no delta");
    expect(delta.from).toBe("0.1.0");
    expect(delta.url).toBe(`${BASE_URL}/${basename(patch)}`);
    expect(delta.sha256).toBe(sha256(patch));
    expect(delta.size).toBe(statSync(patch).size);
    // Both digests describe the patched trees, not the archive files: base is the installed
    // 0.1.0 tree and result the 0.2.0 tree the patch yields.
    expect(delta.base).toMatch(/^[0-9a-f]{64}$/);
    expect(delta.result).toMatch(/^[0-9a-f]{64}$/);
    expect(delta.result).not.toBe(delta.base);
    expect(delta.result).not.toBe(sha256(current));

    const signature = Buffer.from(readFileSync(join(out, "latest.json.sig"), "utf8").trim(), "base64");
    expect(signature).toHaveLength(64);
    const key = createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicKey, "base64")]),
      format: "der",
      type: "spki",
    });
    const bytes = readFileSync(manifestPath);
    expect(verify(null, Buffer.concat([CONTEXT, bytes]), key, signature)).toBe(true);
    // The context is what keeps the signature from being valid over bare manifest bytes.
    expect(verify(null, bytes, key, signature)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
