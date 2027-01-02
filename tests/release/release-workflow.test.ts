/**
 * The release workflow's gates, exercised as they run: each step's own `run` script is extracted
 * from `.github/workflows/release.yml` and executed under bash with stubbed external tools, so a
 * failed lookup, a wrong update key, an exposed incomplete release or a leaked credential path
 * cannot pass while the workflow text merely looks right.
 */
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const WORKFLOWS = fileURLToPath(new URL("../../.github/workflows/", import.meta.url));
const WORKFLOW = join(WORKFLOWS, "release.yml");
const LINES = readFileSync(WORKFLOW, "utf8").split("\n");
const STEP = /^      - (?:name|uses): /;
const WORKFLOW_FILES = ["release.yml", "ci.yml", "macos.yml"];
const APP = "apps/desktop/.nsh/out/Morning Star Factory.app";

/** Every `node-version:` value a workflow sets up, so the workflows can be held to one Node. */
function nodeVersions(file: string): string[] {
  return [...readFileSync(join(WORKFLOWS, file), "utf8").matchAll(/^\s*node-version:\s*(\S+)\s*$/gm)]
    .map((match) => match[1] ?? "");
}

/** Every `install-nsh` `version:` value a workflow pins, so the workflows can be held to one NSH. */
function nshVersions(file: string): string[] {
  const lines = readFileSync(join(WORKFLOWS, file), "utf8").split("\n");
  const pins: string[] = [];
  let uses = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!/^\s*(?:-\s+)?uses:\s*\.\/\.github\/actions\/install-nsh(?:\s|#|$)/.test(line)) continue;
    uses += 1;
    const usesIndent = line.indexOf("uses:");
    let withIndent = -1;
    let childIndent = -1;
    const blockPins: string[] = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j] ?? "";
      if (next.trim() === "" || next.trimStart().startsWith("#")) continue;
      const indent = next.length - next.trimStart().length;
      if (withIndent === -1) {
        if (indent < usesIndent) break;
        if (indent === usesIndent && /^\s*with:\s*(?:#.*)?$/.test(next)) {
          withIndent = indent;
        }
        continue;
      }
      if (indent <= withIndent) break;
      if (childIndent === -1) childIndent = indent;
      if (indent !== childIndent) continue;
      const version = /^\s*version:\s*(\S+)\s*(?:#.*)?$/.exec(next);
      if (version?.[1]) {
        blockPins.push(version[1]);
      }
    }
    expect(blockPins.length, `${file} install-nsh block #${uses} version pins`).toBe(1);
    pins.push(blockPins[0]!);
  }
  expect(pins.length, `${file} install-nsh version pins`).toBe(uses);
  return pins;
}

function stepStart(name: string): number {
  return LINES.findIndex((line) => line === `      - name: ${name}`);
}

function stepBlock(name: string): string[] {
  const start = stepStart(name);
  if (start === -1) throw new Error(`no step named ${name}`);
  let end = start + 1;
  while (end < LINES.length && !STEP.test(LINES[end] ?? "")) end += 1;
  return LINES.slice(start, end);
}

/** The step's `run: |` script with the workflow's own indentation removed. */
function runOf(name: string): string {
  const block = stepBlock(name);
  const run = block.indexOf("        run: |");
  if (run === -1) throw new Error(`no run block in ${name}`);
  const body: string[] = [];
  for (const line of block.slice(run + 1)) {
    if (line.trim() !== "" && line.length - line.trimStart().length < 10) break;
    body.push(line.slice(10));
  }
  return body.join("\n");
}

const RUN_GATE = runOf("Read and check the release version");
const RUN_VERIFY = runOf("Verify the signed manifest with the release public key");
const RUN_PUBLISH = runOf("Publish the release assets");
const RUN_CLEANUP = runOf("Remove the temporary credentials and keychain");
const RUN_SECRETS = runOf("Fail closed on missing secrets");
const RUN_PACKAGE = runOf("Package, sign, notarize, staple and assess the app");
const RUN_BUNDLE = runOf("Check packaged bundle compliance");
const RUN_ARCHIVE = runOf("Archive the stapled app");
const RUN_MANIFEST = runOf("Generate the signed manifest and the differential patch");

interface Result {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface Fixture {
  root: string;
  run: (script: string, env?: Record<string, string>) => Result;
  stub: (name: string, body: string) => void;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "mstar-workflow-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  return {
    root,
    stub(name: string, body: string) {
      const path = join(bin, name);
      writeFileSync(path, body);
      chmodSync(path, 0o755);
    },
    run(script: string, env: Record<string, string> = {}) {
      const file = join(root, "step.sh");
      writeFileSync(file, script);
      return spawnSync("/bin/bash", [file], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          GITHUB_ENV: join(root, "github-env"),
          RUNNER_TEMP: root,
          ...env,
        },
      });
    },
  };
}

function withFixture<R>(f: Fixture, fn: (f: Fixture) => R): R {
  try {
    return fn(f);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
}

function writeApp(root: string, version: string, lock: string = version): void {
  const dir = join(root, "apps/desktop");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "nsh.json"), JSON.stringify({ version }));
  const hub = join(root, "packages/hub/src");
  mkdirSync(hub, { recursive: true });
  writeFileSync(join(hub, "release-lock.json"), JSON.stringify({ appVersion: lock }));
}

function envFile(root: string): string {
  return existsSync(join(root, "github-env")) ? readFileSync(join(root, "github-env"), "utf8") : "";
}

/** `gh` for the version gate: log every call, answer the release list from the environment.
 * `--exclude-drafts` returns the published-only set; the plain list includes drafts. */
const GH_LIST_STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$GH_LOG"
if [ "$1 $2" = "release list" ]; then
  case "$*" in
    *--exclude-drafts*) printf '%s' "\${GH_PUBLISHED_TAGS-$GH_TAGS}" ;;
    *) printf '%s' "$GH_TAGS" ;;
  esac
  exit "\${GH_STATUS:-0}"
