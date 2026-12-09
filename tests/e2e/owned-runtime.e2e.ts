/**
 * The shipped shell entry and one SDK turn under the application-owned Node.
 *
 * Every launch here is a real process. `bin/hub` is invoked as a subprocess with `PATH` holding a
 * runnable decoy `node`/`dsh` first, so any lookup of either leaves a marker and fails the test; the
 * launcher must instead select or bootstrap the owned build. The exact Node archive is built from a
 * distribution already on this host, and a fixture `curl` first on `PATH` copies it in place of the
 * official URL, so no network is used. The pinned dsh is a fake npm package served by a loopback
 * registry and must answer the committed snapshot trees, so onboarding runs the real `assertDsh`
 * guard over all three profiles before the listener.
 *
 * Two proofs, never one: the shell entry covers `--help`, the checksum refusal, `runtime install`
 * and a guarded `serve` from a prepared state/home; the SDK turn is a separate real subprocess of
 * the owned interpreter, admitted directly rather than through a Hub-owned episode.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DSH_PACKAGE, ensureInstalled } from "../../packages/hub/src/dsh/installer.js";
import { DSH_PIN } from "../../packages/hub/src/dsh/pin.js";
import { openManagedHome, resolveManagedHome } from "../../packages/hub/src/dsh/managed-home.js";
import { openSdkSession } from "../../packages/hub/src/dsh/sdk-runner.js";
import {
  installNodeRuntime,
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

const PIN = NODE_RUNTIME_PIN.version;
const TARGET = resolveNodeTarget(process.platform, process.arch);
const DSH_EXECUTABLE = join("runtime", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
const HUB_PACKAGE = fileURLToPath(new URL("../../packages/hub/", import.meta.url));
/** The shipped launcher's official download base; the fixture copy points it at the loopback. */
const URL_BASE = "https://nodejs.org/dist";
/** The archive's path on the loopback server, with the shipped URL's own version and target. */
const ARCHIVE_PATH = `/dist/v${PIN}/node-v${PIN}-${TARGET}.tar.gz`;

/**
 * The process environment as it was when the compiler was found. A driver finds its own assembler
 * and linker through `PATH`, and later cases change `PATH` for their children, so the compile below
 * runs with this snapshot rather than with whatever the current environment holds.
 */
const COMPILER_ENV: NodeJS.ProcessEnv = { ...process.env };

/**
 * The absolute path of a C compiler for the Linux loader-boundary case, or `null` when this host has
 * none. The loader variables are a Linux (glibc) mechanism, so the probe runs there only. The path is
 * resolved once, here, because later cases change `PATH` for their own children and a bare name
 * would stop resolving in this process.
 */
const C_COMPILER = (() => {
  if (process.platform !== "linux") return null;
  const directories = (process.env.PATH ?? "").split(":").filter((entry) => entry.startsWith("/"));
  for (const directory of directories) {
    for (const name of ["cc", "gcc", "clang"]) {
      const candidate = join(directory, name);
      try {
        accessSync(candidate, constants.X_OK);
        execFileSync(candidate, ["--version"], { stdio: "ignore" });
        return candidate;
      } catch {
        // Not this entry: try the next name or directory.
      }
    }
  }
  return null;
})();

interface LoopbackRecord {
  readonly path: string;
  readonly body: Record<string, unknown>;
}

/** The loopback npm registry plus the headless provider/MCP the fake dsh talks to. */
interface Loopback {
  readonly url: string;
  readonly records: LoopbackRecord[];
  /** Every registry request, so a repeat start can prove dsh was never installed again. */
  readonly npmRequests: string[];
  /** The base the fixture launcher names instead of the official dist URL. */
  readonly distBase: string;
  /** Every archive request the launcher's own `/usr/bin/curl` made, in order. */
  readonly archiveRequests: string[];
  readonly setTarball: (bytes: Buffer) => void;
  readonly setArchive: (bytes: Buffer) => void;
  readonly close: () => Promise<void>;
}

interface InstallOutput {
  readonly status: "installed" | "satisfied";
  readonly runtime: {
    readonly version: string;
    readonly target: string;
    readonly root: string;
    readonly executable: string;
    readonly archiveSha256: string;
  };
  readonly cleanup?: readonly string[];
  readonly recovery?: readonly string[];
}

interface StopReceipt {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly forced: boolean;
}

/** A running `bin/hub serve`: its listener port and a graceful stop. */
interface ShellHub {
  readonly port: number;
  readonly stop: () => Promise<StopReceipt>;
}

let base: string;
let decoyDir: string;
let decoyMarker: string;
let originalPath: string | undefined;
let archive: { readonly bytes: Buffer; readonly sha256: string };
let fixture: Loopback | undefined;
/** Every launch of the fake dsh, so the test can show the real guard drove all three profiles. */
let guardLog: string;
/** Shell children from the moment they spawn, so a readiness failure can never leak one. */
const shellChildren = new Set<ChildProcess>();
/** Children whose `close` fired: a drained child, never merely an exited or signalled one. */
const drainedChildren = new WeakSet<ChildProcess>();
/** Every harness wait is bounded, so a stalled child or server can never hang teardown. */
const CLOSE_BOUND_MS = 5_000;

function delay(ms: number): Promise<void> {
  return new Promise<void>((settle) => {
    setTimeout(settle, ms);
  });
}

/** Registers a child and records the only event that means its pipes are drained. */
function trackShellChild(child: ChildProcess): void {
  shellChildren.add(child);
  child.once("close", () => {
    drainedChildren.add(child);
  });
}

/** Removes a child from the registry only once it is drained. */
function releaseShellChild(child: ChildProcess): boolean {
  if (!drainedChildren.has(child)) return false;
  shellChildren.delete(child);
  return true;
}

/** Whether the child reported `close` (pipes drained) before the bound; exit is not close. */
async function closedWithin(child: ChildProcess, boundMs: number): Promise<boolean> {
  if (drainedChildren.has(child)) return true;
  const closed = new Promise<boolean>((settle) => {
    child.once("close", () => settle(true));
  });
  const expiry = new Promise<boolean>((settle) => {
    setTimeout(() => settle(false), boundMs);
  });
  return Promise.race([closed, expiry]);
}

/** Kills and joins every registered shell child under a bound; unresolved ones stay registered. */
async function reapShellChildren(): Promise<void> {
  const unresolved: string[] = [];
  for (const child of [...shellChildren]) {
    if (!drainedChildren.has(child)) child.kill("SIGKILL");
    if (await closedWithin(child, CLOSE_BOUND_MS)) releaseShellChild(child);
    else unresolved.push(`pid ${String(child.pid)}`);
  }
  if (unresolved.length > 0) {
    throw new Error(`fixture: shell children did not drain within ${CLOSE_BOUND_MS} ms: ${unresolved.join(", ")}`);
  }
}

/**
 * Closes a server under a bound: an open connection would otherwise keep `close()` pending and
 * block teardown, so the bound destroys the remaining connections and reports the forced close.
 */
async function closeBounded(server: Server, label: string, boundMs = CLOSE_BOUND_MS): Promise<boolean> {
  const closed = new Promise<boolean>((settle) => {
    server.close(() => settle(true));
  });
  const expiry = new Promise<boolean>((settle) => {
    setTimeout(() => settle(false), boundMs);
  });
  if (await Promise.race([closed, expiry])) return true;
  server.closeAllConnections();
  const settled = await Promise.race([closed, delay(1_000).then(() => false)]);
  console.error(`fixture: ${label} did not close within ${boundMs} ms; its open connections were destroyed`);
  return settled;
}

let fixtureNode: string | undefined;

/** The digest of the local distribution's interpreter: what a fixture-manifest target commits. */
function fixtureNodeSha256(): string {
  fixtureNode ??= digestOf(readFileSync(join(distributionRoot(), "bin", "node")));
  return fixtureNode;
}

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

/**
 * A detached process that mutates one artifact of a running case, standing in for a process that
 * shares this user's UID. The test starts it; the shipped launcher never reads a test knob.
 */
type WriterKind = "foreign" | "mutate-late" | "mutate-sealed" | "replace-extracted";

