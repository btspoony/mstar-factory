import type { SigninAttempt, SigninStatus } from "@mstar-factory/hub";

import { toShellError } from "./status.ts";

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

export function signinCopy(state: SigninState): SigninCopy {
  const reason = state.status === "idle" ? undefined : state.reason;
  return {
    statusText: STATUS_TEXT[state.status],
    primaryLabel: state.status !== "idle" && TERMINAL[state.status] ? "Re-sign-in" : "Sign in",
    showCancel: state.status === "starting" || state.status === "awaiting_browser",
    hint:
      reason === "BROWSER_OPEN_FAILED"
        ? "无法自动打开浏览器，请手动复制下方地址到浏览器完成登录。"
        : null,
  };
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
}

export interface SigninCard {
  state(): SigninState;
  /** One summary frame, gated on the live boundary before any mutation. */
  onFrame(event: SigninEvent): void;
  /** Mints an id, paints `starting`, then invokes; the shell error on refusal, else null. */
  start(): Promise<{ code: string; message: string } | null>;
  cancel(): Promise<void>;
  /**
   * Reconciles from `signin_status`; called by the refresh flow once its
   * subscription is live, keyed by that subscription's generation.
   */
  reconcile(generation?: number | null): Promise<void>;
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
  /**
   * Buffers for events received while restore snapshots are in flight. They are
   * applied after their snapshot on every live exit, so a terminal that lands
   * between the request and the reply cannot be lost to a stale snapshot (the
   * stream has no replay). A replacement stream may overlap the old one, so
   * every in-flight restore keeps its own buffer.
   */
  const restoreBuffers: SigninEvent[][] = [];
  /** The generation of the latest restore asked for; older replies are stale. */
  let restoreGeneration: number | null = null;
  /** The restore in flight, keyed by subscription generation. */
  let restoreFlight: { generation: number | null; promise: Promise<void> } | null = null;
  /** One cancel transport at a time, so a repeat click cannot queue intent. */
  let cancelInFlight = false;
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
        flight.provisional && state.status !== "idle" && flight.attemptId === state.attemptId,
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
  };

  /** Cancel one confirmed attempt; a second transport waits for this one. */
  const sendCancel = async (attemptId: string): Promise<void> => {
    if (!deps.isLive() || cancelInFlight) return;
    cancelInFlight = true;
    // A user action: supersedes every in-flight response, including its own
    // predecessors'.
    revision += 1;
    const request = revision;
    try {
      const attempt = (await deps.invoke("signin_cancel", { attemptId })) as SigninAttempt;
      if (!deps.isLive() || revision !== request) return;
      applyAttempt(attempt);
    } catch {
      // The Hub reconciles through the next signin.attempt frame or refresh.
    } finally {
      cancelInFlight = false;
    }
  };

  /**
   * Act on the Cancel intent of one settled request, for the attempt that
   * request just confirmed or adopted. No other request may consume it.
   */
  const flushCancel = async (flight: StartFlight): Promise<void> => {
    if (!flight.cancel) return;
    flight.cancel = false;
    flight.sent = true;
    // Only an attempt still waiting for the browser can be cancelled; a
    // terminal or already-cancelling card needs no second cancel.
    if (
      !deps.isLive() ||
      (state.status !== "starting" && state.status !== "awaiting_browser")
    ) {
      return;
    }
    await sendCancel(state.attemptId);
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
        await flushCancel(flight);
        return null;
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
      await flushCancel(flight);
      return null;
    } catch (error) {
      flight.cancel = false;
      if (!deps.isLive() || revision !== flight.request) return null;
      // The request proved nothing was created: there is nothing to cancel.
      apply({ status: "idle" });
      return toShellError(error);
    } finally {
      flight.provisional = false;
      const index = flights.indexOf(flight);
      if (index >= 0) flights.splice(index, 1);
      if (!provisional() && reconcileDeferred) {
        reconcileDeferred = false;
        // A snapshot fenced by the starts is retried once they settle, without
        // holding the refresh's environment probe behind them.
        void reconcile();
      }
    }
  };

  const cancel = async (): Promise<void> => {
    if (!deps.isLive() || state.status === "idle") return;
    const flight = currentFlight();
    if (flight !== undefined) {
      // The Hub may not own the provisional id yet: keep the intent with this
      // request; only its settlement may dispatch it.
      if (!TERMINAL[state.status] && !flight.cancel && !flight.sent) flight.cancel = true;
      return;
    }
    // Already cancelling, or this attempt's cancel is in flight: a repeat click
    // is a no-op, never intent for the next start.
    if (state.status === "cancelling" || cancelInFlight) return;
    await sendCancel(state.attemptId);
  };

  const runReconcile = async (generation: number | null): Promise<void> => {
    const snapshot = revision;
    const buffer: SigninEvent[] = [];
    restoreBuffers.push(buffer);
    restoreGeneration = generation;
    try {
      const { attempt } = (await deps.invoke("signin_status")) as SigninStatusResult;
      // An intervening event, a user action or a replacement stream supersedes
      // the snapshot; a stale stream's answer must not paint over the new one.
      if (!deps.isLive() || revision !== snapshot || generation !== restoreGeneration) return;
      const provisionalId = state.status === "idle" ? null : state.attemptId;
      if (provisional() && (attempt === null || attempt.attemptId !== provisionalId)) {
        // The snapshot may predate the POST; only the start's own reply names
        // the attempt it created or adopted. Fence it and retry on settlement.
        reconcileDeferred = true;
        return;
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
    } catch {
      // No Hub yet: the card keeps its current copy.
    } finally {
      // Live evidence received during the request applies whether the snapshot
      // was accepted, fenced or superseded — and through the normal routing, so
      // an overlapping start still gets its foreign-event buffer. Only a
      // disposed page drops it.
      if (deps.isLive()) {
        for (const event of buffer) route(event);
      }
      const index = restoreBuffers.indexOf(buffer);
      if (index >= 0) restoreBuffers.splice(index, 1);
    }
  };

  const reconcile = (generation: number | null = restoreGeneration): Promise<void> => {
    if (!deps.isLive()) return Promise.resolve();
    // Overlapping refreshes of one stream share its restore; a replacement
    // stream gets a new snapshot instead of joining the old generation's.
    if (restoreFlight !== null && restoreFlight.generation === generation) {
      return restoreFlight.promise;
    }
    const promise = runReconcile(generation).finally(() => {
      if (restoreFlight?.promise === promise) restoreFlight = null;
    });
    restoreFlight = { generation, promise };
    return promise;
  };

  const onFrame = (event: SigninEvent): void => {
    if (!deps.isLive()) return;
    if (
      restoreBuffers.length > 0 &&
      event.type === "signin.attempt" &&
      event.attemptId !== undefined
    ) {
      for (const buffer of restoreBuffers) buffer.push(event);
      return;
    }
    route(event);
  };

  return { state: () => state, onFrame, start, cancel, reconcile };
}
