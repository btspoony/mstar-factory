#!/usr/bin/env node
/**
 * Phase 0 for the pinned dsh composition guard (plan 08, Task 1) — a procedure, not a test.
 *
 * Runs the assigned alpha.3 executable with the assigned Node, every child inside one isolated
 * `DSH_HOME`/OS home, and records the seven must-tests plus raw and canonical dumps. CI never runs it.
 * Any failure or interruption leaves `phase0-report.json` with `go: false`: the evidence directory is
 * emptied before the run starts, so an earlier go can never look current.
 *
 *   DSH_PHASE0_EXECUTABLE=<abs>/lib/bin.js DSH_PHASE0_NODE=<abs>/node \
 *   DSH_PHASE0_OUT=<abs evidence dir> \
 *     pnpm --filter @mstar-factory/hub exec vite-node --script src/dsh/phase0.ts
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { compareSnapshot, rowsOf } from "./compare.ts";
import { baselineViolations } from "./guard.ts";
import { STANDING_END, composeFirstInput, type LayoutCheck } from "./layout.ts";
import { judgeLayout, mainLoopBodies, truncatedStops, turnFailure, type PromptTurn } from "./phase0-layout.ts";
import { DSH_PIN, PROFILE_IDS, satisfiesNodeRange, type ProfileId } from "./pin.ts";
import { awaitExit, awaitTreeGone, collectHeadless, launchTree, OUTPUT_LIMIT_BYTES, shutdownFailure, terminateTree, treeState, type TreeChild, type TreeExit } from "./process.ts";
import { CREDENTIAL_SHAPES, redact } from "./redact.ts";
import {
  accountHome,
  acquireLock,
  checkEvidenceDir,
  clearEvidence,
  clearPublishBlock,
  closeAndRelease,
  dumpArgs,
  EVIDENCE_OWNED,
  formatPublishResult,
  GENERATION_FILES,
  homeIdentity,
  materializeConsoleProfile,
  openHome,
  parseGenerationFiles,
  PROFILE_PATCHES,
  publishCandidate,
  releaseLock,
  resolveEvidenceDir,
  snapshotText,
  verifyRetainedHomePath,
  writeAtomic,
  writePublishBlock,
  type Generation,
  type HomeHandle,
  type RootRelease,
  type SnapshotGeneration,
} from "./snapshot.ts";
import { normalizeDump, serializeTree, type NormalizedTree } from "./yaml.ts";


const TESTS = [1, 2, 3, 4, 5, 6, 7, 8] as const;
/** The Node prerequisite probe has no reason to outlive 5 s. */
const NODE_PROBE_MS = 5_000;
type TestId = (typeof TESTS)[number];

/**
 * The frozen baseline both foreman surfaces replay: a standing part, the standing marker, then the
 * timeline tail. Fixed literals, about 2 KiB, so a real prompt prefix is what must-test 8 judges.
 */
const STANDING = `You are the factory foreman.
Standing rule 01: admitted history is never replaced inside an episode; dsh's condensation rows stay closed.
Standing rule 02: the frozen baseline is the first bytes of every first input; no request precedes it.
Standing rule 03: one profile writes one standing prefix; a second episode must not rewrite it.
Standing rule 04: the timeline tail follows the standing marker and changes only with admitted history.
Standing rule 05: the turn's own input follows the baseline marker; it never enters the standing prefix.
Standing rule 06: no shell, filesystem write, subagent dispatch or workflow control is enabled here.
Standing rule 07: the same five profile rows stay closed on both foreman surfaces.
Standing rule 08: the persona prefix is one literal; a template variable is refused by the guard.
Standing rule 09: evidence names are owned by Phase 0; an unrelated entry is preserved, never read.
Standing rule 10: every child runs in its own process group and is reclaimed before the report.
Standing rule 11: the mock provider answers only this procedure; no live route is configured.
Standing rule 12: a stop is written beside its evidence; no earlier go can look current.`;

const TIMELINE_TAIL = `timeline: the factory foreman has admitted one task and no tool results.
timeline: task state - the request layout is recorded, never a cache hit.
timeline: episode state - the baseline above was frozen before this turn.
timeline: notepad state - the operator's sequence counter follows the admitted turns.
timeline: route state - the mock completion route is local to Phase 0.
timeline: profile state - the foreman overlay closed the condensation rows.
timeline: evidence state - smoke-requests.jsonl carries every completion body.
timeline: judgement state - layout-result.txt carries one line per exercised check.
timeline: session state - one SDK session carries two prompts; each headless wake is its own.`;

const BASELINE = `${STANDING}${STANDING_END}${TIMELINE_TAIL}`;

const SDK_TURN = "ping";
const HEADLESS_TURNS = ["headless wake one", "headless wake two"] as const;

const EPISODES = ["sdk", "headless-1", "headless-2"] as const;
type EpisodeLabel = (typeof EPISODES)[number];

/** One cap per recorded body: a runaway request is evidence too, marked rather than kept whole. */
const REQUEST_BODY_LIMIT_BYTES = 256 * 1024;

interface RecordedRequest {
  readonly episode: EpisodeLabel;
  readonly index: number;
  readonly path: string;
  readonly truncated: boolean;
  /** Raw decoded body: layout judgment reads it, the JSONL evidence gets its redaction. */
  readonly body: string;
}

/** Every completion request the mock answered, in arrival order, tagged by its episode. */
const requests: RecordedRequest[] = [];
let recordingEpisode: EpisodeLabel = "sdk";

/** The checks the layout evidence reports, in output order. */
const LAYOUT_CHECKS: readonly LayoutCheck[] = [
  "request-shape",
  "first-step-order",
  "within-episode-prefix",
  "cross-episode-prefix",
  "system-prompt-constant",
];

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

/** The rows both foreman profiles must keep enabled: the preset registry plus the three credential rows. */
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

/**
 * Scans every accepted child text as it arrives. Nothing is retained, so a later stage cannot be
 * dropped from the credential scan by an earlier stage's volume.
 */
let credentialShapedOutput: string | null = null;
const capture = (text: string): void => {
  if (credentialShapedOutput !== null) return;
  for (const pattern of CREDENTIAL_SHAPES) {
    if (pattern.test(text)) {
      credentialShapedOutput = String(pattern);
      return;
    }
  }
};
/** The SDK smoke's own JSON-RPC transcript, written as evidence. */
const smokeTranscript: string[] = [];
const stops: string[] = [];
const stopped = new Set<TestId>();
/** Tests whose assertions finished; an aborted run leaves the rest at `stop`. */
const evaluated = new Set<TestId>();
const fail = (test: TestId, stop: string): void => {
  stopped.add(test);
  stops.push(`${test}:${stop}`);
};