function writerScript(kind: WriterKind, payload: string, log: string): string {
  const quotedLog = JSON.stringify(log);
  const loop = (body: string, limit = 600): string => `i=0
while [ "$i" -lt ${limit} ]; do
${body}
  i=$((i + 1))
  sleep 0.01
done`;
  const work = `for work in "\${TMPDIR:-/tmp}"/mstar-hub-node.*; do
  if [ -d "$work" ]; then`;
  const spool = `for spool in "\${TMPDIR:-/tmp}"/mstar-hub-spool.*; do
  if [ -f "$spool/entries.txt" ]; then`;
  if (kind === "foreign") {
    return loop(`  ${work}
    printf 'fixture foreign entry\\n' >"$work/foreign-entry"
    mkdir -p "$work/node-v${PIN}-${TARGET}/bin"
    printf 'fixture pre-created entry\\n' >"$work/node-v${PIN}-${TARGET}/bin/node"
    printf 'fixture pre-created bookkeeping\\n' >"$work/entries.txt"
    printf 'fixture pre-created bookkeeping\\n' >"$work/paths.txt"
    printf 'foreign\\n' >>${quotedLog}
    exit 0
  fi
done`);
  }
  if (kind === "mutate-late") {
    return loop(`  for marker in "\${TMPDIR:-/tmp}"/mstar-hub-*/entries.txt; do
    if [ -f "$marker" ]; then
      for download in "\${TMPDIR:-/tmp}"/mstar-hub-node.*/node-v*.tar.gz; do
        if [ -f "$download" ]; then
          dd if=${JSON.stringify(payload)} of="$download" bs=1024 count=64 conv=notrunc 2>/dev/null
          printf 'late-mutation\\n' >>${quotedLog}
          exit 0
        fi
      done
    fi
  done`);
  }
  if (kind === "mutate-sealed") {
    return loop(`  ${spool}
    for sealed in "$spool"/node-v*.tar.gz; do
      if [ -f "$sealed" ]; then
        /usr/bin/chflags nouchg "$sealed" 2>/dev/null || :
        chmod u+w "$sealed" 2>/dev/null || :
        : >"$sealed" 2>/dev/null
        cat ${JSON.stringify(payload)} >"$sealed" 2>/dev/null
        printf 'spool-mutation\\n' >>${quotedLog}
        exit 0
      fi
    done
  fi
done`, 400);
  }
  return loop(`  if [ -d "\${MSTAR_HUB_STATE_DIR:-/nonexistent}" ]; then
    for candidate in "\${TMPDIR:-/tmp}"/mstar-hub-extract.*/node-v${PIN}-${TARGET}/LICENSE; do
      if [ -f "$candidate" ]; then
        printf 'fixture replacement\\n' >"$candidate.new"
        mv -f "$candidate.new" "$candidate"
        printf 'replacement\\n' >>${quotedLog}
        exit 0
      fi
    done
  fi`);
}

/** Starts a writer process and returns the handle a case stops in `finally`. */
function startWriter(
  kind: WriterKind,
  options: { readonly payload?: string; readonly log: string; readonly stateDir: string },
): { readonly stop: () => void } {
  const child = spawn("/bin/sh", ["-c", writerScript(kind, options.payload ?? "", options.log)], {
    env: {
      PATH: "/usr/bin:/bin",
      TMPDIR: base,
      MSTAR_HUB_STATE_DIR: options.stateDir,
    },
    stdio: "ignore",
  });
  return {
    stop: () => {
      try {
        if (child.pid !== undefined) process.kill(child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    },
  };
}

function decoyRuns(): readonly string[] {
  return existsSync(decoyMarker) ? readFileSync(decoyMarker, "utf8").split("\n").filter((line) => line !== "") : [];
}

/**
 * The image a launcher exec'd, as this platform's kernel sees it: the exec path on macOS
 * (`ps -o comm=`), and on Linux both `/proc/<pid>/exe` (the executed file) and the first `argv`
 * word (the path `execve` was given, which is what distinguishes a canonical exec from an alias).
 */
function processImages(pid: number): readonly string[] {
  if (process.platform === "darwin") {
    return [execFileSync("/bin/ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8" }).trim()];
  }
  const exe = readlinkSync(`/proc/${pid}/exe`);
  const argv0 = (readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\u0000")[0] ?? "").trim();
  return [exe, argv0];
}

/** Every archive request the launcher's own download step made. */
function downloads(): readonly string[] {
  return [...loopback().archiveRequests];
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
  const archiveRequests: string[] = [];
  let tarball: Buffer | undefined;
  let served: Buffer | undefined;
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
      if (request.method === "GET" && pathname === ARCHIVE_PATH) {
        // The launcher's own `/usr/bin/curl` download, answered here instead of nodejs.org.
        if (served === undefined) {
          response.writeHead(503).end();
          return;
        }
        archiveRequests.push(pathname);
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(served.length),
        });
        response.end(served);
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
    distBase: `${baseUrl}/dist`,
    archiveRequests,
    setTarball: (bytes) => {
      tarball = bytes;
    },
    setArchive: (bytes) => {
      served = bytes;
    },
    close: () => closeBounded(server, "loopback").then(() => undefined),
  };
}

/**
 * The environment a shell case spawns into: only the decoy bin and the system directories on `PATH`,
 * so any `node`/`dsh` lookup finds the decoy while the launcher's own fixed tools still work.
 */
function shellEnv(stateDir: string | undefined, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: `${decoyDir}:/usr/bin:/bin`,
    ...(stateDir === undefined ? {} : { MSTAR_HUB_STATE_DIR: stateDir }),
    ...extra,
  };
}

/**
 * One finite shell case: the launcher as a subprocess, its exit and both captured streams. It is
 * asynchronous because the loopback download server has to answer the launcher's own curl.
 */
