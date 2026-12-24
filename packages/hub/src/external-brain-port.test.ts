import { describe, expect, it } from "vitest";
import {
  EXTERNAL_BRAIN_REFUSAL_CODES,
  type ExternalBrainFrame,
  type ExternalBrainPort,
  type ExternalBrainReclaimProof,
  type ExternalBrainRefusalCode,
  type ExternalBrainResult,
  type ExternalBrainSession,
  type ExternalBrainTarget,
  type ExternalBrainUsage,
} from "./external-brain-port.ts";

const TARGET: ExternalBrainTarget = { id: "fixture-brain", executable: "/opt/fixture-brain" };

const USAGE: ExternalBrainUsage = {
  inputTokens: 12,
  cacheReadTokens: null,
  cacheWriteTokens: 0,
  outputTokens: 7,
};

const FRAMES: readonly ExternalBrainFrame[] = [
  { kind: "text", text: "hello" },
  { kind: "thought", text: "planning" },
  { kind: "tool_call", callId: "call-1", name: "read", input: { path: "a" } },
  { kind: "tool_call_update", callId: "call-1", status: "completed", output: "done", usage: USAGE },
  { kind: "status", status: "done", detail: "turn finished" },
];

interface FakeSessionState {
  readonly prompts: string[];
  readonly signals: (AbortSignal | undefined)[];
  cancelled: number;
  closed: number;
}

function fakeSession(
  frames: readonly ExternalBrainFrame[],
  proof: ExternalBrainReclaimProof,
): { session: ExternalBrainSession; state: FakeSessionState } {
  const state: FakeSessionState = { prompts: [], signals: [], cancelled: 0, closed: 0 };
  const session: ExternalBrainSession = {
    async turn(prompt, onFrame, signal) {
      state.prompts.push(prompt);
      state.signals.push(signal);
      for (const frame of frames) onFrame(frame);
      return { ok: true, value: undefined };
    },
    cancel() {
      state.cancelled += 1;
    },
    async close() {
      state.closed += 1;
      return proof;
    },
  };
  return { session, state };
}

describe("ExternalBrainPort contract", () => {
  it("forwards discovery, probe and open requests to the adapter", async () => {
    const { session } = fakeSession([], { pgid: 101, treeState: "gone" });
    const seen: string[] = [];
    const port: ExternalBrainPort = {
      async discover(input) {
        seen.push(`discover:${String(input?.loginShell)}`);
        return { ok: true, value: [TARGET] };
      },
      async probe(target) {
        seen.push(`probe:${target.id}`);
        return { ok: true, value: undefined };
      },
      async openSession(request) {
        seen.push(`open:${request.target.id}:${request.model ?? "default"}`);
        return { ok: true, value: session };
      },
    };

    await expect(port.discover({ loginShell: true })).resolves.toEqual({ ok: true, value: [TARGET] });
    await expect(port.probe(TARGET)).resolves.toEqual({ ok: true, value: undefined });
    const opened = await port.openSession({ target: TARGET, model: "fixture-model" });

    expect(seen).toEqual(["discover:true", "probe:fixture-brain", "open:fixture-brain:fixture-model"]);
    expect(opened.ok).toBe(true);
    if (opened.ok) expect(opened.value).toBe(session);
  });

  it("propagates typed refusals instead of throwing", async () => {
    const port: ExternalBrainPort = {
      async discover() {
        return { ok: false, code: "NOT_INSTALLED", message: "no brain on this host" };
      },
      async probe() {
        return { ok: false, code: "HOST_AUTH_UNAVAILABLE", message: "host auth is not available" };
      },
      async openSession() {
        return { ok: false, code: "INVALID_REQUEST", message: "target is missing" };
      },
    };

    const discovered = await port.discover();
    expect(discovered).toEqual({ ok: false, code: "NOT_INSTALLED", message: "no brain on this host" });
    if (!discovered.ok) expect(discovered.code).toBe("NOT_INSTALLED");

    const probed = await port.probe(TARGET);
    expect(probed.ok).toBe(false);
    if (!probed.ok) expect(probed.code).toBe("HOST_AUTH_UNAVAILABLE");

    const opened = await port.openSession({ target: TARGET });
    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.code).toBe("INVALID_REQUEST");
  });
});

