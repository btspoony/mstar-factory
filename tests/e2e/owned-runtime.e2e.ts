/**
 * Clean-environment onboarding and one SDK turn under the application-owned Node.
 *
 * Every launch here is a real process. The exact Node archive is built from a distribution already
 * on this host, the pinned dsh is a fake npm package served by a loopback registry, and `PATH` holds
 * only decoy `node`/`dsh` executables that record their own execution: any resolution through `PATH`
 * leaves a marker and fails the test. The fake answers `--version` and dumps the committed snapshot
 * trees, so onboarding runs the real `assertDsh` over all three profiles before the listener.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DSH_PACKAGE, ensureInstalled } from "../../packages/hub/src/dsh/installer.js";
import { DSH_PIN } from "../../packages/hub/src/dsh/pin.js";
import { openManagedHome, resolveManagedHome } from "../../packages/hub/src/dsh/managed-home.js";
import { openSdkSession } from "../../packages/hub/src/dsh/sdk-runner.js";
import {
  installNodeRuntime,
  nodeRuntimeExecutable,
  nodeRuntimeRoot,
  NODE_RELEASES_DIR,
  NODE_RUNTIME_PIN,
  resolveNodeTarget,
  type NodeRuntimeTarget,
} from "../../packages/hub/src/node-runtime.js";
import {
  archiveSource,
  digestOf,
  interpreterScript,
  nodeFixtureEntries,
  tarGzip,
  type TarFixtureEntry,
} from "../../packages/hub/src/node-runtime-fixtures.js";
import { runtimeInstallCommand } from "../../packages/hub/src/runtime/install-cli.js";
import { serveMain, startListener, stop, type RunningHub } from "../../packages/hub/src/serve.js";

const PIN = NODE_RUNTIME_PIN.version;
const TARGET = resolveNodeTarget(process.platform, process.arch);
const DSH_EXECUTABLE = join("runtime", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");

interface LoopbackRecord {
  readonly path: string;
  readonly body: Record<string, unknown>;
}

/** The loopback npm registry plus the headless provider/MCP the fake dsh talks to. */
interface Loopback {
  readonly url: string;
  readonly records: LoopbackRecord[];
  readonly npmRequests: string[];
  setTarball(bytes: Buffer): void;
  close(): Promise<void>;
}

interface InstallOutput {
  readonly status: string;
  readonly runtime: {
    readonly executable: string;
    readonly version: string;
    readonly archiveSha256: string;
    readonly target: string;
  };
}

let base: string;
let decoyDir: string;
let decoyMarker: string;
let originalPath: string | undefined;
let archive: { readonly bytes: Buffer; readonly sha256: string };
let fixture: Loopback | undefined;
/** Every launch of the fake dsh, so the test can show the real guard drove all three profiles. */
let guardLog: string;

function installedArchive(): { readonly bytes: Buffer; readonly sha256: string } {
  if (archive === undefined) throw new Error("the local Node archive was not built");
  return archive;
}

function loopback(): Loopback {
  if (fixture === undefined) throw new Error("the loopback fixture was not started");
  return fixture;
}

