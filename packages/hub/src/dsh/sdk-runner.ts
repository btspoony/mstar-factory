/**
 * The resident SDK driver: one supervised `dsh --profile sdk` tree, the JSON-RPC frame client over
 * its stdio, and the per-turn fold. Frames follow the recorded shapes in
 * `wire-evidence/sdk-<pin>.json`; the environment is the guard's allowlist and nothing else.
 */
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import type { FactoryRuntimeContext } from "@mstar-factory/node";
import { awaitCarrierReceipt, type CarrierLaunch, type CarrierHealth } from "../factory-carrier.ts";
import {
  acceptCarrierReady,
  admissionExpired,
  monotonicNs,
  readAttemptAnchorNs,
  readClosedReceiptFile,
  READINESS_WAIT_MS,
} from "../factory-mcp/readiness.ts";
import { acceptClosedReceipt } from "../factory-mcp/receipt-codec.ts";
import { guardedEnv } from "./guard.ts";
import type { ManagedHome } from "./managed-home.ts";
import {
  awaitTreeGone,
  isAborted,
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
  | "PROMPT_REFUSED"
  | "BAD_FRAME"
  | "CHILD_EXITED"
  | "OUTPUT_BOUND"
  | "CARRIER_UNAVAILABLE"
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
  /** How the prompt's own RPC ended: with a result, with an error response (dsh's numeric code, or `null` when it sent none), or not at all yet. */
  readonly rpc: "result" | { readonly refused: number | null } | "unanswered";
}

export type PromptOutcome =
  | { readonly ok: true; readonly result: PromptResult }
  | {
      readonly ok: false;
      readonly code: SdkRunnerCode;
      readonly partial: PromptResult | null;
      /** No `session/prompt` frame was written: the carrier readiness check refused before the write. */
      readonly preWriteCarrierRefusal?: true;
    };

/** What a failed open or a closed session proved about the tree it launched. */
export interface ReclaimProof {
  /** `null` when no process was started: the home check or the launch refused, or the spawn reported no pid. */
  readonly pgid: number | null;
  /** `null` when no process was started; otherwise exactly what the reclaim proved. `gone` is proof, never an assumption. */
  readonly treeState: TreeState | null;
}

export interface SdkSession {
  /** The process-group id of the launched tree: the key of every proof and record. */
  readonly pgid: number;
  /**
   * The factory path's carrier health; absent on a non-factory launch. A cached resident re-checks
   * it before every prompt, because the pinned client keeps its tools registered after a disconnect.
   */
  readonly carrier?: CarrierHealth;
  /** One prompt turn; a second prompt is never sent while one is in flight (the caller serializes). */
  prompt(text: string, cancel?: AbortSignal): Promise<PromptOutcome>;
  /** Protocol `shutdown`, then stdin EOF, SIGTERM, SIGKILL; resolves once the tree is proven gone. */
  close(): Promise<TreeState>;
  /** Kills the tree without the protocol step: the deadline and stop paths. */
  kill(): Promise<TreeState>;
}

export type SdkOpenOutcome =
  | { readonly ok: true; readonly session: SdkSession }
  | { readonly ok: false; readonly code: SdkRunnerCode; readonly reclaim: ReclaimProof };

export interface SdkRunnerTarget {
  readonly home: ManagedHome;
  readonly executable: string;
  /** The foreman `sdk` overlay path; never `null`. */
  readonly patch: string;
  /** The owned Node interpreter the dsh entrypoint runs under. */
  readonly node: string;
  /** The trusted factory tenancy the child receives; absent only for a non-factory launch. */
  readonly context?: FactoryRuntimeContext;
  /** The attempt whose exact receipt must be accepted before the session is promptable. */
  readonly carrier?: CarrierLaunch;
  /**
   * An explicit provider/model for `initialize`; production resolves it from the profile's default
   * model row, and a local fixture names its mock route here.
   */
  readonly model?: { readonly provider: string; readonly model: string };
}