fi
exit 0
`;

interface GateCase {
  name: string;
  tag: string;
  version: string;
  tags: string;
  publishedTags?: string;
  lock?: string;
  lookupStatus?: number;
  exit: number;
  prev?: string;
}

it("fails closed on a failed release lookup and enforces strict semver", () => {
  const cases: GateCase[] = [
    { name: "first release", tag: "v0.1.0", version: "0.1.0", tags: "", exit: 0 },
    { name: "newer than the previous release", tag: "v0.2.1", version: "0.2.1", tags: "v0.2.0\nv0.1.0", exit: 0, prev: "v0.2.0" },
    { name: "lookup failure is not a first release", tag: "v0.2.1", version: "0.2.1", tags: "", lookupStatus: 1, exit: 1 },
    { name: "retries the current tag", tag: "v0.2.0", version: "0.2.0", tags: "v0.2.0", exit: 0 },
    { name: "older than the previous release", tag: "v0.1.5", version: "0.1.5", tags: "v0.2.0", exit: 1 },
    // The embedded release lock names the version the signed app displays: a tag and manifest
    // that agree with each other but not the lock must stop before packaging.
    { name: "a stale release lock", tag: "v0.2.1", version: "0.2.1", lock: "0.2.0", tags: "v0.2.0", exit: 1 },
    // A higher draft is not a release: the published tag stays the patch base, and the run is
    // not refused against a version nobody can download.
    { name: "a higher draft is not the patch base", tag: "v0.2.1", version: "0.2.1", tags: "v0.9.0\nv0.2.0", publishedTags: "v0.2.0", exit: 0, prev: "v0.2.0" },
    { name: "older than a newer published release on retry", tag: "v0.2.0", version: "0.2.0", tags: "v0.3.0\nv0.2.0", exit: 1 },
    { name: "non-semver tag", tag: "v1.2", version: "1.2", tags: "v0.2.0", exit: 1 },
    { name: "leading zero in the core version", tag: "v01.2.0", version: "01.2.0", tags: "v0.2.0", exit: 1 },
    { name: "empty prerelease identifier", tag: "v0.2.1-rc..1", version: "0.2.1-rc..1", tags: "v0.2.0", exit: 1 },
    { name: "leading zero in a numeric prerelease identifier", tag: "v0.2.1-rc.01", version: "0.2.1-rc.01", tags: "v0.2.0", exit: 1 },
    { name: "prerelease of an older core", tag: "v0.2.0-rc.1", version: "0.2.0-rc.1", tags: "v0.2.0", exit: 1 },
    { name: "release newer than its prerelease", tag: "v0.2.0", version: "0.2.0", tags: "v0.2.0-rc.1", exit: 0, prev: "v0.2.0-rc.1" },
    { name: "numeric prerelease identifiers order numerically", tag: "v0.2.1-rc.10", version: "0.2.1-rc.10", tags: "v0.2.1-rc.2", exit: 0, prev: "v0.2.1-rc.2" },
  ];
  for (const testCase of cases) {
    withFixture(fixture(), (f) => {
      writeApp(f.root, testCase.version, testCase.lock);
      f.stub("gh", GH_LIST_STUB);
      const result = f.run(RUN_GATE, {
        GITHUB_REF_NAME: testCase.tag,
        GH_LOG: join(f.root, "gh.log"),
        GH_TAGS: testCase.tags,
        GH_PUBLISHED_TAGS: testCase.publishedTags ?? testCase.tags,
        GH_STATUS: String(testCase.lookupStatus ?? 0),
      });
      expect(result.status, `${testCase.name}: ${result.stderr}`).toBe(testCase.exit);
      if (testCase.exit !== 0) {
        expect(envFile(f.root), `${testCase.name} must not export a release identity`).not.toContain("TAG=");
      } else {
        expect(envFile(f.root)).toContain(`TAG=${testCase.tag}`);
        expect(envFile(f.root)).toContain(`VERSION=${testCase.version}`);
        if (testCase.prev) {
          expect(envFile(f.root)).toContain(`PREV_TAG=${testCase.prev}`);
        } else {
          expect(envFile(f.root)).not.toContain("PREV_TAG=");
        }
      }
      if (testCase.lookupStatus === 1) expect(result.stdout).toContain("Could not list releases");
    });
  }
}, 60_000);

/** Writes the committed `.pub`, the client-trusted `nsh.json` key and a manifest into a fixture tree. */
function signedManifest(root: string, publicKey: Buffer, manifest: Buffer, configured: Buffer = publicKey): void {
  mkdirSync(join(root, "apps/desktop/keys"), { recursive: true });
  mkdirSync(join(root, "release-assets"), { recursive: true });
  writeFileSync(join(root, "apps/desktop/keys/update.pub"), `${publicKey.toString("base64")}\n`);
  writeFileSync(join(root, "apps/desktop/nsh.json"), JSON.stringify({ updater: { publicKey: configured.toString("base64") } }));
  writeFileSync(join(root, "release-assets/latest.json"), manifest);
}

function rawPublicKey(): { publicKey: Buffer; privateKey: KeyObject } {
  const pair = generateKeyPairSync("ed25519");
  const der = pair.publicKey.export({ format: "der", type: "spki" });
  return { publicKey: der.subarray(12), privateKey: pair.privateKey };
}

it("verifies the manifest with the app's configured public key", () => {
  withFixture(fixture(), (f) => {
    const pair = rawPublicKey();
    const manifest = Buffer.from(JSON.stringify({ id: "dev.42ch.mstar-factory", version: "0.2.1" }, null, 2));
    signedManifest(f.root, pair.publicKey, manifest);
    const framed = Buffer.concat([Buffer.from("nsh-updater-manifest\0", "utf8"), manifest]);
    writeFileSync(join(f.root, "release-assets/latest.json.sig"), `${sign(null, framed, pair.privateKey).toString("base64")}\n`);

    const good = f.run(RUN_VERIFY);
    expect(good.status, good.stderr).toBe(0);
    expect(good.stdout).toContain("verifies with the configured update public key");

    // A different valid key must not pass: this is the wrong-secret release the review found.
    signedManifest(f.root, rawPublicKey().publicKey, manifest);
    const wrongKey = f.run(RUN_VERIFY);
    expect(wrongKey.status).toBe(1);
    expect(wrongKey.stderr).toContain("does not verify");

    // The signature must cover these exact manifest bytes.
    signedManifest(f.root, pair.publicKey, Buffer.concat([manifest, Buffer.from("\n")]));
    expect(f.run(RUN_VERIFY).status).toBe(1);

    // Clients trust nsh.json, so a committed .pub that disagrees must fail closed. The signature
    // is valid for the .pub here; only the divergence can reject it.
    signedManifest(f.root, pair.publicKey, manifest, rawPublicKey().publicKey);
    const disagreement = f.run(RUN_VERIFY);
    expect(disagreement.status).toBe(1);
    expect(disagreement.stderr).toContain("differ");
  });
}, 60_000);

/** `gh` for publication: `isDraft`, `assets` and the published tag list come from the
 * environment; `--exclude-drafts` answers the published-only set. */
const GH_PUBLISH_STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$GH_LOG"
if [ "$1 $2" = "release list" ]; then
  case "$*" in
    *--exclude-drafts*) printf '%s\\n' "\${GH_PUBLISHED_TAGS-$GH_TAGS}" ;;
    *) printf '%s\\n' "$GH_TAGS" ;;
  esac
  exit "\${GH_LIST_STATUS:-0}"
fi
if [ "$1 $2" = "release view" ]; then
  case "$*" in
    *isDraft*)
      if [ "$GH_STATE" = "absent" ]; then echo "release not found" >&2; exit 1; fi
      printf '%s\\n' "$GH_DRAFT"
      exit 0 ;;
    *assets*)
      printf '%s\\n' "$GH_ASSETS"
      exit 0 ;;
  esac
fi
exit 0
`;

interface PublishCase {
  name: string;
  state: "absent" | "draft" | "published";
  draft?: string;
  assets?: string;
  tags?: string;
  publishedTags?: string;
  listStatus?: number;
  exit: number;
}

