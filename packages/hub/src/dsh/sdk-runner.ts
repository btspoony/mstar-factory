/**
 * The resident SDK driver: one supervised `dsh --profile sdk` tree, the JSON-RPC frame client over
 * its stdio, and the per-turn fold. Frames follow the recorded shapes in
 * `wire-evidence/sdk-<pin>.json`; the environment is the guard's allowlist and nothing else.
 */
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { guardedEnv } from "./guard.ts";
import type { ManagedHome } from "./managed-home.ts";
import {
  awaitTreeGone,
  launchTree,
  OUTPUT_LIMIT_BYTES,
  terminateAndReclaim,
  terminateTree,
  type TreeChild,
  type TreeState,
} from "./process.ts";
import { containedDestinations } from "./snapshot.ts";

export type SdkRunnerCode =
  | "LAUNCH_FAILED"
  | "HOME_CHANGED"
  | "INIT_TIMEOUT"
  | "PROMPT_TIMEOUT"
  | "BAD_FRAME"
  | "CHILD_EXITED"
  | "OUTPUT_BOUND"
  | "CANCELLED";

export interface SdkUsage {
  readonly inputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly outputTokens: number | null;
}

/** One `session/prompt` turn as the wire reported it; built per turn, so no latch crosses turns. */
export interface PromptResult {
  /** `data.reason.kind` of the `turn/end` event; `completed` is the only success. `null` when none arrived. */
  readonly endKind: string | null;
  /** Whether an `assistant/message` event of this turn carried a `stopReason`. */
  readonly finalSeen: boolean;
  /** The assistant text of this turn, in event order. */
  readonly text: string;
  /** One entry per usage report this turn carried; a count the wire did not carry stays `null`. */
  readonly usage: readonly SdkUsage[];
}

export type PromptOutcome =
  | { readonly ok: true; readonly result: PromptResult }
  | { readonly ok: false; readonly code: SdkRunnerCode };

export interface SdkSession {
  /** The process-group id of the launched tree: the key of every proof and record. */
  readonly pgid: number;
  /** One prompt turn; a second prompt is never sent while one is in flight (the caller serializes). */
  prompt(text: string, cancel?: AbortSignal): Promise<PromptOutcome>;
  /** Protocol `shutdown`, then stdin EOF, SIGTERM, SIGKILL; resolves once the tree is proven gone. */
  close(): Promise<TreeState>;
  /** Kills the tree without the protocol step: the deadline and stop paths. */
  kill(): Promise<TreeState>;
}

export type SdkOpenOutcome =
  | { readonly ok: true; readonly session: SdkSession }
  | { readonly ok: false; readonly code: SdkRunnerCode };

export interface SdkRunnerTarget {
  readonly home: ManagedHome;
  readonly executable: string;
  /** The foreman `sdk` overlay path; never `null`. */
  readonly patch: string;
  /** Defaults to `process.execPath`. */
  readonly node?: string;
}

/** One session id per episode; the sdk wire has no create call (the Phase 0 smoke used a fixed id). */
const SESSION_ID = "resident";

/**
 * The tree's outer bound. A resident episode is sealed far inside it, so the launch deadline is only
 * a backstop; initialize and each turn are bounded by this driver's own timers.
 */
const SESSION_DEADLINE_MS = 24 * 60 * 60 * 1000;
/** After stdin EOF: how long the runtime may take to exit before SIGTERM. */
const CLOSE_EXIT_MS = 3_000;
/** After SIGTERM: how long before SIGKILL. */
const SIGTERM_GRACE_MS = 2_000;

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function defer<T>(): Deferred<T> {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, resolve: (value) => settle(value) };
}