describe("ExternalBrainSession contract", () => {
  it("dispatches text, thought, tool_call, tool_call_update and status frames in order", async () => {
    const { session } = fakeSession(FRAMES, { pgid: 4242, treeState: "gone" });
    const received: ExternalBrainFrame[] = [];

    const outcome = await session.turn("wake", (frame) => received.push(frame));

    expect(outcome).toEqual({ ok: true, value: undefined });
    expect(received).toEqual(FRAMES);
    expect(received.map((frame) => frame.kind)).toEqual([
      "text",
      "thought",
      "tool_call",
      "tool_call_update",
      "status",
    ]);
  });

  it("passes the optional usage report through unchanged", async () => {
    const withUsage: ExternalBrainFrame = { kind: "text", text: "done", usage: USAGE };
    const withoutUsage: ExternalBrainFrame = { kind: "text", text: "next" };
    const { session } = fakeSession([withUsage, withoutUsage], { pgid: null, treeState: null });
    const received: ExternalBrainFrame[] = [];

    await session.turn("wake", (frame) => received.push(frame));

    expect(received).toHaveLength(2);
    expect(received[0]?.usage).toEqual(USAGE);
    expect(received[1] === undefined || "usage" in received[1]).toBe(false);
  });

  it("forwards the abort signal and lets the caller cancel the in-flight turn", async () => {
    const { session, state } = fakeSession([], { pgid: 77, treeState: "alive" });
    const controller = new AbortController();

    await session.turn("stop me", () => {}, controller.signal);
    session.cancel();

    expect(state.prompts).toEqual(["stop me"]);
    expect(state.signals[0]).toBe(controller.signal);
    expect(state.cancelled).toBe(1);
  });

  it("closes once and returns the reclaim proof for gone, alive, unverified and no process", async () => {
    const gone = fakeSession([], { pgid: 4242, treeState: "gone" });
    await expect(gone.session.close()).resolves.toEqual({ pgid: 4242, treeState: "gone" });
    expect(gone.state.closed).toBe(1);

    await expect(fakeSession([], { pgid: 4242, treeState: "alive" }).session.close()).resolves.toEqual({
      pgid: 4242,
      treeState: "alive",
    });
    await expect(fakeSession([], { pgid: 4242, treeState: "unverified" }).session.close()).resolves.toEqual({
      pgid: 4242,
      treeState: "unverified",
    });
    await expect(fakeSession([], { pgid: null, treeState: null }).session.close()).resolves.toEqual({
      pgid: null,
      treeState: null,
    });
  });
});

describe("ExternalBrainRefusalCode", () => {
  const messages: Record<ExternalBrainRefusalCode, string> = {
    HOST_AUTH_UNAVAILABLE: "host auth is not available",
    UNSUPPORTED: "operation is unsupported",
    TIMEOUT: "turn timed out",
    CANCELLED: "turn was cancelled",
    NOT_INSTALLED: "external brain is not installed",
    PROBE_FAILED: "probe failed",
    PROVIDER_FAILED: "provider failed",
    INVALID_REQUEST: "request is invalid",
  };

  it("constructs every refusal code and keeps the runtime list exhaustive", () => {
    expect([...EXTERNAL_BRAIN_REFUSAL_CODES].sort()).toEqual(Object.keys(messages).sort());

    for (const code of EXTERNAL_BRAIN_REFUSAL_CODES) {
      const refusal: ExternalBrainResult<never> = { ok: false, code, message: messages[code] };
      expect(refusal.ok).toBe(false);
      if (!refusal.ok) {
        expect(refusal.code).toBe(code);
        expect(refusal.message).toBe(messages[code]);
      }
    }

    // Record<ExternalBrainRefusalCode, string> above makes a missing or extra code a compile error.
    for (const code of EXTERNAL_BRAIN_REFUSAL_CODES) expect(messages[code].length).toBeGreaterThan(0);
  });
});