const dumps = new Map<ProfileId, Dump>();
const rawIdentical: Record<ProfileId, boolean> = { headless: false, sdk: false, console: false };
let go = false;
let globalBefore: { path: string; version: string } = { path: "", version: "" };
let globalAfter: { path: string; version: string } = { path: "", version: "" };
let executableVersion = "";
let nodeVersion = "";
let dumpResolvesPlugin = false;
let consoleSigninName = "";
let rowKeys: string[] = [];
let candidateComplete = false;
let candidateFiles: string[] = [];
let preRealHome: Record<string, number> = {};
let preGlobalPackage: Record<string, number> = {};
/** The installed package directory behind the global `dsh`, captured before the Node gate. */
let globalPackageDir = "";
/** Every child's process-group id, so the hygiene scan can prove the group is gone. */
const childPgids = new Set<number>();
let consoleFixtureEngines = "";
let cleanup: { ok: boolean; cause?: string } = { ok: true };
let interrupted: NodeJS.Signals | null = null;
let activeChild: TreeChild | null = null;
let generation: Generation | null = null;
let home = "";
let osHome = "";
let homeHandle: HomeHandle | undefined;
/** The structured materializer refusal, kept so this root's owner can honor its retention veto. */
let materializerFailure: unknown;
/** What this run did with the enclosing root, and the evidence it kept instead of deleting. */
let rootRelease: RootRelease | undefined;
/** A failed holder close: secondary cleanup evidence, never the primary cause. */
let descriptorCleanup: string | undefined;

const onSignal = (signal: NodeJS.Signals): void => {
  interrupted = signal;
  stops.push(`INTERRUPTED:${signal}`);
  if (activeChild !== null) terminateTree(activeChild, "SIGTERM");
};

