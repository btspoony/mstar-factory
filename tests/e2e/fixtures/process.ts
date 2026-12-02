import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DSH_PIN } from "../../../packages/hub/src/dsh/pin.js";
import type { TestContext } from "vitest";

const HUB_DIR = fileURLToPath(new URL("../../../packages/hub/", import.meta.url));
/**
 * The ready line: the port digits must be followed by a non-digit, so a chunk boundary inside the
 * number cannot settle a truncated port.
 */
const READY = /hub: listening on http:\/\/127\.0\.0\.1:(\d+)\D/;
/** Enough of a broken Hub's output to explain a failure; the rest is noise. */
export const OUTPUT_LIMIT = 8_000;
/**
 * How long a stopped Hub may take to exit before the fixture kills it. Strictly above the server's
 * 5 s `CLOSE_DRAIN_TIMEOUT_MS` (`packages/hub/src/server.ts`): at equality a Hub that drains for
 * the full bound reaches this deadline exactly when it would exit, and a correct shutdown would be
 * SIGKILLed and reported as a leak.
 */
const STOP_GRACE_MS = 8_000;
/**
 * A 32-byte bearer is 43 base64url characters, and anything after `Bearer ` is a credential.
 * Captured output may be printed by a failing assertion or by cleanup, so both shapes go first.
 */
const SECRET = /[A-Za-z0-9_-]{43}|(?<=Bearer )\S+/g;

/**
 * The same shape, spelled out for detection only. Deliberately not derived from `redact`: a leak
 * check that reused the redaction result would report "clean" whenever redaction itself regressed.
 */
const LEAK = /[A-Za-z0-9_-]{43}|(?<=Bearer )\S+/;

/** Removes bearer-shaped values from captured diagnostics; every other line stays as evidence. */
function redact(text: string): string {
  return text.replace(SECRET, "<redacted>");
}

/**
 * A shape needs at most its length minus one character of overlap: 42 covers the 43-character
 * form, and it is more than the `Bearer ` prefix the other form looks behind.
 */
const SHAPE_OVERLAP = 42;

export type Stream = "stdout" | "stderr";

interface StreamCapture {
  /** The last `SHAPE_OVERLAP` characters of this stream, so a shape split across chunks matches. */
  tail: string;
  /** This stream's evidence: the first `limit` characters it printed. */
  text: string;
  /** Retention has stopped; later chunks are detected but never kept. */
  trimmed: boolean;
}

/**
 * The retained prefix must not end inside a shape: a credential could continue into text this
 * fixture drops. The trailing run a later chunk could complete is the only such fragment, so it
 * goes — and a trailing `Bearer ` prefix with it. Everything before it stays as evidence.
 */
function safeTrim(text: string): string {
  return text.replace(/[A-Za-z0-9_-]+$/, "").replace(/Bearer $/, "");
}

export interface Capture {
  /** Every chunk reaches its own stream's detector, whether or not it fits in the evidence. */
  push(stream: Stream, chunk: string): void;
  /** Both streams' evidence, each redacted on its own so the other pipe cannot split a shape. */
  output(): string;
  /** Did any chunk, on either stream, carry a bearer-shaped value? Boolean only, never the text. */
  leaksBearer(): boolean;
}

/**
 * Captured child output. Detection and redaction are per stream: one pipe's overlap never evicts
 * the other's, and each stream's evidence stays contiguous, so a shape split across two chunks of
 * the same pipe is still one shape here even when the other pipe printed between them. The
 * evidence is bounded per stream so a noisy Hub cannot flood a report; detection reads every chunk,
 * so a bearer printed after that bound, or split across chunks, is still caught.
 */
export function createCapture(limit: number): Capture {
  const streams: Record<Stream, StreamCapture> = {
    stdout: { tail: "", text: "", trimmed: false },
    stderr: { tail: "", text: "", trimmed: false },
  };
  let leaked = false;
  return {
    push: (stream, chunk) => {
      const state = streams[stream];
      if (LEAK.test(state.tail + chunk)) leaked = true;
      state.tail = `${state.tail}${chunk}`.slice(-SHAPE_OVERLAP);
      if (state.trimmed) return;
      const room = limit - state.text.length;
      if (room > 0) state.text += chunk.slice(0, room);
      if (state.text.length >= limit) {
        // Retention stops here, so the evidence now ends mid-stream: drop the fragment a later,
        // unretained chunk could complete. Applied now, not on detection, so it holds even when no
        // further chunk ever arrives.
        state.text = safeTrim(state.text);
        state.trimmed = true;
      }
    },
    output: () =>
      [streams.stdout.text, streams.stderr.text]
        .map(redact)
        .filter((text) => text !== "")
        .join("\n"),
    leaksBearer: () => leaked,
  };
}