/** The one local Node 24.23.0 distribution that can supply the exact archive: structure and version. */
function distributionRoot(): string {
  const candidates = [
    process.env["MSTAR_E2E_NODE_DIST"],
    join(homedir(), ".nvm", "versions", "node", `v${PIN}`),
    join("/usr/local/n/versions/node", `v${PIN}`),
    dirname(dirname(process.execPath)),
  ].filter((candidate): candidate is string => typeof candidate === "string" && candidate !== "");
  const rejected: string[] = [];
  for (const root of candidates) {
    const node = join(root, "bin", "node");
    if (!existsSync(node) || !existsSync(join(root, "lib", "node_modules", "npm", "bin", "npm-cli.js"))) {
      rejected.push(`${root}: no interpreter or bundled npm`);
      continue;
    }
    let reported: string;
    try {
      reported = execFileSync(node, ["--version"], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" }).trim();
    } catch (error) {
      rejected.push(`${root}: --version failed: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (reported === `v${PIN}`) return root;
    rejected.push(`${root}: --version reported ${reported}`);
  }
  throw new Error(`no local Node v${PIN} distribution with npm found; set MSTAR_E2E_NODE_DIST to one (${rejected.join("; ")})`);
}

function walkFiles(root: string, prefix = ""): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) files.push(...walkFiles(root, relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files;
}

/** The exact release archive an installer accepts: one root, the interpreter, LICENSE and npm. */
function distributionArchive(target: NodeRuntimeTarget): Buffer {
  const root = distributionRoot();
  const rootName = `node-v${PIN}-${target}`;
  const entries: TarFixtureEntry[] = [
    { name: `${rootName}/`, type: "5", mode: 0o755 },
    { name: `${rootName}/bin/`, type: "5", mode: 0o755 },
    { name: `${rootName}/bin/node`, mode: 0o755, data: readFileSync(join(root, "bin", "node")) },
    { name: `${rootName}/LICENSE`, data: readFileSync(join(root, "LICENSE")) },
  ];
  const npmRoot = join(root, "lib", "node_modules", "npm");
  for (const relative of walkFiles(npmRoot)) {
    entries.push({
      name: `${rootName}/lib/node_modules/npm/${relative}`,
      data: readFileSync(join(npmRoot, relative)),
    });
  }
  // Level 1: the fixture is one real 118 MB interpreter, and compression speed is the only budget.
  return tarGzip(entries, 1);
}

/** One decoy program: records its own execution, then reports the pin as if it were the real one. */
function decoyProgram(output: string): string {
  return `#!/bin/sh\necho "$0" >> ${JSON.stringify(decoyMarker)}\necho ${JSON.stringify(output)}\n`;
}

function decoyRuns(): readonly string[] {
  return existsSync(decoyMarker) ? readFileSync(decoyMarker, "utf8").split("\n").filter((line) => line !== "") : [];
}

function packument(url: string, tarball: Buffer): Record<string, unknown> {
  return {
    _id: DSH_PACKAGE,
    name: DSH_PACKAGE,
    "dist-tags": { latest: DSH_PIN.version },
    versions: {
      [DSH_PIN.version]: {
        name: DSH_PACKAGE,
        version: DSH_PIN.version,
        engines: { node: DSH_PIN.nodeRange },
        dist: {
          tarball: `${url}/@deepseek-ai/dsh/-/dsh-${DSH_PIN.version}.tgz`,
          shasum: createHash("sha1").update(tarball).digest("hex"),
          integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
        },
      },
    },
  };
}

/** The committed snapshot trees, keyed by the dsh profile name the guard dumps. */
function snapshotTrees(): Record<string, unknown> {
  const read = (name: string): unknown => {
    const file = new URL(`../../packages/hub/src/dsh/snapshots/${name}.json`, import.meta.url);
    const document = JSON.parse(readFileSync(file, "utf8")) as { config: unknown };
    return document.config;
  };
  return { headless: read("headless"), sdk: read("sdk"), "factory-console": read("console") };
}

/**
 * The fake pinned dsh. `--version` answers the pin, `--dump-config` answers the committed snapshot
 * tree for the requested profile (so the real guard compares a real dump), and the SDK profile
 * speaks the recorded one-frame-per-line protocol over stdio. A turn calls the loopback provider and
 * MCP fixture and reports the interpreter it runs under.
 */
function fakeDshProgram(url: string, guardLogPath: string): string {
  return `"use strict";
const { appendFileSync } = require("node:fs");
const { request } = require("node:http");
const { createInterface } = require("node:readline");
const BASE = ${JSON.stringify(url)};
const PIN = ${JSON.stringify(DSH_PIN.version)};
const DUMPS = ${JSON.stringify(snapshotTrees())};
const GUARD_LOG = ${JSON.stringify(guardLogPath)};

/** One launch, recorded for the test: stage, profile, interpreter, argv and the guard's own env. */
function record(stage, profile) {
  appendFileSync(GUARD_LOG, JSON.stringify({
    stage,
    profile,
    execPath: process.execPath,
    node: process.versions.node,
    argv: process.argv.slice(1),
    dshHome: process.env.DSH_HOME,
    home: process.env.HOME,
    path: process.env.PATH,
  }) + "\\n");
}

function post(pathname, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const call = request(BASE + pathname, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => {
        try { resolve(JSON.parse(text)); } catch (error) { reject(error); }
      });
    });
    call.on("error", reject);
    call.end(body);
  });
}

const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const event = (type, data) => send({ jsonrpc: "2.0", method: "session.event", params: { sessionId: "resident", event: { type, data } } });
const facts = () => ({ execPath: process.execPath, node: process.versions.node, argv: process.argv, env: process.env, pid: process.pid });

async function turn(frame) {
  const prompt = frame.params.contentBlocks[0].text;
  const provider = await post("/provider", Object.assign(facts(), { prompt }));
  const mcp = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "fixture.echo", arguments: { text: provider.text } } });
  reply(frame.id, { messageId: "turn-1" });
  event("assistant/message", {
    message: { content: [{ type: "text", text: provider.text + "|" + mcp.result.content[0].text }], source: { replayState: { response: { stopReason: "stop" } } } },
    usage: { inputTokens: 1, outputTokens: 2 },
  });
  event("turn/end", { reason: { kind: "completed" } });
}

const args = process.argv.slice(2);
if (args.includes("--version")) {
  record("version", null);
  process.stdout.write(PIN + "\\n");
} else if (args.includes("--dump-config")) {
  const profile = args[args.indexOf("--profile") + 1];
  record("dump", profile);
  const tree = DUMPS[profile];
  if (tree === undefined) {
    process.stderr.write("fixture: no committed snapshot for " + profile + "\\n");
    process.exitCode = 2;
  } else {
    // The committed tree spells this home $DSH_HOME: emitting the real path proves the guard's own
    // normalization maps it back before the comparison.
    const home = process.env.DSH_HOME ?? "";
    process.stdout.write(JSON.stringify(tree).split("$DSH_HOME").join(home) + "\\n");
  }
} else {
  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    const frame = JSON.parse(line);
    if (frame.method === "initialize") {
      reply(frame.id, { serverInfo: { name: "fake-dsh", version: PIN } });
      return;
    }
    if (frame.method === "session/prompt") {
      turn(frame).catch((error) => { process.stderr.write(String(error) + "\\n"); process.exit(1); });
      return;
    }
    reply(frame.id, {});
  });
  lines.on("close", () => process.exit(0));
}
`;
}

function fakeDshTarball(url: string, guardLogPath: string): Buffer {
  const manifest = {
    name: DSH_PACKAGE,
    version: DSH_PIN.version,
    main: "lib/bin.js",
    engines: { node: DSH_PIN.nodeRange },
  };
  return tarGzip([
    { name: "package/package.json", data: `${JSON.stringify(manifest, null, 2)}\n` },
    { name: "package/lib/bin.js", data: fakeDshProgram(url, guardLogPath) },
    { name: "package/LICENSE", data: "fixture license\n" },
    { name: "package/THIRD_PARTY_NOTICES.md", data: "fixture third-party notices\n" },
  ]);
}

async function startLoopback(): Promise<Loopback> {
  const records: LoopbackRecord[] = [];
  const npmRequests: string[] = [];
  let tarball: Buffer | undefined;
  let baseUrl = "";
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      const json = (status: number, payload: unknown): void => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      if (request.method === "POST" && (pathname === "/provider" || pathname === "/mcp")) {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        records.push({ path: pathname, body });
        if (pathname === "/provider") {
          json(200, { text: `provider:${String(body["prompt"])}` });
          return;
        }
        const params = body["params"] as { arguments?: { text?: string } } | undefined;
        json(200, {
          jsonrpc: "2.0",
          id: body["id"],
          result: { content: [{ type: "text", text: `echo:${params?.arguments?.text ?? ""}` }] },
        });
        return;
      }
      if (request.method === "GET") {
        npmRequests.push(pathname);
        if (pathname.endsWith(".tgz")) {
          if (tarball === undefined) {
            response.writeHead(503).end();
            return;
          }
          response.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(tarball.length) });
          response.end(tarball);
          return;
        }
        json(200, packument(baseUrl, tarball ?? Buffer.alloc(0)));
        return;
      }
      response.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
  return {
    url: baseUrl,
    records,
    npmRequests,
    setTarball: (bytes) => {
      tarball = bytes;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** The state directory and a clean environment whose PATH resolves nothing but the two decoys. */
function stateEnv(stateDir: string, home?: string): NodeJS.ProcessEnv {
  return {
    PATH: decoyDir,
    MSTAR_HUB_STATE_DIR: stateDir,
    // One ephemeral port per start: repeated onboarding never contends for the default one.
    MSTAR_HUB_PORT: "0",
    ...(home === undefined ? {} : { MSTAR_DSH_HOME: home }),
    ...(process.env["TMPDIR"] === undefined ? {} : { TMPDIR: process.env["TMPDIR"] }),
  };
}

function parseInstall(lines: readonly string[]): InstallOutput {
  return JSON.parse(lines.join("")) as InstallOutput;
}

function stagingResidue(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.startsWith(".staging-") || name.startsWith(".node-staging-"));
}

interface GuardInvocation {
  readonly stage: "version" | "dump";
  readonly profile: string | null;
  readonly execPath: string;
  readonly node: string;
  readonly argv: readonly [string, ...string[]];
  readonly dshHome: string;
  readonly home: string;
  readonly path: string;
}

/**
 * The launches the real guard made. The installer's own `--version` probe runs in the managed home's
 * probe directory; a guard stage always runs inside a fresh `mstar-dsh-assert-*` validation home.
 */
function guardInvocations(): readonly GuardInvocation[] {
  if (!existsSync(guardLog)) throw new Error("the fixture dsh was never launched");
  return readFileSync(guardLog, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as GuardInvocation)
    .filter((invocation) => basename(invocation.dshHome ?? "").startsWith("mstar-dsh-assert-"));
}

/**
 * The real guard's own launch trail: one version probe and one dump per profile, all through the
 * owned interpreter, each inside a fresh validation home the startup disposed of itself.
 */
function expectGuardRun(invocations: readonly GuardInvocation[], owned: string, executable: string): void {
  expect(invocations.map((invocation) => `${invocation.stage}:${invocation.profile ?? ""}`)).toEqual([
    "version:",
    "dump:headless",
    "dump:sdk",
    "dump:factory-console",
  ]);
  for (const invocation of invocations) {
    expect(realpathSync(invocation.execPath)).toBe(realpathSync(owned));
    expect(invocation.node).toBe(PIN);
    expect(realpathSync(invocation.argv[0])).toBe(realpathSync(executable));
    expect(invocation.path).toBe("/usr/bin:/bin");
    expect(invocation.home).toBe(invocation.dshHome);
    expect(basename(invocation.dshHome).startsWith("mstar-dsh-assert-")).toBe(true);
  }
  expect(invocations.slice(1).map((invocation) => invocation.argv.slice(1, 3))).toEqual([
    ["--profile", "headless"],
    ["--profile", "sdk"],
    ["--profile", "factory-console"],
  ]);
  expect(invocations.slice(1).every((invocation) => invocation.argv[invocation.argv.length - 1] === "--dump-config")).toBe(true);
  expect(new Set(invocations.map((invocation) => invocation.dshHome)).size).toBe(1);
  expect(existsSync(invocations[0]!.dshHome)).toBe(false);
}

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), "mstar-owned-runtime-"));
  decoyDir = join(base, "ambient-bin");
  decoyMarker = join(base, "decoy-runs.log");
  mkdirSync(decoyDir);
  const nodeDecoy = join(decoyDir, "node");
  const dshDecoy = join(decoyDir, "dsh");
  writeFileSync(nodeDecoy, decoyProgram(`v${PIN}`));
  writeFileSync(dshDecoy, decoyProgram(DSH_PIN.version));
  chmodSync(nodeDecoy, 0o755);
  chmodSync(dshDecoy, 0o755);
  originalPath = process.env["PATH"];
  process.env["PATH"] = decoyDir;

  if (TARGET === undefined) throw new Error(`no committed Node ${PIN} archive for ${process.platform}-${process.arch}`);
  const bytes = distributionArchive(TARGET);
  archive = { bytes, sha256: digestOf(bytes) };

  guardLog = join(base, "guard-invocations.log");
  fixture = await startLoopback();
  fixture.setTarball(fakeDshTarball(fixture.url, guardLog));
}, 180_000);

