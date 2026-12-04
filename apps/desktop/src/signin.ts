import type { SigninAttempt, SigninStatus } from "@mstar-factory/hub";

import { toShellError, type ShellError } from "./status.ts";

/**
 * The desktop sign-in card's pure state machine. No DOM, no `invoke`: the page
 * feeds it `signin.attempt` summary frames and renders what `signinCopy`
 * returns. Token or credential values never enter this state.
 */

export type SigninState =
  | { readonly status: "idle" }
  | {
      readonly status: SigninStatus;
      readonly attemptId: string;
      readonly authorizeUrl?: string;
      readonly reason?: SigninAttempt["reason"];
      readonly errorCode?: SigninAttempt["errorCode"];
    };

/** A summary frame's `event`: `{ type }` plus the optional `signin.attempt` fields. */
export type SigninEvent = { readonly type: string } & Partial<SigninAttempt>;

/** The refusal a recovering Cancel returns when its intent must stay with the card. */
const RETAINED_CANCEL = {
  code: "HUB_UNREACHABLE",
  message: "取消已保留，等连接恢复后再处理。",
} as const;

const TERMINAL: Record<SigninStatus, boolean> = {
  starting: false,
  awaiting_browser: false,
  cancelling: false,
  succeeded: true,
  cancelled: true,
  expired: true,
  failed: true,
};

/**
 * The Hub's emit order within one attempt: `starting` → `awaiting_browser` →
 * `cancelling` → a terminal. A lower-ranked update is always older, whether it
 * rode a frame or a delayed command response.
 */
const RANK: Record<SigninStatus, number> = {
  starting: 0,
  awaiting_browser: 1,
  cancelling: 2,
  succeeded: 3,
  cancelled: 3,
  expired: 3,
  failed: 3,
};

/**
 * One `signin.attempt` frame reduced onto the card. The status maps one to one
 * and `authorizeUrl`/`reason`/`errorCode` are copied when present. Ordering
 * rules: an event whose `attemptId` differs from the state's is ignored; from
 * `idle` only a non-terminal event is adopted, so a late terminal from an
 * earlier attempt never repaints the card; and for the same attempt a
 * lower-ranked status never replaces a higher-ranked one, so neither a late
 * frame nor a delayed `signin_start`/`signin_cancel` response can regress the
 * card (`starting` never replaces `awaiting_browser` or `cancelling`, nothing
 * non-terminal replaces a terminal). Every other event — including
 * `hub.disconnected` — returns the state unchanged.
 */
export function reduceSignin(state: SigninState, event: SigninEvent): SigninState {
  if (event.type !== "signin.attempt") return state;
  if (event.attemptId === undefined || event.status === undefined) return state;
  if (state.status === "idle") {
    if (TERMINAL[event.status]) return state;
  } else if (event.attemptId !== state.attemptId) {
    return state;
  } else if (RANK[event.status] < RANK[state.status]) {
    return state;
  }
  return {
    status: event.status,
    attemptId: event.attemptId,
    ...(event.authorizeUrl !== undefined ? { authorizeUrl: event.authorizeUrl } : {}),
    ...(event.reason !== undefined ? { reason: event.reason } : {}),
    ...(event.errorCode !== undefined ? { errorCode: event.errorCode } : {}),
  };
}

/** The card may start a new attempt from `idle` or any terminal state. */
export function canRetry(state: SigninState): boolean {
  return state.status === "idle" || TERMINAL[state.status];
}

/** Adopt a `SigninAttempt` returned by `signin_status`/`signin_start`/`signin_cancel` verbatim. */
export function attemptState(attempt: SigninAttempt): SigninState {
  return {
    status: attempt.status,
    attemptId: attempt.attemptId,
    ...(attempt.authorizeUrl !== undefined ? { authorizeUrl: attempt.authorizeUrl } : {}),
    ...(attempt.reason !== undefined ? { reason: attempt.reason } : {}),
    ...(attempt.errorCode !== undefined ? { errorCode: attempt.errorCode } : {}),
  };
}

/**
 * The authorize URL the page renders: only while the browser wait is live. A
 * starting, cancelling or terminal card shows no link its attempt no longer
 * serves, even if the state still carries the field.
 */
