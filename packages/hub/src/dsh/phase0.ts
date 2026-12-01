#!/usr/bin/env node
/**
 * Phase 0 for the pinned dsh composition guard (plan 08, Task 1) — a procedure, not a test.
 *
 * Runs the assigned alpha.3 executable with the assigned Node, every child inside one isolated
 * `DSH_HOME`/OS home, and records the seven must-tests plus raw and canonical dumps. CI never runs it.
 *
 *   DSH_PHASE0_EXECUTABLE=<abs>/lib/bin.js DSH_PHASE0_NODE=<abs>/node \
 *   DSH_PHASE0_OUT=<abs evidence dir> \
 *     pnpm --filter @mstar-factory/hub exec vite-node --script src/dsh/phase0.ts
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { compareSnapshot, rowsOf } from "./compare.ts";
import { DSH_PIN, PROFILE_IDS, type ProfileId } from "./pin.ts";
import { dumpArgs, generateSnapshot, materializeConsoleProfile, PROFILE_PATCHES } from "./snapshot.ts";
import { normalizeDump, serializeTree, type NormalizedTree } from "./yaml.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const execFileAsync = promisify(execFile);

const TESTS = [1, 2, 3, 4, 5, 6, 7] as const;
type TestId = (typeof TESTS)[number];

/** Layer 1 of the no-shell boundary: no enabled row may match these. */
const L3_TOOL_IDS = [
  /^tool-bash$/,
  /^tool-pwsh$/,
  /^tool-fs$/,
  /^tool-fs-search$/,
  /^tool-subagent/,
  /^tool-workflow$/,
  /^tool-terminal$/,
  /^tool-cordis$/,
];

/** A-27: the console profile composes exactly these five rows. */
const CONSOLE_ROWS = ["credentials", "authorization", "webserver", "deepseek-account", "factory-console-signin"];

/** No row of these shapes may appear in the console profile: nothing there runs a turn. */
const CONSOLE_TURN_ROWS = [/^agent/, /^tool-/, /persistence/, /sandbox/];

/** The synced credential: `agent-preset-registry` plus the three rows the headless README re-enables. */
const REQUIRED_ROWS = ["agent-preset-registry", "credentials", "authorization", "deepseek-account"];

/**
 * The complete `sdkRows − headlessRows` inventory (Phase 0's 22-row measurement, not A-11's 14-row list).
 * Every row is closed except the two the SDK app cannot start without.
 */
const SDK_CLOSURE: readonly { id: string; disposition: "closed" | "required-enabled"; source: "A-11" | "phase0-classified" }[] = [
  { id: "action-cards", disposition: "closed", source: "A-11" },
  { id: "connection", disposition: "closed", source: "phase0-classified" },
  { id: "cordis-host-runner", disposition: "closed", source: "A-11" },
  { id: "creation-recommendations", disposition: "closed", source: "A-11" },
  { id: "deliverable-file-references", disposition: "closed", source: "phase0-classified" },
  { id: "file-reference-local", disposition: "closed", source: "phase0-classified" },
  { id: "file-upload", disposition: "closed", source: "phase0-classified" },
  { id: "mcp-manager", disposition: "closed", source: "A-11" },
  { id: "office-kit", disposition: "closed", source: "A-11" },
  { id: "plugin-recommendations", disposition: "closed", source: "A-11" },
  { id: "present", disposition: "closed", source: "A-11" },
  { id: "schedule", disposition: "closed", source: "phase0-classified" },
  { id: "sdk-app-startup", disposition: "required-enabled", source: "phase0-classified" },
  { id: "sdk-jsonrpc-server", disposition: "required-enabled", source: "phase0-classified" },
  { id: "skill-office", disposition: "closed", source: "A-11" },
  { id: "time-context", disposition: "closed", source: "phase0-classified" },
  { id: "tool-ask-user", disposition: "closed", source: "A-11" },
  { id: "tool-cordis", disposition: "closed", source: "A-11" },
  { id: "tool-document", disposition: "closed", source: "A-11" },
  { id: "tool-schedule", disposition: "closed", source: "A-11" },
  { id: "workspace", disposition: "closed", source: "phase0-classified" },
  { id: "workspace-dependencies", disposition: "closed", source: "A-11" },
];