export interface Exit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

/** Byte-level `indexOf` as a boolean: a hit never escapes into a message. */
export function containsBytes(haystack: Buffer, needle: Buffer): boolean {
  return haystack.indexOf(needle) !== -1;
}

/**
 * Any 43-byte `[A-Za-z0-9_-]` run — the base64url length of a 32-byte bearer. Matched over a
 * latin1 view so every byte maps to exactly one character and a non-UTF-8 byte cannot split a run.
 */
export function containsTokenShape(bytes: Buffer): boolean {
  return /[A-Za-z0-9_-]{43}/.test(bytes.toString("latin1"));
}

/**
 * Which form of `token` the raw bytes carry, or `"none"`. The token may leak as its own UTF-8 text,
 * as the 32 bytes it was generated from, or as any bearer-shaped run; only the kind is returned, so
 * an assertion message or a printed failure can never carry the credential itself.
 */
export function containsSecret(haystack: Buffer, token: string): "none" | "text" | "decoded" | "shape" {
  if (containsBytes(haystack, Buffer.from(token, "utf8"))) return "text";
  if (containsBytes(haystack, Buffer.from(token, "base64url"))) return "decoded";
  return containsTokenShape(haystack) ? "shape" : "none";
}

/**
 * A child the fixture owns: enough to wait for it under a bound and to explain a failure.
 * `stopping` records that the test asked for a stop, so teardown may wait for it gracefully.
 */
interface Managed {
  readonly child: ChildProcess;
  readonly pid: number;
  /**
   * Settles once the process is gone *and* its pipes are drained (`close`, not `exit`): a caller
   * that reads the capture afterwards must see every byte the child wrote, including its last.
   */
  readonly exited: Promise<Exit>;
  /** Both streams' evidence so far, truncated per stream, with bearer-shaped values redacted. */
  output(): string;
  /**
   * Did any chunk of the raw stream hold a bearer-shaped value? Streaming: text past the evidence
   * limit and a shape split across two chunks both count. Boolean only, so a leak check can never
   * print what it found.
   */
  leaksBearer(): boolean;
}

export interface SpawnedHub extends Managed {
  readonly port: number;
  readonly stateDir: string;
  /** The bearer the Hub wrote into `stateDir`; every mutating request needs it. */
  readonly token: string;
  /** Every byte the child wrote to stdout, in arrival order and before any decoding. */
  stdoutBytes(): Buffer;
  /** Every byte the child wrote to stderr, in arrival order and before any decoding. */
  stderrBytes(): Buffer;
  /** Both streams' raw bytes, `stdout` first; the pair a single-seam leak check can read. */
  outputBytes(): Buffer;
  stop(signal?: NodeJS.Signals): void;
}

/** One finished CLI run: the exit code, both pipes exactly as the child wrote them, and whether
 * the fixture had to kill it. `treeDisposition` records what became of the detached supervised tree
 * this run was asked to watch, so a cancellation proof can tell a Hub join from fixture cleanup. */
export interface CliResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly timedOut: boolean;
  readonly treeDisposition: TreeDisposition;
  readonly treeNotes: readonly string[];
}

/** The detached leader/child a failed readiness must still prove gone when the Hub cannot cancel. */
export interface SupervisedTree {
  readonly leader: number;
  readonly child: number;
}

/**
 * What happened to the run's supervised tree: `none` without a reader, `joined` when the Hub closed
 * it itself, `reclaimed` when the fixture had to signal it, `unconfirmed` when no usable identity
 * exists. Only `joined` is proof the Hub owned its cleanup.
 */
export type TreeDisposition = "none" | "joined" | "reclaimed" | "unconfirmed";

/**
 * The only marker parser: exactly two positive integers. A missing, unreadable, incomplete, zero,
 * negative, fractional or extra-token marker is an unavailable identity, never a signal destination.
 */