function objectAt(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function countAt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** A line is a JSON-RPC frame exactly when it carries the version and either a method or an id. */
function parseFrame(line: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const frame = parsed as Record<string, unknown>;
  if (frame["jsonrpc"] !== "2.0") return null;
  if (typeof frame["method"] === "string") return frame;
  return typeof frame["id"] === "number" ? frame : null;
}

type Answer = { readonly ok: true; readonly frame: Record<string, unknown> } | { readonly ok: false; readonly code: SdkRunnerCode };

interface TurnFold {
  readonly text: string[];
  readonly usage: SdkUsage[];
  finalSeen: boolean;
  endKind: string | null;
  readonly settled: Promise<SdkRunnerCode | null>;
  settle(code: SdkRunnerCode | null): void;
}

function openTurn(): TurnFold {
  const settled = defer<SdkRunnerCode | null>();
  return {
    text: [],
    usage: [],
    finalSeen: false,
    endKind: null,
    settled: settled.promise,
    settle: (code) => settled.resolve(code),
  };
}

/** Reads one `usage` report verbatim; a count the wire did not carry stays `null`. */
function readUsage(value: Record<string, unknown>): SdkUsage {
  return {
    inputTokens: countAt(value["inputTokens"]),
    cacheReadTokens: countAt(value["cacheReadTokens"]),
    cacheWriteTokens: countAt(value["cacheWriteTokens"]),
    outputTokens: countAt(value["outputTokens"]),
  };
}

/** The frame layer over one supervised tree: requests, notification fan-out, the byte bound, reclaim. */
class ResidentWire {
  readonly pgid: number;
  private readonly child: TreeChild;
  private readonly signal: AbortSignal | undefined;
  private readonly pending = new Map<number, (answer: Answer) => void>();
  private nextId = 1;
  private bytes = 0;
  private code: SdkRunnerCode | null = null;
  private turn: TurnFold | null = null;
  private ended: Promise<TreeState> | null = null;
  private closing: Promise<TreeState> | null = null;

  constructor(child: TreeChild, signal: AbortSignal | undefined) {
    this.child = child;
    this.pgid = child.pid;
    this.signal = signal;
    const framer = new PassThrough();
    createInterface({ input: framer }).on("line", (line) => this.onLine(line));
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.admit(chunk)) framer.write(chunk);
    });
    child.stdout.on("end", () => {
      framer.end();
      this.fail(child.aborted ? "CANCELLED" : child.spawnError !== undefined ? "LAUNCH_FAILED" : "CHILD_EXITED");
    });
    child.stdout.on("error", () => undefined);
    child.stderr.on("data", (chunk: Buffer) => {
      this.admit(chunk);
    });
    child.stderr.on("error", () => undefined);
    child.stdin?.on("error", () => this.fail("CHILD_EXITED"));
    if (signal !== undefined) {
      signal.addEventListener("abort", this.onSessionAbort, { once: true });
      // An abort that landed between the launch and this registration still reaches the session.
      if (signal.aborted) this.onSessionAbort();
    }
  }

  private readonly onSessionAbort = (): void => this.fail("CANCELLED");

  get failure(): SdkRunnerCode | null {
    return this.code;
  }

  /** The reclaim already running, if any: a caller may await it, never start a second one. */
  get reclaiming(): Promise<TreeState> | null {
    return this.ended;
  }

  beginTurn(): TurnFold | null {
    if (this.turn !== null) return null;
    this.turn = openTurn();
    return this.turn;
  }

  /** Sends a frame whose answer this driver does not await; an unmatched response is ignored. */
  notify(method: string, params: unknown): void {
    if (this.code !== null) return;
    this.writeFrame(this.nextId++, method, params);
  }

  send(method: string, params: unknown): { readonly id: number; readonly answer: Promise<Answer> } {
    const id = this.nextId++;
    if (this.code !== null) return { id, answer: Promise.resolve({ ok: false, code: this.code }) };
    if (this.child.stdin === null) {
      this.fail("CHILD_EXITED");
      return { id, answer: Promise.resolve({ ok: false, code: "CHILD_EXITED" }) };
    }
    const deferred = defer<Answer>();
    this.pending.set(id, deferred.resolve);
    this.writeFrame(id, method, params);
    return { id, answer: deferred.promise };
  }

  /** The session is no longer usable: settle every in-flight call, then reclaim the tree. */
  fail(code: SdkRunnerCode): void {
    if (this.code !== null) return;
    this.latch(code);
    void this.reclaim();
  }

  kill(): Promise<TreeState> {
    this.latch("CHILD_EXITED");
    return this.reclaim();
  }

  close(): Promise<TreeState> {
    this.closing ??= this.runClose();
    return this.closing;
  }

  reclaim(): Promise<TreeState> {
    this.ended ??= terminateAndReclaim(this.child).finally(() => {
      this.signal?.removeEventListener("abort", this.onSessionAbort);
    });
    return this.ended;
  }

  private latch(code: SdkRunnerCode): void {
    if (this.code !== null) return;
    this.code = code;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const answer of pending) answer({ ok: false, code });
    const turn = this.turn;
    this.turn = null;
    turn?.settle(code);
  }

  private async runClose(): Promise<TreeState> {
    // A tree already failing has no protocol left: its reclaim owns the cleanup.
    if (this.code !== null) return this.reclaim();
    this.notify("shutdown", undefined);
    this.child.stdin?.end();
    // A turn in flight ends with the tree; the ladder below owns the shutdown, so no SIGKILL yet.
    this.latch("CHILD_EXITED");
    // `exited` settles through the stdio bound after a signal, so only the group proves the tree gone.
    if ((await awaitTreeGone(this.child.pid, { timeoutMs: CLOSE_EXIT_MS })) !== "gone") {
      terminateTree(this.child, "SIGTERM");
      if ((await awaitTreeGone(this.child.pid, { timeoutMs: SIGTERM_GRACE_MS })) !== "gone") return this.reclaim();
    }
    this.ended ??= Promise.resolve("gone");
    return "gone";
  }

  private writeFrame(id: number, method: string, params: unknown): void {
    const stdin = this.child.stdin;
    if (stdin === null) return;
    try {
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    } catch {
      // The child may already be gone; the caller's ladder proves the tree state either way.
    }
  }

  private admit(chunk: Buffer): boolean {
    if (this.code !== null) return false;
    this.bytes += chunk.length;
    if (this.bytes > OUTPUT_LIMIT_BYTES) {
      this.fail("OUTPUT_BOUND");
      return false;
    }
    return true;
  }

  private onLine(line: string): void {
    if (this.code !== null) return;
    const frame = parseFrame(line);
    if (frame === null) {
      this.fail("BAD_FRAME");
      return;
    }
    if (typeof frame["method"] === "string") {
      // Only `session.event` carries turn data; `session.status` and future methods are not turn input.
      if (frame["method"] === "session.event") this.onEvent(objectAt(frame["params"])["event"]);
      return;
    }
    const id = frame["id"] as number;
    const answer = this.pending.get(id);
    if (answer === undefined) return;
    this.pending.delete(id);
    if ("error" in frame) {
      // The recorded wire has no error shape; a refusal means the frames no longer match it.
      this.fail("BAD_FRAME");
      return;
    }
    answer({ ok: true, frame });
  }

  private onEvent(value: unknown): void {
    const turn = this.turn;
    if (turn === null) return;
    const event = objectAt(value);
    const type = event["type"];
    if (type === "assistant/message") {
      this.foldAssistant(turn, objectAt(event["data"]));
      return;
    }
    if (type !== "turn/end") return;
    const kind = objectAt(objectAt(event["data"])["reason"])["kind"];
    this.turn = null;
    turn.endKind = typeof kind === "string" ? kind : null;
    turn.settle(null);
  }

  private foldAssistant(turn: TurnFold, data: Record<string, unknown>): void {
    const message = objectAt(data["message"]);
    const content = Array.isArray(message["content"]) ? message["content"] : [];
    for (const block of content) {
      const entry = objectAt(block);
      if (entry["type"] === "text" && typeof entry["text"] === "string") turn.text.push(entry["text"]);
    }
    const response = objectAt(objectAt(objectAt(message["source"])["replayState"])["response"]);
    const stopReason = response["stopReason"];
    if (typeof stopReason === "string" && stopReason.length > 0) turn.finalSeen = true;
    const usage = data["usage"];
    // The wire repeats the same counts under `data.stream[]`; `data.usage` is the one report.
    if (usage !== null && typeof usage === "object") turn.usage.push(readUsage(objectAt(usage)));
  }
}