export interface SdkOpenOptions {
  readonly initializeTimeoutMs: number;
  readonly promptTimeoutMs: number;
  /** The `launchTree` lifetime guard; at most `2_147_483_647`, the largest delay a timer accepts. */
  readonly processLifetimeMs: number;
  readonly signal?: AbortSignal;
  /** Called synchronously once the tree exists, before `initialize` is written: the holder records the pgid here. */
  readonly onLaunched?: (pgid: number) => void;
  /**
   * The one launch-relative factory admission budget: `initialize`, the readiness receipt, and the
   * first `session/prompt` share it, so a miss cannot stack two separate timers. Defaults to the
   * 15 s factory budget.
   */
  readonly admissionTimeoutMs?: number;
  /**
   * Runs after the accepted dual-proof read and before the closed-marker read: the interleaving seam
   * for a proof that lands inside the final first-prompt handoff read.
   */
  readonly admissionProbe?: () => void;
  /** Runs between the closed-marker read and its evaluation: a slow read must not outrun the bound. */
  readonly closedReadProbe?: () => void;
}

/** One session id per episode; the sdk wire has no create call (the Phase 0 smoke used a fixed id). */
const SESSION_ID = "resident";

/**
 * The one launch-relative factory admission window, anchored at the attempt's launch instant so the
 * stop and the landing proof are measured from the same point. `initialize` and the readiness receipt
 * share it, so a miss cannot stack two separate timers; a non-carrier launch keeps the general
 * timeouts.
 */
export function admissionWindow(
  now: number,
  anchorNs: bigint | null,
  carrier: boolean,
  options: { readonly admissionTimeoutMs?: number },
): { readonly deadline: number } | null {
  if (!carrier) return null;
  const budgetMs = options.admissionTimeoutMs ?? READINESS_WAIT_MS;
  // `now` is a `performance.now()` instant and `anchorNs` a `process.hrtime.bigint()` one; both are
  // monotonic readings of the same host clock, so one subtraction converts the anchor into `now`'s
  // units. A missing anchor cannot prove either side of the budget, so setup is spent from zero and
  // the deadline is the latest admissible one; the landing proof then has no anchor and fails closed.
  const elapsedMs = anchorNs === null ? 0 : Number(monotonicNs() - anchorNs) / 1_000_000;
  return { deadline: now - elapsedMs + budgetMs };
}

/**
 * The receipt wait's two clocks. The stop is the shared window's absolute deadline, so `initialize`
 * cannot buy a second budget; the landing proof is measured against the whole factory budget from
 * the attempt's launch anchor, so a receipt written inside that budget is not refused because the
 * wait started late.
 */
export function readinessWait(
  admission: { readonly deadline: number },
  options: { readonly admissionTimeoutMs?: number },
): { readonly deadline: number; readonly budgetMs: number } {
  return {
    deadline: admission.deadline,
    budgetMs: options.admissionTimeoutMs ?? READINESS_WAIT_MS,
  };
}

/** After stdin EOF: how long the runtime may take to exit before SIGTERM. */
const CLOSE_EXIT_MS = 3_000;
/** After SIGTERM: how long before SIGKILL. */
const SIGTERM_GRACE_MS = 2_000;

const NO_PROCESS: ReclaimProof = { pgid: null, treeState: null };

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

type Frame =
  | { readonly kind: "notification"; readonly method: string; readonly params: unknown }
  | { readonly kind: "response"; readonly id: number; readonly result: unknown }
  | { readonly kind: "error"; readonly id: number; readonly refused: number | null };

/**
 * A line is a JSON-RPC frame exactly when it carries the version and either a notification's method
 * or a numeric response id with a result or an error. Any method key with an id — whatever the
 * method value or type — is a client-bound request, which the recorded wire never sends.
 */