export function parseSupervisedTree(text: string): SupervisedTree | undefined {
  const fields = text.trim().split(/\s+/);
  if (fields.length !== 2) return undefined;
  const leader = Number(fields[0]);
  const child = Number(fields[1]);
  if (!Number.isInteger(leader) || leader <= 0 || !Number.isInteger(child) || child <= 0) return undefined;
  return { leader, child };
}

/** This run's marker as a valid pair, or `undefined` when it is absent, unreadable or invalid. */
export function readTree(path: string): SupervisedTree | undefined {
  try {
    return parseSupervisedTree(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** How long one CLI run may take before the fixture kills it. */
export const CLI_TIMEOUT_MS = 60_000;
/** How long a killed CLI gets to close its pipes before the fixture gives up on it. */
const KILL_GRACE_MS = 5_000;

/**
 * The CLI as an operator runs it: `node <hub>/src/cli.ts`, with both pipes captured as the child's
 * own bytes. Nothing is decoded on the way, so a leak that is not valid UTF-8 is still visible to
 * `containsSecret`; `close` (not `exit`) settles the result, so the capture is complete. The run is
 * tracked before it is awaited and killed at `timeoutMs`: a CLI that outlives its test is reaped by
 * `cleanupHubs` instead of leaking a process.
 */
export async function runCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  options: {
    readonly timeoutMs?: number;
    readonly interpreter?: string;
    /** Runs once the child is tracked; the seam a case uses to wait for a marker and signal it. */
    readonly onSpawn?: (child: ChildProcess) => Promise<void>;
    /** Reads this run's supervised leader/child from its marker, for failure and completed-path teardown. */
    readonly supervisedTree?: () => SupervisedTree | undefined;
  } = {},
): Promise<CliResult> {
  const child = spawn(options.interpreter ?? process.execPath, [join(HUB_DIR, "src", "cli.ts"), ...args], {
    cwd: HUB_DIR,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  // The lifecycle signal is `close` only: it is the one proof the pipes are drained. Every
  // asynchronous child error is owned from the start, so a spawn failure rejects this call and a
  // later signalling error can never become an unhandled event or pass for a closed pipe.
  const closed = new Promise<Exit>((settle) => {
    child.once("close", (code, signal) => settle({ code, signal }));
  });
  let childError: Error | undefined;
  const errored = new Promise<void>((settle) => {
    child.on("error", (cause: Error) => {
      childError ??= cause;
      settle();
    });
  });
  child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));

  const result = (exit: Exit, timedOut: boolean): CliResult => ({
    exitCode: exit.code,
    signal: exit.signal,
    stdout: Buffer.concat(stdout),
    stderr: Buffer.concat(stderr),
    timedOut,
    treeDisposition: "none",
    treeNotes: [],
  });

  const pid = child.pid;
  if (pid === undefined) {
    // No process was created, so the owned error event is this call's outcome.
    await Promise.race([errored, closed]);
    if (childError !== undefined) throw childError;
    return result(await closed, false);
  }
  // The caller inspects this run's own captures, so the shared summary stays empty and clean.
  tracked.push({ child, pid, exited: closed, output: () => "", leaksBearer: () => false, stopping: false });

  let deadline: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timeout">((settle) => {
    deadline = setTimeout(() => settle("timeout"), options.timeoutMs ?? CLI_TIMEOUT_MS);
  });

  /** Joins this run's detached tree; an unreadable identity is a disposition, never a guessed signal. */
  const settleTree = async (
    after: "the Hub failed to cancel" | "the Hub exited without joining it",
  ): Promise<{ readonly disposition: TreeDisposition; readonly notes: string[] }> => {
    // A caller that supplies no reader makes no claim about a supervised tree.
    if (options.supervisedTree === undefined) return { disposition: "none", notes: [] };
    const notes: string[] = [];
    const unconfirmed = (reason: string): { disposition: TreeDisposition; notes: string[] } => ({
      disposition: "unconfirmed",
      notes: [`supervised tree identity unavailable: ${reason}; disposition unconfirmed`],
    });
    let tree: SupervisedTree | undefined;
    try {
      tree = options.supervisedTree();
    } catch (error) {
      // The readiness error remains the primary failure; the identity read reports beside it.
      return unconfirmed(error instanceof Error ? error.message : String(error));
    }
    if (tree === undefined) return unconfirmed("no usable pid marker");

    const probeNotes = new Set<number>();
    /** `kill(pid, 0)` is only a liveness probe; anything but ESRCH is unconfirmed, never fatal. */
    const gone = (target: number): boolean => {
      try {
        process.kill(target, 0);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
        if (!probeNotes.has(target)) {
          probeNotes.add(target);
          const detail = error instanceof Error ? error.message : String(error);
          notes.push(`liveness probe for ${target} failed: ${detail}; disposition unconfirmed`);
        }
        return false;
      }
    };
    if (gone(tree.leader) && gone(tree.child)) return { disposition: "joined", notes };

    const signal = (target: number, label: string): void => {
      try {
        process.kill(target, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          const detail = error instanceof Error ? error.message : String(error);
          notes.push(`supervised ${label} ${Math.abs(target)} could not be signalled: ${detail}`);
        }
      }
    };
    // The leader is launched detached: the negative pid reaches its whole group, and the explicit
    // child kill still covers a child that escaped it.
    signal(-tree.leader, "group");
    signal(tree.child, "child");
    const joinDeadline = Date.now() + 2_000;
    for (;;) {
      if (gone(tree.leader) && gone(tree.child)) {
        notes.push(`supervised tree ${tree.leader} killed directly after ${after}`);
        return { disposition: "reclaimed", notes };
      }
      if (Date.now() >= joinDeadline) {
        notes.push(`supervised tree ${tree.leader} still running or unconfirmed: ${tree.leader}, ${tree.child}`);
        return { disposition: "unconfirmed", notes };
      }
      await new Promise((settle) => setTimeout(settle, 20));
    }
  };

  /**
   * Asks the CLI to cancel startup, then joins it. A force-killed or unclosed Hub cannot be trusted
   * to have joined its supervised tree, so that tree is killed and joined directly. Every outcome is
   * returned as a diagnostic: a readiness failure must never hide its own teardown.
   */
  const cancel = async (): Promise<string[]> => {
    child.kill("SIGINT");
    const reaped = await reap([{ child, exited: closed, stopping: true }]);
    const notes: string[] = [];
    const hub = leakDiagnostic(reaped);
    if (hub !== "") notes.push(hub);
    notes.push(...(await settleTree("the Hub failed to cancel")).notes);
    return notes;
  };

  try {
    if (options.onSpawn !== undefined) {
      // The readiness hook shares the CLI deadline, so a marker that never arrives is bounded by
      // the same budget as a hung CLI.
      let ready: true | "timeout";
      try {
        ready = await Promise.race([options.onSpawn(child).then(() => true as const), timedOut]);
      } catch (cause) {
        // The readiness error is rethrown with every teardown diagnostic attached, not suppressed.
        const notes = await cancel();
        const detail = notes.length === 0 ? "" : `; teardown: ${notes.join("; ")}`;
        const message = cause instanceof Error ? cause.message : String(cause);
        throw new Error(`${message}${detail}`, { cause });
      }
      if (ready === "timeout") {
        const notes = await cancel();
        if (notes.length > 0) throw new Error(`readiness timed out; teardown: ${notes.join("; ")}`);
        return result(await closed, true);
      }
    }
    const outcome = await Promise.race([closed, timedOut]);
    if (outcome !== "timeout") {
      // A completed CLI may have closed without joining its detached tree: settle it here, and
      // report the disposition so fixture cleanup can never pass for the Hub's own cancellation.
      const settled = await settleTree("the Hub exited without joining it");
      return { ...result(outcome, false), treeDisposition: settled.disposition, treeNotes: settled.notes };
    }
    const notes = await cancel();
    if (notes.length > 0) throw new Error(`cli process ${pid} teardown: ${notes.join("; ")}`);
    return result(await closed, true);
  } finally {
    clearTimeout(deadline);
  }
}

