import { describe, expect, it } from "vitest";

import {
  attemptState,
  canRetry,
  createSigninCard,
  reconcileShellError,
  reduceSignin,
  signinCopy,
  signinTone,
  signinUrl,
  type SigninEvent,
  type SigninState,
} from "./signin.ts";
import {
  createRefreshFlow,
  onLeave,
  type HubEventFrame,
  type RefreshFlow,
} from "./status.ts";

const attemptEvent = (overrides: Partial<SigninEvent> = {}): SigninEvent => ({
  type: "signin.attempt",
  attemptId: "a-1",
  status: "starting",
  ...overrides,
});

const awaiting: SigninState = {
  status: "awaiting_browser",
  attemptId: "a-1",
  authorizeUrl: "https://accounts.example.com/authorize?x=1",
};

describe("reduceSignin", () => {
  it("maps every signin.attempt status one to one", () => {
    const base: SigninState = { status: "starting", attemptId: "a-1" };
    for (const status of [
      "starting",
      "awaiting_browser",
      "cancelling",
      "succeeded",
      "cancelled",
      "expired",
      "failed",
    ] as const) {
      const next = reduceSignin(base, attemptEvent({ status }));
      expect(next.status).toBe(status);
      expect(next.status === "idle" ? null : next.attemptId).toBe("a-1");
    }
  });

  it("copies authorizeUrl, reason and errorCode when present", () => {
    const next = reduceSignin(awaiting, attemptEvent({
      status: "failed",
      reason: "ABNORMAL_EXIT",
      errorCode: "network",
    }));
    expect(next).toEqual({
      status: "failed",
      attemptId: "a-1",
      reason: "ABNORMAL_EXIT",
      errorCode: "network",
    });
    const waiting = reduceSignin({ status: "starting", attemptId: "a-1" }, attemptEvent({
      status: "awaiting_browser",
      authorizeUrl: "https://accounts.example.com/authorize?x=1",
    }));
    expect(waiting).toEqual({
      status: "awaiting_browser",
      attemptId: "a-1",
      authorizeUrl: "https://accounts.example.com/authorize?x=1",
    });
  });

  it("ignores an event whose attemptId differs from the state's", () => {
    const state = reduceSignin(awaiting, attemptEvent({ attemptId: "a-2", status: "succeeded" }));
    expect(state).toBe(awaiting);
  });

  it("from idle adopts only a non-terminal event", () => {
    const adopted = reduceSignin({ status: "idle" }, attemptEvent({ status: "awaiting_browser" }));
    expect(adopted.status).toBe("awaiting_browser");
    for (const status of ["succeeded", "cancelled", "expired", "failed"] as const) {
      const state: SigninState = { status: "idle" };
      expect(reduceSignin(state, attemptEvent({ status }))).toBe(state);
    }
  });

  it("returns the state unchanged for every non-signin.attempt event", () => {
    for (const type of ["hub.disconnected", "factory.created", "hub.summary"]) {
      const state = reduceSignin(awaiting, { type });
      expect(state).toBe(awaiting);
    }
  });

  it("ignores a malformed signin.attempt event missing attemptId or status", () => {
    expect(reduceSignin(awaiting, { type: "signin.attempt", status: "failed" })).toBe(awaiting);
    expect(reduceSignin(awaiting, { type: "signin.attempt", attemptId: "a-1" })).toBe(awaiting);
  });

  it("ignores a non-terminal update for an attempt already settled as terminal", () => {
    const settled: SigninState = { status: "succeeded", attemptId: "a-1" };
    expect(reduceSignin(settled, attemptEvent({ status: "starting" }))).toBe(settled);
    expect(reduceSignin(settled, attemptEvent({ status: "awaiting_browser" }))).toBe(settled);
    expect(reduceSignin(settled, attemptEvent({ status: "cancelling" }))).toBe(settled);
  });

  it("never regresses a non-terminal status to a lower-ranked one", () => {
    expect(reduceSignin(awaiting, attemptEvent({ status: "starting" }))).toBe(awaiting);
    const cancelling: SigninState = { status: "cancelling", attemptId: "a-1" };
    expect(reduceSignin(cancelling, attemptEvent({ status: "starting" }))).toBe(cancelling);
    expect(reduceSignin(cancelling, attemptEvent({ status: "awaiting_browser" }))).toBe(cancelling);
    // The same rank repaints: the Hub re-emits awaiting_browser with a reason.
    const repainted = reduceSignin(awaiting, attemptEvent({ status: "awaiting_browser", reason: "BROWSER_OPEN_FAILED" }));
    expect(repainted).toEqual({ status: "awaiting_browser", attemptId: "a-1", reason: "BROWSER_OPEN_FAILED" });
  });
});

describe("canRetry", () => {
  it("is true for idle and every terminal state", () => {
    expect(canRetry({ status: "idle" })).toBe(true);
    for (const status of ["succeeded", "cancelled", "expired", "failed"] as const) {
      expect(canRetry({ status, attemptId: "a-1" })).toBe(true);
    }
  });

  it("is false while an attempt is in flight", () => {
    for (const status of ["starting", "awaiting_browser", "cancelling"] as const) {
      expect(canRetry({ status, attemptId: "a-1" })).toBe(false);
    }
  });
});

describe("signinCopy", () => {
  it("labels the primary action Sign in from idle and Re-sign-in in every terminal state", () => {
    expect(signinCopy({ status: "idle" }).primaryLabel).toBe("Sign in");
    for (const status of ["succeeded", "cancelled", "expired", "failed"] as const) {
      expect(signinCopy({ status, attemptId: "a-1" }).primaryLabel).toBe("Re-sign-in");
    }
  });

  it("shows Cancel only while starting or awaiting the browser", () => {
    expect(signinCopy({ status: "starting", attemptId: "a-1" }).showCancel).toBe(true);
    expect(signinCopy(awaiting).showCancel).toBe(true);
    expect(signinCopy({ status: "cancelling", attemptId: "a-1" }).showCancel).toBe(false);
    expect(signinCopy({ status: "idle" }).showCancel).toBe(false);
    expect(signinCopy({ status: "succeeded", attemptId: "a-1" }).showCancel).toBe(false);
  });

  it("returns status text for every state", () => {
    expect(signinCopy({ status: "idle" }).statusText).not.toBe("");
    for (const status of [
      "starting",
      "awaiting_browser",
      "cancelling",
      "succeeded",
      "cancelled",
      "expired",
      "failed",
    ] as const) {
      expect(signinCopy({ status, attemptId: "a-1" }).statusText).not.toBe("");
    }
  });

  it("asks the user to open the address by hand on BROWSER_OPEN_FAILED", () => {
    const copy = signinCopy({ ...awaiting, reason: "BROWSER_OPEN_FAILED" });
    expect(copy.hint).not.toBeNull();
    expect(copy.hint).toContain("手动");
  });

  it("renders the authorize URL only while the browser wait is live", () => {
    const authorize = "https://accounts.example.com/authorize?x=1";
    const awaiting = attemptState({
      attemptId: "a-1",
      status: "awaiting_browser",
      authorizeUrl: authorize,
    });
    expect(signinUrl(awaiting)).toBe(authorize);

    for (const status of ["succeeded", "cancelled", "expired", "failed"] as const) {
      const terminal = reduceSignin(awaiting, {
        type: "signin.attempt",
        attemptId: "a-1",
        status,
      });
      expect(signinUrl(terminal), status).toBeUndefined();
      // A state that still carries the field (a status/adoption answer) must not
      // render it: only the browser wait does.
      expect(
        signinUrl({ status, attemptId: "a-1", authorizeUrl: authorize }),
        status,
      ).toBeUndefined();
    }
    expect(
      signinUrl({ status: "starting", attemptId: "a-1", authorizeUrl: authorize }),
    ).toBeUndefined();
    expect(
      signinUrl({ status: "cancelling", attemptId: "a-1", authorizeUrl: authorize }),
    ).toBeUndefined();
    expect(signinUrl({ status: "idle" })).toBeUndefined();
  });

  it("paints the status tone for each state", () => {
    expect(signinTone({ status: "idle" })).toBe("pending");
    expect(signinTone({ status: "starting", attemptId: "a-1" })).toBe("pending");
    expect(signinTone({ status: "awaiting_browser", attemptId: "a-1" })).toBe("pending");
    expect(signinTone({ status: "succeeded", attemptId: "a-1" })).toBe("ok");
    expect(signinTone({ status: "cancelled", attemptId: "a-1" })).toBe("pending");
    expect(signinTone({ status: "expired", attemptId: "a-1" })).toBe("error");
    expect(signinTone({ status: "failed", attemptId: "a-1" })).toBe("error");
  });

  it("renders a background shell error and keeps the manual-open guidance", () => {
    const shell = { code: "HUB_UNREACHABLE", message: "cancel refused" };
    // A background error survives frames that carry no hint of their own.
    expect(signinCopy(awaiting, shell).hint).toBe("cancel refused");
    // The manual-open guidance and a background error coexist: the actionable
    // failure must stay visible next to the guidance.
    const both = signinCopy({ ...awaiting, reason: "BROWSER_OPEN_FAILED" }, shell).hint;
    expect(both).toContain("手动");
    expect(both).toContain("cancel refused");
    expect(signinCopy(awaiting).hint).toBeNull();
  });

  it("clears only the error a successful reconciliation set out to settle", () => {
    const older = {
      error: { code: "HUB_UNREACHABLE", message: "older" },
      origin: "action" as const,
    };
    const raised = {
      error: { code: "HUB_UNREACHABLE", message: "cancel refused" },
      origin: "reconcile" as const,
    };
    // A newer failure raised while this reconciliation settled a flight
    // survives it; the error the read meant to clear goes.
    expect(reconcileShellError(older, raised, true)).toBe(raised);
    expect(reconcileShellError(raised, raised, true)).toBeNull();
    expect(reconcileShellError(null, null, true)).toBeNull();
    // An unavailable read clears nothing, even without a newer error.
    expect(reconcileShellError(raised, raised, false)).toBe(raised);
    expect(reconcileShellError(null, raised, false)).toBe(raised);
  });

  it("leaves a deferred Cancel failure for a routine refresh to clear", () => {
    // A failure that arrived while the page was idle is not reconcile-owned, so
    // a routine successful refresh must not erase it.
    const background = {
      error: { code: "HUB_UNREACHABLE", message: "cancel refused" },
      origin: "background" as const,
    };
    expect(reconcileShellError(background, background, true)).toBe(background);
  });

  it("returns no hint for any other reason or state", () => {
    expect(signinCopy(awaiting).hint).toBeNull();
    expect(signinCopy({ ...awaiting, reason: "TIMEOUT" }).hint).toBeNull();
    expect(
      signinCopy({ status: "failed", attemptId: "a-1", reason: "BROWSER_OPEN_FAILED" }).hint,
    ).not.toBeNull();
    expect(signinCopy({ status: "idle" }).hint).toBeNull();
  });
});