it("publishes only a stubbed, complete, draft release and refuses a published one", () => {
  const assetNames = ["app-0.2.1-macos-aarch64.tar.gz", "latest.json", "latest.json.sig", "app-0.2.1-macos-aarch64.from-0.2.0.patch"];
  const assets = assetNames.join("\n");
  const cases: PublishCase[] = [
    { name: "creates a draft, uploads and verifies, then publishes", state: "absent", exit: 0 },
    { name: "retries a draft in place", state: "draft", draft: "true", exit: 0 },
    { name: "refuses an already published release", state: "published", draft: "false", exit: 1 },
    { name: "refuses to publish a release missing an asset", state: "absent", assets: "latest.json\nlatest.json.sig", exit: 1 },
    // Two tags landed together under the run-wide concurrency group: the newer one published
    // first, so the older run must not move `latest` back to itself.
    { name: "refuses to move latest backward after a newer release published", state: "draft", draft: "true", tags: "v0.3.0\nv0.2.1", publishedTags: "v0.3.0\nv0.2.1", exit: 1 },
    // A higher draft does not block this tag: only a published release owns `latest`.
    { name: "ignores a higher draft", state: "draft", draft: "true", tags: "v0.9.0\nv0.2.1", publishedTags: "", exit: 0 },
    { name: "fails closed when the published set cannot be listed", state: "draft", draft: "true", listStatus: 1, exit: 1 },
  ];
  for (const testCase of cases) {
    withFixture(fixture(), (f) => {
      const dir = join(f.root, "release-assets");
      mkdirSync(dir);
      for (const name of assetNames) writeFileSync(join(dir, name), "asset");
      writeFileSync(join(f.root, "release-notes.md"), "- notes\n");
      f.stub("gh", GH_PUBLISH_STUB);
      writeApp(f.root, "0.2.1");
      // The publish step re-uses the version gate's semver script; produce it as the job does.
      const gate = f.run(RUN_GATE, {
        GITHUB_REF_NAME: "v0.2.1",
        GH_LOG: join(f.root, "gate-gh.log"),
        GH_TAGS: "",
        GH_STATUS: "0",
      });
      expect(gate.status, `${testCase.name}: ${gate.stderr}`).toBe(0);
      const log = join(f.root, "gh.log");
      const result = f.run(RUN_PUBLISH, {
        TAG: "v0.2.1",
        VERSION: "0.2.1",
        ARCHIVE: "app-0.2.1-macos-aarch64.tar.gz",
        GH_LOG: log,
        GH_STATE: testCase.state,
        GH_DRAFT: testCase.draft ?? "",
        GH_ASSETS: testCase.assets ?? assets,
        GH_TAGS: testCase.tags ?? "",
        GH_PUBLISHED_TAGS: testCase.publishedTags ?? testCase.tags ?? "",
        GH_LIST_STATUS: String(testCase.listStatus ?? 0),
      });
      expect(result.status, `${testCase.name}: ${result.stderr}`).toBe(testCase.exit);
      const calls = existsSync(log) ? readFileSync(log, "utf8").split("\n") : [];
      const create = calls.findIndex((call) => call.startsWith("release create"));
      const upload = calls.findIndex((call) => call.startsWith("release upload"));
      const publish = calls.findIndex((call) => call.startsWith("release edit"));
      if (testCase.state === "absent" && testCase.exit === 0) {
        expect(create).toBeGreaterThanOrEqual(0);
        expect(calls[create]).toContain("--draft");
        expect(create).toBeLessThan(upload);
        expect(calls[publish]).toContain("--draft=false");
        expect(upload).toBeLessThan(publish);
      }
      if (testCase.state === "draft" && testCase.exit === 0) {
        expect(create).toBe(-1);
        expect(upload).toBeLessThan(publish);
      }
      if (testCase.state === "published") {
        expect(upload).toBe(-1);
        expect(result.stdout).toContain("already published");
      }
      if (testCase.exit === 1) expect(publish).toBe(-1);
      if (testCase.exit === 1 && testCase.state === "absent") expect(result.stdout).toContain("did not reach");
      if (testCase.exit === 1 && testCase.state === "draft") {
        // The draft's assets reached it; only the publication gate refused.
        expect(upload).toBeGreaterThanOrEqual(0);
        expect(result.stdout).toContain(
          testCase.listStatus ? "Could not list published releases" : "is not newer than the published v0.3.0",
        );
      }
    });
  }
}, 60_000);

it("removes the certificate and keychain even when import never finished", () => {
  const importBlock = stepBlock("Import the Developer ID certificate").join("\n");
  expect(importBlock.indexOf('echo "MSTAR_CERT=')).toBeGreaterThan(-1);
  expect(importBlock.indexOf('echo "MSTAR_CERT=')).toBeLessThan(importBlock.indexOf("security import"));
  expect(importBlock.indexOf('echo "MSTAR_KEYCHAIN=')).toBeLessThan(importBlock.indexOf("security create-keychain"));

  const cleanup = stepBlock("Remove the temporary credentials and keychain").join("\n");
  for (const fragment of ["if: always()", "MSTAR_CERT", "security delete-keychain"]) expect(cleanup).toContain(fragment);

  withFixture(fixture(), (f) => {
    const cert = join(f.root, "developer-id.p12");
    const keychain = join(f.root, "release.keychain-db");
    const log = join(f.root, "security.log");
    writeFileSync(cert, "certificate");
    writeFileSync(keychain, "keychain");
    f.stub("security", `#!/bin/sh\nprintf '%s\\n' "$*" >> "$SECURITY_LOG"\nexit 0\n`);
    const result = f.run(RUN_CLEANUP, { MSTAR_CERT: cert, MSTAR_KEYCHAIN: keychain, SECURITY_LOG: log });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(cert)).toBe(false);
    expect(readFileSync(log, "utf8")).toContain(`delete-keychain ${keychain}`);

    // No exported paths: cleanup must still succeed rather than fail on an empty argument.
    const bare = f.run(RUN_CLEANUP, { MSTAR_CERT: "", MSTAR_KEYCHAIN: "" });
    expect(bare.status, bare.stderr).toBe(0);
  });
}, 60_000);

it("keeps signing secrets out of the job environment and fails closed without one", () => {
  const envStart = LINES.indexOf("    env:");
  const stepsStart = LINES.indexOf("    steps:");
  expect(envStart).toBeGreaterThan(-1);
  expect(envStart).toBeLessThan(stepsStart);
  const jobEnv = LINES.slice(envStart, stepsStart).join("\n");
  // The job environment is inherited by checkout, setup and `pnpm install`: a signing secret
  // there is readable by every dependency's install script.
  for (const name of [
    "MSTAR_UPDATE_SECRET",
    "APPLE_CERTIFICATE_BASE64",
    "APPLE_CERTIFICATE_PASSWORD",
    "APPLE_SIGNING_IDENTITY",
    "APPLE_NOTARY_KEYCHAIN_PROFILE",
    "APPLE_ID",
    "APPLE_APP_SPECIFIC_PASSWORD",
    "APPLE_TEAM_ID",
  ]) {
    expect(jobEnv, `${name} must not be job-wide`).not.toContain(name);
  }

  withFixture(fixture(), (f) => {
    const complete = {
      MSTAR_UPDATE_SECRET: "secret",
      APPLE_CERTIFICATE_BASE64: "certificate",
      APPLE_CERTIFICATE_PASSWORD: "password",
      APPLE_SIGNING_IDENTITY: "Developer ID Application: Test (TEAMID)",
    };
    const completeRun = f.run(RUN_SECRETS, complete);
    expect(completeRun.status, completeRun.stderr).toBe(0);
    const missing = f.run(RUN_SECRETS, { ...complete, MSTAR_UPDATE_SECRET: "" });
    expect(missing.status).toBe(1);
    expect(missing.stdout).toContain("Release needs the MSTAR_UPDATE_SECRET secret");
  });
});