/** The token the Hub wrote at start; read after readiness, never assumed. */
export function readToken(stateDir: string): string {
  const path = join(stateDir, "hub.token");
  const token = readFileSync(path, "utf8").trim();
  if (token === "") throw new Error(`hub.token is empty: ${path}`);
  return token;
}

interface Tracked extends Managed {
  stopping: boolean;
}

/** Children started in this file, checked by `cleanupHubs` after every test. */
const tracked: Tracked[] = [];

/** The `MSTAR_HUB_PORT` of the ready line, once that line is complete. */
export function readinessPort(output: string): number | undefined {
  const match = READY.exec(output);
  return match === null ? undefined : Number(match[1]);
}

/** The real `vite-node` bin, never the `.bin` shim: the spawned pid must be the Hub itself. */
function viteNodeBin(): string {
  const fromHub = createRequire(join(HUB_DIR, "package.json"));
  return join(dirname(fromHub.resolve("vite-node/package.json")), "vite-node.mjs");
}

/**
 * The spawned driver: the same `vite-node --script src/dev.ts` that `pnpm dev` runs, so the real
 * entry (`openLeaseDb` → `startServer` → `installShutdown`) is what the test kills and restarts.
 *
 * `options.path` replaces `PATH`, which is how the `GET /env` case runs without a toolchain.
 */
