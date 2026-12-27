import { describe, expect, expectTypeOf, it } from "vitest";
import {
  EXTERNAL_BRAIN_REFUSAL_CODES,
  type ExternalBrainFrame,
  type ExternalBrainRefusalCode,
  type ExternalBrainResult,
  type ExternalBrainSession,
  type ExternalBrainUsage,
} from "./external-brain-port.ts";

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
    RATE_LIMITED: "rate limited",
    QUOTA_EXCEEDED: "quota exceeded",
    MODEL_NOT_FOUND: "model not found",
    CONTEXT_OVERFLOW: "context overflow",
  };

  it("constructs every refusal code and keeps the runtime list exhaustive", () => {
    expect([...EXTERNAL_BRAIN_REFUSAL_CODES].sort()).toEqual(Object.keys(messages).sort());
    expect(EXTERNAL_BRAIN_REFUSAL_CODES).toHaveLength(12);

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

  it("carries optional promptDispatched and retryable on failure results", () => {
    const detailed: ExternalBrainResult<never> = {
      ok: false,
      code: "RATE_LIMITED",
      message: messages.RATE_LIMITED,
      promptDispatched: true,
      retryable: true,
    };
    expect(detailed).toEqual({
      ok: false,
      code: "RATE_LIMITED",
      message: "rate limited",
      promptDispatched: true,
      retryable: true,
    });
    expectTypeOf<Extract<ExternalBrainResult<never>, { ok: false }>>().toEqualTypeOf<{
      readonly ok: false;
      readonly code: ExternalBrainRefusalCode;
      readonly message: string;
      readonly promptDispatched?: boolean;
      readonly retryable?: boolean;
    }>();
  });
});

describe("ExternalBrain contract extensions", () => {
  it("keeps all eight usage fields nullable numbers", () => {
    expectTypeOf<ExternalBrainUsage>().toEqualTypeOf<{
      readonly inputTokens: number | null;
      readonly cacheReadTokens: number | null;
      readonly cacheWriteTokens: number | null;
      readonly outputTokens: number | null;
      readonly reasoningTokens: number | null;
      readonly costUsd: number | null;
      readonly contextWindowUsed: number | null;
      readonly contextWindowSize: number | null;
    }>();
    const honest: ExternalBrainUsage = {
      inputTokens: 10,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: 4,
      reasoningTokens: null,
      costUsd: null,
      contextWindowUsed: null,
      contextWindowSize: null,
    };
    expect(honest.reasoningTokens).toBeNull();
  });

  it("accepts optional structured tool_call_update fields", () => {
    const frame: ExternalBrainFrame = {
      kind: "tool_call_update",
      callId: "call-1",
      status: "failed",
      output: "boom",
      isError: true,
      exitCode: 2,
      diff: "@@ -1 +1 @@",
    };
    expectTypeOf<Extract<ExternalBrainFrame, { kind: "tool_call_update" }>>().toMatchTypeOf<{
      readonly isError?: boolean;
      readonly exitCode?: number;
      readonly diff?: string;
    }>();
    expect(frame.kind).toBe("tool_call_update");
  });

  it("accepts optional steer and resumeToken on sessions", () => {
    expectTypeOf<ExternalBrainSession["steer"]>().toEqualTypeOf<
      ((prompt: string) => Promise<ExternalBrainResult<{ readonly sent: boolean }>>) | undefined
    >();
    expectTypeOf<ExternalBrainSession["resumeToken"]>().toEqualTypeOf<(() => string | null) | undefined>();
  });
});