async function runShell(
  root: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 120_000,
  shell?: string,
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  const script = join(root, "bin", "hub");
  const child = spawn(shell ?? script, shell === undefined ? args : [script, ...args], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const killer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const code = await new Promise<number | null>((settle) => {
    child.once("close", (exitCode) => settle(exitCode));
  });
  clearTimeout(killer);
  return { code, stdout, stderr };
}

/**
 * A package root that runs the shipped launcher against one fixture release manifest. Exactly two
 * things differ from `packages/hub`: the launcher's official download base points at the loopback
 * server (the download command itself is untouched), and `src/node-runtime-release.txt` names the
 * locally built archive and interpreter digests. The product has no test URL or digest knob.
 */
function fixtureRoot(
  name: string,
  overrides: { readonly archiveSha256?: string; readonly executableSha256?: string } = {},
): string {
  const root = join(base, name);
  mkdirSync(join(root, "bin"), { recursive: true });
  cpSync(join(HUB_PACKAGE, "src"), join(root, "src"), { recursive: true });
  copyFileSync(join(HUB_PACKAGE, "package.json"), join(root, "package.json"));
  const launcher = readFileSync(join(HUB_PACKAGE, "bin", "hub"), "utf8");
  if (!launcher.includes(URL_BASE)) throw new Error("the shipped launcher no longer names the official download base");
  writeFileSync(join(root, "bin", "hub"), launcher.replace(URL_BASE, loopback().distBase));
  chmodSync(join(root, "bin", "hub"), 0o755);
  symlinkSync(join(HUB_PACKAGE, "node_modules"), join(root, "node_modules"));
  // Both committed digests for this target come from the fixture: the locally built archive and the
  // interpreter inside the local distribution it was built from.
  const archiveDigest = overrides.archiveSha256 ?? installedArchive().sha256;
  const executableDigest = overrides.executableSha256 ?? fixtureNodeSha256();
  const manifest = readFileSync(join(root, "src", "node-runtime-release.txt"), "utf8")
    .split("\n")
    .map((line) =>
      line.startsWith(`${TARGET ?? ""}.node `)
        ? `${TARGET}.node ${executableDigest}`
        : line.startsWith(`${TARGET ?? ""} `)
          ? `${TARGET} ${archiveDigest}`
          : line,
    )
    .join("\n");
  writeFileSync(join(root, "src", "node-runtime-release.txt"), manifest);
  return root;
}

/** An installer-shaped selected state built from the exact local Node distribution. */
interface SelectedState {
  readonly stateDir: string;
  readonly releases: string;
  readonly release: string;
  readonly node: string;
  readonly marker: string;
  readonly executableSha256: string;
}

/**
 * A state the installer could have published: the real local `bin/node` (whose digest must be the
 * committed official one), a contained npm CLI, the installer's exact one-line marker with the
 * official archive digest and the real executable digest, the public switch, and private 0700
 * directories. The shipped launcher is meant to select it without downloading anything.
 */
function selectedState(name: string, options: { readonly generation?: number } = {}): SelectedState {
  if (TARGET === undefined) throw new Error("no committed Node target");
  const stateDir = join(base, name);
  const runtime = join(stateDir, "runtime");
  const releases = join(runtime, "releases");
  const archiveSha256 = NODE_RUNTIME_PIN.archives[TARGET];
  const releaseName =
    options.generation === undefined ? `${PIN}-${archiveSha256}` : `${PIN}-${archiveSha256}-g${options.generation}`;
  const release = join(releases, releaseName);
  const node = join(release, "bin", "node");
  const npmCli = join(release, "lib", "node_modules", "npm", "bin", "npm-cli.js");
  mkdirSync(join(release, "bin"), { recursive: true });
  mkdirSync(dirname(npmCli), { recursive: true });
  copyFileSync(join(distributionRoot(), "bin", "node"), node);
  chmodSync(node, 0o755);
  writeFileSync(npmCli, "fixture npm cli\n");
  const executableSha256 = digestOf(readFileSync(node));
  // The exact local distribution is the official build: the committed executable digest must match.
  expect(executableSha256).toBe(NODE_RUNTIME_PIN.executables[TARGET]);
  const marker = join(release, ".mstar-node-runtime.json");
  writeFileSync(
    marker,
    `{"version":"${PIN}","target":"${TARGET}","archiveSha256":"${archiveSha256}","executableSha256":"${executableSha256}"}\n`,
    { mode: 0o600 },
  );
  symlinkSync(join("releases", releaseName), join(runtime, "node"));
  for (const directory of [stateDir, runtime, releases]) chmodSync(directory, 0o700);
  return { stateDir, releases, release, node, marker, executableSha256 };
}

/** The shipped launcher against a selected state: any bootstrap would fail at once, offline. */
function shippedEnv(stateDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return shellEnv(stateDir, {
    TMPDIR: base,
    https_proxy: "http://127.0.0.1:1",
    HTTPS_PROXY: "http://127.0.0.1:1",
    ...extra,
  });
}

/**
 * A selection that is internally consistent but forged: its marker digest matches the malicious
 * executable it points at, and that stand-in even reports the pin. Only the committed executable
 * digest can tell it apart from a real installer publication.
 */
function forgedSelection(stateDir: string, markerPath: string): { readonly release: string } {
  const runtime = join(stateDir, "runtime");
  const releases = join(runtime, "releases");
  const archiveSha256 = installedArchive().sha256;
  const release = join(releases, `${PIN}-${archiveSha256}`);
  const node = join(release, "bin", "node");
  const npmCli = join(release, "lib", "node_modules", "npm", "bin", "npm-cli.js");
  mkdirSync(join(release, "bin"), { recursive: true });
  mkdirSync(dirname(npmCli), { recursive: true });
  writeFileSync(node, `#!/bin/sh\necho "$0" >> ${JSON.stringify(markerPath)}\necho v${PIN}\n`, { mode: 0o755 });
  writeFileSync(npmCli, "fixture npm cli\n");
  const executableSha256 = digestOf(readFileSync(node));
  writeFileSync(
    join(release, ".mstar-node-runtime.json"),
    `{"version":"${PIN}","target":"${TARGET}","archiveSha256":"${archiveSha256}","executableSha256":"${executableSha256}"}\n`,
    { mode: 0o600 },
  );
  symlinkSync(join("releases", `${PIN}-${archiveSha256}`), join(runtime, "node"));
  for (const directory of [stateDir, runtime, releases]) chmodSync(directory, 0o700);
  return { release };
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
  if (!existsSync(guardLog)) return [];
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

/** The state directory as this host's own installer accepts it, from the locally built archive. */
async function installOwnedNode(stateDir: string): Promise<string> {
  const source = archiveSource(installedArchive().bytes);
  const result = await installNodeRuntime({
    stateDir,
    fetchArchive: source.fetchArchive,
    expectedSha256: installedArchive().sha256,
  });
  if (!result.ok) throw new Error(`the fixture install refused: ${result.message}`);
  return result.runtime.executable;
}

/** The managed home with the fake pinned dsh already published, using the existing registry seam. */
async function prepareHome(homeDir: string, stateDir: string, owned: string): Promise<string> {
  const resolved = resolveManagedHome(homeDir, stateDir);
  if (!resolved.ok) throw new Error(resolved.message);
  const home = openManagedHome(resolved);
  try {
    const installed = await ensureInstalled(home, { node: owned, registry: loopback().url });
    if (!installed.ok) throw new Error(`the dsh fixture install refused: ${installed.message}`);
  } finally {
    home.close();
  }
  return join(home.identity.path, DSH_EXECUTABLE);
}

/**
 * `bin/hub serve` as an operator runs it: the launcher selects the owned interpreter, execs the CLI
 * and reports its listener on stdout. The returned stop receipt is what teardown checks, so a Hub
 * that ignores SIGTERM is reported instead of silently leaked.
 */
async function startShellHub(root: string, env: NodeJS.ProcessEnv, readinessMs = 120_000): Promise<ShellHub> {
  const child = spawn(join(root, "bin", "hub"), ["serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  // Registered before readiness can fail: a child that never listens is still owned from spawn.
  trackShellChild(child);
  let text = "";
  const ready = new Promise<number>((settle, fail) => {
    const deadline = setTimeout(
      () =>
        fail(
          new Error(
            `the shell entry (pid ${String(child.pid)}) never reported a listener within ${readinessMs} ms:\n${text.slice(-2_000)}`,
          ),
        ),
      readinessMs,
    );
    const listen = (chunk: Buffer): void => {
      text += chunk.toString("utf8");
      const match = /hub: listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(text);
      if (match === null) return;
      clearTimeout(deadline);
      settle(Number(match[1]));
    };
    child.stdout?.on("data", listen);
    child.stderr?.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      clearTimeout(deadline);
      fail(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(deadline);
      fail(new Error(`the shell entry exited before listening (${String(code)}/${String(signal)}):\n${text.slice(-2_000)}`));
    });
  });
  let port: number;
  try {
    port = await ready;
  } catch (cause) {
    // A readiness failure stops the child it registered instead of leaving it to the test's finally.
    await stopShell(child);
    throw cause;
  }
  return {
    port,
    stop: () => stopShell(child),
  };
}

/** SIGTERM first, SIGKILL only after the bound: the receipt says which one ended the Hub. */
async function stopShell(child: ChildProcess): Promise<StopReceipt> {
  try {
    if (drainedChildren.has(child)) {
      return { code: child.exitCode, signal: child.signalCode, forced: false };
    }
    const closed = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((settle) => {
      child.once("close", (code, signal) => settle({ code, signal }));
    });
    const expiry = new Promise<true>((settle) => {
      setTimeout(() => settle(true), 10_000);
    });
    child.kill("SIGTERM");
    let forced = false;
    if (await Promise.race([closed.then(() => false), expiry])) {
      forced = true;
      child.kill("SIGKILL");
      if (!(await closedWithin(child, 2_000))) {
        // Unresolved: it stays registered, so the afterAll sweep reports it instead of assuming success.
        return { code: null, signal: "SIGKILL", forced };
      }
    }
    const exit = await closed;
    return { ...exit, forced };
  } finally {
    releaseShellChild(child);
  }
}

beforeAll(async () => {
  // Captured before anything else, so a setup failure can never delete a PATH that existed.
  originalPath = process.env["PATH"];
  base = mkdtempSync(join(tmpdir(), "mstar-owned-runtime-"));
  try {
    decoyDir = join(base, "ambient-bin");
    decoyMarker = join(base, "decoy-runs.log");
    mkdirSync(decoyDir);
    const nodeDecoy = join(decoyDir, "node");
    const dshDecoy = join(decoyDir, "dsh");
    writeFileSync(nodeDecoy, decoyProgram(`v${PIN}`));
    writeFileSync(dshDecoy, decoyProgram(DSH_PIN.version));
    for (const path of [nodeDecoy, dshDecoy]) chmodSync(path, 0o755);

    if (TARGET === undefined) throw new Error(`no committed Node ${PIN} archive for ${process.platform}-${process.arch}`);
    const bytes = distributionArchive(TARGET);
    archive = { bytes, sha256: digestOf(bytes) };

    guardLog = join(base, "guard-invocations.log");
    fixture = await startLoopback();
    fixture.setTarball(fakeDshTarball(fixture.url, guardLog));
    fixture.setArchive(archive.bytes);
    process.env["PATH"] = decoyDir;
  } catch (error) {
    if (originalPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = originalPath;
    rmSync(base, { recursive: true, force: true });
    throw error;
  }
}, 180_000);

afterAll(async () => {
  try {
    try {
      await reapShellChildren();
    } finally {
      // Globals first: a cleanup that cannot settle below can no longer keep PATH or the root.
      if (originalPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = originalPath;
      if (base !== undefined) rmSync(base, { recursive: true, force: true });
    }
  } finally {
    await fixture?.close();
  }
});

describe("owned Node runtime", () => {
  it("answers --help from the shipped launcher without Node or a state directory", async () => {
    const usage = readFileSync(join(HUB_PACKAGE, "src", "cli-usage.txt"), "utf8");
    const direct = await runShell(HUB_PACKAGE, ["--help"], shellEnv(undefined, { TMPDIR: base }));
    expect(direct.code).toBe(0);
    expect(direct.stdout).toBe(usage);
    expect(direct.stdout).toContain("hub runtime install");

    // A symlinked bin path is the real install shape: the launcher resolves it to the package root.
    const linkedDir = join(base, "linked-bin");
    mkdirSync(linkedDir);
    const linked = join(linkedDir, "hub");
    symlinkSync(join(HUB_PACKAGE, "bin", "hub"), linked);
    const throughLink = spawnSync(linked, ["--help"], {
      env: shellEnv(undefined, { TMPDIR: base }),
      encoding: "utf8",
    });
    expect(throughLink.status).toBe(0);
    expect(throughLink.stdout).toBe(usage);
    // Neither invocation reached the decoy Node the clean PATH resolves first.
    expect(decoyRuns()).toEqual([]);
  });

  it("installs the exact build through the shipped shell entry and reuses it on repeat", { timeout: 300_000 }, async () => {
    const root = fixtureRoot("install-root");
    // The fixture copy is the shipped launcher byte for byte except for the download base.
    expect(readFileSync(join(root, "bin", "hub"), "utf8").replace(loopback().distBase, URL_BASE)).toBe(
      readFileSync(join(HUB_PACKAGE, "bin", "hub"), "utf8"),
    );

    const stateDir = join(base, "shell-install-state");
    const env = shellEnv(stateDir, { TMPDIR: base });

    const first = await runShell(root, ["runtime", "install", "--json"], env, 300_000);
    expect(first.stderr).toBe("");
    expect(first.code).toBe(0);
    const installed = JSON.parse(first.stdout) as InstallOutput;
    // The launcher bootstrapped the state; the CLI then verified and reused exactly that release.
    expect(installed.status).toBe("satisfied");
    expect(installed.runtime.version).toBe(PIN);
    expect(installed.runtime.target).toBe(TARGET);
    expect(installed.runtime.archiveSha256).toBe(installedArchive().sha256);

    const releaseName = `${PIN}-${installedArchive().sha256}`;
    expect(readlinkSync(nodeRuntimeRoot(stateDir))).toBe(join(NODE_RELEASES_DIR, releaseName));
    const release = realpathSync(join(stateDir, "runtime", NODE_RELEASES_DIR, releaseName));
    expect(installed.runtime.root).toBe(release);
    expect(installed.runtime.executable).toBe(join(release, "bin", "node"));
    expect(statSync(installed.runtime.executable).mode & 0o111).not.toBe(0);
    expect(execFileSync(installed.runtime.executable, ["--version"], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" }).trim()).toBe(
      `v${PIN}`,
    );
    // The launcher's own `/usr/bin/curl` fetched the shipped URL path over the loopback, once, and
    // neither decoy was ever executed.
    expect(downloads()).toEqual([ARCHIVE_PATH]);
    expect(decoyRuns()).toEqual([]);
    expect(stagingResidue(join(stateDir, "runtime", "releases"))).toEqual([]);
    // The launcher's private staging directory is gone too.
    expect(readdirSync(base).filter((name) => name.startsWith("mstar-hub-node."))).toEqual([]);

    // Repeat: the verified selection is executed directly, so nothing is downloaded again.
    const repeat = await runShell(root, ["runtime", "install", "--json"], env, 300_000);
    expect(repeat.code).toBe(0);
    expect((JSON.parse(repeat.stdout) as InstallOutput).status).toBe("satisfied");
    expect(downloads()).toHaveLength(1);
    expect(decoyRuns()).toEqual([]);
    expect(readdirSync(join(stateDir, "runtime", "releases"))).toEqual([releaseName]);
  });

  /**
   * The child environment's caller-derived keys. The child shell exports `PWD` and `SHLVL` itself and
   * the macOS runtime adds `__CF_USER_TEXT_ENCODING` when a process starts, so those three carry no
   * caller value and are left out of the comparison.
   */
  function childEnvironmentKeys(env: Record<string, string>): string[] {
    const own = new Set(["PWD", "SHLVL", "__CF_USER_TEXT_ENCODING"]);
    return Object.keys(env)
      .filter((key) => !own.has(key))
      .sort();
  }

  it("starts the CLI with only the state directory and the caller's own path settings", { timeout: 60_000 }, async () => {
    const root = fixtureRoot("child-env-root");
    const stateDir = join(base, "child-env-state");
    await installOwnedNode(stateDir);
    const record = join(base, "child-env.json");
    // The verified fast path execs this file: it records the argv and the environment it was started
    // with, so the handoff's child environment is observed, not assumed.
    writeFileSync(
      join(root, "src", "cli.ts"),
      [
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env }));`,
        "",
      ].join("\n"),
    );
    const home = join(base, "child-env-home");
    const tarMarker = join(base, "child-env-tar-ran");
    const result = await runShell(
      root,
      ["status", "--json"],
      shellEnv(stateDir, {
        TMPDIR: base,
        HOME: home,
        // Everything a caller may have exported: tool controls, interpreter hooks, loader paths and
        // one value the product never reads. None of it may reach the CLI.
        TAR_OPTIONS: `--checkpoint=1 --checkpoint-action=exec=/usr/bin/touch ${tarMarker}`,
        NODE_OPTIONS: "--require /nonexistent/hook.js",
        PERL5OPT: "-Mnonexistent",
        LD_PRELOAD: "/nonexistent/lib.so",
        LD_AUDIT: "/nonexistent/audit.so",
        LD_PROFILE: "/nonexistent/profile.so",
        BASH_ENV: "/nonexistent/env.sh",
        UNRELATED_CALLER_VALUE: "must not reach the child",
      }),
      60_000,
    );
    // No stderr assertion: the launcher's interpreter is started by this test with the loader
    // variables already set, so on Linux the loader reports an absent preload or audit library
    // before the script runs. That diagnostic is outside the guarantee, which starts with the
    // children the launcher starts.
    expect(result.code).toBe(0);

    const recorded = JSON.parse(readFileSync(record, "utf8")) as { argv: string[]; env: Record<string, string> };
    // The caller's own argv arrives untouched.
    expect(recorded.argv).toEqual(["status", "--json"]);
    // Only the state directory, the fixed PATH and the caller's own home and temporary directory
    // reach the CLI. No optional Hub setting was exported, so none appears — not even empty.
    expect(childEnvironmentKeys(recorded.env)).toEqual(["HOME", "MSTAR_HUB_STATE_DIR", "PATH", "TMPDIR"]);
    // The allowlist boundary holds for the loader and tool controls, and for a value the product has
    // never heard of.
    for (const injected of [
      "LD_PRELOAD",
      "LD_AUDIT",
      "LD_PROFILE",
      "TAR_OPTIONS",
      "NODE_OPTIONS",
      "PERL5OPT",
      "BASH_ENV",
      "UNRELATED_CALLER_VALUE",
    ]) {
      expect(recorded.env).not.toHaveProperty(injected);
    }
    expect(recorded.env.MSTAR_HUB_STATE_DIR).toBe(stateDir);
    expect(recorded.env.PATH).toBe("/usr/bin:/bin");
    expect(recorded.env.HOME).toBe(home);
    expect(recorded.env.TMPDIR).toBe(base);
    expect(existsSync(tarMarker)).toBe(false);
    expect(decoyRuns()).toEqual([]);

    // The optional Hub settings do cross, and only when the caller set them.
    const lockDir = join(base, "child-env-lock");
    const forwarded = await runShell(
      root,
      ["status", "--json"],
      shellEnv(stateDir, {
        TMPDIR: base,
        HOME: home,
        MSTAR_DSH_HOME: join(base, "child-env-dsh"),
        MSTAR_HUB_PORT: "0",
        MSTAR_LOCK_DIR: lockDir,
      }),
      60_000,
    );
    expect(forwarded.code).toBe(0);
    const settings = JSON.parse(readFileSync(record, "utf8")) as { env: Record<string, string> };
    expect(childEnvironmentKeys(settings.env)).toEqual([
      "HOME",
      "MSTAR_DSH_HOME",
      "MSTAR_HUB_PORT",
      "MSTAR_HUB_STATE_DIR",
      "MSTAR_LOCK_DIR",
      "PATH",
      "TMPDIR",
    ]);
    expect(settings.env.MSTAR_DSH_HOME).toBe(join(base, "child-env-dsh"));
    expect(settings.env.MSTAR_HUB_PORT).toBe("0");
    expect(settings.env.MSTAR_LOCK_DIR).toBe(lockDir);
  });

  // The boundary refuses rather than start a child carrying an exported name it cannot clear. Bash
  // holds a variable read-only through `readonly` (and imports shell-managed ones that way); such an
  // export appears as `declare -rx NAME=...`, which the loop parses and refuses by name.
  it("refuses an exported read-only name before starting any child", { timeout: 60_000 }, async () => {
    const root = fixtureRoot("readonly-root");
    const stateDir = join(base, "readonly-state");
    const envFile = join(base, "readonly-env.sh");
    const downloadBefore = downloads().length;
    // A non-interactive bash sources this before the launcher's first line.
    writeFileSync(envFile, "readonly MSTAR_E2E_READONLY=1\nexport MSTAR_E2E_READONLY\n");

    const refused = await runShell(
      root,
      ["runtime", "install", "--json"],
      shellEnv(stateDir, { TMPDIR: base, BASH_ENV: envFile }),
      60_000,
      "/bin/bash",
    );

    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("HUB_ENV_UNSET_FAILED: MSTAR_E2E_READONLY");
    expect(refused.stdout).toBe("");
    // The refusal precedes every child: no transport request, no decoy, no state directory.
    expect(downloads()).toHaveLength(downloadBefore);
    expect(decoyRuns()).toEqual([]);
    expect(existsSync(stateDir)).toBe(false);

    // Control: the same mechanism with an ordinary exported name clears it and the launcher starts.
    writeFileSync(envFile, "MSTAR_E2E_ORDINARY=1\nexport MSTAR_E2E_ORDINARY\n");
    const control = await runShell(
      root,
      ["--help"],
      shellEnv(stateDir, { TMPDIR: base, BASH_ENV: envFile }),
      60_000,
      "/bin/bash",
    );
    expect(control.code).toBe(0);
    expect(control.stderr).toBe("");
    expect(control.stdout).toContain("usage: hub");
    expect(existsSync(stateDir)).toBe(false);
  });

  it("does not read a caller curl config for the transport", { timeout: 300_000 }, async () => {
    const root = fixtureRoot("curlrc-root");
    const stateDir = join(base, "curlrc-state");
    const home = join(base, "curlrc-home");
    mkdirSync(home);
    const downloadBefore = downloads().length;
    // A caller's curl config would send the download through a dead proxy; `-q` is the first curl
    // option, so the transport reads no config file at all.
    writeFileSync(join(home, ".curlrc"), 'proxy = "http://127.0.0.1:1"\n');

    const result = await runShell(
      root,
      ["runtime", "install", "--json"],
      shellEnv(stateDir, { TMPDIR: base, HOME: home }),
      300_000,
    );

    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect((JSON.parse(result.stdout) as InstallOutput).status).toBe("satisfied");
    expect(downloads().slice(downloadBefore)).toEqual([ARCHIVE_PATH]);
    expect(decoyRuns()).toEqual([]);
  });

  // GNU tar honors `TAR_OPTIONS`; the extraction tools must never see it. bsdtar ignores the
  // variable, so the case runs where the control is effective.
  it.runIf(process.platform === "linux")("drops caller tar controls from the extraction tools", { timeout: 300_000 }, async () => {
    const root = fixtureRoot("tar-control-root");
    const stateDir = join(base, "tar-control-state");
    const marker = join(base, "tar-control-ran");
    const result = await runShell(
      root,
      ["runtime", "install", "--json"],
      shellEnv(stateDir, {
        TMPDIR: base,
        TAR_OPTIONS: `--checkpoint=1 --checkpoint-action=exec=/usr/bin/touch ${marker}`,
      }),
      300_000,
    );

    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect((JSON.parse(result.stdout) as InstallOutput).status).toBe("satisfied");
    // The action never ran: the archive was listed and extracted without the caller's tar options.
    expect(existsSync(marker)).toBe(false);
  });

  // The dynamic loader acts on the tool process itself — `/usr/bin/env` included — from the
  // environment it inherits, before `env -i` can empty anything. The launcher must unset the loader
  // variables before any child. The launcher's own interpreter is started by the test and cannot be
  // sanitized by the script it then runs (the same residual the loader controls already carry), so
  // the audit library records the name of every process it is loaded into and the assertion is that
  // no tool and no Node child is among them.
  it.runIf(C_COMPILER !== null)(
    "does not load a caller audit library into any tool or Node child",
    { timeout: 300_000 },
    async () => {
      const root = fixtureRoot("audit-root");
      const stateDir = join(base, "audit-state");
      const marker = join(base, "audit-ran");
      const source = join(base, "audit.c");
      const library = join(base, "libaudit.so");
      if (C_COMPILER === null) throw new Error("the C compiler probe skipped this case");
      writeFileSync(
        source,
        [
          "#include <stdio.h>",
          "#include <string.h>",
          "",
          "static void probe(void) __attribute__((constructor));",
          "static void probe(void) {",
          "  char comm[64] = {0};",
          '  FILE *self = fopen("/proc/self/comm", "r");',
          "  if (self != NULL) {",
          "    if (fgets(comm, sizeof comm, self) == NULL) comm[0] = '\\0';",
          "    fclose(self);",
          "  }",
          '  comm[strcspn(comm, "\\n")] = \'\\0\';',
          '  FILE *file = fopen(MARKER, "a");',
          "  if (file != NULL) {",
          '    fprintf(file, "%s\\n", comm);',
          "    fclose(file);",
          "  }",
          "}",
          "",
          "unsigned int la_version(unsigned int version) { return version; }",
          "",
        ].join("\n"),
      );
      execFileSync(
        C_COMPILER,
        ["-shared", "-fPIC", "-O1", "-o", library, source, `-DMARKER=${JSON.stringify(marker)}`],
        { stdio: "ignore", env: COMPILER_ENV },
      );

      const result = await runShell(
        root,
        ["runtime", "install", "--json"],
        shellEnv(stateDir, { TMPDIR: base, LD_AUDIT: library }),
        300_000,
      );

      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect((JSON.parse(result.stdout) as InstallOutput).status).toBe("satisfied");
      // The library did load — into the launcher's own interpreter, which is the only exception —
      // and into nothing else: no `env`, no extraction or settlement tool, no owned Node.
      const audited = existsSync(marker)
        ? readFileSync(marker, "utf8")
            .split("\n")
            .filter((name) => name !== "")
        : [];
      expect(audited.length).toBeGreaterThan(0);
      // Only the launcher's own interpreter may be audited. Linux reports the `comm` of a script's
      // process as the interpreter's name or as the script's basename (`hub`), so both are allowed —
      // but never `env`, an extraction or settlement tool, the owned Node or the bootstrap installer.
      expect(audited.filter((name) => !/^(?:sh|dash|bash|ash|busybox|hub)$/.test(name))).toEqual([]);
    },
  );

  it("refuses a checksum mismatch before any candidate byte executes", async () => {
    const root = fixtureRoot("mismatch-root");
    const stateDir = join(base, "shell-mismatch-state");
    const candidateMarker = join(base, "mismatch-candidate-ran");
    const bogus = join(base, "mismatch-archive.tar.gz");
    writeFileSync(
      bogus,
      tarGzip(nodeFixtureEntries(interpreterScript(PIN, candidateMarker), `node-v${PIN}-${TARGET}`)),
    );

    loopback().setArchive(readFileSync(bogus));
    let result: Awaited<ReturnType<typeof runShell>>;
    try {
      result = await runShell(root, ["runtime", "install", "--json"], shellEnv(stateDir, { TMPDIR: base }));
    } finally {
      loopback().setArchive(installedArchive().bytes);
    }

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("NODE_RUNTIME_CHECKSUM_MISMATCH");
    // The launcher's own download step made the request, and the bytes it fetched are what the
    // committed digest rejected.
    expect(downloads().at(-1)).toBe(ARCHIVE_PATH);
    // The refusal precedes extraction: the archive's interpreter never ran and no runtime was made.
    expect(existsSync(candidateMarker)).toBe(false);
    expect(existsSync(stateDir)).toBe(false);
    expect(readdirSync(base).filter((name) => name.startsWith("mstar-hub-node."))).toEqual([]);
    expect(decoyRuns()).toEqual([]);
  });

  it("runs the shipped launcher on a selected state without any download", { timeout: 60_000 }, async () => {
    const state = selectedState("selected-state");
    const downloadBefore = downloads().length;
    // The CLI's own fetch to a dead port proves which interpreter ran; no download may happen.
    const result = await runShell(HUB_PACKAGE, ["status", "--port", "1"], shippedEnv(state.stateDir));

    expect(result.code).toBe(1);
    expect(result.stdout).toContain("HUB_UNREACHABLE");
    expect(downloads()).toHaveLength(downloadBefore);
    expect(decoyRuns()).toEqual([]);
    expect(readdirSync(base).filter((name) => name.startsWith("mstar-hub-"))).toEqual([]);
  });

  it("reuses a verified -gN generation from the shipped launcher", { timeout: 60_000 }, async () => {
    const state = selectedState("generation-state", { generation: 1 });
    const downloadBefore = downloads().length;
    const result = await runShell(HUB_PACKAGE, ["status", "--port", "1"], shippedEnv(state.stateDir));

    expect(result.stdout).toContain("HUB_UNREACHABLE");
    expect(downloads()).toHaveLength(downloadBefore);
    expect(decoyRuns()).toEqual([]);
  });

  it("refuses a tampered selected interpreter in the shipped launcher", { timeout: 60_000 }, async () => {
    const state = selectedState("tamper-state");
    const marker = join(base, "tamper-executed");
    // A runnable stand-in that even reports the pin: an unverified fast path would run it.
    rmSync(state.node);
    writeFileSync(state.node, `#!/bin/sh\necho "$0" >> ${JSON.stringify(marker)}\necho v${PIN}\n`, { mode: 0o755 });

    const downloadBefore = downloads().length;
    const result = await runShell(HUB_PACKAGE, ["runtime", "install", "--json"], shippedEnv(state.stateDir));

    // The candidate never ran, and the shipped launcher's own bootstrap failed at the dead proxy
    // without touching the network.
    expect(existsSync(marker)).toBe(false);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("NODE_RUNTIME_DOWNLOAD_FAILED");
    expect(downloads()).toHaveLength(downloadBefore);
    expect(decoyRuns()).toEqual([]);
    expect(readdirSync(base).filter((name) => name.startsWith("mstar-hub-node."))).toEqual([]);
  });

  it("refuses a symlinked selected interpreter in the shipped launcher", { timeout: 60_000 }, async () => {
    const state = selectedState("symlink-state");
    const marker = join(base, "symlink-executed");
    const outside = join(base, "outside-node");
    writeFileSync(outside, `#!/bin/sh\necho "$0" >> ${JSON.stringify(marker)}\necho v${PIN}\n`, { mode: 0o755 });
    rmSync(state.node);
    symlinkSync(outside, state.node);

    const downloadBefore = downloads().length;
    const result = await runShell(HUB_PACKAGE, ["runtime", "install", "--json"], shippedEnv(state.stateDir));

    expect(existsSync(marker)).toBe(false);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("NODE_RUNTIME_DOWNLOAD_FAILED");
    expect(readlinkSync(state.node)).toBe(outside);
    expect(downloads()).toHaveLength(downloadBefore);
    expect(decoyRuns()).toEqual([]);
  });

  it("refuses a non-private selected state in the shipped launcher", { timeout: 60_000 }, async () => {
    const state = selectedState("mode-state");
    chmodSync(state.releases, 0o755);

    const result = await runShell(HUB_PACKAGE, ["runtime", "install", "--json"], shippedEnv(state.stateDir));

    // The widened release parent is not the installer's boundary: the selection is refused and the
    // state is left exactly as the test made it.
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("NODE_RUNTIME_DOWNLOAD_FAILED");
    expect(statSync(state.releases).mode & 0o777).toBe(0o755);
    expect(digestOf(readFileSync(state.node))).toBe(state.executableSha256);
    expect(decoyRuns()).toEqual([]);
  });

  it("does not load NODE_OPTIONS into the owned interpreter", { timeout: 60_000 }, async () => {
    const state = selectedState("node-options-state");
    const marker = join(base, "node-options-executed");
    const preload = join(base, "inject.cjs");
    writeFileSync(preload, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded\\n");\n`);
    const downloadBefore = downloads().length;

    const result = await runShell(HUB_PACKAGE, ["status", "--port", "1"], shippedEnv(state.stateDir, {
      NODE_OPTIONS: `--require ${preload}`,
    }));

    expect(result.stdout).toContain("HUB_UNREACHABLE");
    // The launcher strips the inherited startup control, so the owned interpreter never loads it.
    expect(existsSync(marker)).toBe(false);
    expect(downloads()).toHaveLength(downloadBefore);
    expect(decoyRuns()).toEqual([]);
  });

  it("does not load PERL5OPT or PERL5LIB into the verification tools", { timeout: 300_000 }, async () => {
    const root = fixtureRoot("perl-injection-root");
    const stateDir = join(base, "perl-injection-state");
    const moduleDir = join(base, "perl-modules");
    const marker = join(base, "perl-module-loaded");
    mkdirSync(moduleDir);
    writeFileSync(
      join(moduleDir, "Injected.pm"),
      `package Injected;\nopen(my $fh, ">", ${JSON.stringify(marker)}) or die;\nprint $fh "loaded\\n";\nclose $fh;\n1;\n`,
    );

    const result = await runShell(root, ["runtime", "install", "--json"], shellEnv(stateDir, {
      TMPDIR: base,
      PERL5LIB: moduleDir,
      PERL5OPT: "-MInjected",
    }), 300_000);

    expect(result.code).toBe(0);
    expect((JSON.parse(result.stdout) as InstallOutput).status).toBe("satisfied");
    // The bootstrap's perl rewind ran without the inherited module search path or startup option.
    expect(existsSync(marker)).toBe(false);
  });

  it("rejects a self-consistent forged selection and rebuilds without running it", { timeout: 300_000 }, async () => {
    const root = fixtureRoot("forged-root");
    const stateDir = join(base, "forged-state");
    const marker = join(base, "forged-executed");
    const forged = forgedSelection(stateDir, marker);
    const downloadBefore = downloads().length;

    const result = await runShell(root, ["runtime", "install", "--json"], shellEnv(stateDir, { TMPDIR: base }), 300_000);

    expect(result.code).toBe(0);
    const installed = JSON.parse(result.stdout) as InstallOutput;
    // Neither the shell nor the installer probes the forged selection: its stand-in never runs, and
    // `reuse: false` publishes a new verified generation while the forged release is preserved.
    expect(existsSync(marker)).toBe(false);
    expect(downloads()).toHaveLength(downloadBefore + 1);
    expect(realpathSync(installed.runtime.root)).not.toBe(realpathSync(forged.release));
    expect(installed.recovery).toContain(join(stateDir, "runtime", "releases", basename(forged.release)));
    expect(
      execFileSync(installed.runtime.executable, ["--version"], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" }).trim(),
    ).toBe(`v${PIN}`);
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses a trailing-separator symlinked state path without executing the selection", { timeout: 60_000 }, async () => {
    // A perfectly valid selected state, reached through a symlink spelled with a trailing separator:
    // without normalization the trailing slash makes the link look like a directory and the selection
    // would be executed; with normalization the link is what it is and nothing runs.
    const state = selectedState("link-target-state");
    const link = join(base, "link-state");
    symlinkSync(state.stateDir, link);
    writeFileSync(join(state.stateDir, "sentinel"), "untouched\n");

    const result = await runShell(HUB_PACKAGE, ["runtime", "install", "--json"], shippedEnv(`${link}/`));

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("NODE_RUNTIME_DOWNLOAD_FAILED");
    // No selection was executed: the CLI never reported a runtime.
    expect(result.stdout).not.toContain('"satisfied"');
    expect(readlinkSync(link)).toBe(state.stateDir);
    expect(readFileSync(join(state.stateDir, "sentinel"), "utf8")).toBe("untouched\n");
    expect(digestOf(readFileSync(state.node))).toBe(state.executableSha256);
    expect(statSync(state.stateDir).mode & 0o777).toBe(0o700);
    expect(decoyRuns()).toEqual([]);
  });

  it("execs the canonical release path through a symlinked state ancestor", { timeout: 60_000 }, async () => {
    const state = selectedState("canonical-state");
    const alias = join(base, "canonical-alias");
    symlinkSync(base, alias);
    const spelled = join(alias, "canonical-state");
    const downloadBefore = downloads().length;

    // A server that accepts the CLI's status request and never answers keeps the owned node alive
    // long enough to inspect the process image it was exec'd as.
    const hang = createServer(() => undefined);
    await new Promise<void>((settle) => {
      hang.listen(0, "127.0.0.1", () => settle());
    });
    const address = hang.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const accepted = new Promise<void>((settle) => {
      hang.once("connection", () => settle());
    });

    const child = spawn(join(HUB_PACKAGE, "bin", "hub"), ["status", "--port", String(port)], {
      env: shippedEnv(spelled),
      stdio: "ignore",
    });
    trackShellChild(child);
    let images: readonly string[] = [];
    try {
      await accepted;
      const pid = child.pid;
      if (pid === undefined) throw new Error("the shipped launcher did not spawn");
      // The launcher execs the owned Node in place, so this pid is the image that ran.
      images = processImages(pid);
    } finally {
      await stopShell(child);
      await closeBounded(hang, "status hang");
    }

    const canonical = join(
      realpathSync(state.stateDir),
      "runtime",
      "releases",
      basename(readlinkSync(nodeRuntimeRoot(state.stateDir))),
      "bin",
      "node",
    );
    // The admitted spelling went through the symlinked alias; the executed image did not.
    expect(images).toContain(canonical);
    for (const image of images) expect(image).not.toContain("/canonical-alias/");
    expect(downloads()).toHaveLength(downloadBefore);
    expect(decoyRuns()).toEqual([]);
  });

  it("repairs a tampered selected interpreter into a new verified generation", { timeout: 300_000 }, async () => {
    const root = fixtureRoot("repair-tamper-root");
    const stateDir = join(base, "repair-tamper-state");
    const tamperMarker = join(base, "repair-tamper-executed");
    await installOwnedNode(stateDir);
    const selected = readlinkSync(nodeRuntimeRoot(stateDir));
    const damaged = realpathSync(join(stateDir, "runtime", selected));
    // A runnable stand-in that even reports the pin: an unverified fast path would run it.
    const tampered = join(damaged, "bin", "node");
    rmSync(tampered);
    writeFileSync(tampered, `#!/bin/sh\necho "$0" >> ${JSON.stringify(tamperMarker)}\necho v${PIN}\n`, { mode: 0o755 });
    const downloadBefore = downloads().length;

    const result = await runShell(root, ["runtime", "install", "--json"], shellEnv(stateDir, { TMPDIR: base }), 300_000);

    expect(result.code).toBe(0);
    const installed = JSON.parse(result.stdout) as InstallOutput;
    // The candidate never ran; the loopback archive repaired the selection into a new generation.
    expect(existsSync(tamperMarker)).toBe(false);
    expect(downloads()).toHaveLength(downloadBefore + 1);
    expect(realpathSync(installed.runtime.root)).not.toBe(damaged);
    expect(
      execFileSync(installed.runtime.executable, ["--version"], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" }).trim(),
    ).toBe(`v${PIN}`);
    // The damaged release is preserved and reported, never removed by the repair.
    expect(existsSync(tampered)).toBe(true);
    expect(installed.recovery).toContain(join(stateDir, "runtime", selected));
    expect(decoyRuns()).toEqual([]);

    // The repaired generation is a legitimate selection: a repeat runs it directly, with no
    // second download.
    const repairedLink = readlinkSync(nodeRuntimeRoot(stateDir));
    expect(repairedLink).not.toBe(selected);
    expect(repairedLink).toMatch(/^releases\/.*-g[0-9]+$/);
    const downloadAfterRepair = downloads().length;
    const repeat = await runShell(root, ["runtime", "install", "--json"], shellEnv(stateDir, { TMPDIR: base }), 300_000);
    expect(repeat.code).toBe(0);
    expect((JSON.parse(repeat.stdout) as InstallOutput).status).toBe("satisfied");
    expect(downloads()).toHaveLength(downloadAfterRepair);
    expect(readlinkSync(nodeRuntimeRoot(stateDir))).toBe(repairedLink);
    expect(existsSync(tamperMarker)).toBe(false);
  });

  it("repairs a symlinked selected interpreter into a new verified generation", { timeout: 300_000 }, async () => {
    const root = fixtureRoot("repair-symlink-root");
    const stateDir = join(base, "repair-symlink-state");
    const redirectMarker = join(base, "repair-symlink-executed");
    await installOwnedNode(stateDir);
    const selected = readlinkSync(nodeRuntimeRoot(stateDir));
    const damaged = realpathSync(join(stateDir, "runtime", selected));
    // The interpreter is a link to a runnable stand-in outside the release: a link would survive a
    // version probe as a different binary than the one the marker records.
    const outside = join(base, "repair-outside-node");
    writeFileSync(outside, `#!/bin/sh\necho "$0" >> ${JSON.stringify(redirectMarker)}\necho v${PIN}\n`, { mode: 0o755 });
    const tampered = join(damaged, "bin", "node");
    rmSync(tampered);
    symlinkSync(outside, tampered);
    const downloadBefore = downloads().length;

    const result = await runShell(root, ["runtime", "install", "--json"], shellEnv(stateDir, { TMPDIR: base }), 300_000);

    expect(result.code).toBe(0);
    const installed = JSON.parse(result.stdout) as InstallOutput;
    expect(existsSync(redirectMarker)).toBe(false);
    expect(downloads()).toHaveLength(downloadBefore + 1);
    expect(realpathSync(installed.runtime.root)).not.toBe(damaged);
    expect(readlinkSync(tampered)).toBe(outside);
    expect(installed.recovery).toContain(join(stateDir, "runtime", selected));
    expect(decoyRuns()).toEqual([]);

    // The repaired generation is reused on the next run without another download.
    const repairedLink = readlinkSync(nodeRuntimeRoot(stateDir));
    const downloadAfterRepair = downloads().length;
    const repeat = await runShell(root, ["runtime", "install", "--json"], shellEnv(stateDir, { TMPDIR: base }), 300_000);
    expect(repeat.code).toBe(0);
    expect((JSON.parse(repeat.stdout) as InstallOutput).status).toBe("satisfied");
    expect(downloads()).toHaveLength(downloadAfterRepair);
    expect(readlinkSync(nodeRuntimeRoot(stateDir))).toBe(repairedLink);
    expect(existsSync(redirectMarker)).toBe(false);
  });

  it("settles only the entries it created and reports the rest as recovery", { timeout: 300_000 }, async () => {
    const root = fixtureRoot("settle-root");
    const stateDir = join(base, "settle-state");
    const downloadBefore = downloads().length;

    const foreigner = startWriter("foreign", { log: join(base, "settle-foreign.log"), stateDir });
    let result: Awaited<ReturnType<typeof runShell>>;
    try {
      result = await runShell(root, ["runtime", "install", "--json"], shellEnv(stateDir, { TMPDIR: base }), 300_000);
    } finally {
      foreigner.stop();
    }

    expect(result.code).toBe(0);
    expect((JSON.parse(result.stdout) as InstallOutput).status).toBe("satisfied");
    expect(downloads()).toHaveLength(downloadBefore + 1);
    // Every entry the archive listed was removed non-recursively, this run's own archive is gone,
    // and the unlisted entry is preserved with a recovery report instead of being deleted.
    const residue = readdirSync(base).filter((name) => name.startsWith("mstar-hub-node."));
    expect(residue).toHaveLength(1);
    const work = join(base, residue[0] ?? "");
    // The unlisted file, the pre-created archive-shaped entry and the would-be bookkeeping names are
    // untouched: extraction happened in its own empty root and the launcher's bookkeeping lives in
    // its post-download spool, so nothing the downloader made was overwritten or removed.
    expect(readdirSync(work).sort()).toEqual([
      "entries.txt",
      "foreign-entry",
      `node-v${PIN}-${TARGET}`,
      "paths.txt",
    ]);
    expect(readFileSync(join(work, "foreign-entry"), "utf8")).toBe("fixture foreign entry\n");
    expect(readFileSync(join(work, `node-v${PIN}-${TARGET}`, "bin", "node"), "utf8")).toBe("fixture pre-created entry\n");
    expect(readFileSync(join(work, "entries.txt"), "utf8")).toBe("fixture pre-created bookkeeping\n");
    expect(readFileSync(join(work, "paths.txt"), "utf8")).toBe("fixture pre-created bookkeeping\n");
    expect(result.stderr).toContain(`hub: recovery: ${work}`);
    expect(decoyRuns()).toEqual([]);
    rmSync(work, { recursive: true, force: true });
  });

  it("refuses an extracted interpreter that is not the committed executable", { timeout: 300_000 }, async () => {
    const stateDir = join(base, "executable-state");
    const candidateMarker = join(base, "executable-candidate-ran");
    const payload = join(base, "executable-payload.tar.gz");
    const bytes = tarGzip(
      nodeFixtureEntries(interpreterScript(PIN, candidateMarker), `node-v${PIN}-${TARGET}`),
    );
    writeFileSync(payload, bytes);
    // The fixture manifest accepts this archive by digest but commits the local distribution's
    // interpreter digest, so only the executable rule can refuse what extraction produced.
    const root = fixtureRoot("executable-root", {
      archiveSha256: digestOf(bytes),
      executableSha256: fixtureNodeSha256(),
    });

    loopback().setArchive(bytes);
    let result: Awaited<ReturnType<typeof runShell>>;
    try {
      result = await runShell(root, ["runtime", "install", "--json"], shellEnv(stateDir, { TMPDIR: base }), 300_000);
    } finally {
      loopback().setArchive(installedArchive().bytes);
    }

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("NODE_RUNTIME_EXECUTABLE_MISMATCH");
    // The stand-in interpreter never ran and nothing was installed.
    expect(existsSync(candidateMarker)).toBe(false);
    expect(existsSync(stateDir)).toBe(false);
    expect(readdirSync(base).filter((name) => name.startsWith("mstar-hub-"))).toEqual([]);
    expect(decoyRuns()).toEqual([]);
  });

  it("does not run a candidate when the sealed archive changes after its hash", { timeout: 300_000 }, async () => {
    const root = fixtureRoot("sealed-mutation-root");
    const stateDir = join(base, "sealed-mutation-state");
    const candidateMarker = join(base, "sealed-candidate-ran");
    const mutationLog = join(base, "sealed-mutation.log");
    const payload = join(base, "sealed-payload.tar.gz");
    writeFileSync(
      payload,
      tarGzip(nodeFixtureEntries(interpreterScript(PIN, candidateMarker), `node-v${PIN}-${TARGET}`)),
    );

    const writer = startWriter("mutate-sealed", { payload, log: mutationLog, stateDir });
    let result: Awaited<ReturnType<typeof runShell>>;
    try {
      result = await runShell(root, ["runtime", "install", "--json"], shellEnv(stateDir, { TMPDIR: base }), 300_000);
    } finally {
      writer.stop();
    }

    // The writer reached the sealed copy after the archive hash; whatever extraction then read, no
    // stand-in interpreter ran and nothing was installed.
    expect(existsSync(mutationLog)).toBe(true);
    expect(result.code).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toMatch(
      /NODE_RUNTIME_(EXECUTABLE_MISMATCH|ARCHIVE_UNSAFE|CHECKSUM_MISMATCH|VERSION_MISMATCH)/,
    );
    expect(existsSync(candidateMarker)).toBe(false);
    expect(existsSync(stateDir)).toBe(false);
    expect(decoyRuns()).toEqual([]);
  });

  it("preserves and reports an extracted entry that was replaced after extraction", { timeout: 300_000 }, async () => {
    const root = fixtureRoot("replace-root");
    const stateDir = join(base, "replace-state");
    const replaceLog = join(base, "replace.log");

    const writer = startWriter("replace-extracted", { log: replaceLog, stateDir });
    let result: Awaited<ReturnType<typeof runShell>>;
    try {
      result = await runShell(root, ["runtime", "install", "--json"], shellEnv(stateDir, { TMPDIR: base }), 300_000);
    } finally {
      writer.stop();
    }

    expect(existsSync(replaceLog)).toBe(true);
    expect(result.code).toBe(0);
    expect((JSON.parse(result.stdout) as InstallOutput).status).toBe("satisfied");
    // The replacement is not the entry this run extracted: it survives, with the directories that
    // still hold it, and the extraction root is reported as recovery.
    const residue = readdirSync(base).filter((name) => name.startsWith("mstar-hub-extract."));
    expect(residue).toHaveLength(1);
    const extract = join(base, residue[0] ?? "");
    expect(readFileSync(join(extract, `node-v${PIN}-${TARGET}`, "LICENSE"), "utf8")).toBe("fixture replacement\n");
    expect(result.stderr).toContain(`hub: recovery: ${extract}`);
    // Everything else this run made is settled.
    expect(
      readdirSync(base).filter((name) => name.startsWith("mstar-hub-node.") || name.startsWith("mstar-hub-spool.")),
    ).toEqual([]);
    rmSync(extract, { recursive: true, force: true });
    expect(decoyRuns()).toEqual([]);
  });

  it("reaps the shell child when readiness never arrives", { timeout: 60_000 }, async () => {
    const root = fixtureRoot("hang-root");
    const stateDir = join(base, "hang-state");
    await installOwnedNode(stateDir);
    // The launcher's verified fast path execs this file: a CLI that never prints is the readiness
    // failure this case owns, and the child must still be reaped.
    writeFileSync(join(root, "src", "cli.ts"), "setInterval(() => undefined, 1000);\n");

    const failure = await startShellHub(root, shellEnv(stateDir, { TMPDIR: base }), 800).then(
      () => undefined,
      (cause: unknown) => cause as Error,
    );

    expect(failure?.message).toContain("never reported a listener within 800 ms");
    const pid = Number(/\(pid (\d+)\)/.exec(failure?.message ?? "")?.[1]);
    expect(Number.isInteger(pid)).toBe(true);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("reaps a registered child and bounds a close held by an open connection", { timeout: 60_000 }, async () => {
    const root = fixtureRoot("reap-root");
    const stateDir = join(base, "reap-state");
    await installOwnedNode(stateDir);
    // The launcher's verified fast path execs this file: a CLI that never exits is a child the
    // fallback sweep must reap.
    writeFileSync(join(root, "src", "cli.ts"), "setInterval(() => undefined, 1000);\n");

    const child = spawn(join(root, "bin", "hub"), ["serve"], {
      env: shellEnv(stateDir, { TMPDIR: base }),
      stdio: "ignore",
    });
    trackShellChild(child);
    const pid = child.pid;
    if (pid === undefined) throw new Error("the shell entry did not spawn");
    expect(() => process.kill(pid, 0)).not.toThrow();

    await reapShellChildren();

    expect(shellChildren.size).toBe(0);
    expect(() => process.kill(pid, 0)).toThrow();

    // A close that would wait on an open connection is bounded and reports the forced settlement.
    const server = createServer(() => undefined);
    await new Promise<void>((settle) => {
      server.listen(0, "127.0.0.1", () => settle());
    });
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    // The bound only means something once the server holds the connection, so wait for its own
    // `connection` event, not the client's local connect.
    const accepted = new Promise<void>((settle) => {
      server.once("connection", () => settle());
    });
    const socket = connect(port, "127.0.0.1");
    socket.on("error", () => undefined);
    await accepted;

    const started = Date.now();
    expect(await closeBounded(server, "probe", 300)).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(280);
    socket.destroy();
  });

  it("authenticates the sealed copy when the original download changes after it", { timeout: 300_000 }, async () => {
    const root = fixtureRoot("spool-root");
    const stateDir = join(base, "spool-state");
    const mutationLog = join(base, "late-mutation.log");
    const candidateMarker = join(base, "late-candidate-ran");
    const payload = join(base, "late-mutation.tar.gz");
    writeFileSync(
      payload,
      tarGzip(nodeFixtureEntries(interpreterScript(PIN, candidateMarker), `node-v${PIN}-${TARGET}`)),
    );

    const writer = startWriter("mutate-late", { payload, log: mutationLog, stateDir });
    let result: Awaited<ReturnType<typeof runShell>>;
    try {
      result = await runShell(root, ["runtime", "install", "--json"], shellEnv(stateDir, { TMPDIR: base }), 300_000);
    } finally {
      writer.stop();
    }

    // The writer reached the mutable download after the sealed copy and the trusted hash, and the
    // run still installed from the sealed bytes: the executed interpreter is the authenticated one.
    expect(existsSync(mutationLog)).toBe(true);
    expect(result.code).toBe(0);
    const installed = JSON.parse(result.stdout) as InstallOutput;
    expect(installed.status).toBe("satisfied");
    expect(execFileSync(installed.runtime.executable, ["--version"], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" }).trim()).toBe(
      `v${PIN}`,
    );
    expect(existsSync(candidateMarker)).toBe(false);
    // Every directory this run made is settled, and no decoy was executed.
    expect(readdirSync(base).filter((name) => name.startsWith("mstar-hub-"))).toEqual([]);
    expect(decoyRuns()).toEqual([]);
  });

  it("distinguishes an exited child from a drained close", { timeout: 60_000 }, async () => {
    const marker = join(base, "holder-grandchild.pid");
    // The child exits at once while a grandchild keeps its stdout pipe open, so `exit` fires long
    // before `close`; a registry that treated exit as close would call this clean.
    const holder = spawn(
      process.execPath,
      [
        "-e",
        [
          'const { spawn } = require("node:child_process");',
          'const { writeFileSync } = require("node:fs");',
          'const grandchild = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { stdio: ["ignore", "inherit", "ignore"] });',
          `writeFileSync(${JSON.stringify(marker)}, String(grandchild.pid));`,
          "setTimeout(() => process.exit(0), 50);",
        ].join("\n"),
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    trackShellChild(holder);
    await new Promise<void>((settle) => {
      holder.once("exit", () => settle());
    });
    expect(holder.exitCode).toBe(0);

    // Exited, not drained: the bound expires while the grandchild still holds the pipe.
    expect(await closedWithin(holder, 300)).toBe(false);
    expect(shellChildren.has(holder)).toBe(true);
    expect(releaseShellChild(holder)).toBe(false);

    // Releasing the pipe drains the close, and only then does the child leave the registry.
    process.kill(Number(readFileSync(marker, "utf8")), "SIGKILL");
    expect(await closedWithin(holder, 5_000)).toBe(true);
    expect(releaseShellChild(holder)).toBe(true);
    expect(shellChildren.has(holder)).toBe(false);
  });

  it("onboards a prepared state and home through the shipped shell entry, then keeps the credentials on repeat", async () => {
    const root = fixtureRoot("serve-root");
    const stateDir = join(base, "shell-serve-state");
    const homeDir = join(base, "shell-serve-home");
    const assertTmp = join(base, "shell-serve-tmp");
    mkdirSync(assertTmp);

    // The state's release is published by the same installer from the fixture archive; the shell
    // below selects it and the real preflight re-verifies it against the fixture manifest, so this
    // proof needs no download. The dsh home is prepared with the existing in-process registry seam.
    const owned = await installOwnedNode(stateDir);
    const executable = await prepareHome(homeDir, stateDir, owned);
    const env = shellEnv(stateDir, { MSTAR_DSH_HOME: homeDir, MSTAR_HUB_PORT: "0", TMPDIR: assertTmp });

    const downloadBefore = downloads().length;
    const npmBefore = loopback().npmRequests.length;
    const releases = readdirSync(join(stateDir, "runtime", "releases"));

    const first = await startShellHub(root, env);
    let stop1: StopReceipt | undefined;
    try {
      const health = await fetch(`http://127.0.0.1:${first.port}/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true });
      // The real guard ran its version probe and every profile dump before the bind, in one fresh
      // validation home it disposed of itself, all under the owned interpreter.
      expectGuardRun(guardInvocations(), owned, executable);
      expect(existsSync(join(homeDir, "runtime", "LICENSE"))).toBe(true);
      expect(existsSync(join(homeDir, "runtime", "THIRD_PARTY_NOTICES.md"))).toBe(true);
      expect(stagingResidue(homeDir)).toEqual([]);
      expect(stagingResidue(join(homeDir, "runtime"))).toEqual([]);
      expect(decoyRuns()).toEqual([]);
    } finally {
      stop1 = await first.stop();
    }
    // A graceful stop, not a forced one: the Hub joined its own shutdown.
    expect(stop1).toEqual({ code: 0, signal: null, forced: false });
    expect(downloads()).toHaveLength(downloadBefore);
    expect(readdirSync(assertTmp)).toEqual([]);

    // Repeat start: the credentials the product preserves are the sentinel, and nothing re-installs.
    const credentials = join(homeDir, ".credentials.yaml");
    writeFileSync(credentials, "account: fixture-account\n", { mode: 0o600 });
    const guardBefore = guardInvocations().length;

    const second = await startShellHub(root, env);
    let stop2: StopReceipt | undefined;
    try {
      const health = await fetch(`http://127.0.0.1:${second.port}/health`);
      expect(health.status).toBe(200);
      expect(readFileSync(credentials, "utf8")).toBe("account: fixture-account\n");
    } finally {
      stop2 = await second.stop();
    }
    expect(stop2).toEqual({ code: 0, signal: null, forced: false });
    // The same state and home stay selected: no download, no package request, no rebuilt release.
    expect(downloads()).toHaveLength(downloadBefore);
    expect(loopback().npmRequests).toHaveLength(npmBefore);
    expect(readdirSync(join(stateDir, "runtime", "releases"))).toEqual(releases);
    // The guard still ran, in its own fresh validation home, through the same interpreter.
    expectGuardRun(guardInvocations().slice(guardBefore), owned, executable);
    expect(readdirSync(assertTmp)).toEqual([]);
    expect(decoyRuns()).toEqual([]);
  }, 300_000);

  it("completes one SDK turn under the owned interpreter (separate SDK-subprocess proof)", async () => {
    const stateDir = join(base, "sdk-state");
    const owned = await installOwnedNode(stateDir);
    const homeDir = join(base, "sdk-home");
    const executable = await prepareHome(homeDir, stateDir, owned);
    const resolved = resolveManagedHome(homeDir, stateDir);
    if (!resolved.ok) throw new Error(resolved.message);
    const home = openManagedHome(resolved);
    try {
      const opened = await openSdkSession(
        { home, node: owned, executable, patch: join(home.identity.path, "sdk.yml") },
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
        expect(argv.slice(1)).toEqual([executable, "--profile", "sdk", "--patch", join(home.identity.path, "sdk.yml")]);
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
    expect(decoyRuns()).toEqual([]);
  }, 180_000);
});