export async function startHub(
  stateDir: string,
  options: { readonly path?: string; readonly port?: number } = {},
): Promise<SpawnedHub> {
  const child = spawn(process.execPath, [viteNodeBin(), "--script", "src/dev.ts"], {
    cwd: HUB_DIR,
    env: {
      ...process.env,
      MSTAR_HUB_STATE_DIR: stateDir,
      MSTAR_HUB_PORT: String(options.port ?? 0),
      ...(options.path === undefined ? {} : { PATH: options.path }),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return startSpawned(child, stateDir);
}

/** Readiness, capture and tracking shared by both Hub entry points. */
async function startSpawned(child: ChildProcess, stateDir: string): Promise<SpawnedHub> {
  const pid = child.pid;

  if (pid === undefined) throw new Error("hub: spawn returned no pid");

  const capture = createCapture(OUTPUT_LIMIT);
  const append = (stream: Stream, chunk: string): void => capture.push(stream, chunk);
  // The child's own bytes, kept whole: the leak gate inspects these, so a credential that is not
  // valid UTF-8 must survive capture instead of becoming a replacement character.
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  const stdoutBytes = (): Buffer => Buffer.concat(stdoutChunks);
  const stderrBytes = (): Buffer => Buffer.concat(stderrChunks);
  // `Promise.withResolvers` is es2024; this workspace targets es2023. `close`, not `exit`: it also
  // means both pipes are drained, which a test that reads the capture needs.
  const exited = new Promise<Exit>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  // One accessor pair for both the returned hub and the tracked entry: `cleanupHubs` prints the
  // entry, so a second raw accessor here is exactly the disclosure this fixture must not have.
  const { output, leaksBearer } = capture;
  const entry: Tracked = { child, pid, exited, output, leaksBearer, stopping: false };
  // Tracked before readiness is awaited, so a child that never listens is still reaped by cleanup.
  tracked.push(entry);

  // Readiness is scanned from this file's own stdout text only: a full diagnostics buffer must not
  // hide the ready line, and stderr can never supply a port.
  let stdout = "";
  let resolved = false;
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout!.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
      const text = chunk.toString("utf8");
      append("stdout", text);
      if (resolved) return;
      stdout += text;
      const announced = readinessPort(stdout);
      if (announced === undefined) return;
      resolved = true;
      resolve(announced);
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
      append("stderr", chunk.toString("utf8"));
    });
    child.once("error", reject);
    // A Hub that dies before listening fails the start with its own output, not a test timeout.
    // The message is what a failing assertion formats, so the bearer is already gone from it.
    void exited.then((gone) =>
      reject(new Error(`hub exited before listening (${gone.code ?? gone.signal}):\n${capture.output()}`)),
    );
  });

  return {
    child,
    pid,
    port,
    stateDir,
    token: readToken(stateDir),
    exited,
    stop: (signal: NodeJS.Signals = "SIGTERM") => {
      entry.stopping = true;
      child.kill(signal);
    },
    output,
    leaksBearer,
    stdoutBytes,
    stderrBytes,
    outputBytes: () => Buffer.concat([...stdoutChunks, ...stderrChunks]),
  };
}

/** The `hub serve` environment: the managed home is what the guard and the installer read. */
function serveEnv(
  stateDir: string,
  options: { readonly dshHome: string; readonly port?: number },
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    MSTAR_HUB_STATE_DIR: stateDir,
    MSTAR_DSH_HOME: options.dshHome,
    MSTAR_HUB_PORT: String(options.port ?? 0),
  };
}

/**
 * `hub serve` as `node <hub>/src/cli.ts serve` runs it: the full eight-step startup, so a test that
 * needs a guarded, listening Hub gets the production sequence rather than `pnpm dev`'s shortcut.
 */