function parseFrame(line: string): Frame | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const frame = parsed as Record<string, unknown>;
  if (frame["jsonrpc"] !== "2.0") return null;
  if ("method" in frame) {
    if ("id" in frame) return null;
    const method = frame["method"];
    return typeof method === "string" ? { kind: "notification", method, params: frame["params"] } : null;
  }
  if (typeof frame["id"] !== "number") return null;
  const hasResult = "result" in frame;
  const hasError = "error" in frame;
  // A response carries exactly one of result or error; either both or neither is not the recorded shape.
  if (hasResult === hasError) return null;
  if (hasResult) return { kind: "response", id: frame["id"], result: frame["result"] };
  const error = frame["error"];
  if (error === null || typeof error !== "object" || Array.isArray(error)) return null;
  const refused = (error as Record<string, unknown>)["code"];
  return { kind: "error", id: frame["id"], refused: typeof refused === "number" ? refused : null };
}

type Answer =
  | { readonly kind: "result"; readonly result: unknown }
  | { readonly kind: "error"; readonly refused: number | null }
  | { readonly kind: "failed"; readonly code: SdkRunnerCode };

/** One awaited request: the promise its caller awaits and the observer that runs in frame order. */
interface PendingAnswer {
  readonly resolve: (answer: Answer) => void;
  readonly observe: ((answer: Answer) => void) | undefined;
}

interface TurnFold {
  readonly text: string[];
  readonly usage: SdkUsage[];
  finalSeen: boolean;
  endKind: string | null;
  rpc: PromptResult["rpc"];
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
    rpc: "unanswered",
    settled: settled.promise,
    settle: (code) => settled.resolve(code),
  };
}

