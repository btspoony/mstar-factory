/**
 * Process-tree supervision. The only module under `src/dsh/` that spawns: every child the guard or
 * Phase 0 starts leads its own group on POSIX (or is killed as a tree on Windows), so a descendant
 * cannot outlive the stage it belongs to.
 */
import { execFileSync, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { Readable, Writable } from "node:stream";

export type TreeState = "gone" | "alive" | "unverified";

export interface TreeExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

/** Platform and IO seams; production uses the process defaults. */
export interface TreeSeams {
  readonly platform?: NodeJS.Platform;
  readonly kill?: (pid: number, signal: NodeJS.Signals | 0) => true;
  readonly taskkill?: (args: readonly string[]) => void;
}

export interface TreeOptions extends TreeSeams {
  readonly env?: NodeJS.ProcessEnv;
  /** The directory the child binds as its cwd; the materializer's write binding depends on it. */
  readonly cwd?: string;
  readonly deadlineMs: number;
  /** The SDK smoke writes JSON-RPC to the child; without this the child's stdin is closed. */
  readonly stdin?: boolean;
  /** Aborting terminates the whole tree with `SIGKILL`; the child then reports `aborted`. */
  readonly signal?: AbortSignal;
}

export interface TreeChild {
  readonly pid: number;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly stdin: Writable | null;
  readonly exited: Promise<TreeExit>;
  /** Set by the deadline timer; the caller reports `TIMEOUT` only from this flag. */
  readonly deadline: { readonly expired: boolean };
  readonly spawnError: NodeJS.ErrnoException | undefined;
  /**
   * The leader's group state sampled inside its `exit` event, before any reclaim. A descendant can
   * exit before stdio closes, so anything sampled later can erase the survivor.
   */
  readonly descendantsAtLeaderExit: TreeState;
  /** True when the exit was settled without the stdio pipes closing naturally: output may be incomplete. */
  readonly outputForced: boolean;
  /**
   * The child's own `exit` event was observed: the OS reaped the leader. A bounded pipe settlement
   * is only a stdio bound, so it never sets this and is not proof that nothing still writes.
   */
  readonly exitedObserved: boolean;
  /** The caller's signal fired; the tree was terminated and is no longer a valid run. */
  readonly aborted: boolean;
  /** The launch signal, owned by `collectTree` for the whole collection and reclaim lifecycle. */
  readonly signal?: AbortSignal;
  terminate(signal?: NodeJS.Signals): void;
  /**
   * Bounds the wait for stdio to close after a termination: an escaped descendant can hold the
   * pipes open forever, so the exit settles from the last recorded status after the grace.
   */
  forceClose(graceMs?: number): void;
}

/** The shared bound on bytes retained from one supervised child. */
export const OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024;

/** How long a terminated child may keep its stdio open before the exit is settled anyway. */
const STDIO_DRAIN_MS = 250;
/** A leader that exited on its own can still leave an escaped descendant holding its pipes. */
const STDIO_EXIT_GRACE_MS = 2_000;

function codeOf(error: unknown): unknown {
  return error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
}

/** Reads the live abort state and keeps TypeScript's earlier-check narrowing out of race windows. */
export function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Spawns one child as a process-tree leader. The deadline terminates the whole tree with `SIGKILL`
 * and the returned `exited` promise settles when the child's stdio closes.
 */
export function launchTree(command: string, args: readonly string[], options: TreeOptions): TreeChild {
  // A cancelled caller must not start a process at all: no pid, no group, no cleanup debt.
  if (options.signal?.aborted === true) throw new Error("the launch signal was already aborted");
  const platform = options.platform ?? process.platform;
  const child = spawn(command, [...args], {
    env: options.env,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    stdio: [options.stdin === true ? "pipe" : "ignore", "pipe", "pipe"],
    detached: platform !== "win32",
  });
  const deadline = { expired: false };
  let spawnError: NodeJS.ErrnoException | undefined;
  let leaderExitTree: TreeState = "gone";
  let settled = false;
  let lastExit: TreeExit | null = null;
  let forced = false;
  let reaped = false;
  let settle: (exit: TreeExit) => void = () => undefined;
  const exited = new Promise<TreeExit>((resolve) => {
    settle = (exit: TreeExit): void => {
      if (settled) return;
      settled = true;
      resolve(exit);
    };
  });
  // `close` waits for every inherited write end. If an escaped descendant holds one, the bound
  // releases this process's read side, the owned stdin write and the child handle, then settles
  // with the last status; a retained stdin write must never keep the caller past its bound.
  const boundedSettle = (graceMs: number): void => {
    if (settled) return;
    const timer = setTimeout(() => {
      forced = true;
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.stdin?.destroy();
      child.unref();
      settle(lastExit ?? { code: null, signal: null });
    }, graceMs);
    void exited.then(() => clearTimeout(timer));
  };
  child.on("error", (error) => {
    spawnError = error as NodeJS.ErrnoException;
    settle({ code: null, signal: null });
  });
  child.on("exit", (code, signal) => {
    lastExit = { code, signal };
    // The OS reaped the leader here; this is the only event that proves the leader is gone.
    reaped = true;
    // The leader is reaped here, so the group now proves only its descendants; sample before the
    // stdio close wait can outlive a finite-lived or inherited-pipe descendant.
    leaderExitTree = treeState(child.pid ?? 0, options);
    // The leader was the run's reader; no further stdin write can complete, and an escaped
    // descendant holding the read end must not keep the write (and the caller) open.
    child.stdin?.destroy();
    boundedSettle(STDIO_EXIT_GRACE_MS);
  });
  child.on("close", (code, signal) => settle({ code, signal }));

  const tree: TreeChild = {
    pid: child.pid ?? 0,
    stdout: child.stdout as Readable,
    stderr: child.stderr as Readable,
    stdin: child.stdin,
    exited,
    deadline,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    get spawnError() {
      return spawnError;
    },
    get outputForced() {
      return forced;
    },
    get exitedObserved() {
      return reaped;
    },
    get aborted() {
      return options.signal?.aborted === true;
    },
    get descendantsAtLeaderExit() {
      return leaderExitTree;
    },
    terminate: (signal = "SIGKILL") => terminateTree(tree, signal, options),
    forceClose: (graceMs = STDIO_DRAIN_MS) => boundedSettle(graceMs),
  };

  if (child.pid !== undefined) {
    const timer = setTimeout(() => {
      deadline.expired = true;
      terminateTree(tree, "SIGKILL", options);
    }, options.deadlineMs);
    // The caller awaits `exited`; the timer must not hold the process open past the stage.
    timer.unref();
    void exited.then(() => clearTimeout(timer));
  }
  return tree;
}

export interface CollectLimits {
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  /** `"head"` (default) keeps the first bytes; `"tail"` keeps the last, for failure diagnostics. */
  readonly stderrMode?: "head" | "tail";
  /** `"capture"` (default) keeps stdout; `"count"` meters it and returns an empty string. */
  readonly stdoutMode?: "capture" | "count";
}

export interface Collected {
  readonly exit: TreeExit;
  readonly stdout: string;
  readonly stderr: string;
  /** stdout crossed `stdoutBytes`; the tree was terminated. */
  readonly stdoutOversized: boolean;
  /** stdio released at the bound; the output may be incomplete. */
  readonly forced: boolean;
  /** The leader's own `exit` event was observed: it was reaped, not merely force-closed. */
  readonly exitedObserved: boolean;
  /** The launch signal fired: the tree was terminated by the caller's cancellation. */
  readonly aborted: boolean;
  /** Survived the one reclaim attempt after its leader exited. */
  readonly descendants: TreeState;
  /** Observed before the reclaim; a non-`gone` value stays a failure even when the reclaim succeeded. */
  readonly descendantsBeforeReclaim: TreeState;
}

/**
 * A side channel over the raw streams: every chunk, decoded as UTF-8, before retention or truncation.
 * A listener that receives chunks individually still sees whole characters, never a split sequence.
 */
export interface StreamObservation {
  readonly onStdout?: (text: string) => void;
  readonly onStderr?: (text: string) => void;
}

/** Decodes the collected bytes once, so a character split across two chunks is still one character. */
function decode(chunks: readonly Buffer[]): string {
  const first = chunks[0];
  if (first === undefined) return "";
  return (chunks.length === 1 ? first : Buffer.concat(chunks)).toString("utf8");
}

/**
 * A tail window can start mid-codepoint; at most three continuation bytes are dropped so the retained
 * text decodes without a leading replacement character and stays within the byte bound.
 */
function tailFromCodepoint(tail: Buffer): Buffer {
  let start = 0;
  while (start < 3 && start < tail.length && (tail[start]! & 0xc0) === 0x80) start += 1;
  return start === 0 ? tail : tail.subarray(start);
}

/**
 * Collects one supervised child: the stdout bound terminates the tree when crossed, stderr is
 * truncated and never a failure, and a descendant that outlives its leader is reclaimed once.
 * Captured stdout is decoded once, on first read.
 *
 * `observe` is a pure side channel: it sees each chunk before the bound or the tail window decides
 * what is kept, and never changes `stdout`, `stderr` or any failure classification.
 *
 * `exitedObserved` is the reap fact: a settlement that only released the pipes keeps it false, so a
 * caller that mutates state afterwards can tell "reaped" from "bounded".
 */
export async function collectTree(
  child: TreeChild,
  limits: CollectLimits,
  observe: StreamObservation = {},
): Promise<Collected> {
  // Cancellation is owned for the whole collection/reclaim lifecycle, not just the child's exit:
  // the leader can exit while a descendant still holds the group, and the caller's abort must
  // still terminate it. Released in `finally`, so a collected run never leaves a listener behind.
  const signal = child.signal;
  const onAbort = (): void => {
    // A group already proven gone may have been released and reused; never signal it again.
    if (treeState(child.pid) !== "gone") terminateTree(child, "SIGKILL");
  };
  if (signal !== undefined) {
    signal.addEventListener("abort", onAbort, { once: true });
    // An abort that landed between the launch and this registration still reaches the tree.
    if (signal.aborted) onAbort();
  }
  try {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stderrTail: Buffer = Buffer.alloc(0);
    const stderrMode = limits.stderrMode ?? "head";
    const stdoutMode = limits.stdoutMode ?? "capture";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let oversized = false;
    // Each stream decodes incrementally: the observer sees whole characters even when a sequence
    // spans two chunks, and sees the chunk whether or not the bound or the tail window keeps it.
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    child.stdout.on("data", (chunk: Buffer) => {
      const seen = observe.onStdout === undefined ? "" : stdoutDecoder.write(chunk);
      if (seen.length > 0) observe.onStdout?.(seen);
      if (oversized) return;
      // The bound is on the bytes the child wrote, not on the UTF-16 length of what is kept.
      stdoutBytes += chunk.length;
      if (stdoutBytes > limits.stdoutBytes) {
        oversized = true;
        child.terminate("SIGKILL");
        return;
      }
      if (stdoutMode === "capture") stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const seen = observe.onStderr === undefined ? "" : stderrDecoder.write(chunk);
      if (seen.length > 0) observe.onStderr?.(seen);
      if (stderrMode === "tail") {
        if (limits.stderrBytes <= 0) return;
        if (chunk.length >= limits.stderrBytes) {
          stderrTail = chunk.subarray(chunk.length - limits.stderrBytes);
          return;
        }
        const overflow = stderrTail.length + chunk.length - limits.stderrBytes;
        stderrTail = overflow > 0 ? Buffer.concat([stderrTail.subarray(overflow), chunk]) : Buffer.concat([stderrTail, chunk]);
        return;
      }
      if (stderrBytes >= limits.stderrBytes) return;
      const kept = chunk.subarray(0, limits.stderrBytes - stderrBytes);
      stderrChunks.push(kept);
      stderrBytes += kept.length;
    });
    const exit = await child.exited;
    // EOF hand-off: the observer's incremental decoders can still hold an incomplete UTF-8
    // sequence. Flushing them makes the trailing bytes visible (as the replacement character)
    // instead of silently dropping them before the caller validates the stream.
    const stdoutTail = stdoutDecoder.end();
    if (stdoutTail.length > 0) observe.onStdout?.(stdoutTail);
    const stderrTailNow = stderrDecoder.end();
    if (stderrTailNow.length > 0) observe.onStderr?.(stderrTailNow);
    // Only the exit-event snapshot cannot lose the descendant to the stdio close wait or to the
    // descendant's own later exit.
    const beforeReclaim = child.descendantsAtLeaderExit;
    let group = await awaitTreeGone(child.pid);
    // A historical survivor is evidence for classification, never a reason to signal a group the
    // OS has already released and may have reused.
    if (group !== "gone") {
      // A descendant that outlived its leader is still ours to reap before the report returns.
      child.terminate("SIGKILL");
      group = await awaitTreeGone(child.pid);
    }
    let decodedStdout: string | undefined;
    return {
      exit,
      get stdout(): string {
        if (stdoutMode === "count") return "";
        if (decodedStdout === undefined) decodedStdout = decode(stdoutChunks);
        return decodedStdout;
      },
      stderr: stderrMode === "tail" ? tailFromCodepoint(stderrTail).toString("utf8") : decode(stderrChunks),
      stdoutOversized: oversized,
      forced: child.outputForced,
      exitedObserved: child.exitedObserved,
      aborted: child.aborted,
      descendants: group,
      descendantsBeforeReclaim: beforeReclaim,
    };
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** The headless one-shot's stderr window: its tail is diagnostic, never a failure. */
export const HEADLESS_STDERR_BYTES = 64 * 1024;

/**
 * Collects one headless one-shot: stdout kept in full, stderr kept as a tail, and every chunk of
 * both handed to `observe` as it arrives, so the tail truncation cannot hide text from its scan.
 */
export function collectHeadless(child: TreeChild, observe: StreamObservation): Promise<Collected> {
  return collectTree(
    child,
    { stdoutBytes: OUTPUT_LIMIT_BYTES, stderrBytes: HEADLESS_STDERR_BYTES, stderrMode: "tail" },
    observe,
  );
}

/**
 * Terminates the whole tree: a POSIX group signal (`ESRCH` means already gone), or an awaited,
 * bounded `taskkill /T /F` on Windows where the leader is the only verifiable pid.
 */
export function terminateTree(child: TreeChild, signal: NodeJS.Signals = "SIGKILL", seams: TreeSeams = {}): void {
  // pid 0 means no process started; signalling it would reach this process's own group.
  if (child.pid <= 0) return;
  const platform = seams.platform ?? process.platform;
  if (platform === "win32") {
    const taskkill =
      seams.taskkill ??
      ((args: readonly string[]): void => {
        try {
          execFileSync("taskkill", [...args], { timeout: 10_000, stdio: "ignore" });
        } catch {
          // A taskkill failure means the tree is already gone or no longer ours.
        }
      });
    taskkill(["/PID", String(child.pid), "/T", "/F"]);
    child.forceClose?.();
    return;
  }
  const kill = seams.kill ?? process.kill;
  try {
    kill(-child.pid, signal);
  } catch (error) {
    if (codeOf(error) === "ESRCH") return;
    // A group signal can be refused while the leader is still ours; fall back to the leader.
    try {
      kill(child.pid, signal);
    } catch {
      // Already gone.
    }
  }
  child.forceClose?.();
}

/** `ESRCH` from the group (or the Windows leader) is the only proof of `gone`. */
export function treeState(pgid: number, seams: TreeSeams = {}): TreeState {
  if (pgid <= 0) return "gone";
  const platform = seams.platform ?? process.platform;
  const kill = seams.kill ?? process.kill;
  try {
    kill(platform === "win32" ? pgid : -pgid, 0);
    return "alive";
  } catch (error) {
    return codeOf(error) === "ESRCH" ? "gone" : "unverified";
  }
}

export interface TreeGoneOptions extends TreeSeams {
  readonly timeoutMs?: number;
  readonly pollMs?: number;
}

/**
 * Polls for at most `timeoutMs`. A group that stays `alive` and a sample that stays `unverified`
 * (a transient `EPERM` during teardown) are both reported, never assumed gone.
 */
export async function awaitTreeGone(pgid: number, options: TreeGoneOptions = {}): Promise<TreeState> {
  const deadline = Date.now() + (options.timeoutMs ?? 2_000);
  const pollMs = options.pollMs ?? 50;
  for (;;) {
    const state = treeState(pgid, options);
    // `unverified` is missing evidence, not death: keep sampling until the bound, then report it.
    if (state === "gone" || Date.now() >= deadline) return state;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/**
 * Stops a tree whose run ended outside the collector and proves its group gone: the same bounded
 * terminate and reclaim the collector performs, for a failure path that still owns a live child.
 * The group is observed before the first signal, because a released group may be reused; only
 * `gone` is proof, and a survivor is reported, never assumed dead.
 */
export async function terminateAndReclaim(
  child: TreeChild,
  options: TreeGoneOptions = {},
): Promise<TreeState> {
  // Mirrors the collector's abort guard: the initial observation is final, so a group
  // already released before the wait is awaited only — never re-probed or signalled,
  // because the pid may belong to an unrelated reused group by then.
  if (treeState(child.pid, options) === "gone") {
    await child.exited;
    return "gone";
  }
  child.terminate("SIGKILL");
  // An escaped descendant can hold the stdio pipes open forever: bound the wait.
  child.forceClose?.();
  await child.exited;
  let group = await awaitTreeGone(child.pid, options);
  if (group !== "gone") {
    child.terminate("SIGKILL");
    group = await awaitTreeGone(child.pid, options);
  }
  return group;
}

export interface ExitWait {
  readonly exitMs: number;
  readonly killMs: number;
}

export interface ExitResult extends TreeExit {
  readonly escalated: boolean;
  /** The stdio pipes were released at the bound instead of closing naturally; output may be incomplete. */
  readonly forced: boolean;
}

/** Within `ms`: the exit, or `undefined` when it did not settle in time. Never rejects. */
function withinExit(exited: Promise<TreeExit>, ms: number): Promise<TreeExit | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    timer.unref();
    void exited.then((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

/**
 * The bounded wait-then-escalate: wait `exitMs` for an exit, then `SIGKILL` the tree and wait at most
 * `killMs` more. A child that outlives both is reported with a null exit and `escalated: true`.
 */
export async function awaitExit(child: TreeChild, wait: ExitWait, seams: TreeSeams = {}): Promise<ExitResult> {
  const first = await withinExit(child.exited, wait.exitMs);
  if (first !== undefined) return { ...first, escalated: false, forced: child.outputForced };
  terminateTree(child, "SIGKILL", seams);
  const second = await withinExit(child.exited, wait.killMs);
  if (second !== undefined) return { ...second, escalated: true, forced: child.outputForced };
  return { code: null, signal: null, escalated: true, forced: child.outputForced };
}

/**
 * The SDK smoke's shutdown verdict: an acknowledged shutdown must end in a clean exit. A child the
 * supervisor had to SIGKILL, a child that survived the kill bound, and a signal death are failures.
 */
export function shutdownFailure(exit: ExitResult): string | null {
  if (exit.escalated) return "sdk child did not exit after shutdown; SIGKILL was required";
  if (exit.forced) return "sdk child output closed before EOF";
  if (exit.code === null && exit.signal === null) return "sdk child did not exit after SIGKILL";
  if (exit.signal !== null) return `sdk child exited on signal ${exit.signal}`;
  if (exit.code !== 0) return `sdk child exited ${String(exit.code)}`;
  return null;
}