describe("attemptState", () => {
  it("adopts a full attempt verbatim for restore and adoption paths", () => {
    expect(
      attemptState({
        attemptId: "a-9",
        status: "awaiting_browser",
        authorizeUrl: "https://accounts.example.com/authorize?x=1",
        expiresAt: 1735689600000,
      }),
    ).toEqual({
      status: "awaiting_browser",
      attemptId: "a-9",
      authorizeUrl: "https://accounts.example.com/authorize?x=1",
    });
    expect(attemptState({ attemptId: "a-9", status: "failed", reason: "TIMEOUT" })).toEqual({
      status: "failed",
      attemptId: "a-9",
      reason: "TIMEOUT",
    });
  });
});

describe("createSigninCard", () => {
  interface Pending {
    readonly command: string;
    readonly args: Record<string, unknown> | undefined;
    readonly resolve: (value: unknown) => void;
    readonly reject: (error: unknown) => void;
  }

  interface Call {
    readonly command: string;
    readonly args: Record<string, unknown> | undefined;
  }

  function harness() {
    const renders: SigninState[] = [];
    const pending: Pending[] = [];
    const calls: Call[] = [];
    const order: string[] = [];
    const shellErrors: Array<{ code: string; message: string; origin: string }> = [];
    let live = true;
    const card = createSigninCard({
      onShellError: (error, origin) => shellErrors.push({ ...error, origin }),
      invoke: (command, args) => {
        calls.push({ command, args });
        order.push(`invoke:${command}`);
        return new Promise<unknown>((resolve, reject) => {
          pending.push({ command, args, resolve, reject });
        });
      },
      render: (state) => {
        order.push(`render:${state.status}`);
        renders.push(state);
      },
      isLive: () => live,
    });
    const settle = (command: string, value: unknown): void => {
      const index = pending.findIndex((each) => each.command === command);
      expect(index, `a pending ${command}`).toBeGreaterThanOrEqual(0);
      pending.splice(index, 1)[0]!.resolve(value);
    };
    const reject = (command: string, error: unknown): void => {
      const index = pending.findIndex((each) => each.command === command);
      expect(index, `a pending ${command}`).toBeGreaterThanOrEqual(0);
      pending.splice(index, 1)[0]!.reject(error);
    };
    // The harness recorded these args itself, so the shape is known.
    const attemptIdOf = (command: string): string => {
      const call = pending.filter((each) => each.command === command).at(-1);
      expect(call, `a pending ${command}`).toBeDefined();
      return call!.args!["attemptId"] as string;
    };
    return {
      card,
      renders,
      pending,
      calls,
      order,
      shellErrors,
      settle,
      reject,
      attemptIdOf,
      dispose: () => {
        live = false;
      },
    };
  }

  const startedOk = (attemptId: string) => ({
    started: true,
    attempt: { attemptId, status: "starting" },
  });

  it("a delayed signin_start response never undoes a terminal the stream painted", async () => {
    const h = harness();
    const started = h.card.start();
    const attemptId = h.attemptIdOf("signin_start");
    h.card.onFrame({ type: "signin.attempt", attemptId, status: "succeeded" });
    h.settle("signin_start", startedOk(attemptId));
    await started;
    expect(h.card.state()).toEqual({ status: "succeeded", attemptId });
  });

  it("a delayed signin_cancel response never undoes a terminal the stream painted", async () => {
    const h = harness();
    const started = h.card.start();
    const attemptId = h.attemptIdOf("signin_start");
    h.settle("signin_start", startedOk(attemptId));
    await started;
    const cancelled = h.card.cancel();
    h.card.onFrame({ type: "signin.attempt", attemptId, status: "expired" });
    h.settle("signin_cancel", { attemptId, status: "cancelling" });
    await cancelled;
    expect(h.card.state()).toEqual({ status: "expired", attemptId });
  });

  it("a delayed response from the previous attempt never overwrites a retry", async () => {
    const h = harness();
    const first = h.card.start();
    const firstId = h.attemptIdOf("signin_start");
    // The stream settles the first attempt while its response is still in flight.
    h.card.onFrame({ type: "signin.attempt", attemptId: firstId, status: "failed" });
    const second = h.card.start();
    const secondId = h.attemptIdOf("signin_start");
    expect(secondId).not.toBe(firstId);
    h.settle("signin_start", startedOk(firstId)); // the delayed first response
    await first;
    expect(h.card.state()).toEqual({ status: "starting", attemptId: secondId });
    h.settle("signin_start", startedOk(secondId));
    await second;
    expect(h.card.state()).toEqual({ status: "starting", attemptId: secondId });
  });

  it("still adopts the active attempt a busy Hub names", async () => {
    const h = harness();
    const started = h.card.start();
    h.settle("signin_start", {
      started: false,
      attempt: {
        attemptId: "busy-1",
        status: "awaiting_browser",
        authorizeUrl: "https://accounts.example.com/authorize?x=1",
      },
    });
    await started;
    expect(h.card.state()).toEqual({
      status: "awaiting_browser",
      attemptId: "busy-1",
      authorizeUrl: "https://accounts.example.com/authorize?x=1",
    });
  });

  it("a busy adoption reconciles against the latest buffered event for that attempt", async () => {
    const h = harness();
    const started = h.card.start();
    const minted = h.attemptIdOf("signin_start");
    h.card.onFrame({
      type: "signin.attempt",
      attemptId: "b-1",
      status: "awaiting_browser",
      authorizeUrl: "https://accounts.example.com/authorize?x=1",
    });
    // The card keeps showing the minted attempt while the start is pending.
    expect(h.card.state()).toEqual({ status: "starting", attemptId: minted });
    h.card.onFrame({ type: "signin.attempt", attemptId: "b-1", status: "succeeded" });
    h.settle("signin_start", {
      started: false,
      attempt: {
        attemptId: "b-1",
        status: "awaiting_browser",
        authorizeUrl: "https://accounts.example.com/authorize?x=1",
      },
    });
    await started;
    // B's buffered terminal wins over the response's stale awaiting_browser
    // snapshot, and its authorizeUrl does not survive.
    expect(h.card.state()).toEqual({ status: "succeeded", attemptId: "b-1" });
    expect(canRetry(h.card.state())).toBe(true);
  });

  it("an unrelated attempt's later event never overwrites the named attempt's terminal", async () => {
    const h = harness();
    const started = h.card.start();
    const minted = h.attemptIdOf("signin_start");
    h.card.onFrame({ type: "signin.attempt", attemptId: "b-1", status: "succeeded" });
    h.card.onFrame({
      type: "signin.attempt",
      attemptId: "c-2",
      status: "awaiting_browser",
      authorizeUrl: "https://accounts.example.com/authorize?y=2",
    });
    expect(h.card.state()).toEqual({ status: "starting", attemptId: minted });
    h.settle("signin_start", {
      started: false,
      attempt: {
        attemptId: "b-1",
        status: "awaiting_browser",
        authorizeUrl: "https://accounts.example.com/authorize?x=1",
      },
    });
    await started;
    // Only B's own buffered terminal reconciles the adoption; C's event is
    // discarded with the buffer and neither URL survives.
    expect(h.card.state()).toEqual({ status: "succeeded", attemptId: "b-1" });
    expect(canRetry(h.card.state())).toBe(true);
  });

  it("drops a busy adoption once any event touched the card after the request", async () => {
    const h = harness();
    const started = h.card.start();
    const attemptId = h.attemptIdOf("signin_start");
    h.card.onFrame({ type: "signin.attempt", attemptId, status: "awaiting_browser" });
    h.settle("signin_start", {
      started: false,
      attempt: { attemptId: "busy-1", status: "awaiting_browser" },
    });
    await started;
    expect(h.card.state()).toEqual({ status: "awaiting_browser", attemptId });
  });

  it("drops a delayed start failure once an event settled the attempt", async () => {
    const h = harness();
    const started = h.card.start();
    const attemptId = h.attemptIdOf("signin_start");
    h.card.onFrame({ type: "signin.attempt", attemptId, status: "succeeded" });
    h.pending.splice(0, 1)[0]!.reject({ code: "HUB_UNREACHABLE", message: "late refusal" });
    await expect(started).resolves.toBeNull();
    expect(h.card.state()).toEqual({ status: "succeeded", attemptId });
  });

  it("a proven start refusal returns the shell error and repaints idle", async () => {
    const h = harness();
    const started = h.card.start();
    h.pending
      .splice(0, 1)[0]!
      .reject({ code: "BAD_REQUEST", message: "attempt id is malformed" });
    await expect(started).resolves.toEqual({
      code: "BAD_REQUEST",
      message: "attempt id is malformed",
    });
    expect(h.card.state()).toEqual({ status: "idle" });
    expect(h.calls.map((call) => call.command)).toEqual(["signin_start"]);
  });

  it("reconcile restores the last attempt onto an idle card, terminal included", async () => {
    const h = harness();
    const reconciling = h.card.reconcile();
    h.settle("signin_status", {
      available: true,
      attempt: { attemptId: "a-7", status: "succeeded" },
    });
    await reconciling;
    expect(h.card.state()).toEqual({ status: "succeeded", attemptId: "a-7" });
  });

  it("a delayed reconcile never overwrites a user action that moved the card on", async () => {
    const h = harness();
    const reconciling = h.card.reconcile();
    const started = h.card.start();
    const attemptId = h.attemptIdOf("signin_start");
    h.settle("signin_status", {
      available: true,
      attempt: { attemptId: "a-old", status: "awaiting_browser" },
    });
    await reconciling;
    expect(h.card.state()).toEqual({ status: "starting", attemptId });
    h.settle("signin_start", startedOk(attemptId));
    await started;
  });

  it("reconcile leaves the card alone when the Hub reports no attempt or is unreachable", async () => {
    const h = harness();
    const first = h.card.reconcile();
    h.settle("signin_status", { available: true, attempt: null });
    await first;
    const second = h.card.reconcile();
    h.pending.splice(0, 1)[0]!.reject({ code: "HUB_UNREACHABLE", message: "gone" });
    await second;
    expect(h.card.state()).toEqual({ status: "idle" });
    expect(h.renders).toEqual([]);
  });

  it("a null snapshot after a disconnect resets a live card to idle", async () => {
    const h = harness();
    const started = h.card.start();
    const attemptId = h.attemptIdOf("signin_start");
    h.settle("signin_start", startedOk(attemptId));
    await started;
    const reconciling = h.card.reconcile();
    h.settle("signin_status", { available: true, attempt: null });
    await reconciling;
    expect(h.card.state()).toEqual({ status: "idle" });
  });

  it("a different-attempt snapshot authoritatively replaces the card after a disconnect", async () => {
    const h = harness();
    const started = h.card.start();
    const attemptId = h.attemptIdOf("signin_start");
    h.settle("signin_start", startedOk(attemptId));
    await started;
    h.card.onFrame({ type: "signin.attempt", attemptId, status: "awaiting_browser" });
    const reconciling = h.card.reconcile();
    h.settle("signin_status", {
      available: true,
      attempt: { attemptId: "a-other", status: "succeeded" },
    });
    await reconciling;
    expect(h.card.state()).toEqual({ status: "succeeded", attemptId: "a-other" });
  });

  it("a same-attempt starting snapshot never regresses an awaiting_browser card", async () => {
    const h = harness();
    const started = h.card.start();
    const attemptId = h.attemptIdOf("signin_start");
    h.settle("signin_start", startedOk(attemptId));
    await started;
    h.card.onFrame({
      type: "signin.attempt",
      attemptId,
      status: "awaiting_browser",
      authorizeUrl: "https://accounts.example.com/authorize?x=1",
    });
    const reconciling = h.card.reconcile();
    h.settle("signin_status", {
      available: true,
      attempt: { attemptId, status: "starting" },
    });
    await reconciling;
    expect(h.card.state()).toEqual({
      status: "awaiting_browser",
      attemptId,
      authorizeUrl: "https://accounts.example.com/authorize?x=1",
    });
  });

  it("after disposal no frame, response or reconciliation mutates state or repaints", async () => {
    const h = harness();
    const started = h.card.start();
    const attemptId = h.attemptIdOf("signin_start");
    h.settle("signin_start", startedOk(attemptId));
    await started;
    const rendersBefore = h.renders.length;
    h.dispose();
    h.card.onFrame({ type: "signin.attempt", attemptId, status: "succeeded" });
    const reconciling = h.card.reconcile();
    const cancelling = h.card.cancel();
    await h.card.start();
    await reconciling;
    await cancelling;
    expect(h.pending, "no invoke is sent once the page is gone").toEqual([]);
    expect(h.card.state()).toEqual({ status: "starting", attemptId });
    expect(h.renders).toHaveLength(rendersBefore);
  });

  it("a response that lands after disposal is dropped before any mutation", async () => {
    const h = harness();
    const started = h.card.start();
    const attemptId = h.attemptIdOf("signin_start");
    h.dispose();
    h.settle("signin_start", startedOk(attemptId));
    await started;
    expect(h.card.state()).toEqual({ status: "starting", attemptId });
    expect(h.renders).toHaveLength(1); // only the pre-invoke `starting` paint
  });

  describe("pending start races", () => {
    const URL = "https://accounts.example.com/authorize?x=1";

    it("an early Cancel waits for the start and cancels the attempt the Hub names", async () => {
      const h = harness();
      const started = h.card.start();
      const minted = h.attemptIdOf("signin_start");
      // Cancel lands before the Hub answered: the minted id is not a live
      // attempt yet, so nothing is sent until Start names the real one.
      await h.card.cancel();
      expect(h.pending.map((call) => call.command)).toEqual(["signin_start"]);
      expect(h.card.state()).toEqual({ status: "starting", attemptId: minted });

      h.settle("signin_start", {
        started: false,
        attempt: { attemptId: "busy-1", status: "awaiting_browser", authorizeUrl: URL },
      });
      await Promise.resolve();
      await Promise.resolve();
      // Start adopted the Hub's active attempt; Cancel now targets that id.
      expect(h.attemptIdOf("signin_cancel")).toBe("busy-1");
      h.settle("signin_cancel", { attemptId: "busy-1", status: "cancelling" });
      await started;
      expect(h.card.state()).toEqual({ status: "cancelling", attemptId: "busy-1" });

      h.card.onFrame({ type: "signin.attempt", attemptId: "busy-1", status: "cancelled" });
      expect(h.card.state()).toEqual({ status: "cancelled", attemptId: "busy-1" });
      expect(canRetry(h.card.state())).toBe(true);
    });

    it("an early Cancel is dropped when the start was refused", async () => {
      const h = harness();
      const started = h.card.start();
      await h.card.cancel();
      h.pending
        .splice(0, 1)[0]!
        .reject({ code: "BAD_REQUEST", message: "attempt id is malformed" });
      await expect(started).resolves.toEqual({
        code: "BAD_REQUEST",
        message: "attempt id is malformed",
      });
      expect(h.card.state()).toEqual({ status: "idle" });
      expect(h.calls.map((call) => call.command)).toEqual(["signin_start"]);
    });

    it("a refresh cannot replace a pending start with a pre-start snapshot", async () => {
      const h = harness();
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      const reconciling = h.card.reconcile();
      h.settle("signin_status", { available: true, attempt: null });
      await reconciling;
      // The snapshot may predate the POST: it is fenced, not applied over the
      // provisional start, and the reply still lands.
      expect(h.card.state()).toEqual({ status: "starting", attemptId: id });

      h.settle("signin_start", startedOk(id));
      await started;
      expect(h.card.state()).toEqual({ status: "starting", attemptId: id });

      // Settlement schedules the deferred reconciliation; it must not have
      // blocked Start, and its snapshot applies on top of the confirmed attempt.
      expect(h.pending.some((call) => call.command === "signin_status")).toBe(true);
      h.settle("signin_status", {
        available: true,
        attempt: { attemptId: id, status: "awaiting_browser", authorizeUrl: URL },
      });
      await Promise.resolve();
      expect(h.card.state()).toEqual({
        status: "awaiting_browser",
        attemptId: id,
        authorizeUrl: URL,
      });
    });

    it("a stale terminal snapshot cannot displace a pending start", async () => {
      const h = harness();
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      const reconciling = h.card.reconcile();
      h.settle("signin_status", {
        available: true,
        attempt: { attemptId: "old-1", status: "succeeded" },
      });
      await reconciling;
      expect(h.card.state()).toEqual({ status: "starting", attemptId: id });

      h.settle("signin_start", startedOk(id));
      await started;
      h.settle("signin_status", {
        available: true,
        attempt: { attemptId: id, status: "starting" },
      });
      await Promise.resolve();
      expect(h.card.state()).toEqual({ status: "starting", attemptId: id });
    });

    it("a stale generation's buffered frames cannot suppress the replacement snapshot", async () => {
      const h = harness();
      const g1 = h.card.reconcile(1);
      // G1 buffers a non-terminal frame for A.
      h.card.onFrame({
        type: "signin.attempt",
        attemptId: "a-1",
        status: "awaiting_browser",
        authorizeUrl: URL,
      });
      // The stream dies, A settles in the gap, and a replacement stream asks
      // for the authoritative terminal.
      h.card.onFrame({ type: "hub.disconnected" });
      const g2 = h.card.reconcile(2);
      const statuses = h.pending.filter((call) => call.command === "signin_status");
      expect(statuses).toHaveLength(2);

      // The dead stream's reply settles first: it must neither apply nor replay.
      statuses[0]!.resolve({
        available: true,
        attempt: { attemptId: "a-1", status: "awaiting_browser", authorizeUrl: URL },
      });
      await g1;
      expect(h.card.state()).toEqual({ status: "idle" });

      // The replacement's terminal snapshot still wins.
      statuses[1]!.resolve({
        available: true,
        attempt: { attemptId: "a-1", status: "succeeded" },
      });
      await g2;
      expect(h.card.state()).toEqual({ status: "succeeded", attemptId: "a-1" });
      expect(canRetry(h.card.state())).toBe(true);
    });

    it("a fenced start settling after disconnect issues no dead-generation read", async () => {
      const h = harness();
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      const g1 = h.card.reconcile(1);
      h.settle("signin_status", { available: true, attempt: null }); // fenced
      await g1;
      expect(h.card.state()).toEqual({ status: "starting", attemptId: id });

      // The stream dies before the start settles.
      h.card.onFrame({ type: "hub.disconnected" });
      h.settle("signin_start", startedOk(id));
      await started;
      // No restore is issued for the dead generation.
      expect(h.pending.filter((call) => call.command === "signin_status")).toHaveLength(0);
      expect(h.card.state()).toEqual({ status: "starting", attemptId: id });
    });

    it("a replacement stream gets its own restore and discards the old reply", async () => {
      const h = harness();
      const first = h.card.reconcile(1);
      expect(h.pending.filter((call) => call.command === "signin_status")).toHaveLength(1);
      // The socket was replaced while the first snapshot was in flight: the new
      // stream must not join the old generation's restore.
      const second = h.card.reconcile(2);
      const statuses = h.pending.filter((call) => call.command === "signin_status");
      expect(statuses).toHaveLength(2);

      statuses[1]!.resolve({
        available: true,
        attempt: { attemptId: "a-2", status: "awaiting_browser", authorizeUrl: URL },
      });
      await second;
      expect(h.card.state()).toEqual({
        status: "awaiting_browser",
        attemptId: "a-2",
        authorizeUrl: URL,
      });

      // The old stream's late answer cannot repaint the replacement stream.
      statuses[0]!.resolve({
        available: true,
        attempt: { attemptId: "a-1", status: "awaiting_browser", authorizeUrl: URL },
      });
      await first;
      expect(h.card.state()).toEqual({
        status: "awaiting_browser",
        attemptId: "a-2",
        authorizeUrl: URL,
      });
    });

    it("a terminal received during the restore outranks the stale snapshot", async () => {
      const h = harness();
      const reconciling = h.card.reconcile();
      // The socket is attached and the terminal lands while the snapshot is in
      // flight; the Hub summary stream has no replay.
      h.card.onFrame({ type: "signin.attempt", attemptId: "a-7", status: "succeeded" });
      h.settle("signin_status", {
        available: true,
        attempt: { attemptId: "a-7", status: "awaiting_browser", authorizeUrl: URL },
      });
      await reconciling;
      expect(h.card.state()).toEqual({ status: "succeeded", attemptId: "a-7" });
    });

    it("a same-attempt update before the reply keeps the queued Cancel", async () => {
      const h = harness();
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      await h.card.cancel();
      // The stream advances the same attempt before the start reply lands.
      h.card.onFrame({
        type: "signin.attempt",
        attemptId: id,
        status: "awaiting_browser",
        authorizeUrl: URL,
      });
      expect(h.card.state()).toEqual({
        status: "awaiting_browser",
        attemptId: id,
        authorizeUrl: URL,
      });

      h.settle("signin_start", startedOk(id));
      await Promise.resolve();
      await Promise.resolve();
      // The newer card state survives and the queued Cancel still targets A.
      expect(h.card.state()).toEqual({
        status: "awaiting_browser",
        attemptId: id,
        authorizeUrl: URL,
      });
      expect(h.calls.filter((call) => call.command === "signin_cancel")).toEqual([
        { command: "signin_cancel", args: { attemptId: id } },
      ]);
      h.settle("signin_cancel", { attemptId: id, status: "cancelling" });
      await started;
      expect(h.card.state()).toEqual({ status: "cancelling", attemptId: id });
    });

    it("a terminal for the same attempt before the reply sends no Cancel", async () => {
      const h = harness();
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      await h.card.cancel();
      h.card.onFrame({ type: "signin.attempt", attemptId: id, status: "succeeded" });
      h.settle("signin_start", startedOk(id));
      await started;
      expect(h.calls.filter((call) => call.command === "signin_cancel")).toHaveLength(0);
      expect(h.card.state()).toEqual({ status: "succeeded", attemptId: id });
    });

    it("a fenced snapshot still releases the terminal buffered during its request", async () => {
      const h = harness();
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      const reconciling = h.card.reconcile();
      // The Hub accepted the start and settled it while the pre-POST snapshot
      // was still in flight.
      h.card.onFrame({ type: "signin.attempt", attemptId: id, status: "succeeded" });
      h.settle("signin_status", { available: true, attempt: null }); // fenced
      await reconciling;
      expect(h.card.state()).toEqual({ status: "succeeded", attemptId: id });

      // The delayed valid reply cannot undo the terminal, and the deferred
      // status query being unavailable leaves no second event to rely on.
      h.settle("signin_start", startedOk(id));
      await started;
      expect(h.card.state()).toEqual({ status: "succeeded", attemptId: id });
      h.pending
        .splice(0, 1)[0]!
        .reject({ code: "HUB_UNREACHABLE", message: "status unavailable" });
      await Promise.resolve();
      expect(h.card.state()).toEqual({ status: "succeeded", attemptId: id });
      expect(canRetry(h.card.state())).toBe(true);
    });

    it("a restore overlapping a pending start leaves busy adoption its terminal", async () => {
      const h = harness();
      const started = h.card.start();
      h.attemptIdOf("signin_start");
      const reconciling = h.card.reconcile();
      // Another attempt's frames arrive while the snapshot is in flight.
      h.card.onFrame({
        type: "signin.attempt",
        attemptId: "x-1",
        status: "awaiting_browser",
        authorizeUrl: URL,
      });
      h.card.onFrame({ type: "signin.attempt", attemptId: "x-1", status: "succeeded" });
      h.settle("signin_status", { available: true, attempt: null }); // fenced
      await reconciling;

      // The busy reply names X; the terminal buffered during the restore must
      // reconcile that adoption, not be lost with the snapshot.
      h.settle("signin_start", {
        started: false,
        attempt: { attemptId: "x-1", status: "awaiting_browser", authorizeUrl: URL },
      });
      await started;
      expect(h.card.state()).toEqual({ status: "succeeded", attemptId: "x-1" });
    });
  });

  describe("overlapping starts", () => {
    const URL = "https://accounts.example.com/authorize?x=1";

    it("a superseded start never consumes the next start's Cancel", async () => {
      const h = harness();
      const first = h.card.start();
      const firstId = h.attemptIdOf("signin_start");
      // The stream settles A while A's invoke is still outstanding, which
      // enables a retry before the stale reply lands.
      h.card.onFrame({ type: "signin.attempt", attemptId: firstId, status: "succeeded" });

      const second = h.card.start();
      const secondId = h.attemptIdOf("signin_start");
      expect(secondId).not.toBe(firstId);
      await h.card.cancel();
      expect(h.pending.map((call) => call.command)).toEqual(["signin_start", "signin_start"]);

      // A's delayed reply must neither send Cancel for B nor disturb B.
      h.settle("signin_start", startedOk(firstId));
      await Promise.resolve();
      await Promise.resolve();
      expect(
        h.calls.map((call) => call.command),
        "a stale settlement cancels nothing",
      ).toEqual(["signin_start", "signin_start"]);
      expect(h.card.state()).toEqual({ status: "starting", attemptId: secondId });
      await first;

      // B's queued Cancel belongs to B: it is consumed by B's own reply and
      // targets the attempt the Hub adopted.
      h.settle("signin_start", {
        started: false,
        attempt: { attemptId: "busy-c", status: "awaiting_browser", authorizeUrl: URL },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(h.calls.filter((call) => call.command === "signin_cancel")).toEqual([
        { command: "signin_cancel", args: { attemptId: "busy-c" } },
      ]);
      h.settle("signin_cancel", { attemptId: "busy-c", status: "cancelled" });
      await second;
      expect(h.card.state()).toEqual({ status: "cancelled", attemptId: "busy-c" });
    });

    it("a repeat Cancel for the in-flight target cannot displace the successor's intent", async () => {
      const h = harness();
      // A is confirmed and its cancel transport is held open.
      const first = h.card.start();
      const firstId = h.attemptIdOf("signin_start");
      h.settle("signin_start", startedOk(firstId));
      await first;
      const firstCancel = h.card.cancel();
      expect(h.attemptIdOf("signin_cancel")).toBe(firstId);
      // A repeat click for the attempt already being cancelled is a no-op; it
      // must not occupy the deferred slot.
      await h.card.cancel();

      // A settles while its transport is still in flight. B starts and its
      // first Cancel must replace whatever the stale target was.
      h.card.onFrame({ type: "signin.attempt", attemptId: firstId, status: "cancelled" });
      const second = h.card.start();
      const secondId = h.attemptIdOf("signin_start");
      await h.card.cancel();
      h.settle("signin_start", startedOk(secondId));
      await second;
      expect(h.calls.filter((call) => call.command === "signin_cancel")).toHaveLength(1);

      // A's transport answers; B is the current active attempt and is cancelled
      // exactly once.
      h.settle("signin_cancel", { attemptId: firstId, status: "cancelled" });
      await firstCancel;
      await Promise.resolve();
      await Promise.resolve();
      const cancels = h.calls.filter((call) => call.command === "signin_cancel");
      expect(cancels).toHaveLength(2);
      expect(cancels[1]!.args).toEqual({ attemptId: secondId });
      h.settle("signin_cancel", { attemptId: secondId, status: "cancelling" });
      await Promise.resolve();
      await Promise.resolve();
      expect(h.card.state()).toEqual({ status: "cancelling", attemptId: secondId });
    });

    it("a new attempt's first Cancel waits for the previous cancel transport", async () => {
      const h = harness();
      // A is confirmed and its cancel transport is held open.
      const first = h.card.start();
      const firstId = h.attemptIdOf("signin_start");
      h.settle("signin_start", startedOk(firstId));
      await first;
      const firstCancel = h.card.cancel();
      expect(h.attemptIdOf("signin_cancel")).toBe(firstId);

      // A settles while that transport is still in flight; B starts and the
      // user cancels before B has an answer.
      h.card.onFrame({ type: "signin.attempt", attemptId: firstId, status: "cancelled" });
      const second = h.card.start();
      const secondId = h.attemptIdOf("signin_start");
      await h.card.cancel();
      h.settle("signin_start", startedOk(secondId));
      await second;
      expect(h.calls.filter((call) => call.command === "signin_cancel")).toHaveLength(1);
      expect(h.pending.filter((call) => call.command === "signin_cancel")).toHaveLength(1);

      // The held transport answers; B's retained intent is sent once for B.
      h.settle("signin_cancel", { attemptId: firstId, status: "cancelled" });
      await firstCancel;
      await Promise.resolve();
      await Promise.resolve();
      const cancels = h.calls.filter((call) => call.command === "signin_cancel");
      expect(cancels).toHaveLength(2);
      expect(cancels[1]!.args).toEqual({ attemptId: secondId });
      h.settle("signin_cancel", { attemptId: secondId, status: "cancelling" });
      await Promise.resolve();
      await Promise.resolve();
      expect(h.card.state()).toEqual({ status: "cancelling", attemptId: secondId });
    });

    it("a repeated Cancel during the cancel transport does not leak into the next start", async () => {
      const h = harness();
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      await h.card.cancel();
      h.settle("signin_start", startedOk(id));
      await Promise.resolve();
      await Promise.resolve();
      expect(h.attemptIdOf("signin_cancel")).toBe(id);

      // A second click while that cancel is in flight must not queue an intent
      // for the next start.
      await h.card.cancel();
      expect(h.calls.filter((call) => call.command === "signin_cancel")).toHaveLength(1);
      h.settle("signin_cancel", { attemptId: id, status: "cancelled" });
      await started;
      h.card.onFrame({ type: "signin.attempt", attemptId: id, status: "cancelled" });

      const next = h.card.start();
      const nextId = h.attemptIdOf("signin_start");
      h.settle("signin_start", startedOk(nextId));
      await next;
      expect(h.calls.filter((call) => call.command === "signin_cancel")).toHaveLength(1);
      expect(h.card.state()).toEqual({ status: "starting", attemptId: nextId });
    });
  });

  describe("failure recovery", () => {
    const URL = "https://accounts.example.com/authorize?x=1";

    /** Puts a live stream generation under the card, as the refresh flow does. */
    async function live(h: ReturnType<typeof harness>) {
      const boot = h.card.reconcile(1);
      h.settle("signin_status", { available: true, attempt: null });
      await boot;
    }

    async function awaiting(h: ReturnType<typeof harness>) {
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      h.settle("signin_start", startedOk(id));
      await started;
      h.card.onFrame({
        type: "signin.attempt",
        attemptId: id,
        status: "awaiting_browser",
        authorizeUrl: URL,
      });
      return id;
    }

    it("an ambiguous start reconciles and honors the queued Cancel before deciding", async () => {
      const h = harness();
      await live(h);
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      await h.card.cancel();
      h.reject("signin_start", { code: "HUB_UNREACHABLE", message: "the answer was lost" });
      await Promise.resolve();
      await Promise.resolve();
      // The request may have reached the Hub: the card stays provisional until
      // the status snapshot answers.
      expect(h.card.state()).toEqual({ status: "starting", attemptId: id });

      h.settle("signin_status", {
        available: true,
        attempt: { attemptId: "busy-1", status: "awaiting_browser", authorizeUrl: URL },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(h.card.state()).toEqual({
        status: "awaiting_browser",
        attemptId: "busy-1",
        authorizeUrl: URL,
      });
      // The Cancel raised before the error applies to the adopted attempt.
      expect(h.attemptIdOf("signin_cancel")).toBe("busy-1");
      h.settle("signin_cancel", { attemptId: "busy-1", status: "cancelling" });
      await started;
      expect(h.card.state()).toEqual({ status: "cancelling", attemptId: "busy-1" });
    });

    it("an ambiguous start with no active attempt returns to idle and retry", async () => {
      const h = harness();
      await live(h);
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      h.reject("signin_start", { code: "SIGNIN_UNAVAILABLE", message: "POST /signin answered HTTP 500" });
      await Promise.resolve();
      await Promise.resolve();
      expect(h.card.state()).toEqual({ status: "starting", attemptId: id });

      h.settle("signin_status", { available: true, attempt: null });
      await expect(started).resolves.toEqual({
        code: "SIGNIN_UNAVAILABLE",
        message: "POST /signin answered HTTP 500",
      });
      expect(h.card.state()).toEqual({ status: "idle" });
      expect(canRetry(h.card.state())).toBe(true);
    });

    it("an unavailable reconciliation keeps the intent and never cancels the provisional id", async () => {
      const h = harness();
      await live(h);
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      await h.card.cancel();
      h.reject("signin_start", { code: "HUB_UNREACHABLE", message: "the answer was lost" });
      await Promise.resolve();
      await Promise.resolve();
      expect(h.card.state()).toEqual({ status: "starting", attemptId: id });

      // The status read cannot answer: the card must not cancel an unconfirmed id.
      h.reject("signin_status", { code: "HUB_UNREACHABLE", message: "status unreachable" });
      for (let tick = 0; tick < 6; tick += 1) await Promise.resolve();
      expect(h.calls.filter((call) => call.command === "signin_cancel")).toHaveLength(0);
      await expect(started).resolves.toEqual({
        code: "HUB_UNREACHABLE",
        message: "status unreachable",
      });
      expect(h.card.state()).toEqual({ status: "starting", attemptId: id });
    });

    it("a stream that ends during the recovery keeps the intent and reports the error", async () => {
      const h = harness();
      await live(h);
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      await h.card.cancel();
      h.reject("signin_start", { code: "HUB_UNREACHABLE", message: "the answer was lost" });
      await Promise.resolve();
      await Promise.resolve();
      // The stream dies while the status read is in flight.
      h.card.onFrame({ type: "hub.disconnected" });
      h.reject("signin_status", { code: "HUB_UNREACHABLE", message: "status unreachable" });
      for (let tick = 0; tick < 6; tick += 1) await Promise.resolve();
      expect(h.calls.filter((call) => call.command === "signin_cancel")).toHaveLength(0);
      await expect(started).resolves.toEqual({
        code: "HUB_UNREACHABLE",
        message: "status unreachable",
      });
      expect(h.card.state()).toEqual({ status: "starting", attemptId: id });
    });

    it("a same-attempt active update before the failure keeps the queued Cancel", async () => {
      const h = harness();
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      await h.card.cancel();
      h.card.onFrame({
        type: "signin.attempt",
        attemptId: id,
        status: "awaiting_browser",
        authorizeUrl: URL,
      });
      h.reject("signin_start", { code: "HUB_UNREACHABLE", message: "the answer was lost" });
      for (let tick = 0; tick < 4; tick += 1) await Promise.resolve();
      expect(h.card.state()).toEqual({
        status: "awaiting_browser",
        attemptId: id,
        authorizeUrl: URL,
      });
      expect(h.attemptIdOf("signin_cancel")).toBe(id);
      h.settle("signin_cancel", { attemptId: id, status: "cancelling" });
      await started;
      expect(h.card.state()).toEqual({ status: "cancelling", attemptId: id });
    });

    /** An ambiguous start whose recovery cannot answer; the card keeps `starting`. */
    async function unavailableRecovery(h: ReturnType<typeof harness>) {
      await live(h);
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      await h.card.cancel();
      h.reject("signin_start", { code: "HUB_UNREACHABLE", message: "the answer was lost" });
      for (let tick = 0; tick < 2; tick += 1) await Promise.resolve();
      h.reject("signin_status", { code: "HUB_UNREACHABLE", message: "status unreachable" });
      for (let tick = 0; tick < 6; tick += 1) await Promise.resolve();
      expect(h.card.state()).toEqual({ status: "starting", attemptId: id });
      return { started, id };
    }

    it("a later live refresh settles a flight that could not recover", async () => {
      const h = harness();
      await unavailableRecovery(h);
      // A live generation can answer later; the retained intent settles on the
      // attempt the recovery adopts.
      const refresh = h.card.reconcile(2);
      h.settle("signin_status", {
        available: true,
        attempt: { attemptId: "busy-1", status: "awaiting_browser", authorizeUrl: URL },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(h.card.state()).toEqual({
        status: "awaiting_browser",
        attemptId: "busy-1",
        authorizeUrl: URL,
      });
      expect(h.attemptIdOf("signin_cancel")).toBe("busy-1");
      h.settle("signin_cancel", { attemptId: "busy-1", status: "cancelling" });
      await refresh;
      expect(h.card.state()).toEqual({ status: "cancelling", attemptId: "busy-1" });
      expect(h.calls.filter((call) => call.command === "signin_cancel")).toHaveLength(1);
    });

    it("a flight that fails with no stream keeps its intent across a reconnect", async () => {
      const h = harness();
      await live(h);
      h.card.onFrame({ type: "hub.disconnected" });
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      await h.card.cancel();
      h.reject("signin_start", { code: "HUB_UNREACHABLE", message: "the answer was lost" });
      await expect(started).resolves.toEqual({
        code: "HUB_UNREACHABLE",
        message: "the answer was lost",
      });
      expect(h.card.state()).toEqual({ status: "starting", attemptId: id });

      // Another click updates the retained intent; nothing is sent for the
      // provisional id.
      await h.card.cancel();
      expect(h.calls.filter((call) => call.command === "signin_cancel")).toHaveLength(0);

      // A reconnect settles it on the attempt the live restore adopts.
      const refresh = h.card.reconcile(2);
      h.settle("signin_status", {
        available: true,
        attempt: { attemptId: "busy-1", status: "awaiting_browser", authorizeUrl: URL },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(h.attemptIdOf("signin_cancel")).toBe("busy-1");
      h.settle("signin_cancel", { attemptId: "busy-1", status: "cancelling" });
      await refresh;
      expect(h.card.state()).toEqual({ status: "cancelling", attemptId: "busy-1" });
    });

    it("a retained Cancel that fails on the later restore reaches the hint", async () => {
      const h = harness();
      await unavailableRecovery(h);
      const refresh = h.card.reconcile(2);
      h.settle("signin_status", {
        available: true,
        attempt: { attemptId: "busy-1", status: "awaiting_browser", authorizeUrl: URL },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(h.attemptIdOf("signin_cancel")).toBe("busy-1");
      h.reject("signin_cancel", { code: "HUB_UNREACHABLE", message: "cancel refused" });
      await refresh;
      expect(h.shellErrors).toEqual([
        { code: "HUB_UNREACHABLE", message: "cancel refused", origin: "reconcile" },
      ]);
      expect(h.card.state()).toEqual({
        status: "awaiting_browser",
        attemptId: "busy-1",
        authorizeUrl: URL,
      });
      expect(signinCopy(h.card.state()).showCancel).toBe(true);
    });

    it("a Cancel click while recovering drives the restore instead of cancelling the provisional id", async () => {
      const h = harness();
      const { id } = await unavailableRecovery(h);
      const cancelling = h.card.cancel();
      // The click reconciles through the live stream; nothing is sent for the provisional id.
      expect(h.pending.filter((call) => call.command === "signin_status")).toHaveLength(1);
      expect(h.calls.filter((call) => call.command === "signin_cancel")).toHaveLength(0);
      expect(h.card.state()).toEqual({ status: "starting", attemptId: id });
      h.settle("signin_status", {
        available: true,
        attempt: { attemptId: "busy-1", status: "awaiting_browser", authorizeUrl: URL },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(h.attemptIdOf("signin_cancel")).toBe("busy-1");
      h.settle("signin_cancel", { attemptId: "busy-1", status: "cancelling" });
      await expect(cancelling).resolves.toBeNull();
      expect(h.card.state()).toEqual({ status: "cancelling", attemptId: "busy-1" });
    });

    it("a Cancel click while recovering without a live stream keeps the intent and says so", async () => {
      const h = harness();
      const { id } = await unavailableRecovery(h);
      h.card.onFrame({ type: "hub.disconnected" });
      const cancelling = h.card.cancel();
      await expect(cancelling).resolves.toEqual({
        code: "HUB_UNREACHABLE",
        message: "取消已保留，等连接恢复后再处理。",
      });
      expect(h.pending.filter((call) => call.command === "signin_status")).toHaveLength(0);
      expect(h.card.state()).toEqual({ status: "starting", attemptId: id });

      // The retained intent still settles as soon as a live restore can answer.
      const refresh = h.card.reconcile(2);
      h.settle("signin_status", {
        available: true,
        attempt: { attemptId: "busy-1", status: "awaiting_browser", authorizeUrl: URL },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(h.attemptIdOf("signin_cancel")).toBe("busy-1");
      h.settle("signin_cancel", { attemptId: "busy-1", status: "cancelling" });
      await expect(refresh).resolves.toBe(true);
      expect(h.card.state()).toEqual({ status: "cancelling", attemptId: "busy-1" });
    });

    it("a recovering Cancel click that loses its stream keeps the intent and says so", async () => {
      const h = harness();
      const { id } = await unavailableRecovery(h);
      const cancelling = h.card.cancel();
      expect(h.pending.filter((call) => call.command === "signin_status")).toHaveLength(1);
      // The stream is gone before the restore answers: no authoritative verdict exists.
      h.card.onFrame({ type: "hub.disconnected" });
      h.settle("signin_status", {
        available: true,
        attempt: { attemptId: "busy-1", status: "awaiting_browser", authorizeUrl: URL },
      });
      await expect(cancelling).resolves.toEqual({
        code: "HUB_UNREACHABLE",
        message: "取消已保留，等连接恢复后再处理。",
      });
      expect(h.card.state()).toEqual({ status: "starting", attemptId: id });

      // The intent is still armed: a later live restore settles it.
      const refresh = h.card.reconcile(2);
      h.settle("signin_status", {
        available: true,
        attempt: { attemptId: "busy-1", status: "awaiting_browser", authorizeUrl: URL },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(h.attemptIdOf("signin_cancel")).toBe("busy-1");
      h.settle("signin_cancel", { attemptId: "busy-1", status: "cancelling" });
      await expect(refresh).resolves.toBe(true);
      expect(h.card.state()).toEqual({ status: "cancelling", attemptId: "busy-1" });
    });

    it("a SIGNIN_NOT_ACTIVE cancel without a live stream does not read status", async () => {
      const h = harness();
      const id = await awaiting(h); // no boot reconcile: no live generation
      const cancelling = h.card.cancel();
      h.reject("signin_cancel", { code: "SIGNIN_NOT_ACTIVE", message: "no active attempt" });
      for (let tick = 0; tick < 6; tick += 1) await Promise.resolve();
      expect(h.pending.filter((call) => call.command === "signin_status")).toHaveLength(0);
      await expect(cancelling).resolves.toEqual({
        code: "SIGNIN_NOT_ACTIVE",
        message: "no active attempt",
      });
      expect(h.card.state()).toEqual({
        status: "awaiting_browser",
        attemptId: id,
        authorizeUrl: URL,
      });
      expect(signinCopy(h.card.state()).showCancel).toBe(true);
    });

    it("a terminal same-attempt update before the failure drops the Cancel", async () => {
      const h = harness();
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      await h.card.cancel();
      h.card.onFrame({ type: "signin.attempt", attemptId: id, status: "succeeded" });
      h.reject("signin_start", { code: "HUB_UNREACHABLE", message: "the answer was lost" });
      await started;
      expect(h.card.state()).toEqual({ status: "succeeded", attemptId: id });
      expect(h.calls.filter((call) => call.command === "signin_cancel")).toHaveLength(0);
    });

    it("a deferred Cancel failure reaches the page hint", async () => {
      const h = harness();
      // A's transport is held while B's first Cancel queues behind it.
      const first = h.card.start();
      const firstId = h.attemptIdOf("signin_start");
      h.settle("signin_start", startedOk(firstId));
      await first;
      const firstCancel = h.card.cancel();
      expect(h.attemptIdOf("signin_cancel")).toBe(firstId);
      h.card.onFrame({ type: "signin.attempt", attemptId: firstId, status: "cancelled" });
      const second = h.card.start();
      const secondId = h.attemptIdOf("signin_start");
      await h.card.cancel();
      h.settle("signin_start", startedOk(secondId));
      await second;

      // A's transport answers; the queued Cancel for B then fails.
      h.settle("signin_cancel", { attemptId: firstId, status: "cancelled" });
      await firstCancel;
      await Promise.resolve();
      h.reject("signin_cancel", { code: "HUB_UNREACHABLE", message: "cancel refused" });
      for (let tick = 0; tick < 4; tick += 1) await Promise.resolve();
      expect(h.shellErrors).toEqual([
        { code: "HUB_UNREACHABLE", message: "cancel refused", origin: "background" },
      ]);
      expect(h.card.state()).toEqual({ status: "starting", attemptId: secondId });
    });

    it("a deferred Cancel failing during an unrelated refresh keeps its background origin", async () => {
      const h = harness();
      const first = h.card.start();
      const firstId = h.attemptIdOf("signin_start");
      h.settle("signin_start", startedOk(firstId));
      await first;
      const firstCancel = h.card.cancel();
      expect(h.attemptIdOf("signin_cancel")).toBe(firstId);
      h.card.onFrame({ type: "signin.attempt", attemptId: firstId, status: "cancelled" });
      const second = h.card.start();
      h.settle("signin_start", startedOk(h.attemptIdOf("signin_start")));
      await h.card.cancel();
      await second;

      // An unrelated refresh is in flight when A's transport answers and the
      // queued Cancel for B fails: the failure is not reconcile-owned.
      const refresh = h.card.reconcile(2);
      h.settle("signin_cancel", { attemptId: firstId, status: "cancelled" });
      await firstCancel;
      await Promise.resolve();
      h.reject("signin_cancel", { code: "HUB_UNREACHABLE", message: "cancel refused" });
      for (let tick = 0; tick < 4; tick += 1) await Promise.resolve();
      expect(h.shellErrors.at(-1)).toEqual({
        code: "HUB_UNREACHABLE",
        message: "cancel refused",
        origin: "background",
      });
      h.settle("signin_status", { available: true, attempt: null });
      await refresh;
      const owned = {
        error: { code: "HUB_UNREACHABLE", message: "cancel refused" },
        origin: "background" as const,
      };
      expect(reconcileShellError(owned, owned, true)).toBe(owned);
    });

    it("a failed start after the stream ended does not reconcile the dead generation", async () => {
      const h = harness();
      await live(h);
      h.card.onFrame({ type: "hub.disconnected" });
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      await h.card.cancel();
      h.reject("signin_start", { code: "HUB_UNREACHABLE", message: "the answer was lost" });
      for (let tick = 0; tick < 6; tick += 1) await Promise.resolve();
      expect(h.pending.filter((call) => call.command === "signin_status")).toHaveLength(0);
      await expect(started).resolves.toEqual({
        code: "HUB_UNREACHABLE",
        message: "the answer was lost",
      });
      expect(h.card.state()).toEqual({ status: "starting", attemptId: id });
      expect(h.calls.filter((call) => call.command === "signin_cancel")).toHaveLength(0);
    });

    it("a shutdown snapshot cannot consume the retained Cancel", async () => {
      const h = harness();
      await live(h);
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      await h.card.cancel();
      h.reject("signin_start", { code: "HUB_UNREACHABLE", message: "the answer was lost" });
      await Promise.resolve();
      await Promise.resolve();

      // The Hub is stopping: its read has no available runtime, so it must not
      // be treated as an authoritative active attempt.
      h.settle("signin_status", {
        available: false,
        reason: "SHUTTING_DOWN",
        attempt: { attemptId: "busy-1", status: "awaiting_browser", authorizeUrl: URL },
      });
      for (let tick = 0; tick < 6; tick += 1) await Promise.resolve();
      expect(h.calls.filter((call) => call.command === "signin_cancel")).toHaveLength(0);
      await expect(started).resolves.toEqual({
        code: "HUB_UNREACHABLE",
        message: "the answer was lost",
      });
      expect(h.card.state()).toEqual({ status: "starting", attemptId: id });
    });

    it("keeps a Cancel failure raised while a successful reconciliation settles", async () => {
      const h = harness();
      await unavailableRecovery(h);
      // The page's reconciliation wrapper: an older error is what the read set
      // out to settle, and the card raises a newer one while it runs.
      const before = {
        error: { code: "BAD_REQUEST", message: "older" },
        origin: "action" as const,
      };
      let raised: unknown = null;
      const refresh = h.card.reconcile(2);
      h.settle("signin_status", {
        available: true,
        attempt: { attemptId: "busy-1", status: "awaiting_browser", authorizeUrl: URL },
      });
      await Promise.resolve();
      await Promise.resolve();
      h.reject("signin_cancel", { code: "HUB_UNREACHABLE", message: "cancel refused" });
      const settled = await refresh;
      raised = h.shellErrors.at(-1) ?? null;
      expect(settled, "the read was authoritative").toBe(true);
      expect(raised).toEqual({
        code: "HUB_UNREACHABLE",
        message: "cancel refused",
        origin: "reconcile",
      });
      // The failure is reconcile-owned: only that one may a later refresh clear.
      const owned = {
        error: { code: "HUB_UNREACHABLE", message: "cancel refused" },
        origin: "reconcile" as const,
      };
      expect(reconcileShellError(before, owned, settled)).toBe(owned);
    });

    it("a SIGNIN_NOT_ACTIVE cancel reconciles instead of swallowing", async () => {
      const h = harness();
      await live(h);
      const id = await awaiting(h);
      const cancelling = h.card.cancel();
      h.reject("signin_cancel", { code: "SIGNIN_NOT_ACTIVE", message: "no active attempt" });
      await Promise.resolve();
      await Promise.resolve();
      expect(h.pending.filter((call) => call.command === "signin_status")).toHaveLength(1);

      h.settle("signin_status", {
        available: true,
        attempt: { attemptId: id, status: "succeeded" },
      });
      await cancelling;
      expect(h.card.state()).toEqual({ status: "succeeded", attemptId: id });
    });

    it("a failed cancel transport surfaces the error and keeps Cancel armed", async () => {
      const h = harness();
      const id = await awaiting(h);
      const cancelling = h.card.cancel();
      h.reject("signin_cancel", { code: "HUB_UNREACHABLE", message: "Hub unreachable: connection refused" });
      await expect(cancelling).resolves.toEqual({
        code: "HUB_UNREACHABLE",
        message: "Hub unreachable: connection refused",
      });
      // The attempt is preserved and the button re-arms for another try.
      expect(h.card.state()).toEqual({
        status: "awaiting_browser",
        attemptId: id,
        authorizeUrl: URL,
      });
      expect(signinCopy(h.card.state()).showCancel).toBe(true);
    });
  });

  describe("fixture journeys", () => {
    const URL = "https://accounts.example.com/authorize?x=1";

    it("success paints starting before the invoke, then a terminal and a manual re-sign-in", async () => {
      const h = harness();
      const first = h.card.start();
      // The `starting` paint lands before `signin_start` leaves the page.
      expect(h.order.slice(0, 2)).toEqual(["render:starting", "invoke:signin_start"]);
      const firstId = h.attemptIdOf("signin_start");
      expect(h.card.state()).toEqual({ status: "starting", attemptId: firstId });

      h.settle("signin_start", startedOk(firstId));
      await first;
      h.card.onFrame({
        type: "signin.attempt",
        attemptId: firstId,
        status: "awaiting_browser",
        authorizeUrl: URL,
      });
      expect(signinCopy(h.card.state())).toMatchObject({
        showCancel: true,
        primaryLabel: "Sign in",
      });
      h.card.onFrame({ type: "signin.attempt", attemptId: firstId, status: "succeeded" });
      expect(h.card.state()).toEqual({ status: "succeeded", attemptId: firstId });
      expect(signinCopy(h.card.state())).toMatchObject({
        primaryLabel: "Re-sign-in",
        showCancel: false,
      });

      const second = h.card.start();
      const secondId = h.attemptIdOf("signin_start");
      expect(secondId).not.toBe(firstId);
      expect(h.card.state()).toEqual({ status: "starting", attemptId: secondId });
      // The settled attempt's late event cannot repaint the new one.
      h.card.onFrame({ type: "signin.attempt", attemptId: firstId, status: "failed" });
      expect(h.card.state()).toEqual({ status: "starting", attemptId: secondId });
      h.settle("signin_start", startedOk(secondId));
      await second;
    });

    it("failure keeps the reason and errorCode and offers a retry", async () => {
      const h = harness();
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      h.settle("signin_start", startedOk(id));
      await started;
      h.card.onFrame({
        type: "signin.attempt",
        attemptId: id,
        status: "awaiting_browser",
        authorizeUrl: URL,
      });
      h.card.onFrame({
        type: "signin.attempt",
        attemptId: id,
        status: "failed",
        reason: "ABNORMAL_EXIT",
        errorCode: "network",
      });
      expect(h.card.state()).toEqual({
        status: "failed",
        attemptId: id,
        reason: "ABNORMAL_EXIT",
        errorCode: "network",
      });
      expect(canRetry(h.card.state())).toBe(true);
      expect(signinCopy(h.card.state()).primaryLabel).toBe("Re-sign-in");

      const retry = h.card.start();
      const nextId = h.attemptIdOf("signin_start");
      expect(nextId).not.toBe(id);
      h.settle("signin_start", startedOk(nextId));
      await retry;
      expect(h.card.state()).toEqual({ status: "starting", attemptId: nextId });
    });

    it("expiry is terminal, retryable and drops the browser wait", async () => {
      const h = harness();
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      h.settle("signin_start", startedOk(id));
      await started;
      h.card.onFrame({
        type: "signin.attempt",
        attemptId: id,
        status: "awaiting_browser",
        authorizeUrl: URL,
      });
      expect(canRetry(h.card.state())).toBe(false);
      h.card.onFrame({ type: "signin.attempt", attemptId: id, status: "expired" });
      expect(h.card.state()).toEqual({ status: "expired", attemptId: id });
      expect(canRetry(h.card.state())).toBe(true);
      expect(signinCopy(h.card.state()).primaryLabel).toBe("Re-sign-in");
    });

    it("cancellation paints cancelling, then the terminal, and retries from there", async () => {
      const h = harness();
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      h.settle("signin_start", startedOk(id));
      await started;
      h.card.onFrame({
        type: "signin.attempt",
        attemptId: id,
        status: "awaiting_browser",
        authorizeUrl: URL,
      });

      const cancelling = h.card.cancel();
      expect(h.attemptIdOf("signin_cancel")).toBe(id);
      h.settle("signin_cancel", { attemptId: id, status: "cancelling" });
      await cancelling;
      expect(h.card.state()).toEqual({ status: "cancelling", attemptId: id });
      expect(canRetry(h.card.state())).toBe(false);
      expect(signinCopy(h.card.state()).showCancel).toBe(false);

      h.card.onFrame({ type: "signin.attempt", attemptId: id, status: "cancelled" });
      expect(h.card.state()).toEqual({ status: "cancelled", attemptId: id });
      expect(canRetry(h.card.state())).toBe(true);
      expect(signinCopy(h.card.state()).primaryLabel).toBe("Re-sign-in");
    });

    it("SIGNIN_BUSY adopts the active attempt and a later retry mints a new id", async () => {
      const h = harness();
      const started = h.card.start();
      const minted = h.attemptIdOf("signin_start");
      h.settle("signin_start", {
        started: false,
        attempt: { attemptId: "busy-1", status: "awaiting_browser", authorizeUrl: URL },
      });
      await started;
      expect(h.card.state()).toEqual({
        status: "awaiting_browser",
        attemptId: "busy-1",
        authorizeUrl: URL,
      });
      expect(h.calls.at(-1)).toEqual({
        command: "signin_start",
        args: { attemptId: minted },
      });

      h.card.onFrame({ type: "signin.attempt", attemptId: "busy-1", status: "succeeded" });
      expect(h.card.state()).toEqual({ status: "succeeded", attemptId: "busy-1" });

      const retry = h.card.start();
      const nextId = h.attemptIdOf("signin_start");
      expect(nextId).not.toBe(minted);
      expect(nextId).not.toBe("busy-1");
      h.settle("signin_start", startedOk(nextId));
      await retry;
    });
  });

  describe("secret boundary", () => {
    const URL = "https://accounts.example.com/authorize?x=1";
    const BEARER = "hub-token-6b1f0e2-secret";
    const CREDENTIALS = "/home/operator/.dsh/credentials.yaml";
    // A Hub answer or frame carrying values the card must never hold or send.
    const hostile = {
      attemptId: "a-1",
      status: "awaiting_browser",
      authorizeUrl: URL,
      accessToken: BEARER,
      refreshToken: BEARER,
      hubBearer: BEARER,
      credentialsPath: CREDENTIALS,
    } as const;
    const leaks = (value: unknown): boolean => {
      const text = JSON.stringify(value) ?? "";
      return (
        text.includes(BEARER) ||
        text.includes(CREDENTIALS) ||
        text.includes("Token") ||
        text.includes("credentialsPath")
      );
    };

    it("token-shaped fields in a start answer or a frame never enter state", async () => {
      const h = harness();
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      h.settle("signin_start", { started: true, attempt: { ...hostile, attemptId: id } });
      await started;
      expect(h.card.state()).toEqual({ status: "awaiting_browser", attemptId: id, authorizeUrl: URL });
      h.card.onFrame({ type: "signin.attempt", ...hostile, attemptId: id });
      expect(leaks(h.card.state())).toBe(false);
      expect(h.card.state()).toEqual({ status: "awaiting_browser", attemptId: id, authorizeUrl: URL });
    });

    it("a busy answer's token-shaped fields never enter state", async () => {
      const h = harness();
      const started = h.card.start();
      h.settle("signin_start", { started: false, attempt: { ...hostile, attemptId: "busy-1" } });
      await started;
      expect(h.card.state()).toEqual({
        status: "awaiting_browser",
        attemptId: "busy-1",
        authorizeUrl: URL,
      });
      expect(leaks(h.card.state())).toBe(false);
    });

    it("reconcile and cancel answers are projected the same way", async () => {
      const h = harness();
      const reconciling = h.card.reconcile();
      h.settle("signin_status", { available: true, attempt: hostile });
      await reconciling;
      expect(h.card.state()).toEqual({ status: "awaiting_browser", attemptId: "a-1", authorizeUrl: URL });
      expect(leaks(h.card.state())).toBe(false);

      const cancelling = h.card.cancel();
      h.settle("signin_cancel", { ...hostile });
      await cancelling;
      expect(leaks(h.card.state())).toBe(false);
    });

    it("every invoked argument carries only the attempt id, never the URL, bearer or credentials", async () => {
      const h = harness();
      const started = h.card.start();
      const id = h.attemptIdOf("signin_start");
      h.settle("signin_start", startedOk(id));
      await started;
      h.card.onFrame({
        type: "signin.attempt",
        attemptId: id,
        status: "awaiting_browser",
        authorizeUrl: URL,
      });
      const cancelling = h.card.cancel();
      h.settle("signin_cancel", { attemptId: id, status: "cancelling" });
      await cancelling;
      const reconciling = h.card.reconcile();
      h.settle("signin_status", { available: true, attempt: null });
      await reconciling;

      expect(h.calls.map((call) => call.command)).toEqual([
        "signin_start",
        "signin_cancel",
        "signin_status",
      ]);
      expect(Object.keys(h.calls[0]!.args ?? {})).toEqual(["attemptId"]);
      expect(Object.keys(h.calls[1]!.args ?? {})).toEqual(["attemptId"]);
      expect(h.calls[2]!.args).toBeUndefined();
      const serialized = JSON.stringify(h.calls);
      expect(serialized).not.toContain(URL);
      expect(serialized).not.toContain(BEARER);
      expect(serialized).not.toContain(CREDENTIALS);
      expect(serialized).not.toContain("authorizeUrl");
    });
  });
});

describe("page lifecycle", () => {
  const URL = "https://accounts.example.com/authorize?x=1";
  const BEARER = "hub-token-6b1f0e2-secret";
  type EpochGlobal = { __MSTAR_DOC_EPOCH__?: number };

  interface PageCall {
    readonly command: string;
    readonly args: Record<string, unknown> | undefined;
  }

  interface PageWindow {
    addEventListener(type: "pagehide" | "beforeunload", listener: () => void): void;
  }

  interface PageOptions {
    /** Held until the test lets the native subscribe return. */
    readonly subscribeGate?: Promise<void>;
    /** Held until the test lets the restore snapshot answer. */
    readonly statusGate?: Promise<void>;
    /** Per-call gates for `signin_status`, overriding `statusGate`. */
    readonly statusGates?: Array<Promise<void>>;
    /** Per-call answers for `signin_status`, overriding the fixed snapshot. */
    readonly statusReplies?: Array<{ available: boolean; attempt: unknown }>;
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  async function until(check: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (check()) return;
      await Promise.resolve();
    }
    throw new Error("the expected state never arrived");
  }

  // The page exactly as `main.ts` wires it: one card and one refresh flow, both
  // on the same IPC surface, every summary frame feeding the card first and the
  // flow second, the card's liveness read from the flow, and the navigation
  // hooks registered through the page's own `onLeave`.
  function pageHarness(
    snapshot: { available: boolean; attempt: unknown },
    options: PageOptions = {},
  ) {
    const calls: PageCall[] = [];
    const renders: SigninState[] = [];
    const listeners = new Map<string, Array<() => void>>();
    const pageWindow: PageWindow = {
      addEventListener: (type, listener) => {
        listeners.set(type, [...(listeners.get(type) ?? []), listener]);
      },
    };
    let lastEvent: string | null = null;
    let sink: ((frame: HubEventFrame) => void) | null = null;
    let nextGeneration = 0;
    let statusCalls = 0;
    let flow: RefreshFlow;
    const card = createSigninCard({
      invoke: async (command, args) => {
        calls.push({ command, args });
        if (command !== "signin_status") throw new Error(`unexpected sign-in command: ${command}`);
        const index = statusCalls;
        statusCalls += 1;
        await (options.statusGates?.[index] ?? options.statusGate);
        return options.statusReplies?.[index] ?? snapshot;
      },
      render: (state) => renders.push(state),
      isLive: () => !flow.state().disposed,
    });
    flow = createRefreshFlow({
      invoke: async (command, args) => {
        calls.push({ command, args });
        switch (command) {
          case "read_hub_token":
            return { configured: true };
          case "ping_hub":
            return { origin: "127.0.0.1:4270", latencyMs: 1 };
          case "subscribe_hub_events":
            await options.subscribeGate;
            nextGeneration += 1;
            return nextGeneration;
          case "unsubscribe_hub_events":
            return null;
          case "probe_env":
            return { ok: true, probes: [] };
          default:
            throw new Error(`unexpected command: ${command}`);
        }
      },
      openChannel: (onFrame) => {
        sink = (frame) => {
          card.onFrame(frame.event);
          onFrame(frame);
        };
        return "channel";
      },
      showStatus: (_configured, _ping, _tokenError, event) => {
        lastEvent = event;
      },
      showPanel: () => {},
      rows: () => [],
      reconcile: (generation) => card.reconcile(generation),
    });
    onLeave(pageWindow, () => void flow.dispose());
    return {
      card,
      flow,
      calls,
      renders,
      emit: (event: SigninEvent) => sink?.({ seq: 1, event }),
      navigate: (type: "pagehide" | "beforeunload") => {
        for (const listener of listeners.get(type) ?? []) listener();
      },
      lastEvent: () => lastEvent,
    };
  }

  function withEpoch<T>(run: () => Promise<T>): Promise<T> {
    (globalThis as EpochGlobal).__MSTAR_DOC_EPOCH__ = 1;
    return run().finally(() => {
      delete (globalThis as EpochGlobal).__MSTAR_DOC_EPOCH__;
    });
  }

  it("a reload restores through signin_status and never opens a browser", () =>
    withEpoch(async () => {
      const h = pageHarness({
        available: true,
        attempt: {
          attemptId: "a-7",
          status: "awaiting_browser",
          authorizeUrl: URL,
          accessToken: BEARER,
          credentialsPath: "/home/operator/.dsh/credentials.yaml",
        },
      });
      await h.flow.refresh();
      expect(h.card.state()).toEqual({
        status: "awaiting_browser",
        attemptId: "a-7",
        authorizeUrl: URL,
      });
      expect(h.calls.map((call) => call.command)).toEqual([
        "read_hub_token",
        "ping_hub",
        "subscribe_hub_events",
        "signin_status",
        "probe_env",
      ]);
      // The desktop has no opener, and no argument carries the URL or the
      // bearer the page must not touch.
      expect(h.calls.some((call) => /open|browser|url/i.test(call.command))).toBe(false);
      const serialized = JSON.stringify(h.calls);
      expect(serialized).not.toContain(URL);
      expect(serialized).not.toContain(BEARER);
      expect(serialized).not.toContain("authorizeUrl");
    }));

  it("overlapping refreshes share one ready-socket restore", () =>
    withEpoch(async () => {
      const subscribeGate = deferred<void>();
      const statusGate = deferred<void>();
      const h = pageHarness(
        {
          available: true,
          attempt: { attemptId: "a-7", status: "awaiting_browser", authorizeUrl: URL },
        },
        { subscribeGate: subscribeGate.promise, statusGate: statusGate.promise },
      );
      const first = h.flow.refresh();
      await until(() => h.calls.some((call) => call.command === "subscribe_hub_events"));
      // A refresh clicked while the first is still attaching must wait for the
      // same readiness, not fetch a snapshot of its own.
      const second = h.flow.refresh();
      // Long enough for the second refresh to reach a restore if it were not
      // waiting for the same attachment.
      for (let tick = 0; tick < 50; tick += 1) await Promise.resolve();
      expect(h.calls.filter((call) => call.command === "signin_status")).toHaveLength(0);

      subscribeGate.resolve();
      await until(
        () => h.calls.filter((call) => call.command === "signin_status").length === 1,
      );
      // Both refreshes joined the same restore; it is still one snapshot.
      await Promise.resolve();
      expect(h.calls.filter((call) => call.command === "signin_status")).toHaveLength(1);
      statusGate.resolve();
      await Promise.all([first, second]);
      expect(h.calls.filter((call) => call.command === "subscribe_hub_events")).toHaveLength(1);
      expect(h.calls.filter((call) => call.command === "signin_status")).toHaveLength(1);
      expect(h.card.state()).toEqual({
        status: "awaiting_browser",
        attemptId: "a-7",
        authorizeUrl: URL,
      });
    }));

  it("a replacement stream gets a new restore and discards the old reply", () =>
    withEpoch(async () => {
      const firstStatus = deferred<void>();
      const secondStatus = deferred<void>();
      const h = pageHarness(
        { available: true, attempt: null },
        {
          statusGates: [firstStatus.promise, secondStatus.promise],
          statusReplies: [
            {
              available: true,
              attempt: { attemptId: "a-1", status: "awaiting_browser", authorizeUrl: URL },
            },
            { available: true, attempt: { attemptId: "a-2", status: "succeeded" } },
          ],
        },
      );
      const first = h.flow.refresh();
      await until(() => h.calls.filter((call) => call.command === "signin_status").length === 1);

      // The socket drops and a replacement attaches while the first reply is
      // still held; the new stream must not join the old generation's restore.
      h.emit({ type: "hub.disconnected" });
      const second = h.flow.refresh();
      await until(() => h.calls.filter((call) => call.command === "signin_status").length === 2);
      expect(h.calls.filter((call) => call.command === "subscribe_hub_events")).toHaveLength(2);

      secondStatus.resolve();
      await second;
      expect(h.card.state()).toEqual({ status: "succeeded", attemptId: "a-2" });

      // The old stream's late answer cannot repaint the replacement stream.
      firstStatus.resolve();
      await first;
      expect(h.card.state()).toEqual({ status: "succeeded", attemptId: "a-2" });
    }));

  it("a live frame reaches the card and the flow, and navigation disposes the page", () =>
    withEpoch(async () => {
      const h = pageHarness({
        available: true,
        attempt: { attemptId: "a-7", status: "awaiting_browser", authorizeUrl: URL },
      });
      await h.flow.refresh();

      // The page's own wiring: one frame feeds the card and the refresh flow.
      h.emit({ type: "signin.attempt", attemptId: "a-7", status: "succeeded" });
      expect(h.card.state()).toEqual({ status: "succeeded", attemptId: "a-7" });
      expect(h.lastEvent()).toBe("signin.attempt");

      const settled = h.card.state();
      h.navigate("pagehide");
      expect(h.flow.state().disposed, "the pagehide hook disposes the flow").toBe(true);
      await h.flow.dispose();
      const sent = h.calls.length;
      const painted = h.renders.length;

      // A late frame is ignored on both sides, the second hook is a no-op, and
      // no late restore can invoke anything.
      h.emit({ type: "signin.attempt", attemptId: "a-7", status: "failed" });
      h.navigate("beforeunload");
      await h.card.reconcile();
      await h.card.start();
      await h.card.cancel();
      await h.flow.dispose();
      expect(h.card.state()).toBe(settled);
      expect(h.calls).toHaveLength(sent);
      expect(h.renders).toHaveLength(painted);
      expect(h.lastEvent()).toBe("signin.attempt");
      expect(
        h.calls.filter((call) => call.command === "unsubscribe_hub_events"),
        "one retirement for one navigation, however many hooks fire",
      ).toHaveLength(1);
    }));
});
