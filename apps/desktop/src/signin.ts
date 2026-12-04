import type { SigninAttempt, SigninStatus } from "@mstar-factory/hub";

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
 * earlier attempt never repaints the card. Every other event — including
 * `hub.disconnected` — returns the state unchanged.
 */
export function reduceSignin(state: SigninState, event: SigninEvent): SigninState {
  if (event.type !== "signin.attempt") return state;
  if (event.attemptId === undefined || event.status === undefined) return state;
  if (state.status === "idle") {
    if (TERMINAL[event.status]) return state;
  } else if (event.attemptId !== state.attemptId) {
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