/** Launches one tree, then `initialize`. A launch or `initialize` failure leaves no child. */
export async function openSdkSession(
  target: SdkRunnerTarget,
  options: { readonly initializeTimeoutMs: number; readonly promptTimeoutMs: number; readonly signal?: AbortSignal },
): Promise<SdkOpenOutcome> {
  const { home } = target;
  try {
    home.verify();
  } catch {
    return { ok: false, code: "HOME_CHANGED" };
  }
  const contained = containedDestinations(home.identity.path, target.executable);
  if (!contained.ok) return { ok: false, code: "HOME_CHANGED" };

  let child: TreeChild;
  try {
    child = launchTree(target.node ?? process.execPath, [target.executable, "--profile", "sdk", "--patch", target.patch], {
      env: guardedEnv(home.identity.path),
      deadlineMs: SESSION_DEADLINE_MS,
      stdin: true,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch {
    // A cancel that lands before spawn is a cancellation, not a launch refusal.
    return { ok: false, code: options.signal?.aborted === true ? "CANCELLED" : "LAUNCH_FAILED" };
  }

  const wire = new ResidentWire(child, options.signal);
  const initialize = wire.send("initialize", { cwd: process.cwd() });
  const timer = setTimeout(() => wire.fail("INIT_TIMEOUT"), options.initializeTimeoutMs);
  timer.unref();
  const answer = await initialize.answer;
  clearTimeout(timer);
  if (!answer.ok) {
    // A settle-time option/abort failure has no answered child; reclaim before reporting it.
    await wire.reclaim();
    const code = answer.code === "CHILD_EXITED" && child.spawnError !== undefined ? "LAUNCH_FAILED" : answer.code;
    return { ok: false, code };
  }

  const prompt = async (text: string, cancel?: AbortSignal): Promise<PromptOutcome> => {
    const failure = wire.failure;
    if (failure !== null) return { ok: false, code: failure };
    const turn = wire.beginTurn();
    // The caller serializes; a second in-flight prompt is refused, never queued.
    if (turn === null) return { ok: false, code: "CANCELLED" };
    const promptTimer = setTimeout(() => wire.fail("PROMPT_TIMEOUT"), options.promptTimeoutMs);
    promptTimer.unref();
    const onCancel = (): void => wire.fail("CANCELLED");
    cancel?.addEventListener("abort", onCancel, { once: true });
    wire.notify("session/prompt", { sessionId: SESSION_ID, contentBlocks: [{ type: "text", text }] });
    try {
      const code = await turn.settled;
      if (code !== null) {
        // A failure killed the tree; await that reclaim so the caller never sees a live child.
        await wire.reclaiming;
        return { ok: false, code };
      }
      return {
        ok: true,
        result: { endKind: turn.endKind, finalSeen: turn.finalSeen, text: turn.text.join(""), usage: turn.usage },
      };
    } finally {
      clearTimeout(promptTimer);
      cancel?.removeEventListener("abort", onCancel);
    }
  };

  const session: SdkSession = {
    pgid: wire.pgid,
    prompt,
    close: () => wire.close(),
    kill: () => wire.kill(),
  };
  return { ok: true, session };
}
