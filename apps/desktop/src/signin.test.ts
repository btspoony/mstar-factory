import { describe, expect, it } from "vitest";

import {
  attemptState,
  canRetry,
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
    for (const status of [
      "starting",
      "awaiting_browser",
      "cancelling",
      "succeeded",
      "cancelled",
      "expired",
      "failed",
    ] as const) {
      const next = reduceSignin(awaiting, attemptEvent({ status }));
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