afterAll(async () => {
  await fixture?.close();
  if (originalPath === undefined) delete process.env["PATH"];
  else process.env["PATH"] = originalPath;
  rmSync(base, { recursive: true, force: true });
});

describe("owned Node runtime", () => {
  it("installs the exact build from a local archive and keeps it on repeat", { timeout: 180_000 }, async () => {
    const stateDir = join(base, "install-state");
    const source = archiveSource(installedArchive().bytes);
    const lines: string[] = [];
    const code = await runtimeInstallCommand(["--json"], (text) => lines.push(text), {
      env: stateEnv(stateDir),
      fetchArchive: source.fetchArchive,
      expectedSha256: installedArchive().sha256,
    });

    expect(code).toBe(0);
    const installed = parseInstall(lines);
    expect(installed.status).toBe("installed");
    expect(installed.runtime.version).toBe(PIN);
    expect(installed.runtime.target).toBe(TARGET);
    expect(installed.runtime.archiveSha256).toBe(installedArchive().sha256);
    expect(installed.runtime.executable).toBe(nodeRuntimeExecutable(stateDir));

    // Both decoys are runnable and this process's PATH resolves nothing else.
    for (const name of ["node", "dsh"]) {
      expect(statSync(join(decoyDir, name)).mode & 0o111).not.toBe(0);
    }
    expect(process.env["PATH"]).toBe(decoyDir);

    const owned = nodeRuntimeExecutable(stateDir);
    expect(execFileSync(owned, ["--version"], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" }).trim()).toBe(`v${PIN}`);

    const releaseName = `${PIN}-${installedArchive().sha256}`;
    const releaseLink = readlinkSync(nodeRuntimeRoot(stateDir));
    expect(releaseLink).toBe(join(NODE_RELEASES_DIR, releaseName));
    const release = join(stateDir, "runtime", releaseLink);
    expect(existsSync(join(release, "LICENSE"))).toBe(true);
    expect(readdirSync(join(stateDir, "runtime", "releases"))).toEqual([releaseName]);
    expect(stagingResidue(join(stateDir, "runtime", "releases"))).toEqual([]);
    expect(decoyRuns()).toEqual([]);

    const repeat: string[] = [];
    const repeated = await runtimeInstallCommand(["--json"], (text) => repeat.push(text), {
      env: stateEnv(stateDir),
      fetchArchive: source.fetchArchive,
      expectedSha256: installedArchive().sha256,
    });
    expect(repeated).toBe(0);
    expect(parseInstall(repeat).status).toBe("satisfied");
    // A verified selection is never downloaded again.
    expect(source.calls()).toBe(1);
    expect(readdirSync(join(stateDir, "runtime", "releases"))).toEqual([releaseName]);
    expect(readlinkSync(nodeRuntimeRoot(stateDir))).toBe(releaseLink);
    expect(stagingResidue(join(stateDir, "runtime", "releases"))).toEqual([]);
    expect(decoyRuns()).toEqual([]);
  });

  it("refuses a checksum mismatch by name and never executes the candidate", { timeout: 60_000 }, async () => {
    const stateDir = join(base, "mismatch-state");
    const candidateMarker = join(base, "mismatch-candidate-ran");
    const lines: string[] = [];
    const code = await runtimeInstallCommand(["--json"], (text) => lines.push(text), {
      env: stateEnv(stateDir),
      fetchArchive: archiveSource(tarGzip(nodeFixtureEntries(interpreterScript(PIN, candidateMarker)))).fetchArchive,
      // The archive does not match the digest this install was told to expect.
      expectedSha256: installedArchive().sha256,
    });

    expect(code).toBe(1);
    const refusal = JSON.parse(lines.join("")) as { error: { code: string; details: { recovery?: string[] } } };
    expect(refusal.error.code).toBe("NODE_RUNTIME_CHECKSUM_MISMATCH");
    expect(existsSync(candidateMarker)).toBe(false);

    const releases = join(stateDir, "runtime", "releases");
    const names = readdirSync(releases);
    expect(names.filter((name) => !name.startsWith(".node-staging-"))).toEqual([]);
    for (const name of names.filter((entry) => entry.startsWith(".node-staging-"))) {
      // The staged tree is retained as recovery evidence, and holds no extracted interpreter.
      expect(existsSync(join(releases, name, "bin", "node"))).toBe(false);
      expect(refusal.error.details.recovery?.some((path: string) => path.endsWith(name))).toBe(true);
    }
  });

  it("onboards a clean state and home, then completes one SDK turn under the owned interpreter", { timeout: 180_000 }, async () => {
    const stateDir = join(base, "serve-state");
    const homeDir = join(base, "serve-home");
    const env = stateEnv(stateDir, homeDir);
    const source = archiveSource(installedArchive().bytes);
    const baseline = { int: process.listeners("SIGINT"), term: process.listeners("SIGTERM") };
    const hubs: RunningHub[] = [];
    try {
      let captured: RunningHub | undefined;
      const code = await serveMain({
        assertRuntime: true,
        env,
        exit: () => undefined,
        installNode: (options) =>
          installNodeRuntime({
            ...options,
            fetchArchive: source.fetchArchive,
            expectedSha256: installedArchive().sha256,
          }),
        install: (home, options) => ensureInstalled(home, { ...options, registry: loopback().url }),
        start: async (state, port, seams) => {
          const hub = await startListener(state, port, seams);
          captured = hub;
          hubs.push(hub);
          return hub;
        },
      });

      expect(code).toBe(0);

      const resolved = resolveManagedHome(env["MSTAR_DSH_HOME"], stateDir);
      if (!resolved.ok) throw new Error(resolved.message);
      const homePath = resolved.path;
      const executable = join(homePath, DSH_EXECUTABLE);
      const owned = nodeRuntimeExecutable(stateDir);

      // The real guard ran its version probe and every profile dump before the bind, in one fresh
      // validation home it disposed of itself.
      expectGuardRun(guardInvocations(), owned, executable);

      if (captured === undefined) throw new Error("onboarding returned without a listener");
      const health = await fetch(`http://127.0.0.1:${captured.port}/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true });

      expect(existsSync(join(homePath, "runtime", "LICENSE"))).toBe(true);
      expect(existsSync(join(homePath, "runtime", "THIRD_PARTY_NOTICES.md"))).toBe(true);
      expect(stagingResidue(homePath)).toEqual([]);
      expect(stagingResidue(join(homePath, "runtime"))).toEqual([]);
      expect(decoyRuns()).toEqual([]);

      const home = openManagedHome(resolved);
      try {
        const opened = await openSdkSession(
          { home, node: owned, executable, patch: join(homePath, "sdk.yml") },
          { initializeTimeoutMs: 10_000, promptTimeoutMs: 10_000, processLifetimeMs: 30_000 },
        );
        if (!opened.ok) throw new Error(`the SDK session refused: ${opened.code}`);
        const session = opened.session;
        try {
          const outcome = await session.prompt("ping");
          expect(outcome).toEqual({
            ok: true,
            result: {
              endKind: "completed",
              finalSeen: true,
              text: "provider:ping|echo:provider:ping",
              usage: [{ inputTokens: 1, cacheReadTokens: null, cacheWriteTokens: null, outputTokens: 2 }],
              rpc: "result",
            },
          });

          const provider = loopback().records.find((record) => record.path === "/provider");
          const mcp = loopback().records.find((record) => record.path === "/mcp");
          expect(provider).toBeDefined();
          expect(mcp).toBeDefined();
          if (provider === undefined || mcp === undefined) return;

          // The observed child is the owned interpreter, launched from the managed home.
          expect(provider.body["execPath"]).toBe(realpathSync(owned));
          expect(provider.body["node"]).toBe(PIN);
          const argv = provider.body["argv"] as string[];
          expect(argv.slice(1)).toEqual([executable, "--profile", "sdk", "--patch", join(homePath, "sdk.yml")]);
          expect(mcp.body["params"]).toEqual({ name: "fixture.echo", arguments: { text: "provider:ping" } });

          // The child env is the guard's allowlist and nothing else.
          const childEnv = provider.body["env"] as Record<string, string>;
          const allowed = new Set(["PATH", "HOME", "DSH_HOME", "DSH_TELEMETRY_DISABLED", "TMPDIR"]);
          // CoreFoundation adds its text encoding to every child it spawns on darwin; no other key
          // may reach the child, and neither Hub path is inherited.
          const injected = new Set(["__CF_USER_TEXT_ENCODING"]);
          expect(Object.keys(childEnv).filter((key) => !allowed.has(key) && !injected.has(key))).toEqual([]);
          expect(childEnv["MSTAR_HUB_STATE_DIR"]).toBeUndefined();
          expect(childEnv["MSTAR_DSH_HOME"]).toBeUndefined();
          expect(childEnv["PATH"]).toBe("/usr/bin:/bin");
          expect(childEnv["HOME"]).toBe(home.identity.path);
          expect(childEnv["DSH_HOME"]).toBe(home.identity.path);
          expect(childEnv["DSH_TELEMETRY_DISABLED"]).toBe("1");

          expect(await session.close()).toBe("gone");
        } finally {
          await session.kill();
        }
      } finally {
        home.close();
      }

      // Repeat install: the same state and home stay selected, and nothing on disk is rebuilt.
      const credentials = join(homePath, "credentials.json");
      writeFileSync(credentials, '{"account":"fixture-account"}\n');
      const installedDigest = createHash("sha256").update(readFileSync(executable)).digest("hex");
      const releases = readdirSync(join(stateDir, "runtime", "releases"));
      const fetchCalls = source.calls();
      const npmCalls = loopback().npmRequests.length;

      const repeat: string[] = [];
      const codeAgain = await runtimeInstallCommand(["--json"], (text) => repeat.push(text), {
        env,
        fetchArchive: source.fetchArchive,
        expectedSha256: installedArchive().sha256,
      });
      expect(codeAgain).toBe(0);
      expect(parseInstall(repeat).status).toBe("satisfied");
      expect(source.calls()).toBe(fetchCalls);

      const invocationsBeforeSecondStart = guardInvocations().length;
      const second = await serveMain({
        assertRuntime: true,
        env,
        exit: () => undefined,
        installNode: (options) =>
          installNodeRuntime({
            ...options,
            fetchArchive: source.fetchArchive,
            expectedSha256: installedArchive().sha256,
          }),
        install: (home, options) => ensureInstalled(home, { ...options, registry: loopback().url }),
        start: async (state, port, seams) => {
          const hub = await startListener(state, port, seams);
          hubs.push(hub);
          return hub;
        },
      });
      expect(second).toBe(0);
      // The second start ran the same real guard over all three profiles in a new validation home.
      expectGuardRun(guardInvocations().slice(invocationsBeforeSecondStart), owned, executable);
      // A published runtime is verified, never reinstalled: no package request reaches the registry.
      expect(loopback().npmRequests.length).toBe(npmCalls);
      expect(readdirSync(join(stateDir, "runtime", "releases"))).toEqual(releases);
      expect(createHash("sha256").update(readFileSync(executable)).digest("hex")).toBe(installedDigest);
      expect(readFileSync(credentials, "utf8")).toBe('{"account":"fixture-account"}\n');
      expect(stagingResidue(homePath)).toEqual([]);
      expect(decoyRuns()).toEqual([]);
    } finally {
      for (const hub of hubs) await stop(hub.server, hub.db, true);
      // `serveMain` registers process signal handlers for its listener; this test owns them.
      for (const listener of process.listeners("SIGINT")) {
        if (!baseline.int.includes(listener)) process.removeListener("SIGINT", listener);
      }
      for (const listener of process.listeners("SIGTERM")) {
        if (!baseline.term.includes(listener)) process.removeListener("SIGTERM", listener);
      }
    }
  });
});