export async function startServe(
  stateDir: string,
  options: { readonly dshHome: string; readonly port?: number },
): Promise<SpawnedHub> {
  const child = spawn(process.execPath, [join(HUB_DIR, "src", "cli.ts"), "serve"], {
    cwd: HUB_DIR,
    env: serveEnv(stateDir, options),
    stdio: ["ignore", "pipe", "pipe"],
  });
  return startSpawned(child, stateDir);
}

/**
 * The same run awaited to its exit: the code, the signal and the redacted output a failed startup
 * prints. `leaksBearer` reads the raw stream, so a redaction regression cannot hide a credential.
 */
export async function runServeToExit(
  stateDir: string,
  options: {
    readonly dshHome: string;
    readonly port: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly onSpawn?: (child: ChildProcess) => Promise<void>;
    /** Reads this run's supervised leader/child from its marker, for failure and completed-path teardown. */
    readonly supervisedTree?: () => SupervisedTree | undefined;
    /** The Node binary an isolated case runs the Hub under; default `process.execPath`. */
    readonly interpreter?: string;
  },
): Promise<{
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly output: string;
  readonly leaksBearer: boolean;
  readonly treeDisposition: TreeDisposition;
  readonly treeNotes: readonly string[];
}> {
  const result = await runCli(
    ["serve"],
    { ...serveEnv(stateDir, options), ...options.env },
    {
      timeoutMs: 10_000,
      ...(options.onSpawn === undefined ? {} : { onSpawn: options.onSpawn }),
      ...(options.supervisedTree === undefined ? {} : { supervisedTree: options.supervisedTree }),
      ...(options.interpreter === undefined ? {} : { interpreter: options.interpreter }),
    },
  );
  if (result.timedOut) throw new Error("hub serve did not exit within 10 s");
  const raw = Buffer.concat([result.stdout, result.stderr]);
  return {
    code: result.exitCode,
    signal: result.signal,
    output: redact(raw.toString("utf8")),
    leaksBearer: LEAK.test(raw.toString("latin1")),
    treeDisposition: result.treeDisposition,
    treeNotes: result.treeNotes,
  };
}

/**
 * Writes `<dshHome>/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js`: `--version` prints
 * `DSH_PIN.version`, `--dump-config` exits `dumpExit`, and `hang` starts a same-group child and
 * ignores SIGTERM on both, publishing `<leader> <child>` on stderr and — best effort, when
 * `FAKE_PID_FILE` is set — in that file before hanging. `versionHang` hangs the install probe
 * instead. Both hang forms also write that pid line to `hung` beside the script, so a case can
 * signal the parent only after the supervised tree exists. A failed file publication is swallowed,
 * so a broken readiness path still leaves both processes alive for the test to reclaim; `hung.pids`
 * is the fallback that lets a failed-marker case still prove the tree was joined.
 */