it("fetches the LFS icon and proves the branded Dock icon on the release path", () => {
  const text = readFileSync(WORKFLOW, "utf8");
  // actions/checkout leaves LFS pointers by default, and this icon feeds `nsh package`.
  expect(text).toContain("lfs: true");
  expect(RUN_PACKAGE).toContain("file apps/desktop/assets/app-icon.png | grep -q 'PNG image data'");
  expect(RUN_PACKAGE).toContain('plutil -extract CFBundleIconFile raw "$APP/Contents/Info.plist"');
  expect(RUN_PACKAGE).toContain('test -f "$APP/Contents/Resources/AppIcon.icns"');
});

it("keeps the signing stages in order and pins NSH", () => {
  const text = readFileSync(WORKFLOW, "utf8");
  expect(text).toContain('tags: ["v*"]');
  // Release runs on the same Node as PR CI; a lone bump in one workflow must fail here.
  for (const versions of [nodeVersions, nshVersions]) {
    const perFile = WORKFLOW_FILES.map((file) => versions(file));
    for (const [index, pins] of perFile.entries()) {
      expect(pins.length, `${WORKFLOW_FILES[index]} pins`).toBeGreaterThan(0);
    }
    expect(new Set(perFile.flat()).size).toBe(1);
  }
  expect(text).toContain("version: v0.12.0");
  // One publication at a time across tags, so two pushed versions cannot race `latest`.
  expect(text).toContain("concurrency:\n  group: release\n  cancel-in-progress: false");
  // Dependencies and the local release tests run before any signing material is unlocked.
  const install = LINES.findIndex((line) => line.trim() === "- run: pnpm install --frozen-lockfile");
  const tests = stepStart("Check and run the local signed manifest and patch test");
  const importStep = stepStart("Import the Developer ID certificate");
  expect(install).toBeGreaterThan(-1);
  expect(install).toBeLessThan(tests);
  expect(tests).toBeLessThan(importStep);
  const order = [
    "Import the Developer ID certificate",
    "Package, sign, notarize, staple and assess the app",
    "Check packaged bundle compliance",
    "Archive the stapled app",
    "Generate the signed manifest and the differential patch",
    "Verify the signed manifest with the release public key",
    "Publish the release assets",
    "Remove the temporary credentials and keychain",
  ].map(stepStart);
  expect(order.every((index) => index >= 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
});

const BASE_CAPABILITIES = {
  application: true, windows: { kinds: ["normal", "overlay"], overlay: true },
  process: { execute: [], exit: false, env: [] }, fs: { read: ["${dataDir}"], write: ["${dataDir}"] },
  network: { hosts: [], http: [] },
};

const THIN_MACHO = Buffer.from([0xfe, 0xed, 0xfa, 0xce, 0, 0, 0, 0]);

function bundleFixture(
  capabilities: Record<string, unknown> = BASE_CAPABILITIES,
  extraMachO: string[] = [],
  options: { includeCompanion?: boolean } = {},
): Fixture {
  const f = fixture();
  const app = join(f.root, APP);
  const resources = join(app, "Contents/Resources/nsh");
  mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
  mkdirSync(resources, { recursive: true });
  writeFileSync(
    join(app, "Contents/Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>CFBundleIdentifier</key><string>dev.42ch.mstar-factory</string>
  <key>CFBundleExecutable</key><string>MorningStarFactory</string>
</dict>
</plist>
`,
  );
  // A thin Mach-O header is all the compliance check reads from a binary.
  writeFileSync(join(app, "Contents/MacOS/MorningStarFactory"), THIN_MACHO);
  if (options.includeCompanion !== false) {
    writeFileSync(join(app, "Contents/MacOS/mstar-factory-mind"), THIN_MACHO);
  }
  for (const relative of extraMachO) {
    mkdirSync(join(app, relative, ".."), { recursive: true });
    writeFileSync(join(app, relative), THIN_MACHO);
  }
  writeFileSync(join(resources, "bundle.nshc"), "// Copyright (c) 2026 DesignMe\n");
  writeFileSync(join(resources, "capabilities.json"), JSON.stringify(capabilities));
  return f;
}

it("checks the packaged bundle compliance after packaging and before archiving", () => {
  const packageStep = stepStart("Package, sign, notarize, staple and assess the app");
  const complianceStep = stepStart("Check packaged bundle compliance");
  const archiveStep = stepStart("Archive the stapled app");
  expect(complianceStep).toBeGreaterThan(packageStep);
  expect(complianceStep).toBeLessThan(archiveStep);

  withFixture(bundleFixture(), (f) => {
    const result = f.run(RUN_BUNDLE);
    expect(result.status, result.stderr).toBe(0);
  });
  withFixture(bundleFixture({ ...BASE_CAPABILITIES, fs: { read: ["${dataDir}", "/etc"], write: ["${dataDir}"] } }), (f) => {
    const result = f.run(RUN_BUNDLE);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("FAIL capabilities.fs");
  });
  // Exactly two allowlisted Mach-Os pass; a third or a forbidden runtime binary fails.
  withFixture(bundleFixture(BASE_CAPABILITIES, ["Contents/MacOS/extra-tool"]), (f) => {
    const result = f.run(RUN_BUNDLE);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("FAIL bundle.macho");
  });
  for (const forbidden of ["node", "dsh", "hc"]) {
    withFixture(bundleFixture(BASE_CAPABILITIES, [`Contents/MacOS/${forbidden}`]), (f) => {
      const result = f.run(RUN_BUNDLE);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("FAIL bundle.macho");
    });
  }
  // A missing companion binary fails the allowlist too.
  withFixture(bundleFixture(BASE_CAPABILITIES, [], { includeCompanion: false }), (f) => {
    const result = f.run(RUN_BUNDLE);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("FAIL bundle.macho");
  });
}, 60_000);

it("builds, bundles and re-signs mstar-factory-mind before the 2-Mach-O compliance check", () => {
  const releaseText = readFileSync(WORKFLOW, "utf8");
  const macosText = readFileSync(join(WORKFLOWS, "macos.yml"), "utf8");
  const packageStep = stepStart("Package, sign, notarize, staple and assess the app");
  const complianceStep = stepStart("Check packaged bundle compliance");
  // install-nsh exports CARGO_TARGET_DIR, so the copy must honour it instead of the crate-local target path.
  const MIND_BUILD = "cargo build --release --manifest-path apps/desktop/ext/mstar-factory-mind/Cargo.toml";
  const MIND_TARGET = 'MIND_TARGET="${CARGO_TARGET_DIR:-apps/desktop/ext/mstar-factory-mind/target}"';
  const MIND_COPY = 'cp "$MIND_TARGET/release/mstar-factory-mind" "$APP/Contents/MacOS/mstar-factory-mind"';
  expect(RUN_PACKAGE).toContain(MIND_TARGET);
  expect(RUN_PACKAGE).toContain(MIND_COPY);
  const buildIndex = RUN_PACKAGE.indexOf(MIND_BUILD);
  const targetIndex = RUN_PACKAGE.indexOf(MIND_TARGET);
  const copyIndex = RUN_PACKAGE.indexOf(MIND_COPY);
  const resignIndex = RUN_PACKAGE.indexOf('codesign --force --deep --options runtime --timestamp --sign "$APPLE_SIGNING_IDENTITY" "$APP"');
  expect(buildIndex).toBeGreaterThan(-1);
  expect(targetIndex).toBeGreaterThan(buildIndex);
  expect(copyIndex).toBeGreaterThan(targetIndex);
  expect(resignIndex).toBeGreaterThan(copyIndex);
  expect(packageStep).toBeLessThan(complianceStep);
  // Both workflows enforce the strict 2-Mach-O allowlist and reject Node/dsh/hc.
  for (const text of [releaseText, macosText]) {
    expect(text).toContain("Contents/MacOS/mstar-factory-mind");
    expect(text).toContain("CFBundleExecutable");
    expect(text).toContain('for forbidden in ("node", "dsh", "hc")');
    expect(text).not.toContain("if len(macho) != 1:");
    expect(text).toContain(MIND_TARGET);
    expect(text).toContain(MIND_COPY);
  }
  const macBuild = macosText.indexOf(MIND_BUILD);
  const macTarget = macosText.indexOf(MIND_TARGET);
  const macCopy = macosText.indexOf(MIND_COPY);
  const macResign = macosText.indexOf('codesign --force --deep --sign - "$APP"');
  expect(macBuild).toBeGreaterThan(-1);
  expect(macTarget).toBeGreaterThan(macBuild);
  expect(macCopy).toBeGreaterThan(macTarget);
  expect(macResign).toBeGreaterThan(macCopy);
}, 60_000);

/** `uname -m` is stubbed per machine; the archive step must map it to the updater's key. */
const ARCHIVE_MACHINES = [
  { machine: "arm64", arch: "aarch64" },
  { machine: "x86_64", arch: "x86_64" },
] as const;

function archiveFixture(machine: string): Fixture {
  const f = fixture();
  mkdirSync(join(f.root, APP), { recursive: true });
  writeFileSync(join(f.root, "apps/desktop/nsh.json"), JSON.stringify({ name: "Morning Star Factory", version: "0.2.1" }));
  f.stub("uname", `#!/bin/sh\nprintf '%s\\n' '${machine}'\n`);
  return f;
}

function exportedEnv(root: string): Record<string, string> {
  return Object.fromEntries(
    envFile(root).trim().split("\n").filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}

it("archives the stapled app under the updater's macos-<arch> key and exports the platform", () => {
  for (const { machine, arch } of ARCHIVE_MACHINES) {
    withFixture(archiveFixture(machine), (f) => {
      const result = f.run(RUN_ARCHIVE, { VERSION: "0.2.1" });
      expect(result.status, result.stderr).toBe(0);
      expect(exportedEnv(f.root)).toMatchObject({
        ARCHIVE: `Morning-Star-Factory-0.2.1-macos-${arch}.tar.gz`,
        PLATFORM: `macos-${arch}`,
      });
    });
  }
}, 60_000);

/** `gh` for the patch base: `release view` serves the advertised `GH_ASSETS` list (or fails with
 * `GH_VIEW_ERROR`), and `release download` writes an archive only when `--pattern` matches an
 * advertised asset, exiting non-zero like the real CLI when none matches. */
const GH_DOWNLOAD_STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$GH_LOG"
if [ "$1 $2" = "release view" ]; then
  if [ -n "\${GH_VIEW_ERROR:-}" ]; then
    printf '%s\\n' "$GH_VIEW_ERROR" >&2
    exit 1
  fi
  for asset in $GH_ASSETS; do printf '%s\\n' "$asset"; done
  exit 0
fi
if [ "$1 $2" = "release download" ]; then
  shift 2
  dir=""
  pattern=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --dir) dir="$2"; shift 2 ;;
      --pattern) pattern="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  for asset in $GH_ASSETS; do
    # shellcheck disable=SC2053
    case "$asset" in
      $pattern) mkdir -p "$dir"; : > "$dir/$asset"; exit 0 ;;
    esac
  done
  echo "no release assets match $pattern" >&2
  exit 1
fi
exit 0
`;

interface DownloadCase {
  name: string;
  machine: string;
  assets: string;
  selected: string;
  previous: string;
}

/** Archives the fixture app, then runs the manifest step with the download stubs and given env. */
function runManifestStep(f: Fixture, env: Record<string, string>): Result {
  f.stub("gh", GH_DOWNLOAD_STUB);
  f.stub("git", `#!/bin/sh\nprintf '%s\\n' "- a change"\n`);
  f.stub(
    "nsh",
    `#!/bin/sh\n${env.NSH_LOG ? `printf '%s\\n' "$*" >> "$NSH_LOG"\n` : ""}printf '{}' > release-assets/latest.json\nprintf 'sig' > release-assets/latest.json.sig\n`,
  );
  const archived = f.run(RUN_ARCHIVE, { VERSION: "0.2.1" });
  expect(archived.status, archived.stderr).toBe(0);
  return f.run(RUN_MANIFEST, {
    ...exportedEnv(f.root),
    PREV_TAG: "v0.1.0",
    TAG: "v0.2.0",
    GITHUB_REPOSITORY: "btspoony/mstar-factory",
    MSTAR_UPDATE_SECRET: "test-secret",
    GH_LOG: join(f.root, "gh.log"),
    ...env,
  });
}

it("selects the previous release archive from the asset list and normalizes the legacy arm64 name", () => {
  const cases: DownloadCase[] = [
    {
      name: "aarch64 archive",
      machine: "arm64",
      assets: "Morning-Star-Factory-0.1.0-macos-aarch64.tar.gz latest.json",
      selected: "Morning-Star-Factory-0.1.0-macos-aarch64.tar.gz",
      previous: "Morning-Star-Factory-0.1.0-macos-aarch64.tar.gz",
    },
    {
      name: "x86_64 archive",
      machine: "x86_64",
      assets: "Morning-Star-Factory-0.1.0-macos-x86_64.tar.gz latest.json",
      selected: "Morning-Star-Factory-0.1.0-macos-x86_64.tar.gz",
      previous: "Morning-Star-Factory-0.1.0-macos-x86_64.tar.gz",
    },
    {
      name: "legacy arm64 archive",
      machine: "arm64",
      assets: "Morning-Star-Factory-0.1.0-macos-arm64.tar.gz latest.json",
      selected: "Morning-Star-Factory-0.1.0-macos-arm64.tar.gz",
      previous: "Morning-Star-Factory-0.1.0-macos-aarch64.tar.gz",
    },
  ];
  for (const { name, machine, assets, selected, previous } of cases) {
    withFixture(archiveFixture(machine), (f) => {
      const result = runManifestStep(f, { GH_ASSETS: assets, NSH_LOG: join(f.root, "nsh.log") });
      expect(result.status, `${name}: ${result.stderr}`).toBe(0);
      const calls = readFileSync(join(f.root, "gh.log"), "utf8").trim().split("\n");
      expect(calls, name).toEqual([
        "release view v0.1.0 --json assets --jq .assets[].name",
        `release download v0.1.0 --pattern ${selected} --dir previous`,
      ]);
      expect(readFileSync(join(f.root, "nsh.log"), "utf8"), name).toContain(`--previous previous/${previous}`);
      expect(existsSync(join(f.root, "previous", selected)), name).toBe(selected === previous);
    });
  }
}, 60_000);

it("fails the manifest step when no previous release archive matches any pattern", () => {
  withFixture(archiveFixture("arm64"), (f) => {
    const result = runManifestStep(f, { GH_ASSETS: "Morning-Star-Factory-0.1.0-macos-x86_64.tar.gz latest.json" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("::error::");
    expect(result.stderr).toContain("v0.1.0");
    expect(result.stderr).toContain("*-macos-aarch64.tar.gz");
    expect(result.stderr).toContain("*-macos-arm64.tar.gz");
    expect(readFileSync(join(f.root, "gh.log"), "utf8").trim().split("\n")).toHaveLength(1);
  });
}, 60_000);

it("reports the captured gh error when the previous release assets cannot be listed", () => {
  withFixture(archiveFixture("arm64"), (f) => {
    const result = runManifestStep(f, {
      GH_ASSETS: "Morning-Star-Factory-0.1.0-macos-aarch64.tar.gz latest.json",
      GH_VIEW_ERROR: "HTTP 503: Service Unavailable",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("::error::");
    expect(result.stderr).toContain("HTTP 503: Service Unavailable");
    expect(result.stderr).not.toContain("No previous release archive");
    expect(readFileSync(join(f.root, "gh.log"), "utf8").trim().split("\n")).toHaveLength(1);
  });
}, 60_000);

const MACOS = join(WORKFLOWS, "macos.yml");
const ACTION = fileURLToPath(new URL("../../.github/actions/install-nsh/action.yml", import.meta.url));
const E2E = fileURLToPath(new URL("../e2e/signed-updater.e2e.ts", import.meta.url));
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** Each job of a workflow, keyed by job id, from its `jobs:` entry to the next job or top-level key. */
function jobBlocks(file: string): Map<string, string> {
  const jobs = new Map<string, string[]>();
  let current: string[] | undefined;
  let inJobs = false;
  for (const line of readFileSync(join(WORKFLOWS, file), "utf8").split("\n")) {
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true;
      continue;
    }
    if (!inJobs) continue;
    if (line.trim() !== "" && !line.trimStart().startsWith("#") && !/^\s/.test(line)) break;
    const job = /^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$/.exec(line);
    if (job?.[1]) {
      current = [];
      jobs.set(job[1], current);
      continue;
    }
    current?.push(line);
  }
  return new Map([...jobs].map(([name, body]) => [name, body.join("\n")]));
}

/** The `needs:` job ids of a job block, whether written inline, as a list or as one id. */
function needsOf(block: string): string[] {
  const lines = block.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(\s*)needs:\s*(.*)$/.exec(lines[i] ?? "");
    if (!match) continue;
    const rest = (match[2] ?? "").replace(/#.*$/, "").trim();
    if (rest.startsWith("[")) return [...rest.matchAll(/[A-Za-z0-9_-]+/g)].map((m) => m[0] ?? "");
    if (rest !== "") return [rest.replace(/^["']|["']$/g, "")];
    const indent = (match[1] ?? "").length;
    const needs: string[] = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j] ?? "";
      if (next.trim() === "" || next.trimStart().startsWith("#")) continue;
      if (next.length - next.trimStart().length <= indent) break;
      const item = /^\s*-\s*["']?([A-Za-z0-9_-]+)["']?\s*(?:#.*)?$/.exec(next);
      if (item?.[1]) needs.push(item[1]);
    }
    return needs;
  }
  return [];
}

/** The YAML step (from its `- ` to the next sibling) that encloses `lines[index]`. */
function stepAround(lines: string[], index: number): string {
  let start = index;
  while (start >= 0 && !/^\s*-\s/.test(lines[start] ?? "")) start -= 1;
  if (start < 0) return "";
  const indent = (lines[start] ?? "").length - (lines[start] ?? "").trimStart().length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const cur = line.length - line.trimStart().length;
    if (cur < indent || (cur === indent && /^\s*-\s/.test(line))) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

/** Every distinct step in `text` whose body mentions `needle`. */
function stepsWith(text: string, needle: string): string[] {
  const lines = text.split("\n");
  const seen = new Set<string>();
  const steps: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!(lines[i] ?? "").includes(needle)) continue;
    const step = stepAround(lines, i);
    if (seen.has(step)) continue;
    seen.add(step);
    steps.push(step);
  }
  return steps;
}

/** The last step of a job block (the end-of-job hooks live there). */
function lastStep(block: string): string {
  const lines = block.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (/^\s*-\s/.test(lines[i] ?? "")) return stepAround(lines, i);
  }
  return "";
}

/** The artifact `name:` values an `actions/upload-artifact` step in a job block ships. */
function uploadedArtifacts(block: string): string[] {
  const lines = block.split("\n");
  const names: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!/uses:\s*actions\/upload-artifact/.test(lines[i] ?? "")) continue;
    const step = stepAround(lines, i);
    const match = /^\s+name:\s*["']?([^\s"'#]+)["']?\s*(?:#.*)?$/m.exec(step.slice(step.indexOf("upload-artifact")));
    if (match?.[1]) names.push(match[1]);
  }
  return names;
}

/** Jobs whose install-nsh call caches builds (i.e. does not pass `cache-builds: false`). */
function cachedJobs(file: string): [string, string][] {
  return [...jobBlocks(file)].filter(([, block]) =>
    /uses:\s*\.\/\.github\/actions\/install-nsh/.test(block) && !/cache-builds:\s*["']?false["']?/.test(block));
}

/** A workflow save step plus any `.github/scripts/*` helper it delegates its pruning to. */
function saveSurface(step: string): string {
  const extra = [...step.matchAll(/\.github\/scripts\/[A-Za-z0-9_./-]+/g)]
    .map((match) => join(ROOT, match[0]))
    .filter((path) => existsSync(path))
    .map((path) => readFileSync(path, "utf8"));
  return [step, ...extra].join("\n");
}

/** A step's normalized `if:` expression with `${{ }}` stripped and whitespace collapsed. */
function ifConditionOf(step: string): string {
  const raw = /^\s*if:\s*(.*)$/m.exec(step)?.[1] ?? "";
  return raw.replace(/^\$\{\{\s*/, "").replace(/\s*\}\}$/, "").replace(/\s+/g, " ").trim();
}

it("disables Fat LTO for the daily macOS package host and compiles the companion without it", () => {
  const jobs = jobBlocks("macos.yml");
  const host = jobs.get("package-host") ?? "";
  const mind = jobs.get("build-factory-mind") ?? "";
  expect(host, "macos.yml must run the packager in a package-host job").not.toBe("");
  expect(mind, "macos.yml must run the companion build in a build-factory-mind job").not.toBe("");
  for (const [name, value] of [
    ["CARGO_PROFILE_RUNNER_LTO", "off"],
    ["CARGO_PROFILE_RUNNER_CODEGEN_UNITS", "16"],
    ["CARGO_PROFILE_RUNNER_OPT_LEVEL", "1"],
  ] as const) {
    expect(host, `${name} on the daily package path`).toMatch(new RegExp(`${name}:\\s*["']?${value}["']?\\b`));
  }
  // The companion is a release-profile build; LTO=off is only for the runner profile.
  for (const [name, value] of [
    ["CARGO_PROFILE_RELEASE_OPT_LEVEL", "1"],
    ["CARGO_PROFILE_RELEASE_CODEGEN_UNITS", "16"],
  ] as const) {
    expect(mind, `${name} on the companion build`).toMatch(new RegExp(`${name}:\\s*["']?${value}["']?\\b`));
  }
  expect(mind).not.toContain("CARGO_PROFILE_RUNNER_LTO");
});

it("keeps the formal release workflow free of the daily build-speed profile overrides", () => {
  const release = readFileSync(WORKFLOW, "utf8");
  for (const name of [
    "CARGO_PROFILE_RUNNER_LTO",
    "CARGO_PROFILE_RUNNER_CODEGEN_UNITS",
    "CARGO_PROFILE_RUNNER_OPT_LEVEL",
    "CARGO_PROFILE_RELEASE_OPT_LEVEL",
    "CARGO_PROFILE_RELEASE_CODEGEN_UNITS",
  ]) {
    expect(release, `${name} must not reach release.yml`).not.toContain(name);
  }
  // The shared action feeds release.yml too, so it must never set a profile override default.
  const overrides = readFileSync(ACTION, "utf8").split("\n")
    .filter((line) => !line.trimStart().startsWith("#") && /CARGO_PROFILE_[A-Z_]+\s*[:=]/.test(line));
  expect(overrides).toEqual([]);
  // release.yml keeps the action's default save path (no save-cache override).
  expect(release).not.toContain("save-cache");
  const releaseInstall = stepsWith(release, "actions/install-nsh").join("\n");
  expect(releaseInstall, "release.yml keeps its Fat-LTO build-kind cache").toMatch(/build-kind:\s*"?release"?/);
});

it("runs the macOS companion build and host packaging in parallel behind a downstream bundle job", () => {
  const jobs = jobBlocks("macos.yml");
  const macos = jobs.get("macos");
  const mind = jobs.get("build-factory-mind");
  const host = jobs.get("package-host");
  expect(macos, "macos job").toBeTruthy();
  expect(mind, "build-factory-mind job").toBeTruthy();
  expect(host, "package-host job").toBeTruthy();
  if (!macos || !mind || !host) return;

  // The macOS test job and the two build jobs start together; only the bundle waits on both.
  expect(needsOf(macos)).toEqual([]);
  expect(needsOf(mind)).not.toContain("package-host");
  expect(needsOf(host)).not.toContain("build-factory-mind");
  expect([...jobs].filter(([name]) => name !== "macos" && needsOf(jobs.get(name) ?? "").includes("macos"))).toEqual([]);

  expect(mind).toContain("cargo build --release --manifest-path apps/desktop/ext/mstar-factory-mind/Cargo.toml");
  const mindInstall = stepsWith(mind, "actions/install-nsh").join("\n");
  expect(mindInstall, "the companion keeps its own install-nsh cache").toMatch(/build-kind:\s*"?companion"?/);
  const hostInstall = stepsWith(host, "actions/install-nsh").join("\n");
  expect(hostInstall, "the daily host isolates its cache from release.yml's Fat-LTO cache").toMatch(/build-kind:\s*"?daily"?/);
  expect(hostInstall, "the daily host must not share release.yml's build-kind").not.toMatch(/build-kind:\s*"?release"?/);
  expect(mind).toContain("actions/upload-artifact");
  expect(host).toContain("nsh package --target macos --sign -");
  expect(host).toContain("pnpm e2e");
  expect(host, "the host job skips the e2e suite's own packaging").toMatch(/MSTAR_E2E_SKIP_PACKAGE(?::\s*["']?1["']?|=1)\b/);
  expect(host).toContain("actions/upload-artifact");

  const upstream = new Set(["macos", "build-factory-mind", "package-host"]);
  const bundles = [...jobs].filter(([name, block]) =>
    !upstream.has(name) && needsOf(block).includes("build-factory-mind") && needsOf(block).includes("package-host"));
  expect(bundles, "one downstream bundle job needs both producers").toHaveLength(1);
  const [bundleName, bundle] = bundles[0]!;
  expect(bundleName).not.toBe("macos");

  expect(bundle.match(/uses:\s*actions\/download-artifact/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  for (const [name, block] of [["build-factory-mind", mind], ["package-host", host]] as const) {
    const artifacts = uploadedArtifacts(block);
    expect(artifacts.length, `${name} uploads its artifact`).toBeGreaterThan(0);
    for (const artifact of artifacts) expect(bundle, `${bundleName} downloads ${artifact}`).toContain(artifact);
  }
  expect(bundle).toContain('MIND_TARGET="${CARGO_TARGET_DIR:-apps/desktop/ext/mstar-factory-mind/target}"');
  expect(bundle).toContain('cp "$MIND_TARGET/release/mstar-factory-mind" "$APP/Contents/MacOS/mstar-factory-mind"');
  expect(bundle).toContain("chmod 755");
  expect(bundle).toContain('codesign --force --deep --sign - "$APP"');
  expect(bundle).toContain("Inspect the packaged host");
  expect(bundle).toContain("Archive and verify");
  expect(bundle).toContain("actions/upload-artifact");
  expect(bundle).toContain("mstar-desktop-macos");
});

it("drops per-run suffixes from the macOS cargo-git cache keys", () => {
  const macos = readFileSync(MACOS, "utf8");
  expect(macos).not.toContain("github.run_id");
  expect(macos).not.toContain("github.run_attempt");
});

it("keeps the install-nsh target cache bounded and splits default save from restore-only callers", () => {
  const action = readFileSync(ACTION, "utf8");
  // Cache keys are immutable: a per-run suffix would save a fresh multi-GB copy on every run.
  expect(action).not.toContain("GITHUB_RUN_ID");
  expect(action).not.toContain("GITHUB_RUN_ATTEMPT");
  expect(action).toContain("CARGO_TARGET_CACHE_KEY=");
  // F1b fallback: keep the bounded `.cargo-target/$NSH_TAG` cache instead of a per-crate layer.
  expect(action).toContain(".cargo-target/$NSH_TAG");
  expect(action).toContain("CARGO_TARGET_DIR");

  const saveCacheInput = /^  save-cache:\s*$([\s\S]*?)(?=^  \S|^\S)/m.exec(action)?.[1] ?? "";
  expect(saveCacheInput, "install-nsh declares a save-cache input").not.toBe("");
  expect(saveCacheInput, "save-cache defaults to true for unmodified release.yml").toMatch(/default:\s*["']?true["']?/);

  // Default callers (release.yml) keep the one-step actions/cache@v4 with a deterministic key.
  expect(action).toMatch(/actions\/cache@v4/);
  expect(stepsWith(action, "actions/cache@v4").some((step) => step.includes("save-cache")), "the default cache step is gated by save-cache").toBe(true);
  // Restore-only callers get actions/cache/restore@v4 and the hit/key handoff to an end-of-job save.
  const restoreSteps = stepsWith(action, "actions/cache/restore@v4");
  expect(restoreSteps.length, "restore-only cache path").toBeGreaterThan(0);
  expect(restoreSteps.some((step) => /^\s*id:/m.test(step)), "the restore step exposes cache-hit").toBe(true);
  expect(action).toContain("CARGO_TARGET_CACHE_HIT=");
  expect(action).toContain("CARGO_TARGET_CACHE_KEY=");
  expect(action, "the action must never save the target cache itself").not.toContain("actions/cache/save");
});

it("saves the pruned target cache at the end of each cache-enabled CI and macOS job", () => {
  for (const file of ["ci.yml", "macos.yml"] as const) {
    const jobs = cachedJobs(file);
    expect(jobs.length, `${file} has cache-enabled install-nsh jobs`).toBeGreaterThan(0);
    for (const [name, block] of jobs) {
      expect(block, `${file} ${name} passes save-cache: false`).toMatch(/save-cache:\s*["']?false["']?/);
      const step = lastStep(block);
      expect(step, `${file} ${name} ends with an actions/cache/save step`).toContain("actions/cache/save@v4");
      const pruneSteps = stepsWith(block, "bash .github/scripts/prune-cargo-target.sh");
      expect(pruneSteps, `${file} ${name} has a Cargo target prune step`).toHaveLength(1);
      const prune = pruneSteps[0]!;
      const pruneIndex = block.indexOf(prune);
      const saveIndex = block.indexOf(step);
      expect(pruneIndex, `${file} ${name} prune step lives in the job`).toBeGreaterThan(-1);
      expect(saveIndex, `${file} ${name} save step stays after the prune step`).toBeGreaterThan(pruneIndex);
      const saveCondition = ifConditionOf(step);
      const pruneCondition = ifConditionOf(prune);
      expect(pruneCondition, `${file} ${name} prune and save share one condition`).toBe(saveCondition);
      expect(saveCondition, `${file} ${name} save condition keeps always()`).toMatch(/\balways\(\)/);
      expect(saveCondition, `${file} ${name} save condition gates on build-step success`).toMatch(/\bsteps\.[A-Za-z0-9_-]+\.outcome\s*==\s*['"]success['"]/);
      expect(saveCondition, `${file} ${name} save condition skips exact cache hits`).toMatch(/\benv\.CARGO_TARGET_CACHE_HIT\s*!=\s*['"]true['"]/);
      expect(step, `${file} ${name} saves the exported cache key`).toContain("CARGO_TARGET_CACHE_KEY");
      expect(step, `${file} ${name} saves the bounded .cargo-target dir`).toMatch(/(?:\.cargo-target|CARGO_TARGET_DIR)/);

      const surface = saveSurface(step);
      for (const fragment of [
        "debug/nsh-app-*",
        "runner/nsh-app-*",
        "release/mstar-factory-mind",
        "*.dSYM",
        "describe",
        "incremental",
        "tmp",
      ]) {
        expect(surface, `${file} ${name} prunes ${fragment}`).toContain(fragment);
      }
      expect((surface.match(/du -sh/g) ?? []).length, `${file} ${name} reports cache size before and after pruning`).toBeGreaterThanOrEqual(2);

      // Safe pruning only: never delete fresh .rlibs by mtime; Cargo relinks them deterministically.
      const code = surface.split("\n").filter((line) => !line.trimStart().startsWith("#")).join("\n");
      expect(code, `${file} ${name} must not prune by mtime`).not.toMatch(/-not\s+-newer|-newermt/);
      expect(code, `${file} ${name} must not delete .rlib artifacts`).not.toContain(".rlib");
    }
  }
});

it("lets the signed updater e2e skip packaging only when MSTAR_E2E_SKIP_PACKAGE=1", () => {
  const source = readFileSync(E2E, "utf8");
  expect(source).toContain("MSTAR_E2E_SKIP_PACKAGE");
  // The suite still runs on macOS without the flag; the flag must not skip assertions wholesale.
  const describeLine = source.split("\n").find((line) => line.includes("describe.skipIf(")) ?? "";
  expect(describeLine).toContain('process.platform !== "darwin"');
  expect(describeLine).not.toContain("MSTAR_E2E_SKIP_PACKAGE");

  const lines = source.split("\n");
  const start = lines.findIndex((line) => line.includes("beforeAll("));
  expect(start, "e2e beforeAll hook").toBeGreaterThan(-1);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*\},\s*[^)]*\);\s*$/.test(lines[i] ?? "")) {
      end = i + 1;
      break;
    }
  }
  const beforeAll = lines.slice(start, end).join("\n");
  const guard = beforeAll.indexOf("MSTAR_E2E_SKIP_PACKAGE");
  const call = beforeAll.indexOf("packageApp()");
  expect(guard, "the packaging call is gated by MSTAR_E2E_SKIP_PACKAGE").toBeGreaterThan(-1);
  expect(call, "packaging still runs by default").toBeGreaterThan(guard);
  // Only the literal "1" skips packaging; every other value keeps the default `nsh package`.
  const skipWhenOne = /MSTAR_E2E_SKIP_PACKAGE\s*(?:===|==)\s*["']1["']/.test(beforeAll);
  const runUnlessOne = /MSTAR_E2E_SKIP_PACKAGE\s*(?:!==|!=)\s*["']1["']/.test(beforeAll);
  expect(skipWhenOne || runUnlessOne, 'the guard compares MSTAR_E2E_SKIP_PACKAGE against "1"').toBe(true);
  if (skipWhenOne && !runUnlessOne) {
    expect(beforeAll.slice(guard, call), "the flag=1 branch returns before packaging").toMatch(/\b(?:return|else)\b/);
  }
});
