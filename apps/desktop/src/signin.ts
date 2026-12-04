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
 * One `signin.attempt` frame reduced onto the card. The status maps one to one
 * and `authorizeUrl`/`reason`/`errorCode` are copied when present. Stale rules:
 * an event whose `attemptId` differs from the state's is ignored, and from
 * `idle` only a non-terminal event is adopted, so a late terminal from an
 * earlier attempt never repaints the card. A non-terminal update for the
 * attempt the state already settled as terminal is ignored too, so a delayed
 * `signin_start`/`signin_cancel` response can never undo a terminal the stream
 * already painted. Every other event — including `hub.disconnected` — returns
 * the state unchanged.
 */
export function reduceSignin(state: SigninState, event: SigninEvent): SigninState {
  if (event.type !== "signin.attempt") return state;
  if (event.attemptId === undefined || event.status === undefined) return state;
  if (state.status === "idle") {
    if (TERMINAL[event.status]) return state;
  } else if (event.attemptId !== state.attemptId) {
    return state;
  } else if (TERMINAL[state.status] && !TERMINAL[event.status]) {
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
  /** Reconciles from `signin_status`; called by the refresh flow once authenticated. */
  reconcile(): Promise<void>;
}

/**
 * The account card's wiring around the pure reducer. Every mutation — a frame,
 * a command response or a reconciliation — passes the same stale-aware
 * reduction, so a delayed response can neither undo a terminal the stream
 * painted nor overwrite a newer attempt; and every mutation is gated on the
 * flow's live/disposed boundary first.
 */
export function createSigninCard(deps: SigninCardDeps): SigninCard {
  let state: SigninState = { status: "idle" };

  const apply = (next: SigninState): void => {
    if (next === state) return;
    state = next;
    deps.render(state);
  };

  /** A command response, ordered exactly like a `signin.attempt` frame. */
  const applyAttempt = (attempt: SigninAttempt): void => {
    apply(reduceSignin(state, { type: "signin.attempt", ...attempt }));
  };

  const start = async (): Promise<{ code: string; message: string } | null> => {
    if (!deps.isLive() || !canRetry(state)) return null;
    // The state moves to `starting` before the invoke, so no event can precede
    // the id it belongs to.
    const attemptId = crypto.randomUUID();
    apply({ status: "starting", attemptId });
    try {
      const result = (await deps.invoke("signin_start", { attemptId })) as SigninStartResult;
      if (!deps.isLive()) return null;
      if (result.started) {
        applyAttempt(result.attempt);
      } else {
        // A busy Hub named the active attempt: that id is authoritative, so it
        // is adopted rather than reduced against the minted one.
        apply(attemptState(result.attempt));
      }
      return null;
    } catch (error) {
      if (!deps.isLive()) return null;
      apply({ status: "idle" });
      return toShellError(error);
    }
  };

  const cancel = async (): Promise<void> => {
    if (!deps.isLive() || state.status === "idle") return;
    const attemptId = state.attemptId;
    try {
      const attempt = (await deps.invoke("signin_cancel", { attemptId })) as SigninAttempt;
      if (!deps.isLive()) return;
      applyAttempt(attempt);
    } catch {
      // The Hub reconciles through the next signin.attempt frame or refresh.
    }
  };

  const reconcile = async (): Promise<void> => {
    if (!deps.isLive()) return;
    try {
      const { attempt } = (await deps.invoke("signin_status")) as SigninStatusResult;
      if (!deps.isLive() || attempt === null) return;
      if (state.status === "idle") {
        // An explicit restore, not a stream event: the last attempt repaints
        // even when it is terminal — unless a user action moved the card on.
        apply(attemptState(attempt));
      } else {
        applyAttempt(attempt);
      }
    } catch {
      // No Hub yet: the card keeps its current copy.
    }
  };

  const onFrame = (event: SigninEvent): void => {
    if (!deps.isLive()) return;
    apply(reduceSignin(state, event));
  };

  return { state: () => state, onFrame, start, cancel, reconcile };
}