const CREDENTIAL_SHAPED = [/sk-[A-Za-z0-9_-]{16,}/, /Bearer\s+\S{16,}/];

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

/** `Promise.withResolvers`, which the es2023 lib this package compiles against does not declare. */
function defer<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((settle, refuse) => {
    resolve = settle;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

function requiredPath(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0 || !isAbsolute(value)) {
    console.error(`phase0: ${name} must be an absolute path`);
    process.exit(2);
  }
  return value;
}

const executable = requiredPath("DSH_PHASE0_EXECUTABLE");
const nodeBin = requiredPath("DSH_PHASE0_NODE");
const outDir = requiredPath("DSH_PHASE0_OUT");

mkdirSync(outDir, { recursive: true });

const root = mkdtempSync(join(tmpdir(), "mstar-dsh-phase0-"));
const home = join(root, "home");
const osHome = join(root, "os-home");
mkdirSync(home, { recursive: true });
mkdirSync(osHome, { recursive: true });
const marker = join(root, ".phase0-started");
writeFileSync(marker, "");

/** Every byte the procedure saw from a child, kept for the credential scan. */
const captured: string[] = [];
/** The SDK smoke's own JSON-RPC transcript, written as evidence. */
const smokeTranscript: string[] = [];
const stops: string[] = [];
const stopped = new Set<TestId>();
const fail = (test: TestId, stop: string): void => {
  stopped.add(test);
  stops.push(`${test}:${stop}`);
};

const childEnv = (): NodeJS.ProcessEnv => ({
  PATH: "/usr/bin:/bin",
  HOME: osHome,
  DSH_HOME: home,
  TMPDIR: tmpdir(),
  DSH_TELEMETRY_DISABLED: "1",
});

const runDsh = async (stage: "version" | "dump", args: readonly string[]): Promise<string> => {
  const { stdout, stderr } = await execFileAsync(nodeBin, [executable, ...args], {
    env: childEnv(),
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  captured.push(stdout, stderr);
  if (stderr.trim().length > 0) console.error(`phase0: ${stage} stderr: ${stderr.trim()}`);
  return stdout;
};

interface Dump {
  readonly tree: NormalizedTree;
  readonly raw: string;
  readonly rawIdentical: boolean;
  readonly canonicalIdentical: boolean;
}

const dumps = new Map<ProfileId, Dump>();

async function dumpProfile(profile: ProfileId): Promise<Dump> {
  const args = dumpArgs(profile);
  const first = await runDsh("dump", args);
  const second = await runDsh("dump", args);
  writeFileSync(join(outDir, `${profile}.1.yml`), first);
  writeFileSync(join(outDir, `${profile}.2.yml`), second);
  const tree = normalizeDump(first, home);
  const canonical = serializeTree(tree);
  writeFileSync(join(outDir, `${profile}.json`), canonical);
  return { tree, raw: first, rawIdentical: first === second, canonicalIdentical: canonical === serializeTree(normalizeDump(second, home)) };
}

async function globalFingerprint(): Promise<{ path: string; version: string }> {
  const which = execFileSync("sh", ["-c", "command -v dsh"], { encoding: "utf8" }).trim();
  if (which.length === 0) throw new Error("phase0: dsh is not on PATH");
  return { path: realpathSync(which), version: (await runDsh("version", ["--version"])).trim() };
}

function newerThan(dir: string, since: string): string[] {
  if (!existsSync(dir)) return [];
  const out = execFileSync("find", [dir, "-newer", since, "-print"], { encoding: "utf8" });
  return out.split("\n").filter((line) => line.length > 0);
}

function inNodeRange(version: string): boolean {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
  return (
    (major === 24 && (minor > 22 || (minor === 22 && patch >= 3))) ||
    major > 26 ||
    (major === 26 && (minor > 13 || (minor === 13 && patch >= 1)))
  );
}

function rowObjects(tree: NormalizedTree): readonly object[] {
  if (!Array.isArray(tree)) return [];
  return tree.filter((row): row is object => row !== null && typeof row === "object" && !Array.isArray(row));
}

function enabledToolRows(tree: NormalizedTree, ids: readonly RegExp[]): string[] {
  return rowsOf(tree)
    .filter((row) => !row.disabled && ids.some((pattern) => pattern.test(row.id)))
    .map((row) => row.id);
}

function missingOrDisabled(tree: NormalizedTree, ids: readonly string[]): string[] {
  const rows = rowsOf(tree);
  return ids.filter((id) => {
    const row = rows.find((candidate) => candidate.id === id);
    return row === undefined || row.disabled;
  });
}

function rowField(tree: NormalizedTree, id: string, field: string): unknown {
  for (const row of rowObjects(tree)) {
    if ("id" in row && row.id === id) return Reflect.get(row, field);
  }
  return undefined;
}

async function sdkTurnSmoke(): Promise<string | null> {
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      if (request.url?.endsWith("/models")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const chunk = (delta: object, finish: string | null): string =>
        `data: ${JSON.stringify({
          id: "phase0",
          object: "chat.completion.chunk",
          created: 0,
          model: "mock-model",
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
      response.write(chunk({ role: "assistant", content: "pong" }, null));
      response.write(chunk({}, "stop"));
      response.end("data: [DONE]\n\n");
    });
  });
  const listening = defer<void>();
  server.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("phase0: mock provider did not bind a port");

  const basePatch = PROFILE_PATCHES["sdk"];
  if (basePatch === null) throw new Error("phase0: the sdk profile has no patch");
  const patchFile = join(root, "sdk-mock.yml");
  writeFileSync(
    patchFile,
    `${readFileSync(basePatch, "utf8")}
# Local mock route: the endpoint is this procedure's server, and pi-ai's key check is satisfied by an
# allowlisted variable (PATH) whose value the mock ignores. No secret enters the child environment.
- id: llm-pi-ai
  config:
    providers:
      mock:
        api: openai-completions
        apiKeyEnv: PATH
        baseURL: http://127.0.0.1:${address.port}/v1
        models:
          - id: mock-model
`,
  );

  const child = spawn(nodeBin, [executable, "--profile", "sdk", "--patch", patchFile], {
    env: childEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.on("data", (data: Buffer) => captured.push(data.toString()));
  const exited = defer<number | null>();
  child.on("exit", (code) => exited.resolve(code));
  const lines = createInterface({ input: child.stdout });
  const pending = new Map<number, (frame: Record<string, unknown>) => void>();
  let onNotification: (frame: Record<string, unknown>) => void = () => {};
  let nextId = 1;

  lines.on("line", (line) => {
    captured.push(line);
    smokeTranscript.push(line);
    const frame = JSON.parse(line) as Record<string, unknown>;
    if (typeof frame["method"] === "string") {
      onNotification(frame);
      return;
    }
    const id = typeof frame["id"] === "number" ? frame["id"] : -1;
    const resolve = pending.get(id);
    if (resolve !== undefined) {
      pending.delete(id);
      resolve(frame);
    }
  });

  const request = (method: string, params: unknown): Promise<Record<string, unknown>> => {
    const response = defer<Record<string, unknown>>();
    const id = nextId++;
    pending.set(id, response.resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    setTimeout(() => {
      if (pending.delete(id)) response.reject(new Error(`${method}: no response within 20 s`));
    }, 20_000).unref();
    return response.promise;
  };

  try {
    await request("initialize", { cwd: root, provider: "mock", model: "mock-model" });
    const prompted = await request("session/prompt", {
      sessionId: "phase0",
      contentBlocks: [{ type: "text", text: "ping" }],
    });
    if ("error" in prompted) return `prompt refused: ${JSON.stringify(prompted["error"])}`;

    const turnEnded = defer<string | null>();
    const timer = setTimeout(() => turnEnded.resolve("no turn/end within 30 s"), 30_000);
    onNotification = (frame) => {
      if (frame["method"] !== "session.event") return;
      const params = frame["params"];
      const event = params !== null && typeof params === "object" && "event" in params ? params.event : undefined;
      if (event === null || typeof event !== "object" || !("type" in event) || event.type !== "turn/end") return;
      const data = "data" in event && event.data !== null && typeof event.data === "object" ? event.data : {};
      const reason = "reason" in data && data.reason !== null && typeof data.reason === "object" ? data.reason : {};
      clearTimeout(timer);
      turnEnded.resolve("kind" in reason && reason.kind === "completed" ? null : `turn ended ${JSON.stringify(reason)}`);
    };
    const finished = await turnEnded.promise;
    await request("shutdown", undefined).catch(() => undefined);
    const code = await exited.promise;
    if (finished !== null) return finished;
    if (code !== 0) return `sdk child exited ${String(code)}`;
    if (child.pid === undefined) return "no child pid";
    try {
      process.kill(child.pid, 0);
      return `sdk child ${child.pid} survived shutdown`;
    } catch {
      return null;
    }
  } catch (error) {
    return `smoke error: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    server.close();
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

console.log(`phase0: ${executable} via ${nodeBin}`);
console.log(`phase0: isolated root ${root}`);

// --- Test 1: isolation, exact version, engine gate -------------------------------------------------
const globalBefore = await globalFingerprint();
if (!inNodeRange(execFileSync(nodeBin, ["--version"], { encoding: "utf8" }).trim().replace(/^v/, ""))) {
  fail(1, `node-out-of-range:${execFileSync(nodeBin, ["--version"], { encoding: "utf8" }).trim()}`);
}
const version = (await runDsh("version", ["--version"])).trim();
if (version !== DSH_PIN.version) fail(1, `version:${version}`);
writeFileSync(join(outDir, "version.txt"), `${version}\n`);

// --- Test 2 + 3/4/6 inputs: materialize the normative inputs and dump each profile twice ----------
await materializeConsoleProfile(home);
for (const profile of PROFILE_IDS) dumps.set(profile, await dumpProfile(profile));

for (const profile of PROFILE_IDS) {
  const dump = dumps.get(profile);
  if (dump === undefined || !dump.canonicalIdentical) fail(2, `canonical-drift:${profile}`);
}

const headless = dumps.get("headless");
const sdk = dumps.get("sdk");
const consoleDump = dumps.get("console");
if (headless === undefined || sdk === undefined || consoleDump === undefined) throw new Error("phase0: a profile did not dump");

// --- Test 3: headless boundary ---------------------------------------------------------------------
for (const id of enabledToolRows(headless.tree, L3_TOOL_IDS)) fail(3, `enabled-tool-row:${id}`);
for (const id of missingOrDisabled(headless.tree, REQUIRED_ROWS)) fail(3, `required-row:${id}`);
if (headless.raw.includes(outDir)) fail(3, "evidence-root-in-headless-dump");

// --- Test 4: SDK closure and classification --------------------------------------------------------
const headlessIds = new Set(rowsOf(headless.tree).map((row) => row.id));
const sdkOnly = rowsOf(sdk.tree).filter((row) => !headlessIds.has(row.id));
const closureById = new Map(SDK_CLOSURE.map((rule) => [rule.id, rule]));
for (const row of sdkOnly) {
  const rule = closureById.get(row.id);
  if (rule === undefined) {
    fail(4, `unclassified:${row.id}`);
    continue;
  }
  if (rule.disposition === "closed" && !row.disabled) fail(4, `not-closed:${row.id}`);
  if (rule.disposition === "required-enabled" && row.disabled) fail(4, `required-disabled:${row.id}`);
}
for (const rule of SDK_CLOSURE) {
  if (!sdkOnly.some((row) => row.id === rule.id)) fail(4, `closure-row-absent:${rule.id}`);
}
for (const id of enabledToolRows(sdk.tree, L3_TOOL_IDS)) fail(4, `enabled-tool-row:${id}`);
if (rowsOf(sdk.tree).find((row) => row.id === "tool-plugin-manager")?.disabled !== true) fail(4, "tool-plugin-manager-enabled");
writeFileSync(join(outDir, "sdk-only-rows.json"), serializeTree(sdkOnly.map((row) => ({ disabled: row.disabled, id: row.id }))));

// --- Test 5: local SDK turn smoke -----------------------------------------------------------------
const smoke = await sdkTurnSmoke();
writeFileSync(join(outDir, "smoke-session.jsonl"), smokeTranscript.length === 0 ? "" : `${smokeTranscript.join("\n")}\n`);
writeFileSync(join(outDir, "smoke-result.txt"), `${smoke ?? "completed turn; child exited; no child remained"}\n`);
if (smoke !== null) fail(5, `turn-smoke:${smoke}`);

// --- Test 6: console exact five -------------------------------------------------------------------
const consoleRows = rowsOf(consoleDump.tree);
const enabledConsole = consoleRows.filter((row) => !row.disabled).map((row) => row.id).sort();
const expectedConsole = [...CONSOLE_ROWS].sort();
if (enabledConsole.join(",") !== expectedConsole.join(",")) fail(6, `console-rows:${enabledConsole.join("+")}`);
for (const row of consoleRows) {
  if (CONSOLE_TURN_ROWS.some((pattern) => pattern.test(row.id))) fail(6, `console-turn-row:${row.id}`);
}
const host = rowField(consoleDump.tree, "webserver", "config");
const resolvedHost = host !== null && typeof host === "object" && "host" in host ? host.host : undefined;
if (resolvedHost !== "127.0.0.1") fail(6, `console-host:${String(resolvedHost)}`);
const signinName = consoleRows.find((row) => row.id === "factory-console-signin")?.name ?? "";
const dumpResolvesPlugin = signinName.startsWith("file://");

// --- Test 7: negative controls + hygiene ----------------------------------------------------------
const setRowField = (tree: NormalizedTree, id: string, field: string, value: unknown): void => {
  for (const row of rowObjects(tree)) {
    if ("id" in row && row.id === id) Reflect.set(row, field, value);
  }
};
const controls: readonly { name: string; tree: NormalizedTree; mutate: (mutated: NormalizedTree) => void; expect: string }[] = [
  {
    name: "headless-one-row-reopened",
    tree: headless.tree,
    mutate: (mutated) => setRowField(mutated, "tool-bash", "disabled", false),
    expect: "tool-bash",
  },
  {
    name: "headless-required-row-disabled",
    tree: headless.tree,
    mutate: (mutated) => setRowField(mutated, "credentials", "disabled", true),
    expect: "credentials",
  },
  {
    name: "console-sixth-row",
    tree: consoleDump.tree,
    mutate: (mutated) => {
      if (Array.isArray(mutated)) mutated.push({ id: "sixth-row", name: "x" });
    },
    expect: "[5]",
  },
  {
    name: "console-row-disabled",
    tree: consoleDump.tree,
    mutate: (mutated) => setRowField(mutated, "webserver", "disabled", true),
    expect: "webserver",
  },
  {
    name: "console-host-any",
    tree: consoleDump.tree,
    mutate: (mutated) => {
      const config = rowField(mutated, "webserver", "config");
      if (config !== null && typeof config === "object") Reflect.set(config, "host", "0.0.0.0");
    },
    expect: "host",
  },
];

for (const control of controls) {
  const mutated = structuredClone(control.tree);
  control.mutate(mutated);
  const paths = compareSnapshot(control.tree, mutated).map((drift) => drift.path);
  if (paths.length === 0 || !paths.some((path) => path.includes(control.expect))) {
    fail(7, `control-passed:${control.name}`);
  }
  writeFileSync(join(outDir, `control-${control.name}.json`), serializeTree(paths));
}

const fakeExecutable = join(root, "fake-dsh.mjs");
writeFileSync(fakeExecutable, 'process.stdout.write("0.2.2-rc.5\\n");\n');
const fakeVersion = (await execFileAsync(nodeBin, [fakeExecutable, "--version"], { env: childEnv(), encoding: "utf8" })).stdout.trim();
if (fakeVersion === DSH_PIN.version) fail(7, "wrong-version-control-passed");
if (fakeExecutable.startsWith(dirname(dirname(executable)))) fail(7, "wrong-version-control-used-global");

const scanTargets = [...captured, ...(existsSync(join(home, ".credentials.yaml")) ? [readFileSync(join(home, ".credentials.yaml"), "utf8")] : [])];
for (const pattern of CREDENTIAL_SHAPED) {
  if (scanTargets.some((text) => pattern.test(text))) fail(7, `credential-shaped:${String(pattern)}`);
}
for (const name of ["DEEPSEEK_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"]) {
  if (name in childEnv()) fail(7, `provider-key-in-child-env:${name}`);
}

// --- Isolation after the run ----------------------------------------------------------------------
const globalAfter = await globalFingerprint();
if (globalAfter.path !== globalBefore.path || globalAfter.version !== globalBefore.version) {
  fail(1, `global-dsh-changed:${globalBefore.path}@${globalBefore.version}->${globalAfter.path}@${globalAfter.version}`);
}
const realDshHome = join(homedir(), ".dsh");
const touched = [...newerThan(realDshHome, marker), ...newerThan(dirname(dirname(executable)), marker)];
if (touched.length > 0) fail(1, `written-outside-isolation:${touched[0] ?? ""}`);

// --- Report, and the go-only artifacts ------------------------------------------------------------
const rowKeys = [
  ...new Set(
    [...dumps.values()].flatMap((dump) =>
      rowObjects(dump.tree).flatMap((row) => Object.keys(row)),
    ),
  ),
].sort();
const tests = Object.fromEntries(TESTS.map((id) => [id, stopped.has(id) ? "stop" : "pass"])) as Record<TestId, "pass" | "stop">;
const go = stops.length === 0;
const report = {
  go,
  tests,
  stops,
  rawIdentical: { headless: headless.rawIdentical, sdk: sdk.rawIdentical, console: consoleDump.rawIdentical },
  dumpResolvesPlugin,
  rowKeys,
  pin: DSH_PIN.version,
  node: execFileSync(nodeBin, ["--version"], { encoding: "utf8" }).trim(),
  executable,
  global: { before: globalBefore, after: globalAfter },
  consoleSigninName: signinName,
};
writeFileSync(join(outDir, "phase0-report.json"), `${JSON.stringify(report, null, 2)}\n`);

if (go) {
  const closure = {
    pin: DSH_PIN.version,
    rows: [...SDK_CLOSURE].sort((left, right) => left.id.localeCompare(right.id)),
  };
  const closureFile = join(HERE, "sdk-closure.json");
  writeFileSync(closureFile, serializeTree(closure));
  await copyFile(closureFile, join(outDir, "sdk-closure.json"));
  for (const profile of PROFILE_IDS) {
    const snapshot = await generateSnapshot(profile, serializeTree(dumps.get(profile)!.tree));
    await copyFile(snapshot, join(outDir, `${profile}.snapshot.json`));
    console.log(`phase0: wrote ${snapshot}`);
  }
  console.log(`phase0: go — written ${closureFile}`);
} else {
  writeFileSync(join(outDir, "no-go.txt"), `${stops.join("\n")}\n`);
  console.error(`phase0: no-go —\n${stops.join("\n")}`);
}

rmSync(root, { recursive: true, force: true });
console.log(`phase0: ${go ? "GO" : "NO-GO"}; evidence in ${outDir}; raw identical ${JSON.stringify(report.rawIdentical)}`);
process.exitCode = go ? 0 : 1;