/** Inputs cannot run, but the marker and a no-go report keep the previous go from being published. */
function inputFailure(name: string): never {
  stops.push(`INPUT_INVALID:${name}`);
  if (!invalidatePriorReport()) console.error("phase0: cannot invalidate the prior report");
  let written = false;
  try {
    writeReport();
    written = true;
  } catch (error) {
    console.error(`phase0: report write failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (written) {
    clearPublishBlock(outDir);
    const release = releaseLock(lockOwner);
    if (!release.released) console.error(`WARN: LOCK_RELEASE_FAILED: ${release.reason ?? "unknown"}`);
  }
  console.error(`phase0: ${stops.join("; ")}`);
  process.exit(1);
}

/** Absolute input; invalid setup still writes its no-go, so `inputFailure` owns the exit. */
function requiredAbsolute(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0 || !isAbsolute(value)) return inputFailure(name);
  return value;
}

const rawOutDir = process.env["DSH_PHASE0_OUT"];

// Publish mode: the only writer of the current generation. It never validates, never reports, and
// starts no dsh child of its own.
if (process.argv.includes("--publish")) {
  if (rawOutDir === undefined || rawOutDir.length === 0 || !isAbsolute(rawOutDir)) {
    console.error("PUBLISH_REFUSED: INPUT_INVALID");
    process.exit(1);
  }
  const result = publishCandidate(rawOutDir, { validateCandidate: candidateBaseline });
  if (!result.ok) {
    for (const line of formatPublishResult(result)) console.error(line);
    process.exit(1);
  }
  // Success keeps the transaction warning before the success line and puts the lock warning last:
  // a retained lock is the operator's final sight in a combined log.
  if (result.warning !== undefined) console.error(`WARN: ${result.warning}`);
  console.log("phase0: published the snapshots generation");
  if (result.lockWarning !== undefined) console.error(`WARN: ${result.lockWarning}`);
  process.exit(0);
}

// Signal handlers first, synchronously: a signal before any await or child still reaches the finally.
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

// Resolve the root once, before the lock: every later operation (lock, preflight, marker,
// cleanup) must address the same canonical directory.
if (rawOutDir === undefined || rawOutDir.length === 0 || !isAbsolute(rawOutDir)) {
  console.error("VALIDATION_REFUSED: INPUT_INVALID");
  process.exit(1);
}
const resolvedOutDir = resolveEvidenceDir(rawOutDir);
if (!resolvedOutDir.ok) {
  console.error(`VALIDATION_REFUSED: EVIDENCE_DIR_INCOMPATIBLE: ${resolvedOutDir.cause}`);
  process.exit(1);
}
const outDir = resolvedOutDir.path;

// The external lock is the first operation that can contend: no other validation may race this evidence.
const lock = acquireLock(outDir, "validate");
if (!lock.ok) {
  console.error(lock.reason);
  process.exit(1);
}
const lockOwner = lock.owner;
// Before the marker: a mis-selected directory must not lose a byte or gain one.
const evidence = checkEvidenceDir(outDir);
if (!evidence.ok) {
  console.error(`VALIDATION_REFUSED: EVIDENCE_DIR_INCOMPATIBLE: ${evidence.cause}`);
  const released = releaseLock(lockOwner);
  if (!released.released) console.error(`WARN: LOCK_RELEASE_FAILED: ${released.reason ?? "unknown"}`);
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });

// The marker is the next operation: from here on no older go report is publishable. Its failure
// leaves the lock in place, so `--publish` refuses until a later validation installs its report.
try {
  writePublishBlock(outDir);
} catch (error) {
  console.error(`phase0: cannot install the publish block: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

// Assigned after validation: the input-failure report reads them as empty rather than hitting a TDZ.
let executable = "";
let nodeBin = "";
executable = requiredAbsolute("DSH_PHASE0_EXECUTABLE");
nodeBin = requiredAbsolute("DSH_PHASE0_NODE");

const childEnv = (): NodeJS.ProcessEnv => ({
  PATH: "/usr/bin:/bin",
  HOME: osHome,
  DSH_HOME: home,
  TMPDIR: tmpdir(),
  DSH_TELEMETRY_DISABLED: "1",
});

interface TreeRunResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly child: TreeChild;
  readonly exit: TreeExit;
  readonly group: "gone" | "alive" | "unverified";
  readonly oversized: boolean;
}

async function treeRun(
  command: string,
  args: readonly string[],
  deadlineMs: number,
  options: { readonly stdin?: boolean } = {},
): Promise<TreeRunResult> {
  const child = launchTree(command, args, { env: childEnv(), deadlineMs, stdin: options.stdin === true });
  activeChild = child;
  if (child.pid > 0) childPgids.add(child.pid);
  let stdout = "";
  let stderr = "";
  let bytes = 0;
  let oversized = false;
  const collect = (chunk: Buffer, target: "stdout" | "stderr"): void => {
    if (oversized) return;
    bytes += chunk.length;
    if (bytes > OUTPUT_LIMIT_BYTES) {
      oversized = true;
      terminateTree(child, "SIGKILL");
      return;
    }
    if (target === "stdout") stdout += chunk.toString("utf8");
    else stderr += chunk.toString("utf8");
  };
  child.stdout.on("data", (chunk: Buffer) => collect(chunk, "stdout"));
  child.stderr.on("data", (chunk: Buffer) => collect(chunk, "stderr"));
  const exit = await child.exited;
  // Every stage, success or early failure, disposes and verifies its own process group.
  let group = await awaitTreeGone(child.pid);
  if (group !== "gone") {
    terminateTree(child, "SIGKILL");
    group = await awaitTreeGone(child.pid);
  }
  activeChild = null;
  if (!oversized) {
    capture(stdout);
    capture(stderr);
  }
  return { stdout, stderr, child, exit, group, oversized };
}

/** A stage whose non-zero exit, deadline expiry, group survival or output overflow is a thrown cause. */
async function checkedTree(command: string, args: readonly string[], deadlineMs: number): Promise<{ stdout: string; stderr: string }> {
  const result = await treeRun(command, args, deadlineMs);
  const spawnError = result.child.spawnError;
  if (spawnError !== undefined) throw new Error(`EXECUTABLE_MISSING: ${spawnError.message}`);
  if (result.oversized) throw new Error("BAD_OUTPUT: output exceeded the 64 MiB bound");
  if (result.group !== "gone") throw new Error(`CHILD_ALIVE: process group ${result.child.pid} remained ${result.group}`);
  if (result.child.deadline.expired) throw new Error(`TIMEOUT: did not exit within ${deadlineMs} ms`);
  if (result.exit.signal !== null) throw new Error(`EXIT_NONZERO: signal ${result.exit.signal}`);
  if (result.exit.code !== 0) {
    const tail = result.stderr.trim();
    throw new Error(`EXIT_NONZERO: exit ${String(result.exit.code)}${tail.length === 0 ? "" : `: ${redact(tail)}`}`);
  }
  // A forced close may have discarded trailing output; the stage cannot be trusted.
  if (result.child.outputForced) throw new Error("BAD_OUTPUT: output closed before EOF");
  return { stdout: result.stdout, stderr: result.stderr };
}

const runDsh = async (stage: "version" | "dump", args: readonly string[]): Promise<string> => {
  const output = await checkedTree(nodeBin, [executable, ...args], stage === "version" ? 30_000 : 180_000);
  if (output.stderr.trim().length > 0) console.error(`phase0: ${stage} stderr: ${redact(output.stderr.trim())}`);
  return output.stdout;
};

/** Runs a version command through the same seam, recording its group for the scan. */
const versionOf = async (path: string): Promise<string> => (await checkedTree(nodeBin, [path, "--version"], 30_000)).stdout.trim();

interface Dump {
  readonly tree: NormalizedTree;
  readonly raw: string;
  readonly rawIdentical: boolean;
  readonly canonicalIdentical: boolean;
}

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

/** The installed package directory of a resolved `…/lib/bin.js`; any other path is scanned as its own directory. */
function globalPackageRoot(binPath: string): string {
  const parent = dirname(binPath);
  return basename(parent) === "lib" ? dirname(parent) : parent;
}

/** The global `dsh` as the shell resolves it; a shell lookup, not a dsh process. */
function resolveGlobalPath(): string {
  const which = execFileSync("sh", ["-c", "command -v dsh"], { encoding: "utf8", timeout: 5_000 }).trim();
  if (which.length === 0) throw new Error("phase0: dsh is not on PATH");
  return realpathSync(which);
}

/** Path → mtime of every entry under `dir`; the post-cleanup check is filesystem-only. */
function snapshotTree(dir: string): Record<string, number> {
  const entries: Record<string, number> = {};
  const walk = (current: string): void => {
    let listing;
    try {
      listing = readdirSync(current, { withFileTypes: true });
    } catch {
      entries[current] = -1;
      return;
    }
    for (const entry of listing) {
      const path = join(current, entry.name);
      try {
        entries[path] = lstatSync(path).mtimeMs;
      } catch {
        entries[path] = -1;
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(path);
    }
  };
  if (dir !== "/" && existsSync(dir)) walk(dir);
  return entries;
}

function sameTree(before: Record<string, number>, after: Record<string, number>): boolean {
  const paths = Object.keys(before);
  return paths.length === Object.keys(after).length && paths.every((path) => after[path] === before[path]);
}

/** The earlier report stops being current before any other evidence is deleted. */
function invalidatePriorReport(): boolean {
  const report = join(outDir, "phase0-report.json");
  if (!existsSync(report)) return true;
  try {
    renameSync(report, `${report}.stale`);
    return true;
  } catch (error) {
    stops.push(`INVALIDATION_FAILED:${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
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

/** The boundary both foreman profiles share: no L3 tool row, the required rows enabled, no evidence root. */
function checkSharedBoundary(test: TestId, label: string, dump: Dump): void {
  for (const id of enabledToolRows(dump.tree, L3_TOOL_IDS)) fail(test, `${label}-enabled-tool-row:${id}`);
  for (const id of missingOrDisabled(dump.tree, REQUIRED_ROWS)) fail(test, `${label}-required-row:${id}`);
  if (dump.raw.includes(outDir)) fail(test, `${label}-evidence-root-in-dump`);
}

function rowField(tree: NormalizedTree, id: string, field: string): unknown {
  for (const row of rowObjects(tree)) {
    if ("id" in row && row.id === id) return Reflect.get(row, field);
  }
  return undefined;
}

interface HomeScan {
  readonly credentialShaped: string[];
  /** Content the scan could not inspect: a symlink, an unreadable file, or an unreadable directory. */
  readonly unverifiable: string[];
}

/** Walks one isolated home; anything it cannot inspect is reported instead of skipped. */
function scanHome(dir: string): HomeScan {
  const credentialShaped: string[] = [];
  const unverifiable: string[] = [];
  const walk = (current: string): void => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      unverifiable.push(current);
      return;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isSymbolicLink()) {
        unverifiable.push(path);
        continue;
      }
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile()) {
        unverifiable.push(path);
        continue;
      }
      let text: string;
      try {
        text = readFileSync(path, "utf8");
      } catch {
        unverifiable.push(path);
        continue;
      }
      if (CREDENTIAL_SHAPES.some((pattern) => pattern.test(text))) credentialShaped.push(path);
    }
  };
  walk(dir);
  return { credentialShaped, unverifiable };
}

/** Scans only Phase 0's named artifacts; an unrelated entry in the evidence directory is never read. */
function scanEvidence(dir: string): HomeScan {
  const credentialShaped: string[] = [];
  const unverifiable: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return { credentialShaped, unverifiable: [dir] };
  }
  for (const name of names) {
    if (!EVIDENCE_OWNED.includes(name) && !/^control-.+\.json$/.test(name)) continue;
    const path = join(dir, name);
    let entry;
    try {
      entry = lstatSync(path);
    } catch {
      continue;
    }
    if (entry.isDirectory()) {
      const nested = scanHome(path);
      credentialShaped.push(...nested.credentialShaped);
      unverifiable.push(...nested.unverifiable);
      continue;
    }
    if (!entry.isFile()) {
      unverifiable.push(path);
      continue;
    }
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      unverifiable.push(path);
      continue;
    }
    if (CREDENTIAL_SHAPES.some((pattern) => pattern.test(text))) credentialShaped.push(path);
  }
  return { credentialShaped, unverifiable };
}

interface MockProvider {
  readonly port: number;
  readonly close: () => Promise<void>;
}

/** Starts the one mock provider this run uses; every completion body is recorded before it is answered. */
function startMockProvider(): Promise<MockProvider> {
  const server = createServer((request, response) => {
    if (request.url?.endsWith("/models")) {
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] }));
      });
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    request.on("data", (chunk: Buffer) => {
      if (bytes >= REQUEST_BODY_LIMIT_BYTES) {
        truncated = true;
        return;
      }
      const kept = chunk.subarray(0, REQUEST_BODY_LIMIT_BYTES - bytes);
      chunks.push(kept);
      bytes += kept.length;
      if (kept.length < chunk.length) truncated = true;
    });
    request.on("end", () => {
      const episode = recordingEpisode;
      const body = Buffer.concat(chunks).toString("utf8");
      // Scanned where it is decoded: a shape found here still stops the run, and only redact(body)
      // reaches the evidence file.
      const shaped = CREDENTIAL_SHAPES.find((pattern) => pattern.test(body));
      if (shaped !== undefined) fail(7, `credential-shaped-request:${String(shaped)}`);
      requests.push({
        episode,
        index: requests.filter((entry) => entry.episode === episode).length,
        path: request.url ?? "",
        truncated,
        body,
      });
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
  const listening = defer<MockProvider>();
  server.once("error", listening.reject);
  server.listen(0, "127.0.0.1", () => {
    server.off("error", listening.reject);
    const address = server.address();
    if (address === null || typeof address === "string") {
      listening.reject(new Error("phase0: mock provider did not bind a port"));
      return;
    }
    listening.resolve({
      port: address.port,
      close: () => {
        const closing = defer<void>();
        server.close(() => closing.resolve());
        server.closeAllConnections();
        return closing.promise;
      },
    });
  });
  return listening.promise;
}

/** The two-turn SDK smoke; its request bodies are the SDK half of must-test 8. */
async function sdkTurnSmoke(runRoot: string, port: number): Promise<string | null> {
  const basePatch = PROFILE_PATCHES["sdk"];
  if (basePatch === null) throw new Error("phase0: the sdk profile has no patch");
  const patchFile = join(runRoot, "sdk-mock.yml");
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
        baseURL: http://127.0.0.1:${port}/v1
        models:
          - id: mock-model
`,
  );

  const child = launchTree(nodeBin, [executable, "--profile", "sdk", "--patch", patchFile], {
    env: childEnv(),
    deadlineMs: 180_000,
    stdin: true,
  });
  activeChild = child;
  if (child.pid > 0) childPgids.add(child.pid);
  const stdin = child.stdin;
  const framer = new PassThrough();
  const lines = createInterface({ input: framer });
  const pending = new Map<number, Deferred<Record<string, unknown>>>();
  let onNotification: (frame: Record<string, unknown>) => void = () => {};
  let nextId = 1;
  let turnEnded: Deferred<string | null> | null = null;
  let turnTimer: NodeJS.Timeout | null = null;
  let abortReason: string | null = null;
  const abort = (reason: string): void => {
    if (abortReason !== null) return;
    abortReason = reason;
    if (turnTimer !== null) clearTimeout(turnTimer);
    terminateTree(child, "SIGKILL");
    framer.end();
    for (const waiter of pending.values()) waiter.reject(new Error(reason));
    pending.clear();
    turnEnded?.resolve(reason);
  };
  // The combined raw budget is checked before anything is decoded or framed; the crossing chunk
  // is never forwarded to readline (or captured).
  let ingressBytes = 0;
  const admit = (chunk: Buffer): boolean => {
    if (ingressBytes + chunk.length > OUTPUT_LIMIT_BYTES) return false;
    ingressBytes += chunk.length;
    return true;
  };
  child.stdout.on("data", (chunk: Buffer) => {
    if (abortReason !== null) return;
    if (!admit(chunk)) {
      abort("BAD_OUTPUT: output exceeded the 64 MiB bound");
      return;
    }
    framer.write(chunk);
  });
  child.stdout.on("end", () => framer.end());
  child.stderr.on("data", (chunk: Buffer) => {
    if (abortReason !== null) return;
    if (!admit(chunk)) {
      abort("BAD_OUTPUT: output exceeded the 64 MiB bound");
      return;
    }
    capture(chunk.toString("utf8"));
  });
  const retain = (text: string): void => {
    if (abortReason !== null) return;
    capture(text);
    smokeTranscript.push(text);
  };

  lines.on("line", (line) => {
    retain(line);
    if (abortReason !== null) return;
    let frame: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed === null || typeof parsed !== "object") throw new Error("not a frame object");
      frame = parsed as Record<string, unknown>;
    } catch {
      // A parser error is an SDK outcome, not an uncaught event-handler exception.
      abort("BAD_OUTPUT: malformed SDK frame");
      return;
    }
    if (typeof frame["method"] === "string") {
      onNotification(frame);
      return;
    }
    const id = typeof frame["id"] === "number" ? frame["id"] : -1;
    const waiter = pending.get(id);
    if (waiter !== undefined) {
      pending.delete(id);
      waiter.resolve(frame);
    }
  });

  const request = (method: string, params: unknown): Promise<Record<string, unknown>> => {
    // Once a frame aborts the SDK, no new RPC may create a waiter or write stdin.
    if (abortReason !== null) return Promise.reject(new Error(abortReason));
    const response = defer<Record<string, unknown>>();
    const id = nextId++;
    pending.set(id, response);
    stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    setTimeout(() => {
      if (pending.delete(id)) response.reject(new Error(`${method}: no response within 20 s`));
    }, 20_000).unref();
    return response.promise;
  };

  const body = async (): Promise<string | null> => {
    if (stdin === null) return "smoke error: the sdk child has no stdin";
    try {
      await request("initialize", { cwd: runRoot, provider: "mock", model: "mock-model" });
      // A malformed frame in the same admitted chunk can abort after initialize resolves.
      if (abortReason !== null) return abortReason;
      const promptTurn = async (text: string): Promise<PromptTurn> => {
        // Each prompt owns its final-signal state; a later turn must not cover a missing first one.
        let finalSeen = false;
        const ended = defer<string | null>();
        turnEnded = ended;
        const timer = setTimeout(() => {
          turnTimer = null;
          ended.resolve("no turn/end within 30 s");
        }, 30_000);
        turnTimer = timer;
        onNotification = (frame) => {
          if (frame["method"] !== "session.event") return;
          const params = frame["params"];
          const event = params !== null && typeof params === "object" && "event" in params ? params.event : undefined;
          if (event === null || typeof event !== "object" || !("type" in event)) return;
          const data = "data" in event && event.data !== null && typeof event.data === "object" ? event.data : {};
          if (event.type === "assistant/message") {
            // Must-test 5 wants the model's own final signal, not only the turn boundary.
            const message = "message" in data && data.message !== null && typeof data.message === "object" ? data.message : {};
            const source = "source" in message && message.source !== null && typeof message.source === "object" ? message.source : {};
            const replay = "replayState" in source && source.replayState !== null && typeof source.replayState === "object" ? source.replayState : {};
            const response = "response" in replay && replay.response !== null && typeof replay.response === "object" ? replay.response : {};
            const stopReason = "stopReason" in response ? response.stopReason : undefined;
            if (typeof stopReason === "string" && stopReason.length > 0) finalSeen = true;
            return;
          }
          if (event.type !== "turn/end") return;
          const reason = "reason" in data && data.reason !== null && typeof data.reason === "object" ? data.reason : {};
          clearTimeout(timer);
          turnTimer = null;
          ended.resolve("kind" in reason && reason.kind === "completed" ? null : `turn ended ${JSON.stringify(reason)}`);
        };
        try {
          const prompted = await request("session/prompt", {
            sessionId: "phase0",
            contentBlocks: [{ type: "text", text }],
          });
          if (abortReason !== null) return { failure: abortReason, finalSeen };
          if ("error" in prompted) {
            clearTimeout(timer);
            turnTimer = null;
            return { failure: `prompt refused: ${JSON.stringify(prompted["error"])}`, finalSeen };
          }
          return { failure: await ended.promise, finalSeen };
        } catch (error) {
          clearTimeout(timer);
          turnTimer = null;
          throw error;
        }
      };

      const first = await promptTurn(composeFirstInput({ baseline: BASELINE, turn: SDK_TURN }));
      if (abortReason !== null) return abortReason;
      const firstFailure = turnFailure("first", first);
      if (firstFailure !== null) return firstFailure;
      // The later turn carries only its own dynamic tail: the baseline and standing prefix stay first.
      const second = await promptTurn(`clock: ${new Date().toISOString()}; notepad-seq: 2`);
      if (abortReason !== null) return abortReason;
      const secondFailure = turnFailure("second", second);
      if (secondFailure !== null) return secondFailure;
      await request("shutdown", undefined).catch(() => undefined);
      const exit = await awaitExit(child, { exitMs: 10_000, killMs: 5_000 });
      activeChild = null;
      if (abortReason !== null) return abortReason;
      const shutdown = shutdownFailure(exit);
      if (shutdown !== null) return shutdown;
      const group = await awaitTreeGone(child.pid);
      if (group !== "gone") return `sdk child ${child.pid} survived shutdown`;
      return null;
    } catch (error) {
      return `smoke error: ${error instanceof Error ? error.message : String(error)}`;
    }
  };

  const outcome = await body();
  // Every SDK exit, including an early refusal or an overflow, proves its group is gone.
  activeChild = child;
  terminateTree(child, "SIGKILL");
  // Reap the leader first: a zombie would make the group probe unverified.
  await child.exited;
  let group = await awaitTreeGone(child.pid);
  if (group !== "gone") {
    terminateTree(child, "SIGKILL");
    group = await awaitTreeGone(child.pid);
  }
  activeChild = null;
  if (group !== "gone") {
    const cleanup = `sdk child ${child.pid} group remained ${group}`;
    return outcome === null ? cleanup : `${outcome}; ${cleanup}`;
  }
  return outcome;
}

/** Writes the headless overlay: the foreman boundary plus the same local mock route as the SDK smoke. */
function headlessMockPatch(runRoot: string, port: number): string {
  const basePatch = PROFILE_PATCHES["headless"];
  if (basePatch === null) throw new Error("phase0: the headless profile has no patch");
  const patchFile = join(runRoot, "headless-mock.yml");
  writeFileSync(
    patchFile,
    `${readFileSync(basePatch, "utf8")}
# Local mock route: the one-shot resolves the same mock provider as the SDK smoke.
- id: agent-default-model
  config:
    provider: mock
    model: mock-model
- id: llm-pi-ai
  config:
    providers:
      mock:
        api: openai-completions
        apiKeyEnv: PATH
        baseURL: http://127.0.0.1:${port}/v1
        models:
          - id: mock-model
`,
  );
  return patchFile;
}

/** The last `final` event of a `--json` run; null when the stream never closed. */
function headlessFinal(stdout: string): Record<string, unknown> | null {
  let final: Record<string, unknown> | null = null;
  for (const line of stdout.split("\n")) {
    if (line.trim().length === 0) continue;
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      continue;
    }
    if (frame !== null && typeof frame === "object" && "type" in frame && frame.type === "final") {
      final = frame as Record<string, unknown>;
    }
  }
  return final;
}

/** One headless one-shot under the foreman overlay; its completion request opens the episode. */
async function headlessWake(runRoot: string, overlay: string, turn: string): Promise<string | null> {
  const child = launchTree(nodeBin, [executable, "--profile", "headless", "--patch", overlay, "--json", "-"], {
    cwd: runRoot,
    env: childEnv(),
    deadlineMs: 120_000,
    stdin: true,
  });
  activeChild = child;
  if (child.pid > 0) childPgids.add(child.pid);
  try {
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(composeFirstInput({ baseline: BASELINE, turn }));
    // Both streams reach the run-wide credential scan as they arrive; the retained tail alone would
    // drop everything the 64 KiB stderr window discards.
    const collected = await collectHeadless(child, { onStdout: capture, onStderr: capture });
    if (collected.stdoutOversized) return "stdout exceeded the 64 MiB bound";
    if (collected.forced) return "output closed before EOF";
    if (collected.aborted) return "child aborted";
    if (collected.descendants !== "gone") return `process group remained ${collected.descendants}`;
    if (collected.exit.signal !== null) return `exited on signal ${collected.exit.signal}`;
    if (collected.exit.code !== 0) {
      const tail = collected.stderr.trim();
      return `exit ${String(collected.exit.code)}${tail.length === 0 ? "" : `: ${redact(tail)}`}`;
    }
    const final = headlessFinal(collected.stdout);
    if (final === null) return "no final event";
    const reason = final["reason"];
    const kind = reason !== null && typeof reason === "object" && "kind" in reason ? reason.kind : undefined;
    if (kind !== "completed") return `final reason ${JSON.stringify(reason)}`;
    return null;
  } catch (error) {
    terminateTree(child, "SIGKILL");
    // Reap the leader first: a zombie would make the group probe unverified.
    await child.exited;
    const group = await awaitTreeGone(child.pid);
    return `error: ${error instanceof Error ? error.message : String(error)}; group ${group}`;
  } finally {
    activeChild = null;
  }
}

/** Judges the main-loop bodies of the recorded episodes, records test 8 stops, and returns the lines. */
function layoutVerdicts(): string[] {
  const recordedCount = (episode: EpisodeLabel): number =>
    requests.filter((entry) => entry.episode === episode).length;
  // A cropped body is evidence, not a request: name the recorder's cap before any shape finding.
  for (const stop of truncatedStops(requests)) fail(8, stop);
  const verdict = judgeLayout({
    baseline: BASELINE,
    sdkTurn: SDK_TURN,
    headlessTurns: HEADLESS_TURNS,
    sdk: mainLoopBodies(requests, "sdk"),
    headless1: mainLoopBodies(requests, "headless-1"),
    headless2: mainLoopBodies(requests, "headless-2"),
    recorded: [recordedCount("sdk"), recordedCount("headless-1"), recordedCount("headless-2")],
  });
  const reported = new Set<string>();
  const details = new Map<LayoutCheck, string>();
  for (const finding of verdict.findings) {
    if (!details.has(finding.check)) details.set(finding.check, finding.detail);
    const stop = `layout:${finding.check}:${finding.detail}`;
    if (reported.has(stop)) continue;
    reported.add(stop);
    fail(8, stop);
  }
  for (const episode of verdict.noRequest) fail(8, `layout:no-request:${episode}`);
  // A missing or extra main candidate is a stop even when every owned layout check passes.
  for (const episode of verdict.mainCount) fail(8, `layout:main-count:${episode}`);

  const exercised = new Set(verdict.exercised);
  const lines: string[] = [];
  for (const check of LAYOUT_CHECKS) {
    if (!exercised.has(check)) continue;
    const detail = details.get(check);
    lines.push(detail === undefined ? `PASS ${check}` : `FAIL ${check}: ${detail}`);
  }
  // COUNT keeps every recorded request visible, including the classified title requests.
  for (const episode of EPISODES) lines.push(`COUNT ${episode} ${recordedCount(episode)}`);
  // Exact counts plus every implemented check are what make test 8 evaluated.
  if (verdict.noRequest.length === 0 && verdict.mainCount.length === 0 && LAYOUT_CHECKS.every((check) => exercised.has(check))) {
    evaluated.add(8);
  }
  return lines;
}

/** Runs the SDK smoke and both headless wakes over one mock provider, then records must-test 8. */
async function layoutEvidence(runRoot: string): Promise<string | null> {
  const mock = await startMockProvider();
  let smoke: string | null = null;
  try {
    recordingEpisode = "sdk";
    smoke = await sdkTurnSmoke(runRoot, mock.port);
    const overlay = headlessMockPatch(runRoot, mock.port);
    const wakes = [
      { episode: "headless-1", turn: HEADLESS_TURNS[0] },
      { episode: "headless-2", turn: HEADLESS_TURNS[1] },
    ] as const;
    for (const wake of wakes) {
      recordingEpisode = wake.episode;
      const failure = await headlessWake(runRoot, overlay, wake.turn);
      if (failure !== null) fail(8, `${wake.episode}:${failure}`);
    }
  } finally {
    recordingEpisode = "sdk";
    await mock.close();
  }
  const lines = layoutVerdicts();
  const records = requests.map((entry) => JSON.stringify({ ...entry, body: redact(entry.body) }));
  writeFileSync(join(outDir, "smoke-requests.jsonl"), records.length === 0 ? "" : `${records.join("\n")}\n`);
  writeFileSync(join(outDir, "layout-result.txt"), `${lines.join("\n")}\n`);
  return smoke;
}

/** The guard's own step 0b over one generation, rendered as `<profile>:<rule>:<row>:<message>`. */
function candidateBaseline(generation: SnapshotGeneration): string[] {
  return baselineViolations(generation, PROFILE_IDS).flatMap((violation) =>
    violation.kind === "boundary" ? [`${violation.profile}:${violation.rule}:${violation.row ?? "-"}:${violation.message}`] : [],
  );
}

/** The engine the copied console fixture declares; a value other than the pin is a stop. */
function readFixtureEngines(dshHome: string): string {
  try {
    const document = JSON.parse(readFileSync(join(dshHome, "profiles", "factory-console", "signin", "package.json"), "utf8")) as {
      engines?: { dsh?: unknown };
    };
    return typeof document.engines?.dsh === "string" ? document.engines.dsh : "";
  } catch {
    return "";
  }
}

async function main(): Promise<void> {
  const runRoot = root;
  if (runRoot === undefined) throw new Error("phase0: the isolated root is missing");
  console.log(`phase0: ${executable} via ${nodeBin}`);
  console.log(`phase0: isolated root ${runRoot}`);
  const approvedHome = homeIdentity(home);
  // Held from before the version stage through materialization: the console copy runs in a child
  // bound to this directory, and the open fd keeps its inode from being reused by a replacement.
  const handle = openHome(approvedHome);
  homeHandle = handle;

  // --- Prerequisite gate (must-test 1): the exact executable version; the Node range was checked
  // before any dsh process. A mismatch stops here: no fixture, no dump, no turn, and tests 2-7 stop.
  let gateFailed = false;
  try {
    const reported = (await runDsh("version", ["--version"])).trim();
    // The raw text is kept only for this comparison; every retained diagnostic is redacted.
    executableVersion = redact(reported);
    if (reported !== DSH_PIN.version) {
      fail(1, `version:${redact(reported)}`);
      gateFailed = true;
    }
  } catch (error) {
    fail(1, `version:${error instanceof Error ? error.message : String(error)}`);
    gateFailed = true;
  }
  writeFileSync(join(outDir, "version.txt"), `${executableVersion}\n`);
  if (gateFailed) return;

  // --- Test 2 and the inputs of 3/4/6: materialize the normative inputs, dump each profile twice --
  try {
    await materializeConsoleProfile(handle);
    // The name must still resolve to the directory the copy went into; a detected replacement is
    // refused with the retention veto this caller hands to the root release.
    verifyRetainedHomePath(handle.identity);
  } catch (error) {
    // This caller owns the enclosing root. A structured refusal may have retained the home or its
    // artifacts, so its veto travels with the failure instead of being flattened to a message.
    materializerFailure = error;
    fail(2, `materialize:${redact(error instanceof Error ? error.message : String(error))}`);
    return;
  }
  consoleFixtureEngines = readFixtureEngines(home);
  for (const profile of PROFILE_IDS) {
    const dump = await dumpProfile(profile);
    dumps.set(profile, dump);
    rawIdentical[profile] = dump.rawIdentical;
    if (!dump.canonicalIdentical) fail(2, `canonical-drift:${profile}`);
  }
  evaluated.add(2);

  const headless = dumps.get("headless");
  const sdk = dumps.get("sdk");
  const consoleDump = dumps.get("console");
  if (headless === undefined || sdk === undefined || consoleDump === undefined) throw new Error("phase0: a profile did not dump");

  // --- Test 3: headless boundary -----------------------------------------------------------------
  checkSharedBoundary(3, "headless", headless);
  evaluated.add(3);

  // --- Test 4: SDK closure, classification and the same shared boundary --------------------------
  checkSharedBoundary(4, "sdk", sdk);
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
  if (rowsOf(sdk.tree).find((row) => row.id === "tool-plugin-manager")?.disabled !== true) fail(4, "tool-plugin-manager-enabled");
  writeFileSync(join(outDir, "sdk-only-rows.json"), serializeTree(sdkOnly.map((row) => ({ disabled: row.disabled, id: row.id }))));
  evaluated.add(4);

  // --- Test 5: local SDK turn smoke — Test 8: the serialized request layout it recorded -----------
  const smoke = await layoutEvidence(runRoot);
  writeFileSync(join(outDir, "smoke-session.jsonl"), smokeTranscript.length === 0 ? "" : `${smokeTranscript.join("\n")}\n`);
  writeFileSync(join(outDir, "smoke-result.txt"), `${smoke ?? "completed turn with an assistant final/finishReason; child exited; no child remained"}\n`);
  if (smoke !== null) fail(5, `turn-smoke:${smoke}`);
  evaluated.add(5);

  // --- Test 6: console exact five ----------------------------------------------------------------
  const consoleRows = rowsOf(consoleDump.tree);
  const enabledConsole = consoleRows.filter((row) => !row.disabled).map((row) => row.id).sort();
  if (enabledConsole.join(",") !== [...CONSOLE_ROWS].sort().join(",")) fail(6, `console-rows:${enabledConsole.join("+")}`);
  for (const row of consoleRows) {
    if (CONSOLE_TURN_ROWS.some((pattern) => pattern.test(row.id))) fail(6, `console-turn-row:${row.id}`);
  }
  const hostConfig = rowField(consoleDump.tree, "webserver", "config");
  const resolvedHost = hostConfig !== null && typeof hostConfig === "object" && "host" in hostConfig ? hostConfig.host : undefined;
  if (resolvedHost !== "127.0.0.1") fail(6, `console-host:${String(resolvedHost)}`);
  consoleSigninName = consoleRows.find((row) => row.id === "factory-console-signin")?.name ?? "";
  dumpResolvesPlugin = consoleSigninName.startsWith("file://");
  evaluated.add(6);

  // --- Test 7: negative controls + hygiene -------------------------------------------------------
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

  const fakeExecutable = join(runRoot, "fake-dsh.mjs");
  writeFileSync(fakeExecutable, 'process.stdout.write("0.2.2-rc.5\\n");\n');
  const fakeVersion = await versionOf(fakeExecutable);
  if (fakeVersion === DSH_PIN.version) fail(7, "wrong-version-control-passed");
  if (realpathSync(fakeExecutable) === globalBefore.path) fail(7, "wrong-version-control-used-global");

  rowKeys = [
    ...new Set([...dumps.values()].flatMap((dump) => rowObjects(dump.tree).flatMap((row) => Object.keys(row)))),
  ].sort();

  generation = {
    "headless.json": snapshotText("headless", serializeTree(headless.tree)),
    "sdk.json": snapshotText("sdk", serializeTree(sdk.tree)),
    "console.json": snapshotText("console", serializeTree(consoleDump.tree)),
    "sdk-closure.json": serializeTree({
      pin: DSH_PIN.version,
      rows: [...SDK_CLOSURE].sort((left, right) => left.id.localeCompare(right.id)),
    }),
  };

  // The candidate is this run's only generation output; `--publish` alone may promote it.
  const candidateDir = join(outDir, "candidate");
  try {
    rmSync(candidateDir, { recursive: true, force: true });
    mkdirSync(candidateDir, { recursive: true });
    for (const name of GENERATION_FILES) writeAtomic(candidateDir, name, generation[name]);
    candidateFiles = readdirSync(candidateDir).sort();
    candidateComplete = candidateFiles.join() === [...GENERATION_FILES].sort().join();
  } catch (error) {
    stops.push(`candidate:${error instanceof Error ? error.message : String(error)}`);
  }
  if (!candidateComplete) stops.push("candidate:incomplete");
  if (consoleFixtureEngines !== DSH_PIN.version) stops.push(`candidate:fixture-engines:${consoleFixtureEngines}`);
  if (generation !== null) {
    let candidateGeneration: SnapshotGeneration | null = null;
    try {
      candidateGeneration = parseGenerationFiles(generation);
    } catch (error) {
      stops.push(`candidate:${error instanceof Error ? error.message : String(error)}`);
    }
    if (candidateGeneration !== null) {
      // The producer applies the consumer's own rules: a generation the guard would refuse never ships.
      for (const line of candidateBaseline(candidateGeneration)) stops.push(`candidate:baseline:${line}`);
    }
  }

  // Final fingerprint: the last processes this run starts.
  const finalPath = resolveGlobalPath();
  globalAfter = { path: finalPath, version: await versionOf(finalPath) };
  if (globalAfter.path !== globalBefore.path || globalAfter.version !== globalBefore.version) {
    fail(
      1,
      `global-dsh-changed:${globalBefore.path}@${redact(globalBefore.version)}->${globalAfter.path}@${redact(globalAfter.version)}`,
    );
  }

  // Filesystem-only hygiene scan: after the last process, before the root is removed.
  if (!sameTree(preRealHome, snapshotTree(join(accountHome(), ".dsh")))) fail(1, "real-home-changed");
  if (!sameTree(preGlobalPackage, snapshotTree(globalPackageDir))) fail(1, "global-package-changed");
  if (credentialShapedOutput !== null) fail(7, `credential-shaped-output:${credentialShapedOutput}`);
  for (const name of ["DEEPSEEK_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"]) {
    if (name in childEnv()) fail(7, `provider-key-in-child-env:${name}`);
  }
  for (const dir of [home, osHome]) {
    const scan = scanHome(dir);
    for (const path of scan.credentialShaped) fail(7, `credential-shaped-file:${path}`);
    for (const path of scan.unverifiable) fail(7, `unverifiable-home-entry:${path}`);
  }
  const evidenceScan = scanEvidence(outDir);
  for (const path of evidenceScan.credentialShaped) fail(7, `credential-shaped-file:${path}`);
  for (const path of evidenceScan.unverifiable) fail(7, `unverifiable-home-entry:${path}`);
  for (const pgid of childPgids) {
    const state = treeState(pgid);
    if (state === "alive") fail(7, `CHILD_ALIVE:${pgid}`);
    if (state === "unverified") fail(7, `CHILD_UNVERIFIED:${pgid}`);
  }
  evaluated.add(7);
}

/** Written on every exit path, including a thrown procedure error, so evidence can never claim go falsely. */
function writeReport(): void {
  const tests = Object.fromEntries(
    TESTS.map((id) => [id, stopped.has(id) || !evaluated.has(id) ? "stop" : "pass"]),
  ) as Record<TestId, "pass" | "stop">;
  const report = {
    go: go && stops.length === 0,
    tests,
    stops,
    rawIdentical,
    dumpResolvesPlugin,
    rowKeys,
    pin: DSH_PIN.version,
    node: nodeVersion,
    executable,
    executableVersion,
    // The fingerprint equality uses the raw version; every retained diagnostic is redacted.
    global: {
      before: { path: globalBefore.path, version: redact(globalBefore.version) },
      after: { path: globalAfter.path, version: redact(globalAfter.version) },
    },
    consoleSigninName,
    consoleFixtureEngines,
    cleanup: cleanup.cause === undefined ? { ok: cleanup.ok } : { ok: cleanup.ok, cause: cleanup.cause },
    // Evidence this run kept instead of deleting, redacted before it becomes durable.
    retention:
      rootRelease === undefined
        ? undefined
        : {
            retained: rootRelease.retained,
            cleanup: [...rootRelease.cleanup, ...(descriptorCleanup === undefined ? [] : [descriptorCleanup])].map(redact),
            recovery: rootRelease.recovery.map(redact),
          },
    candidate: { complete: candidateComplete, files: candidateFiles },
  };
  writeAtomic(outDir, "phase0-report.json", `${JSON.stringify(report, null, 2)}\n`);
  if (!report.go) {
    writeAtomic(outDir, "no-go.txt", `${stops.length === 0 ? "aborted before any test completed" : stops.join("\n")}\n`);
  }
}

let root: string | undefined;
let setupOk = false;

try {
  root = mkdtempSync(join(tmpdir(), "mstar-dsh-phase0-"));
  home = join(root, "home");
  osHome = join(root, "os-home");
  mkdirSync(home, { recursive: true });
  mkdirSync(osHome, { recursive: true });

  if (!invalidatePriorReport()) throw new Error("INVALIDATION_FAILED: the prior report could not be invalidated");
  clearEvidence(outDir);

  // Filesystem baseline and the shell lookup run before any process; the Node gate then runs before
  // any dsh process, including the fingerprint's global `--version` probe.
  const globalPath = resolveGlobalPath();
  globalPackageDir = globalPackageRoot(globalPath);
  preRealHome = snapshotTree(join(accountHome(), ".dsh"));
  preGlobalPackage = snapshotTree(globalPackageDir);

  let nodeReady = false;
  try {
    const reported = (await checkedTree(nodeBin, ["--version"], NODE_PROBE_MS)).stdout.trim();
    nodeVersion = redact(reported);
    nodeReady = satisfiesNodeRange(reported);
    if (!nodeReady) fail(1, `node-out-of-range:${redact(reported)}`);
  } catch (error) {
    fail(1, `node-version-unavailable:${error instanceof Error ? error.message : String(error)}`);
  }

  if (nodeReady) {
    // The baseline is captured before the first dsh process, so that process's own writes are detectable.
    globalBefore = { path: globalPath, version: await versionOf(globalPath) };
    setupOk = true;
    await main();
  } else {
    writeFileSync(join(outDir, "version.txt"), `${executableVersion}\n`);
    setupOk = true;
  }
} catch (error) {
  stops.push(`exception:${error instanceof Error ? error.message : String(error)}`);
} finally {
  // Descriptor closure is secondary: the handoff records it, then releases the root unconditionally
  // so neither the primary cause nor the retention veto can be lost to a failed close.
  const handoff = closeAndRelease(homeHandle, root, materializerFailure);
  rootRelease = handoff.release;
  if (handoff.close !== undefined) descriptorCleanup = redact(handoff.close);
  if (rootRelease !== undefined && !rootRelease.ok) cleanup = { ok: false, cause: rootRelease.cause ?? "unknown" };
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
}

// A close-only failure is a named failure too, appended beside any earlier cleanup cause.
if (descriptorCleanup !== undefined) {
  cleanup = { ok: false, cause: cleanup.cause === undefined ? descriptorCleanup : `${cleanup.cause}; ${descriptorCleanup}` };
}
if (!cleanup.ok) stops.push(`CLEANUP_FAILED:${cleanup.cause ?? "unknown"}`);
// Retained evidence is part of the no-go: the operator sees the paths beside the primary cause, and
// the run can never claim success while a home or artifact is still on disk.
for (const entry of rootRelease?.cleanup ?? []) stops.push(`RETENTION_CLEANUP:${redact(entry)}`);
for (const entry of rootRelease?.recovery ?? []) stops.push(`RETENTION_RECOVERY:${redact(entry)}`);
if (descriptorCleanup !== undefined) stops.push(`RETENTION_CLEANUP:${descriptorCleanup}`);

// Filesystem-only post checks: the scan already ran, and no process follows it.
if (setupOk && cleanup.ok && interrupted === null) {
  // The removed-root postcondition applies only when this run had the authority to remove it.
  if (rootRelease?.retained !== true && root !== undefined && existsSync(root)) fail(1, "cleanup-root-present");
  if (!sameTree(preRealHome, snapshotTree(join(accountHome(), ".dsh")))) fail(1, "real-home-changed");
  if (!sameTree(preGlobalPackage, snapshotTree(globalPackageDir))) fail(1, "global-package-changed");
}
if (setupOk) evaluated.add(1);

const invalidationFailed = stops.some((stop) => stop.startsWith("INVALIDATION_FAILED"));
go = setupOk && cleanup.ok && interrupted === null && stops.length === 0 && evaluated.size === TESTS.length;
let released = false;
if (!invalidationFailed) {
  let reportWritten = false;
  try {
    writeReport();
    reportWritten = true;
  } catch (error) {
    go = false;
    console.error(`phase0: report write failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (reportWritten) {
    clearPublishBlock(outDir);
    const release = releaseLock(lockOwner);
    released = release.released;
    if (!released) console.error(`WARN: LOCK_RELEASE_FAILED: ${release.reason ?? "unknown"}`);
  }
}

console.error(`phase0: ${go ? "GO" : "NO-GO"} — ${stops.join("; ") || "no stops"}`);
console.log(`phase0: evidence in ${outDir}; candidate ${candidateComplete ? "complete" : "incomplete"}`);
process.exitCode = go && released ? 0 : 1;
