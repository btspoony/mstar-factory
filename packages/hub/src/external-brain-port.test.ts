import { describe, expect, expectTypeOf, it } from "vitest";
import {
  EXTERNAL_BRAIN_REFUSAL_CODES,
  type ExternalBrainFrame,
  type ExternalBrainRecoveryClass,
  type ExternalBrainRefusalCode,
  type ExternalBrainResult,
  type ExternalBrainSession,
  type ExternalBrainTrustFailureReason,
  type ExternalBrainUsage,
} from "./external-brain-port.ts";

const REFUSAL_CODES = [
  "HOST_AUTH_UNAVAILABLE",
  "UNSUPPORTED",
  "TIMEOUT",
  "CANCELLED",
  "NOT_INSTALLED",
  "PROBE_FAILED",
  "PROVIDER_FAILED",
  "INVALID_REQUEST",
  "RATE_LIMITED",
  "QUOTA_EXCEEDED",
  "MODEL_NOT_FOUND",
  "CONTEXT_OVERFLOW",
] as const satisfies readonly ExternalBrainRefusalCode[];

describe("ExternalBrain contract", () => {
  it("keeps the runtime refusal list exhaustive over the closed code set", () => {
    expect([...EXTERNAL_BRAIN_REFUSAL_CODES].sort()).toEqual([...REFUSAL_CODES].sort());
    expect(EXTERNAL_BRAIN_REFUSAL_CODES).toHaveLength(REFUSAL_CODES.length);
  });

  it("locks the exported result, usage, frame and session shapes", () => {
    expectTypeOf<Extract<ExternalBrainResult<never>, { ok: false }>>().toEqualTypeOf<{
      readonly ok: false;
      readonly code: ExternalBrainRefusalCode;
      readonly message: string;
      readonly promptDispatched?: boolean;
      readonly retryable?: boolean;
      readonly recoveryClass?: ExternalBrainRecoveryClass;
      readonly trustReason?: ExternalBrainTrustFailureReason;
    }>();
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
    expectTypeOf<Extract<ExternalBrainFrame, { kind: "tool_call_update" }>>().toMatchTypeOf<{
      readonly isError?: boolean;
      readonly exitCode?: number;
      readonly diff?: string;
    }>();
    expectTypeOf<ExternalBrainSession["steer"]>().toEqualTypeOf<
      ((prompt: string) => Promise<ExternalBrainResult<{ readonly sent: boolean }>>) | undefined
    >();
    expectTypeOf<ExternalBrainSession["resumeToken"]>().toEqualTypeOf<(() => string | null) | undefined>();
  });
});