/** The fold as the contract reports it, whatever ended the turn. */
function promptResult(turn: TurnFold): PromptResult {
  return {
    endKind: turn.endKind,
    finalSeen: turn.finalSeen,
    text: turn.text.join(""),
    usage: turn.usage,
    rpc: turn.rpc,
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
  private readonly pending = new Map<number, PendingAnswer>();
  private readonly timers = new Set<NodeJS.Timeout>();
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

  /** Arms one bounded driver timer; a firing timer leaves the registry before it runs. */
  arm(ms: number, fire: () => void): NodeJS.Timeout {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fire();
    }, ms);
    timer.unref();
    this.timers.add(timer);
    return timer;
  }

  disarm(timer: NodeJS.Timeout): void {
    clearTimeout(timer);
    this.timers.delete(timer);
  }

  /** Sends a frame whose answer this driver does not await; an unmatched response is ignored. */
  notify(method: string, params: unknown): void {
    this.writeFrame(this.nextId++, method, params);
  }

  send(
    method: string,
    params: unknown,
    observe?: (answer: Answer) => void,
  ): { readonly id: number; readonly answered: Promise<Answer> } {
    const id = this.nextId++;
    if (this.code !== null) return { id, answered: Promise.resolve({ kind: "failed", code: this.code }) };
    if (this.child.stdin === null) {
      this.fail("CHILD_EXITED");
      return { id, answered: Promise.resolve({ kind: "failed", code: "CHILD_EXITED" }) };
    }
    const deferred = defer<Answer>();
    this.pending.set(id, { resolve: deferred.resolve, observe });
    this.writeFrame(id, method, params);
    return { id, answered: deferred.promise };
  }

  /** Applies a prompt's own RPC answer: a result marks it, an error refuses the turn on the spot. */
  applyPromptAnswer(turn: TurnFold, answer: Answer): void {
    if (this.turn !== turn) return;
    if (answer.kind === "result") {
      turn.rpc = "result";
      return;
    }
    if (answer.kind === "error") this.refuse(turn, answer.refused);
  }

  /** The session is no longer usable: settle every in-flight call, then reclaim the tree. */
  fail(code: SdkRunnerCode): void {
    this.latch(code);
    // A latched code never excuses a live tree: an abort after a refusal still reaches the reclaim.
    // During close the ladder owns the shutdown, so only the ladder starts a reclaim then.
    if (this.closing === null) void this.reclaim();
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
      this.clearTimers();
      this.signal?.removeEventListener("abort", this.onSessionAbort);
    });
    return this.ended;
  }

  /** A refused prompt: the turn ends at once and the unusable session reclaims its tree, proof included. */
  private refuse(turn: TurnFold, refused: number | null): void {
    if (this.turn !== turn) return;
    this.turn = null;
    this.code ??= "PROMPT_REFUSED";
    turn.rpc = { refused };
    turn.settle("PROMPT_REFUSED");
    void this.reclaim();
  }

  private latch(code: SdkRunnerCode): void {
    this.clearTimers();
    if (this.code !== null) return;
    this.code = code;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const entry of pending) {
      const answer: Answer = { kind: "failed", code };
      entry.observe?.(answer);
      entry.resolve(answer);
    }
    const turn = this.turn;
    this.turn = null;
    turn?.settle(code);
  }

  private clearTimers(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  private async runClose(): Promise<TreeState> {
    // A tree already being reclaimed has no protocol left; the proof is the reclaim's own.
    if (this.ended !== null) return this.ended;
    // A turn in flight ends with the tree and its armed timer is cleared here; the ladder below owns
    // the shutdown, so no SIGKILL yet.
    this.latch("CHILD_EXITED");
    this.notify("shutdown", undefined);
    this.child.stdin?.end();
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
    if (frame.kind === "notification") {
      // Only `session.event` carries turn data; `session.status` and future notifications are not turn input.
      if (frame.method === "session.event") this.onEvent(objectAt(frame.params)["event"]);
      return;
    }
    const entry = this.pending.get(frame.id);
    if (entry === undefined) return;
    this.pending.delete(frame.id);
    const answer: Answer =
      frame.kind === "error" ? { kind: "error", refused: frame.refused } : { kind: "result", result: frame.result };
    // The observer runs before the next line of this chunk, so a refusal or a result is in frame order.
    entry.observe?.(answer);
    entry.resolve(answer);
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

/** Launches one tree, then `initialize`. A failure reports what its reclaim proved; it never leaves an unproven tree unreported. */
export async function openSdkSession(target: SdkRunnerTarget, options: SdkOpenOptions): Promise<SdkOpenOutcome> {
  const { home } = target;
  // The operator's cancel outranks every launch refusal, including a changed home.
  if (isAborted(options.signal)) return { ok: false, code: "CANCELLED", reclaim: NO_PROCESS };
  // The one factory admission window starts here, before the home checks, spawn, and process
  // record, so all setup time is spent from the same budget.
  const admission = admissionWindow(
    performance.now(),
    target.carrier === undefined ? null : readAttemptAnchorNs(target.carrier.readyDir),
    target.carrier !== undefined,
    options,
  );
  try {
    home.verify();
  } catch {
    return { ok: false, code: "HOME_CHANGED", reclaim: NO_PROCESS };
  }
  if (!containedDestinations(home.identity.path, target.executable).ok) {
    return { ok: false, code: "HOME_CHANGED", reclaim: NO_PROCESS };
  }

  let child: TreeChild;
  try {
    child = launchTree(target.node, [target.executable, "--profile", "sdk", "--patch", target.patch], {
      env: guardedEnv(home.identity.path, target.context, target.carrier),
      deadlineMs: options.processLifetimeMs,
      stdin: true,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch {
    // A cancel that lands before spawn is a cancellation, not a launch refusal.
    return { ok: false, code: options.signal?.aborted === true ? "CANCELLED" : "LAUNCH_FAILED", reclaim: NO_PROCESS };
  }
  // A spawn refusal has no tree and no proof to report; `launchTree` already recorded the error.
  if (child.pid <= 0) return { ok: false, code: "LAUNCH_FAILED", reclaim: NO_PROCESS };

  // A recorder failure after spawn must not leave a launched tree unreported: reclaim it and
  // return the same measured proof every other launch failure carries, before initialize is sent.
  try {
    options.onLaunched?.(child.pid);
  } catch {
    const treeState = await terminateAndReclaim(child);
    return { ok: false, code: "LAUNCH_FAILED", reclaim: { pgid: child.pid, treeState } };
  }
  const wire = new ResidentWire(child, options.signal);
  const initialize = wire.send("initialize", {
    cwd: process.cwd(),
    ...(target.model === undefined ? {} : { provider: target.model.provider, model: target.model.model }),
  });
  const initTimer = wire.arm(
    admission === null
      ? options.initializeTimeoutMs
      : Math.max(0, Math.min(options.initializeTimeoutMs, admission.deadline - performance.now())),
    () => wire.fail("INIT_TIMEOUT"),
  );
  const answer = await initialize.answered;
  wire.disarm(initTimer);
  if (answer.kind !== "result") {
    // The initialize outcome keeps its own code: `INIT_TIMEOUT` and `BAD_FRAME` name a session that
    // failed to start, which is not the carrier-readiness failure the receipt gate reports.
    // An error response is not a recorded frame shape: the session fails and its tree is reclaimed.
    if (answer.kind === "error") wire.fail("BAD_FRAME");
    const code = answer.kind === "error" ? "BAD_FRAME" : answer.code;
    const treeState = await wire.reclaim();
    return { ok: false, code, reclaim: { pgid: child.pid, treeState } };
  }

  // `initialize` succeeding names the server, not its tool roster: the plugin's acknowledgement
  // that the client registered the exact generation is the second half of the proof, and no
  // promptable session exists before both. The wait keeps the one absolute launch-relative factory
  // admission bound: a relative remainder handed to the waiter would be re-anchored from a later
  // clock sample, letting a late proof be accepted after the original cutoff.
  let proofAdmitted = false;
  if (target.carrier !== undefined && admission !== null) {
    // The wait's stop is the shared absolute deadline, so `initialize` cannot buy a second budget;
    // the landing proof is measured against the whole factory budget from the attempt's launch
    // anchor, so a receipt in time for the anchor is still in time when `initialize` spent part of it.
    const verdict = await awaitCarrierReceipt({
      readyDir: target.carrier.readyDir,
      expected: target.carrier.expected,
      ...readinessWait(admission, options),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      stop: () => wire.failure !== null,
    });
    // A verdict the landing proof admitted past the bound is the one case the handoff honors: its
    // admission already spent the shared deadline, so the first prompt may only recheck the proofs.
    proofAdmitted = verdict.ok && verdict.admittedAfterDeadline === true;
    if (!verdict.ok || (!proofAdmitted && admissionExpired(admission.deadline))) {
      // Every other session opened past the bound could only refuse its first turn, so the tree is
      // reclaimed instead of handing back an unusable session.
      const treeState = await wire.reclaim();
      const code =
        options.signal?.aborted === true || wire.failure === "CANCELLED" ? "CANCELLED" : "CARRIER_UNAVAILABLE";
      return { ok: false, code, reclaim: { pgid: child.pid, treeState } };
    }
  }

  // The health of the generation this session was admitted on: both ready proofs, no closed receipt.
  const launched = target.carrier;
  const carrier: CarrierHealth | undefined =
    launched === undefined
      ? undefined
      : {
          attemptId: launched.attemptId,
          ready: () => acceptCarrierReady(launched.readyDir, launched.expected).ok,
        };
  // The first prompt is the launch handoff: it keeps the admission budget and the exact receipt
  // pair. Every later turn is bounded by its own prompt timeout instead.
  let handoff = admission !== null;

  const prompt = async (text: string, cancel?: AbortSignal): Promise<PromptOutcome> => {
    // An operator cancel outranks the carrier readiness refusal, as it outranks every launch
    // refusal: an already-aborted signal writes no frame and stays a cancellation, never a
    // pre-provider carrier outcome. Cancellation still owns the tree.
    if (cancel?.aborted === true) {
      wire.fail("CANCELLED");
      await wire.reclaiming;
      return { ok: false, code: "CANCELLED", partial: null };
    }
    const failure = wire.failure;
    if (failure !== null) {
      return {
        ok: false,
        code: failure,
        partial: null,
        ...(failure === "CARRIER_UNAVAILABLE" ? { preWriteCarrierRefusal: true as const } : {}),
      };
    }
    const first = handoff;
    handoff = false;
    if (first && admission !== null && launched !== undefined) {
      // Terminal conditions are resampled around the final proof read, never only before it: a
      // cancellation, a latched wire, a closed marker, or a crossed deadline may land inside it.
      // The deadline is already satisfied for a proof-admitted session, so only its proofs and the
      // terminal conditions are rechecked here.
      const blocked = (): boolean =>
        cancel?.aborted === true ||
        options.signal?.aborted === true ||
        wire.failure !== null ||
        (!proofAdmitted && admissionExpired(admission.deadline));
      // A cancellation stays a cancellation; every other pre-frame refusal is the pre-provider
      // carrier outcome. Neither writes a `session/prompt` frame.
      const refuse = async (): Promise<PromptOutcome> => {
        if (cancel?.aborted === true || options.signal?.aborted === true) {
          wire.fail("CANCELLED");
          await wire.reclaiming;
          return { ok: false, code: "CANCELLED", partial: null };
        }
        wire.fail("CARRIER_UNAVAILABLE");
        await wire.reclaiming;
        return { ok: false, code: "CARRIER_UNAVAILABLE", partial: null, preWriteCarrierRefusal: true };
      };
      if (blocked() || !acceptCarrierReady(launched.readyDir, launched.expected).ok) return refuse();
      options.admissionProbe?.();
      const closed = acceptClosedReceipt(
        readClosedReceiptFile(launched.readyDir, options.closedReadProbe),
        launched.expected,
      ).ok;
      if (closed || blocked()) return refuse();
    } else if (carrier !== undefined && !carrier.ready()) {
      // A disconnect between turns leaves the tools registered, so the receipt pair is the only proof
      // the carrier is still alive. The check sits immediately before the frame is written.
      wire.fail("CARRIER_UNAVAILABLE");
      await wire.reclaiming;
      return { ok: false, code: "CARRIER_UNAVAILABLE", partial: null, preWriteCarrierRefusal: true };
    }
    const turn = wire.beginTurn();
    // The caller serializes; a second in-flight prompt is refused, never queued.
    if (turn === null) return { ok: false, code: "CANCELLED", partial: null };
    const promptTimer = wire.arm(options.promptTimeoutMs, () => wire.fail("PROMPT_TIMEOUT"));
    const onCancel = (): void => wire.fail("CANCELLED");
    cancel?.addEventListener("abort", onCancel, { once: true });
    wire.send(
      "session/prompt",
      { sessionId: SESSION_ID, contentBlocks: [{ type: "text", text }] },
      (answer) => wire.applyPromptAnswer(turn, answer),
    );
    try {
      const code = await turn.settled;
      if (code !== null) {
        // A tree-level failure reclaims at once; a refusal keeps the tree for the close ladder.
        await wire.reclaiming;
        return { ok: false, code, partial: promptResult(turn) };
      }
      return { ok: true, result: promptResult(turn) };
    } finally {
      wire.disarm(promptTimer);
      cancel?.removeEventListener("abort", onCancel);
    }
  };

  const session: SdkSession = {
    pgid: wire.pgid,
    ...(carrier === undefined ? {} : { carrier }),
    prompt,
    close: () => wire.close(),
    kill: () => wire.kill(),
  };
  return { ok: true, session };
}