export function signinUrl(state: SigninState): string | undefined {
  return state.status === "awaiting_browser" ? state.authorizeUrl : undefined;
}

/** The status tone the page paints for one state, consistent with the Hub line. */
export function signinTone(state: SigninState): "ok" | "error" | "pending" {
  if (state.status === "succeeded") return "ok";
  if (state.status === "failed" || state.status === "expired") return "error";
  return "pending";
}

export interface SigninCopy {
  readonly statusText: string;
  /** `Sign in` from `idle`, `Re-sign-in` in every terminal state. */
  readonly primaryLabel: "Sign in" | "Re-sign-in";
  /** `Cancel` shows only while `starting` or `awaiting_browser`. */
  readonly showCancel: boolean;
  /** Manual-open hint when the opener failed; `null` otherwise. */
  readonly hint: string | null;
}

const STATUS_TEXT: Record<SigninState["status"], string> = {
  idle: "未登录",
  starting: "正在启动登录…",
  awaiting_browser: "等待浏览器完成登录",
  cancelling: "正在取消登录…",
  succeeded: "已登录",
  cancelled: "登录已取消",
  expired: "登录已过期",
  failed: "登录失败",
};

export function signinCopy(
  state: SigninState,
  shellError: { readonly message: string } | null = null,
): SigninCopy {
  const reason = state.status === "idle" ? undefined : state.reason;
  const manualHint =
    reason === "BROWSER_OPEN_FAILED"
      ? "无法自动打开浏览器，请手动复制下方地址到浏览器完成登录。"
      : null;
  // The manual-open guidance never hides a background failure: when both apply,
  // the hint carries both messages. A background error also survives every frame
  // that does not carry a hint of its own.
  const hints = [manualHint, shellError?.message ?? null].filter(
    (hint): hint is string => hint !== null,
  );
  return {
    statusText: STATUS_TEXT[state.status],
    primaryLabel: state.status !== "idle" && TERMINAL[state.status] ? "Re-sign-in" : "Sign in",
    showCancel: state.status === "starting" || state.status === "awaiting_browser",
    hint: hints.length === 0 ? null : hints.join("\n"),
  };
}

/** What raised a shell error, so only its owner may clear it. */
export type ShellErrorOrigin = "action" | "background" | "reconcile";

/** A rendered shell error tagged with its origin. */
export interface HintError {
  readonly error: ShellError;
  readonly origin: ShellErrorOrigin;
}

/**
 * The shell hint after a reconciliation: only a reconciliation-owned error may be
 * cleared, and only when the read was authoritative and no newer failure replaced
 * it while the restore ran. A failure raised elsewhere — a deferred Cancel, a
 * click — survives routine refreshes.
 */
export function reconcileShellError(
  before: HintError | null,
  after: HintError | null,
  settled: boolean,
): HintError | null {
  return settled && after === before && before?.origin === "reconcile" ? null : after;
}

/** `signin_start` answers the started or adopted attempt; `signin_status` the current one. */
interface SigninStartResult {
  readonly started: boolean;
  readonly attempt: SigninAttempt;
}

interface SigninStatusResult {
  readonly available: boolean;
  readonly reason?: string;
  readonly attempt: SigninAttempt | null;
}

export interface SigninCardDeps {
  readonly invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  readonly render: (state: SigninState) => void;
  /** The flow's live/disposed boundary; checked before every state or DOM mutation. */
  readonly isLive: () => boolean;
  /**
   * Surfaces a background failure through the page's hint, tagged with the
   * operation that raised it — a restore (`reconcile`) or a deferred Cancel
   * (`background`) — so only its owner may clear it.
   */
  readonly onShellError?: (error: ShellError, origin: "reconcile" | "background") => void;
}

export interface SigninCard {
  state(): SigninState;
  /** One summary frame, gated on the live boundary before any mutation. */
  onFrame(event: SigninEvent): void;
  /** Mints an id, paints `starting`, then invokes; the shell error on refusal, else null. */
  start(): Promise<{ code: string; message: string } | null>;
  /**
   * Cancels the confirmed attempt; the shell error when the transport failed and
   * the attempt is preserved for another try, else null.
   */
  cancel(): Promise<{ code: string; message: string } | null>;
  /**
   * Reconciles from `signin_status`; called by the refresh flow once its
   * subscription is live, keyed by that subscription's generation. `true` when
   * the read was authoritative (an attempt, or proof of none).
   */
  reconcile(generation?: number | null): Promise<boolean>;
}

