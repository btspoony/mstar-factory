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
    {
      name: "newer than the previous release",
      tag: "v0.2.1",
      version: "0.2.1",
      tags: "v0.2.0\nv0.1.0",
      exit: 0,
      prev: "v0.2.0",
    },
    { name: "lookup failure is not a first release", tag: "v0.2.1", version: "0.2.1", tags: "", lookupStatus: 1, exit: 1 },
    { name: "retries the current tag", tag: "v0.2.0", version: "0.2.0", tags: "v0.2.0", exit: 0 },
    { name: "older than the previous release", tag: "v0.1.5", version: "0.1.5", tags: "v0.2.0", exit: 1 },
    // The embedded release lock names the version the signed app displays: a tag and manifest
    // that agree with each other but not the lock must stop before packaging.
    {
      name: "a stale release lock",
      tag: "v0.2.1",
      version: "0.2.1",
      lock: "0.2.0",
      tags: "v0.2.0",
      exit: 1,
    },
    // A higher draft is not a release: the published tag stays the patch base, and the run is
    // not refused against a version nobody can download.
    {
      name: "a higher draft is not the patch base",
      tag: "v0.2.1",
      version: "0.2.1",
      tags: "v0.9.0\nv0.2.0",
      publishedTags: "v0.2.0",
      exit: 0,
      prev: "v0.2.0",
    },
    { name: "older than a newer published release on retry", tag: "v0.2.0", version: "0.2.0", tags: "v0.3.0\nv0.2.0", exit: 1 },
    { name: "non-semver tag", tag: "v1.2", version: "1.2", tags: "v0.2.0", exit: 1 },
    { name: "leading zero in the core version", tag: "v01.2.0", version: "01.2.0", tags: "v0.2.0", exit: 1 },
    { name: "empty prerelease identifier", tag: "v0.2.1-rc..1", version: "0.2.1-rc..1", tags: "v0.2.0", exit: 1 },
    { name: "leading zero in a numeric prerelease identifier", tag: "v0.2.1-rc.01", version: "0.2.1-rc.01", tags: "v0.2.0", exit: 1 },
    { name: "prerelease of an older core", tag: "v0.2.0-rc.1", version: "0.2.0-rc.1", tags: "v0.2.0", exit: 1 },
    { name: "release newer than its prerelease", tag: "v0.2.0", version: "0.2.0", tags: "v0.2.0-rc.1", exit: 0, prev: "v0.2.0-rc.1" },
    {
      name: "numeric prerelease identifiers order numerically",
      tag: "v0.2.1-rc.10",
      version: "0.2.1-rc.10",
      tags: "v0.2.1-rc.2",
      exit: 0,
      prev: "v0.2.1-rc.2",
    },
  ];
  for (const testCase of cases) {
    const f = fixture();
    try {
      writeApp(f.root, testCase.version, testCase.lock);
      f.stub("gh", GH_LIST_STUB);
      const result = f.run(runOf("Read and check the release version"), {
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
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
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
  const f = fixture();
  try {
    const pair = rawPublicKey();
    const manifest = Buffer.from(JSON.stringify({ id: "dev.42ch.mstar-factory", version: "0.2.1" }, null, 2));
    signedManifest(f.root, pair.publicKey, manifest);
    const framed = Buffer.concat([Buffer.from("nsh-updater-manifest\0", "utf8"), manifest]);
    writeFileSync(join(f.root, "release-assets/latest.json.sig"), `${sign(null, framed, pair.privateKey).toString("base64")}\n`);
    const script = runOf("Verify the signed manifest with the release public key");

    const good = f.run(script);
    expect(good.status, good.stderr).toBe(0);
    expect(good.stdout).toContain("verifies with the configured update public key");

    // A different valid key must not pass: this is the wrong-secret release the review found.
    const other = rawPublicKey();
    signedManifest(f.root, other.publicKey, manifest);
    const wrongKey = f.run(script);
    expect(wrongKey.status).toBe(1);
    expect(wrongKey.stderr).toContain("does not verify");

    // The signature must cover these exact manifest bytes.
    signedManifest(f.root, pair.publicKey, Buffer.concat([manifest, Buffer.from("\n")]));
    expect(f.run(script).status).toBe(1);

    // Clients trust nsh.json, so a committed .pub that disagrees must fail closed. The signature
    // is valid for the .pub here; only the divergence can reject it.
    const divergent = rawPublicKey();
    signedManifest(f.root, pair.publicKey, manifest, divergent.publicKey);
    const disagreement = f.run(script);
    expect(disagreement.status).toBe(1);
    expect(disagreement.stderr).toContain("differ");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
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
  const assets = "app-0.2.1-macos-aarch64.tar.gz\nlatest.json\nlatest.json.sig\napp-0.2.1-macos-aarch64.from-0.2.0.patch";
  const cases: PublishCase[] = [
    { name: "creates a draft, uploads and verifies, then publishes", state: "absent", exit: 0 },
    { name: "retries a draft in place", state: "draft", draft: "true", exit: 0 },
    { name: "refuses an already published release", state: "published", draft: "false", exit: 1 },
    { name: "refuses to publish a release missing an asset", state: "absent", assets: "latest.json\nlatest.json.sig", exit: 1 },
    // Two tags landed together under the run-wide concurrency group: the newer one published
    // first, so the older run must not move `latest` back to itself.
    {
      name: "refuses to move latest backward after a newer release published",
      state: "draft",
      draft: "true",
      tags: "v0.3.0\nv0.2.1",
      publishedTags: "v0.3.0\nv0.2.1",
      exit: 1,
    },
    // A higher draft does not block this tag: only a published release owns `latest`.
    {
      name: "ignores a higher draft",
      state: "draft",
      draft: "true",
      tags: "v0.9.0\nv0.2.1",
      publishedTags: "",
      exit: 0,
    },
    {
      name: "fails closed when the published set cannot be listed",
      state: "draft",
      draft: "true",
      listStatus: 1,
      exit: 1,
    },
  ];
  for (const testCase of cases) {
    const f = fixture();
    try {
      const dir = join(f.root, "release-assets");
      mkdirSync(dir);
      for (const name of ["app-0.2.1-macos-aarch64.tar.gz", "latest.json", "latest.json.sig", "app-0.2.1-macos-aarch64.from-0.2.0.patch"]) {
        writeFileSync(join(dir, name), "asset");
      }
      writeFileSync(join(f.root, "release-notes.md"), "- notes\n");
      f.stub("gh", GH_PUBLISH_STUB);
      writeApp(f.root, "0.2.1");
      // The publish step re-uses the version gate's semver script; produce it as the job does.
      const gate = f.run(runOf("Read and check the release version"), {
        GITHUB_REF_NAME: "v0.2.1",
        GH_LOG: join(f.root, "gate-gh.log"),
        GH_TAGS: "",
        GH_STATUS: "0",
      });
      expect(gate.status, `${testCase.name}: ${gate.stderr}`).toBe(0);
      const log = join(f.root, "gh.log");
      const result = f.run(runOf("Publish the release assets"), {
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
      if (testCase.exit === 1 && testCase.state === "absent") {
        expect(result.stdout).toContain("did not reach");
      }
      if (testCase.exit === 1 && testCase.state === "draft") {
        // The draft's assets reached it; only the publication gate refused.
        expect(upload).toBeGreaterThanOrEqual(0);
        expect(result.stdout).toContain(
          testCase.listStatus ? "Could not list published releases" : "is not newer than the published v0.3.0",
        );
      }
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
}, 60_000);

it("removes the certificate and keychain even when import never finished", () => {
  const importBlock = stepBlock("Import the Developer ID certificate").join("\n");
  expect(importBlock.indexOf('echo "MSTAR_CERT=')).toBeGreaterThan(-1);
  expect(importBlock.indexOf('echo "MSTAR_CERT=')).toBeLessThan(importBlock.indexOf("security import"));
  expect(importBlock.indexOf('echo "MSTAR_KEYCHAIN=')).toBeLessThan(importBlock.indexOf("security create-keychain"));

  const cleanup = stepBlock("Remove the temporary credentials and keychain");
  expect(cleanup.join("\n")).toContain("if: always()");
  expect(cleanup.join("\n")).toContain("MSTAR_CERT");
  expect(cleanup.join("\n")).toContain("security delete-keychain");

  const f = fixture();
  try {
    const cert = join(f.root, "developer-id.p12");
    const keychain = join(f.root, "release.keychain-db");
    const log = join(f.root, "security.log");
    writeFileSync(cert, "certificate");
    writeFileSync(keychain, "keychain");
    f.stub("security", `#!/bin/sh\nprintf '%s\\n' "$*" >> "$SECURITY_LOG"\nexit 0\n`);
    const result = f.run(runOf("Remove the temporary credentials and keychain"), {
      MSTAR_CERT: cert,
      MSTAR_KEYCHAIN: keychain,
      SECURITY_LOG: log,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(cert)).toBe(false);
    expect(readFileSync(log, "utf8")).toContain(`delete-keychain ${keychain}`);

    // No exported paths: cleanup must still succeed rather than fail on an empty argument.
    const bare = f.run(runOf("Remove the temporary credentials and keychain"), { MSTAR_CERT: "", MSTAR_KEYCHAIN: "" });
    expect(bare.status, bare.stderr).toBe(0);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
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

  const f = fixture();
  try {
    const script = runOf("Fail closed on missing secrets");
    const complete = {
      MSTAR_UPDATE_SECRET: "secret",
      APPLE_CERTIFICATE_BASE64: "certificate",
      APPLE_CERTIFICATE_PASSWORD: "password",
      APPLE_SIGNING_IDENTITY: "Developer ID Application: Test (TEAMID)",
    };
    const completeRun = f.run(script, complete);
    expect(completeRun.status, completeRun.stderr).toBe(0);
    const missing = f.run(script, { ...complete, MSTAR_UPDATE_SECRET: "" });
    expect(missing.status).toBe(1);
    expect(missing.stdout).toContain("Release needs the MSTAR_UPDATE_SECRET secret");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

it("fetches the LFS icon and proves the branded Dock icon on the release path", () => {
  const text = readFileSync(WORKFLOW, "utf8");
  // actions/checkout leaves LFS pointers by default, and this icon feeds `nsh package`.
  expect(text).toContain("lfs: true");
  const run = runOf("Package, sign, notarize, staple and assess the app");
  expect(run).toContain("file apps/desktop/assets/app-icon.png | grep -q 'PNG image data'");
  expect(run).toContain('plutil -extract CFBundleIconFile raw "$APP/Contents/Info.plist"');
  expect(run).toContain('test -f "$APP/Contents/Resources/AppIcon.icns"');
});

it("keeps the signing stages in order and pins NSH", () => {
  const text = readFileSync(WORKFLOW, "utf8");
  expect(text).toContain('tags: ["v*"]');
  // Release runs on the same Node as PR CI; a lone bump in one workflow must fail here.
  const releaseNode = nodeVersions("release.yml");
  const ciNode = nodeVersions("ci.yml");
  const macosNode = nodeVersions("macos.yml");
  expect(releaseNode.length).toBeGreaterThan(0);
  expect(ciNode.length).toBeGreaterThan(0);
  expect(macosNode.length).toBeGreaterThan(0);
  expect(new Set([...releaseNode, ...ciNode, ...macosNode]).size).toBe(1);
  const releaseNsh = nshVersions("release.yml");
  const ciNsh = nshVersions("ci.yml");
  const macosNsh = nshVersions("macos.yml");
  expect(releaseNsh.length).toBeGreaterThan(0);
  expect(ciNsh.length).toBeGreaterThan(0);
  expect(macosNsh.length).toBeGreaterThan(0);
  expect(new Set([...releaseNsh, ...ciNsh, ...macosNsh]).size).toBe(1);
  expect(text).toContain("version: v0.11.0");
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

const APP = "apps/desktop/.nsh/out/Morning Star Factory.app";

function bundleFixture(capabilities: Record<string, unknown> = {
  application: true,
  windows: { kinds: ["normal", "overlay"], overlay: true },
  process: { execute: [], exit: false, env: [] },
  fs: { read: ["${dataDir}"], write: ["${dataDir}"] },
  network: { hosts: [], http: [] },
}): Fixture {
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
</dict>
</plist>
`,
  );
  // One thin Mach-O header is all the compliance check reads from the app executable.
  writeFileSync(join(app, "Contents/MacOS/Morning Star Factory"), Buffer.from([0xfe, 0xed, 0xfa, 0xce, 0, 0, 0, 0]));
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
  const run = runOf("Check packaged bundle compliance");

  const compliant = bundleFixture();
  try {
    const result = compliant.run(run);
    expect(result.status, result.stderr).toBe(0);
  } finally {
    rmSync(compliant.root, { recursive: true, force: true });
  }

  const widened = bundleFixture({
    application: true,
    windows: { kinds: ["normal", "overlay"], overlay: true },
    process: { execute: [], exit: false, env: [] },
    fs: { read: ["${dataDir}", "/etc"], write: ["${dataDir}"] },
    network: { hosts: [], http: [] },
  });
  try {
    const result = widened.run(run);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("FAIL capabilities.fs");
  } finally {
    rmSync(widened.root, { recursive: true, force: true });
  }
}, 60_000);

/** `uname -m` is stubbed per machine; the archive step must map it to the updater's key. */
const ARCHIVE_MACHINES = [
  { machine: "arm64", arch: "aarch64" },
  { machine: "x86_64", arch: "x86_64" },
] as const;

function archiveFixture(machine: string): Fixture {
  const f = fixture();
  mkdirSync(join(f.root, APP), { recursive: true });
  writeFileSync(
    join(f.root, "apps/desktop/nsh.json"),
    JSON.stringify({ name: "Morning Star Factory", version: "0.2.1" }),
  );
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
  const script = runOf("Archive the stapled app");
  for (const { machine, arch } of ARCHIVE_MACHINES) {
    const f = archiveFixture(machine);
    try {
      const result = f.run(script, { VERSION: "0.2.1" });
      expect(result.status, result.stderr).toBe(0);
      expect(exportedEnv(f.root)).toMatchObject({
        ARCHIVE: `Morning-Star-Factory-0.2.1-macos-${arch}.tar.gz`,
        PLATFORM: `macos-${arch}`,
      });
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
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

it("selects the previous release archive from the asset list and normalizes the legacy arm64 name", () => {
  const archive = runOf("Archive the stapled app");
  const manifest = runOf("Generate the signed manifest and the differential patch");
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
    const f = archiveFixture(machine);
    try {
      f.stub("gh", GH_DOWNLOAD_STUB);
      f.stub("git", `#!/bin/sh\nprintf '%s\\n' "- a change"\n`);
      f.stub(
        "nsh",
        `#!/bin/sh\nprintf '%s\\n' "$*" >> "$NSH_LOG"\nprintf '{}' > release-assets/latest.json\nprintf 'sig' > release-assets/latest.json.sig\n`,
      );
      const archived = f.run(archive, { VERSION: "0.2.1" });
      expect(archived.status, archived.stderr).toBe(0);
      const result = f.run(manifest, {
        ...exportedEnv(f.root),
        PREV_TAG: "v0.1.0",
        TAG: "v0.2.0",
        GITHUB_REPOSITORY: "btspoony/mstar-factory",
        MSTAR_UPDATE_SECRET: "test-secret",
        GH_LOG: join(f.root, "gh.log"),
        GH_ASSETS: assets,
        NSH_LOG: join(f.root, "nsh.log"),
      });
      expect(result.status, `${name}: ${result.stderr}`).toBe(0);
      const calls = readFileSync(join(f.root, "gh.log"), "utf8").trim().split("\n");
      expect(calls, name).toEqual([
        "release view v0.1.0 --json assets --jq .assets[].name",
        `release download v0.1.0 --pattern ${selected} --dir previous`,
      ]);
      expect(readFileSync(join(f.root, "nsh.log"), "utf8"), name).toContain(
        `--previous previous/${previous}`,
      );
      expect(existsSync(join(f.root, "previous", selected)), name).toBe(selected === previous);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
}, 60_000);

it("fails the manifest step when no previous release archive matches any pattern", () => {
  const archive = runOf("Archive the stapled app");
  const manifest = runOf("Generate the signed manifest and the differential patch");
  const f = archiveFixture("arm64");
  try {
    f.stub("gh", GH_DOWNLOAD_STUB);
    f.stub("git", `#!/bin/sh\nprintf '%s\\n' "- a change"\n`);
    f.stub("nsh", `#!/bin/sh\nprintf '{}' > release-assets/latest.json\nprintf 'sig' > release-assets/latest.json.sig\n`);
    const archived = f.run(archive, { VERSION: "0.2.1" });
    expect(archived.status, archived.stderr).toBe(0);
    const result = f.run(manifest, {
      ...exportedEnv(f.root),
      PREV_TAG: "v0.1.0",
      TAG: "v0.2.0",
      GITHUB_REPOSITORY: "btspoony/mstar-factory",
      MSTAR_UPDATE_SECRET: "test-secret",
      GH_LOG: join(f.root, "gh.log"),
      GH_ASSETS: "Morning-Star-Factory-0.1.0-macos-x86_64.tar.gz latest.json",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("::error::");
    expect(result.stderr).toContain("v0.1.0");
    expect(result.stderr).toContain("*-macos-aarch64.tar.gz");
    expect(result.stderr).toContain("*-macos-arm64.tar.gz");
    expect(readFileSync(join(f.root, "gh.log"), "utf8").trim().split("\n")).toHaveLength(1);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
}, 60_000);

it("reports the captured gh error when the previous release assets cannot be listed", () => {
  const archive = runOf("Archive the stapled app");
  const manifest = runOf("Generate the signed manifest and the differential patch");
  const f = archiveFixture("arm64");
  try {
    f.stub("gh", GH_DOWNLOAD_STUB);
    f.stub("git", `#!/bin/sh\nprintf '%s\\n' "- a change"\n`);
    f.stub("nsh", `#!/bin/sh\nprintf '{}' > release-assets/latest.json\nprintf 'sig' > release-assets/latest.json.sig\n`);
    const archived = f.run(archive, { VERSION: "0.2.1" });
    expect(archived.status, archived.stderr).toBe(0);
    const result = f.run(manifest, {
      ...exportedEnv(f.root),
      PREV_TAG: "v0.1.0",
      TAG: "v0.2.0",
      GITHUB_REPOSITORY: "btspoony/mstar-factory",
      MSTAR_UPDATE_SECRET: "test-secret",
      GH_LOG: join(f.root, "gh.log"),
      GH_ASSETS: "Morning-Star-Factory-0.1.0-macos-aarch64.tar.gz latest.json",
      GH_VIEW_ERROR: "HTTP 503: Service Unavailable",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("::error::");
    expect(result.stderr).toContain("HTTP 503: Service Unavailable");
    expect(result.stderr).not.toContain("No previous release archive");
    expect(readFileSync(join(f.root, "gh.log"), "utf8").trim().split("\n")).toHaveLength(1);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
}, 60_000);
