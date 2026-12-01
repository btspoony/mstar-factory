import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
      if (state.text.length < limit) state.text += chunk;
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

/**
 * A child the fixture owns: enough to wait for it under a bound and to explain a failure.
 * `stopping` records that the test asked for a stop, so teardown may wait for it gracefully.
 */
interface Managed {
  readonly child: ChildProcess;
  readonly pid: number;
  /** Settles once the process is gone; `stop()` only sends the signal. */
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
  stop(signal?: NodeJS.Signals): void;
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
  const pid = child.pid;
  if (pid === undefined) throw new Error("hub: spawn returned no pid");

  const capture = createCapture(OUTPUT_LIMIT);
  const append = (stream: Stream, chunk: string): void => capture.push(stream, chunk);
  // `Promise.withResolvers` is es2024; this workspace targets es2023.
  const exited = new Promise<Exit>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  // One accessor pair for both the returned hub and the tracked entry: `cleanupHubs` prints the
  // entry, so a second raw accessor here is exactly the disclosure this fixture must not have.
  const { output, leaksBearer } = capture;
  const entry: Tracked = { child, pid, exited, output, leaksBearer, stopping: false };
  // Tracked before readiness is awaited, so a child that never listens is still reaped by cleanup.
  tracked.push(entry);

  // Readiness is scanned from this file's own stdout buffer only: a full diagnostics buffer must
  // not hide the ready line, and stderr can never supply a port.
  let stdout = "";
  let resolved = false;
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      append("stdout", chunk);
      if (resolved) return;
      stdout += chunk;
      const announced = readinessPort(stdout);
      if (announced === undefined) return;
      resolved = true;
      resolve(announced);
    });
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => append("stderr", chunk));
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
  };
}

/** Resolves `true` when `settled` finishes within `ms`; the timer is always cleared. */
async function settledWithin(settled: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(resolve, ms, false);
  });
  try {
    return await Promise.race([settled.then(() => true), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The file's `afterEach`: a child the test asked to stop gets `STOP_GRACE_MS` to exit; anything
 * still running is a leak — killed, awaited, and failed. Killing here rather than awaiting an
 * unbounded exit is what keeps a stuck Hub from hanging the hook with its root still on disk.
 * Output is printed for a failed test too, so a red run explains itself.
 */
export async function cleanupHubs(context: TestContext): Promise<void> {
  const started = tracked.splice(0);
  const leaked: Tracked[] = [];
  for (const hub of started) {
    if (hub.child.exitCode !== null || hub.child.signalCode !== null) continue;
    if (hub.stopping && (await settledWithin(hub.exited, STOP_GRACE_MS))) continue;
    hub.child.kill("SIGKILL");
    await hub.exited;
    leaked.push(hub);
  }
  if (context.task.result?.state === "fail" || leaked.length > 0) {
    for (const hub of started) console.error(`--- hub ${hub.child.pid} ---\n${hub.output()}`);
  }
  if (leaked.length > 0) {
    const pids = leaked.map((hub) => hub.child.pid).join(", ");
    throw new Error(`hub process(es) still running after the test: ${pids}`);
  }
}