/**
 * Start refusals that prove the Hub never received the request: the arguments
 * are refused before any transport, and a missing shell means no IPC ran. Every
 * other rejection (timeout, 5xx, unreadable answer, unreachable Hub) may have
 * created the attempt.
 */
const PROVEN_NO_REQUEST = new Set(["BAD_REQUEST", "HUB_TOKEN_UNCONFIGURED", "SHELL_UNAVAILABLE"]);

/**
 * How one restore ended: an authoritative attempt (`active`), proof that the
 * Hub holds none (`none`), or neither (`unavailable` — the request failed, or
 * an event, a newer restore or a dead stream superseded it).
 */
type RestoreResult =
  | { readonly kind: "active" }
  | { readonly kind: "none" }
  | { readonly kind: "unavailable"; readonly error: ShellError | null };

/** One restore snapshot in flight, owned by the stream generation that asked. */
interface RestoreFlight {
  readonly generation: number | null;
  readonly buffer: SigninEvent[];
  promise: Promise<RestoreResult>;
  /** False once the stream was replaced; its reply and frames are then stale. */
  valid: boolean;
}

/** One in-flight `signin_start`; it owns the Cancel intent raised for it. */
interface StartFlight {
  /** The id this request minted; the card shows it until the reply names one. */
  readonly attemptId: string;
  /** The revision captured when the request was sent. */
  readonly request: number;
  /** A Cancel clicked while this request had no answer yet. */
  cancel: boolean;
  /** The intent was already handed to `signin_cancel`. */
  sent: boolean;
  /** The Hub has not named this request's attempt yet. */
  provisional: boolean;
  /**
   * The request failed ambiguously and its recovery could not answer. Its
   * ownership and Cancel intent survive until an authoritative restore settles
   * them, or the page is disposed.
   */
  recovering: boolean;
}

/**
 * The account card's wiring around the pure reducer. Every mutation — a frame,
 * a command response or a reconciliation — bumps a local revision, and every
 * invoke captures the revision it started from: a response that lands after
 * any intervening event or user action is dropped, so it can neither undo a
 * terminal the stream painted nor overwrite a newer attempt. Every mutation is
 * gated on the flow's live/disposed boundary first.
 *
 * Two orderings need more than the revision: a Cancel clicked while `starting`
 * is a pending start whose real id the Hub has not named yet, and a `refresh`
 * snapshot taken during that start may predate the POST. Both are resolved
 * against the start's own reply rather than racing it.
 */
