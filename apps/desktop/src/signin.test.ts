import { describe, expect, it } from "vitest";

import {
  attemptState,
  canRetry,
  createSigninCard,
  reduceSignin,
  signinCopy,
  type SigninEvent,
  type SigninState,
} from "./signin.ts";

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

  function harness() {
    const renders: SigninState[] = [];
    const pending: Pending[] = [];
    let live = true;
    const card = createSigninCard({
      invoke: (command, args) =>
        new Promise<unknown>((resolve, reject) => {
          pending.push({ command, args, resolve, reject });
        }),
      render: (state) => renders.push(state),
      isLive: () => live,
    });
    const settle = (command: string, value: unknown): void => {
      const index = pending.findIndex((each) => each.command === command);
      expect(index, `a pending ${command}`).toBeGreaterThanOrEqual(0);
      pending.splice(index, 1)[0]!.resolve(value);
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
      settle,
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

  it("a signin_start refusal returns the shell error and repaints idle", async () => {
    const h = harness();
    const started = h.card.start();
    h.pending
      .splice(0, 1)[0]!
      .reject({ code: "HUB_UNREACHABLE", message: "Hub unreachable: connection refused" });
    await expect(started).resolves.toEqual({
      code: "HUB_UNREACHABLE",
      message: "Hub unreachable: connection refused",
    });
    expect(h.card.state()).toEqual({ status: "idle" });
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
});