export function writeFakeRuntime(
  dshHome: string,
  behaviour: { readonly dumpExit: number; readonly hang?: boolean; readonly versionHang?: boolean },
): string {
  const executable = join(dshHome, "runtime", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  mkdirSync(dirname(executable), { recursive: true });
  // No package.json sits above the runtime path, so Node loads this file as CommonJS.
  const hold = ['  process.on("SIGTERM", () => undefined);', "  setInterval(() => undefined, 1000);"];
  const hang = [
    '  const { spawn } = require("node:child_process");',
    '  const child = spawn(process.execPath, [__filename, "--hold"], { stdio: "ignore" });',
    "  const line = `${process.pid} ${String(child.pid)}\\n`;",
    "  process.stderr.write(line);",
    "  const pidFile = process.env.FAKE_PID_FILE;",
    '  try { if (pidFile !== undefined) require("node:fs").writeFileSync(pidFile, line); } catch {}',
    '  try { require("node:fs").writeFileSync(require("node:path").join(__dirname, "hung"), line); } catch {}',
    '  try { require("node:fs").writeFileSync(require("node:path").join(__dirname, "hung.pids"), line); } catch {}',
    ...hold,
  ];
  const dump = behaviour.hang === true ? hang : [`  process.exit(${behaviour.dumpExit});`];
  const version =
    behaviour.versionHang === true
      ? hang
      : [`  process.stdout.write(${JSON.stringify(`${DSH_PIN.version}\n`)});`];
  const script = [
    "const args = process.argv.slice(2);",
    'if (args.includes("--hold")) {',
    ...hold,
    '} else if (args.includes("--version")) {',
    ...version,
    '} else if (args.includes("--dump-config")) {',
    ...dump,
    "} else {",
    "  process.exit(2);",
    "}",
    "",
  ].join("\n");
  writeFileSync(executable, script);
  return executable;
}

/** Resolves `true` only when `settled` finishes within `ms` and did not reject: a rejection is a
 * bounded failure to report, never proof that the pipes drained. The timer is always cleared. */
async function settledWithin(settled: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(resolve, ms, false);
  });
  try {
    return await Promise.race([settled.then(() => true, () => false), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** What `reap` needs from one tracked child; a real `ChildProcess` fits it. */
export interface Reapable {
  readonly child: {
    readonly pid?: number | undefined;
    readonly exitCode: number | null;
    readonly signalCode: NodeJS.Signals | null;
    kill(signal: NodeJS.Signals): boolean;
  };
  /** Settles on `close` (pipes drained), never on `exit`. */
  readonly exited: Promise<unknown>;
  readonly stopping: boolean;
}

/** How long a reap may wait; exported so a regression can bound it. */
export interface ReapBudget {
  readonly stopGraceMs?: number;
  readonly killGraceMs?: number;
}

/** What one reap produced: entries it had to kill, and entries whose pipes it could not drain. */
export interface ReapOutcome {
  readonly killed: Reapable[];
  readonly leaked: Reapable[];
}

/**
 * The one bounded teardown used by the CLI deadline and the file's `afterEach`: a requested stop
 * gets its grace, anything still running is killed, and every entry is then awaited on `close` —
 * an exit or signal code alone never proves the pipes are drained.
 */
export async function reap(
  entries: readonly Reapable[],
  budget: ReapBudget = {},
): Promise<ReapOutcome> {
  const stopGraceMs = budget.stopGraceMs ?? STOP_GRACE_MS;
  const killGraceMs = budget.killGraceMs ?? KILL_GRACE_MS;
  const killed: Reapable[] = [];
  const leaked: Reapable[] = [];
  for (const entry of entries) {
    const running = entry.child.exitCode === null && entry.child.signalCode === null;
    if (running && entry.stopping && (await settledWithin(entry.exited, stopGraceMs))) continue;
    // The grace wait yields: the child may have exited without closing its pipes. Recheck status
    // before signalling, and count only a signal the child's kill actually accepted.
    if (entry.child.exitCode === null && entry.child.signalCode === null) {
      if (entry.child.kill("SIGKILL")) killed.push(entry);
    }
    if (!(await settledWithin(entry.exited, killGraceMs))) leaked.push(entry);
  }
  return { killed, leaked };
}

/**
 * The leak diagnostic. A process the hook still had to kill and a pipe that never closed after its
 * process exited are different facts, and only the first is "still running".
 */
export function leakDiagnostic(outcome: ReapOutcome): string {
  const pids = (entries: readonly Reapable[]): string => entries.map((entry) => String(entry.child.pid ?? "unknown")).join(", ");
  const killed = pids(outcome.killed);
  const undrained = pids(outcome.leaked.filter((entry) => !outcome.killed.includes(entry)));
  const parts = [
    ...(killed === "" ? [] : [`still running after the test: ${killed}`]),
    ...(undrained === "" ? [] : [`exited without closing its pipes: ${undrained}`]),
  ];
  return parts.length === 0 ? "" : `hub process(es) ${parts.join("; ")}`;
}

/**
 * The file's `afterEach`: a child the test asked to stop gets `STOP_GRACE_MS` to exit; anything
 * still running is a leak — killed, awaited, and failed. Killing here rather than awaiting an
 * unbounded exit is what keeps a stuck Hub from hanging the hook with its root still on disk.
 * Output is printed for a failed test too, so a red run explains itself.
 */
export async function cleanupHubs(context: TestContext): Promise<void> {
  const started = tracked.splice(0);
  // The same bounded, close-based teardown as the CLI deadline: an exit code is not drain proof.
  // A child this hook had to kill was not stopped by its test, so it is still a leak to report.
  const teardown = await reap(started);
  const diagnostic = leakDiagnostic(teardown);
  if (context.task.result?.state === "fail" || diagnostic !== "") {
    for (const hub of started) console.error(`--- hub ${hub.child.pid} ---\n${hub.output()}`);
  }
  if (diagnostic !== "") throw new Error(diagnostic);
}