export function createSigninCard(deps: SigninCardDeps): SigninCard {
  let state: SigninState = { status: "idle" };
  let revision = 0;
  /** One entry per `signin_start` still in flight; each owns its Cancel intent. */
  const flights: StartFlight[] = [];
  /**
   * The latest `signin.attempt` event per attempt other than the card's, kept
   * while a start is unresolved so an authoritative busy adoption reconciles
   * against the named attempt's own latest event instead of the response's
   * possibly stale snapshot — an unrelated attempt's later event can never
   * overwrite it. Buffering is not a mutation: it deliberately does not
   * advance the revision, or it would supersede the very response it exists
   * to correct.
   */
  const foreign = new Map<string, SigninEvent>();
  /** A snapshot arrived while a start's attempt was still unresolved. */
  let reconcileDeferred = false;
  /** The live stream's generation, or null when none is known to be current. */
  let liveGeneration: number | null = null;
  /** A `hub.disconnected` arrived since the last live generation was adopted. */
  let streamEnded = false;
  /** The generation of the latest restore asked for; older replies are stale. */
  let restoreGeneration: number | null = null;
  /**
   * The restore in flight. Only the current stream may buffer frames: replacing
   * the stream invalidates the flight, so its reply and its buffered events can
   * never reach the card that now follows another socket.
   */
  let restoreFlight: RestoreFlight | null = null;
  /** One cancel transport at a time, so a repeat click cannot queue intent. */
  let cancelInFlight = false;
  /** The attempt whose cancel transport is in flight, while `cancelInFlight`. */
  let cancelTarget: string | null = null;
  /** A Cancel waiting for the in-flight transport, for one attempt. */
  let deferredCancel: string | null = null;
  // Accessors: onFrame mutates `foreign` while a request is in flight, which
  // the narrowing in start() cannot see.
  const readForeign = (attemptId: string): SigninEvent | undefined => foreign.get(attemptId);
  const clearForeign = (): void => {
    foreign.clear();
  };
  /** Whether any start is still waiting for the Hub to name its attempt. */
  const provisional = (): boolean => flights.some((flight) => flight.provisional);
  /** The unresolved start whose provisional id the card is showing. */
  const currentFlight = (): StartFlight | undefined =>
    flights.findLast(
      (flight) =>
        (flight.provisional || flight.recovering) &&
        state.status !== "idle" &&
        flight.attemptId === state.attemptId,
    );

  const apply = (next: SigninState): void => {
    if (next === state) return;
    state = next;
    revision += 1;
    deps.render(state);
  };

  /** A command response, ordered exactly like a `signin.attempt` frame. */
  const applyAttempt = (attempt: SigninAttempt): void => {
    apply(reduceSignin(state, { type: "signin.attempt", ...attempt }));
  };

  /**
   * Route one summary frame: while a start is unresolved, another attempt's
   * event is buffered for the busy-adoption reconciliation; everything else is
   * reduced onto the card.
   */
  const route = (event: SigninEvent): void => {
    if (
      provisional() &&
      event.type === "signin.attempt" &&
      event.attemptId !== undefined &&
      (state.status === "idle" || event.attemptId !== state.attemptId)
    ) {
      foreign.set(event.attemptId, event);
      return;
    }
    apply(reduceSignin(state, event));
    // A terminal frame is authoritative for the attempt: a retained recovery
    // has nothing left to cancel.
    if (state.status === "idle" || !TERMINAL[state.status]) return;
    const settled = state.attemptId;
    for (const flight of flights.filter(
      (each) => each.recovering && each.attemptId === settled,
    )) {
      flight.cancel = false;
      flight.recovering = false;
      const index = flights.indexOf(flight);
      if (index >= 0) flights.splice(index, 1);
    }
  };

  /** Cancel one confirmed attempt; a second transport waits for this one. */
  const sendCancel = async (
    attemptId: string,
  ): Promise<{ code: string; message: string } | null> => {
    if (!deps.isLive() || cancelInFlight) return null;
    cancelInFlight = true;
    cancelTarget = attemptId;
    // A user action: supersedes every in-flight response, including its own
    // predecessors'.
    revision += 1;
    const request = revision;
    try {
      const attempt = (await deps.invoke("signin_cancel", { attemptId })) as SigninAttempt;
      if (!deps.isLive() || revision !== request) return null;
      applyAttempt(attempt);
      return null;
    } catch (error) {
      const failure = toShellError(error);
      if (failure.code === "SIGNIN_NOT_ACTIVE") {
        // The Hub has no active attempt for this id: the card may be stale. Only
        // a live stream can answer; without one, surface the refusal and keep
        // the card and its Cancel armed for the next live refresh.
        if (liveGeneration === null) return failure;
        const result = await restoreAndSettle(liveGeneration);
        return result.kind === "unavailable" ? (result.error ?? failure) : null;
      }
      // The attempt is preserved and Cancel stays armed; the page surfaces this.
      return failure;
    } finally {
      cancelInFlight = false;
      cancelTarget = null;
      // A Cancel raised while this transport was held is sent once now, for the
      // attempt it was raised for, while the card still shows it active.
      const queued = deferredCancel;
      deferredCancel = null;
      if (
        queued !== null &&
        deps.isLive() &&
        state.status !== "idle" &&
        state.attemptId === queued &&
        (state.status === "starting" || state.status === "awaiting_browser")
      ) {
        void sendCancel(queued).then((failure) => {
          if (failure !== null) deps.onShellError?.(failure, "background");
        });
      }
    }
  };

  /**
   * Queue a Cancel behind the in-flight transport. A repeat for the attempt
   * already being cancelled needs nothing; any other target replaces the stale
   * one, so the successor's first Cancel is what runs next.
   */
  const queueCancel = (attemptId: string): void => {
    if (attemptId === cancelTarget) return;
    deferredCancel = attemptId;
  };

  /**
   * Act on the Cancel intent of one settled request, for the attempt that
   * request just confirmed or adopted. No other request may consume it.
   */
  const flushCancel = async (
    flight: StartFlight,
  ): Promise<{ code: string; message: string } | null> => {
    if (!flight.cancel) return null;
    // Only an attempt still waiting for the browser can be cancelled; a
    // terminal or already-cancelling card needs no second cancel.
    if (state.status !== "starting" && state.status !== "awaiting_browser") {
      flight.cancel = false;
      return null;
    }
    flight.cancel = false;
    flight.sent = true;
    if (cancelInFlight) {
      // The single transport is still held by an earlier attempt: keep this
      // attempt's intent and send it when that transport completes.
      queueCancel(state.attemptId);
      return null;
    }
    return sendCancel(state.attemptId);
  };

  /**
   * An authoritative restore answers for every attempt still waiting on one: an
   * active result settles each retained intent against the attempt the card now
   * shows, and a proven-none result has no target at all.
   */
  const settleRecovering = async (result: RestoreResult): Promise<void> => {
    if (result.kind === "unavailable") return;
    const waiting = flights.filter((flight) => flight.recovering);
    if (waiting.length === 0) return;
    for (const flight of waiting) {
      flight.recovering = false;
      const index = flights.indexOf(flight);
      if (index >= 0) flights.splice(index, 1);
    }
    if (result.kind === "none") {
      for (const flight of waiting) flight.cancel = false;
      return;
    }
    for (const flight of waiting) {
      if (!flight.cancel) continue;
      // A failed Cancel here has no caller to return to; it reaches the page's
      // hint like any other background failure.
      const failure = await flushCancel(flight);
      if (failure !== null) deps.onShellError?.(failure, "reconcile");
    }
  };

  /** One restore and the recoveries its authoritative answer settles. */
  const restoreAndSettle = async (generation: number | null): Promise<RestoreResult> => {
    const result = await startRestore(generation);
    await settleRecovering(result);
    return result;
  };

  const start = async (): Promise<{ code: string; message: string } | null> => {
    if (!deps.isLive() || !canRetry(state)) return null;
    // The state moves to `starting` before the invoke, so no event can precede
    // the id it belongs to.
    const attemptId = crypto.randomUUID();
    apply({ status: "starting", attemptId });
    const flight: StartFlight = {
      attemptId,
      request: revision,
      cancel: false,
      sent: false,
      provisional: true,
      recovering: false,
    };
    flights.push(flight);
    clearForeign();
    try {
      const result = (await deps.invoke("signin_start", { attemptId })) as SigninStartResult;
      if (!deps.isLive()) {
        flight.cancel = false;
        return null;
      }
      if (revision !== flight.request) {
        // The card moved on while this reply was in flight. A newer update to
        // the same attempt is not a newer attempt: keep that newer state and
        // settle this request's Cancel for the attempt the Hub just named. A
        // different attempt, an idle card or a terminal supersedes it instead.
        const named = result.attempt.attemptId;
        if (state.status === "idle" || state.attemptId !== named || TERMINAL[state.status]) {
          flight.cancel = false;
          return null;
        }
        applyAttempt(result.attempt); // rank ordering refuses an older status
        flight.provisional = false;
        return flushCancel(flight);
      }
      if (result.started) {
        applyAttempt(result.attempt);
      } else {
        // A busy Hub named the active attempt: adopted because the card is
        // untouched since the request — but reconciled against the latest
        // event buffered for that attempt, so a stale snapshot in the
        // response cannot regress what the stream already reported.
        const adopted = attemptState(result.attempt);
        // onFrame may have buffered while the invoke was in flight; only the
        // named attempt's latest event reconciles the adoption.
        const buffered = readForeign(result.attempt.attemptId);
        apply(buffered !== undefined ? reduceSignin(adopted, buffered) : adopted);
        clearForeign();
      }
      // The Hub now owns a real attempt: this request's Cancel targets that id,
      // never the provisional one.
      flight.provisional = false;
      return flushCancel(flight);
    } catch (error) {
      const refused = toShellError(error);
      if (!deps.isLive()) return null;
      if (revision !== flight.request) {
        // A newer update to the same attempt is not a newer attempt: keep that
        // state and settle this request's Cancel for it. A different attempt
        // (or a terminal) supersedes the request, which drops the intent.
        if (
          state.status !== "idle" &&
          state.attemptId === flight.attemptId &&
          !TERMINAL[state.status]
        ) {
          return flushCancel(flight);
        }
        flight.cancel = false;
        return null;
      }
      if (PROVEN_NO_REQUEST.has(refused.code)) {
        // Nothing was created: clear the intent and offer a retry.
        flight.cancel = false;
        apply({ status: "idle" });
        return refused;
      }
      // The request may have reached the Hub. Only a live stream can answer,
      // and only an authoritative answer may target the retained Cancel.
      const generation = liveGeneration;
      if (generation === null) {
        // No stream can answer: keep this flight's ownership and intent so the
        // first restore after a reconnect settles them.
        flight.recovering = true;
        return refused;
      }
      flight.provisional = false;
      const result = await startRestore(generation);
      if (result.kind === "active") {
        // A confirmed attempt — never the provisional id — consumes the intent.
        return flushCancel(flight);
      }
      if (result.kind === "none") {
        // Proven none: the intent has no target and the card may retry.
        flight.cancel = false;
        return refused;
      }
      // Failed or superseded: keep the card, its intent and this flight's
      // ownership so a later live restore can settle them; never cancel an
      // unconfirmed id.
      flight.recovering = true;
      return result.error ?? refused;
    } finally {
      flight.provisional = false;
      // A flight whose recovery could not answer keeps its ownership and intent;
      // a later live restore settles them.
      if (!flight.recovering) {
        const index = flights.indexOf(flight);
        if (index >= 0) flights.splice(index, 1);
      }
      if (!provisional() && reconcileDeferred) {
        reconcileDeferred = false;
        // A snapshot fenced by the starts is retried once they settle, without
        // holding the refresh's environment probe behind them — but never for a
        // stream that has ended since; the next refresh reconciles the next one.
        if (!streamEnded || liveGeneration !== null) void reconcile();
      }
    }
  };

  const cancel = async (): Promise<{ code: string; message: string } | null> => {
    if (!deps.isLive() || state.status === "idle") return null;
    const flight = currentFlight();
    if (flight !== undefined) {
      // The Hub may not own the provisional id yet: keep the intent with this
      // request; only its settlement may dispatch it.
      if (!TERMINAL[state.status] && !flight.cancel && !flight.sent) flight.cancel = true;
      if (!flight.recovering) return null;
      // A recovering flight has no reply coming. The click settles it now when a
      // live stream can answer; otherwise the intent stays armed and the caller
      // gets a visible refusal instead of a silent no-op.
      if (liveGeneration === null) return { ...RETAINED_CANCEL };
      const result = await restoreAndSettle(liveGeneration);
      // A superseded or disconnected restore has no verdict to report: the intent
      // stays armed and the click says so instead of returning a silent success.
      return result.kind === "unavailable" ? (result.error ?? { ...RETAINED_CANCEL }) : null;
    }
    // An already-cancelling card needs no second cancel.
    if (state.status === "cancelling") return null;
    if (cancelInFlight) {
      // The first click of this attempt waits for the previous transport.
      queueCancel(state.attemptId);
      return null;
    }
    return sendCancel(state.attemptId);
  };

  const runReconcile = async (flight: RestoreFlight): Promise<RestoreResult> => {
    const snapshot = revision;
    try {
      const { available, attempt } = (await deps.invoke("signin_status")) as SigninStatusResult;
      // An intervening event, a user action, a newer restore or a stream that
      // is no longer current supersedes the snapshot.
      if (!deps.isLive() || !flight.valid) return { kind: "unavailable", error: null };
      if (revision !== snapshot || flight.generation !== restoreGeneration) {
        return { kind: "unavailable", error: null };
      }
      if (flight.generation !== null && flight.generation !== liveGeneration) {
        return { kind: "unavailable", error: null };
      }
      if (!available) {
        // No runtime, or a stopping Hub: the read cannot confirm an attempt, so
        // it must not consume Cancel as one.
        return { kind: "unavailable", error: null };
      }
      const provisionalId = state.status === "idle" ? null : state.attemptId;
      if (provisional() && (attempt === null || attempt.attemptId !== provisionalId)) {
        // The snapshot may predate the POST; only the start's own reply names
        // the attempt it created or adopted. Fence it and retry on settlement.
        reconcileDeferred = true;
        return { kind: "unavailable", error: null };
      }
      let next: SigninState;
      if (attempt === null) {
        // Authoritative: the Hub has no attempt, so neither does the card.
        next = state.status === "idle" ? state : { status: "idle" };
      } else if (state.status !== "idle" && attempt.attemptId === state.attemptId) {
        // Same attempt: the rank-ordered reduction refuses a lower-ranked
        // older snapshot over the newer state.
        next = reduceSignin(state, { type: "signin.attempt", ...attempt });
      } else {
        // Authoritative: a different attempt (or none shown yet) replaces the card.
        next = attemptState(attempt);
      }
      apply(next);
      return { kind: attempt === null ? "none" : "active" };
    } catch (error) {
      // No Hub yet: the card keeps its current copy, and a recovery path reports
      // this instead of acting on an unconfirmed attempt.
      return { kind: "unavailable", error: toShellError(error) };
    } finally {
      // A current stream's live evidence applies whether the snapshot was
      // accepted, fenced or superseded — through the normal routing, so an
      // overlapping start still gets its foreign-event buffer. A replaced
      // stream's buffer is dropped instead of replaying into the new one.
      if (
        deps.isLive() &&
        flight.valid &&
        (flight.generation === null || flight.generation === liveGeneration)
      ) {
        for (const event of flight.buffer) route(event);
      }
      if (restoreFlight === flight) restoreFlight = null;
    }
  };

  /**
   * One restore for a stream generation, or the one already in flight for it,
   * with the authoritative outcome its callers may act on.
   */
  const startRestore = (generation: number | null): Promise<RestoreResult> => {
    if (!deps.isLive()) return Promise.resolve({ kind: "unavailable", error: null });
    if (generation !== null) {
      liveGeneration = generation;
      streamEnded = false;
    }
    // Overlapping refreshes of one stream share its restore; a replacement
    // stream gets a new snapshot instead of joining the old generation's.
    if (restoreFlight !== null && restoreFlight.valid && restoreFlight.generation === generation) {
      return restoreFlight.promise;
    }
    // Replacing the stream invalidates its restore: the reply and the buffered
    // frames belong to a socket the card no longer follows.
    if (restoreFlight !== null) restoreFlight.valid = false;
    const flight: RestoreFlight = {
      generation,
      buffer: [],
      promise: Promise.resolve({ kind: "unavailable", error: null }),
      valid: true,
    };
    restoreGeneration = generation;
    flight.promise = runReconcile(flight);
    restoreFlight = flight;
    return flight.promise;
  };

  const reconcile = async (generation: number | null = liveGeneration): Promise<boolean> => {
    const result = await restoreAndSettle(generation);
    return result.kind !== "unavailable";
  };

  const onFrame = (event: SigninEvent): void => {
    if (!deps.isLive()) return;
    if (event.type === "hub.disconnected") {
      // The stream this card followed is gone: its restore must neither apply
      // nor replay its frames into the stream that replaces it.
      liveGeneration = null;
      streamEnded = true;
      if (restoreFlight !== null) restoreFlight.valid = false;
      return;
    }
    if (
      restoreFlight !== null &&
      restoreFlight.valid &&
      event.type === "signin.attempt" &&
      event.attemptId !== undefined
    ) {
      restoreFlight.buffer.push(event);
      return;
    }
    route(event);
  };

  return { state: () => state, onFrame, start, cancel, reconcile };
}
