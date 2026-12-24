import { describe, expect, it } from "vitest";
import {
  EXTERNAL_BRAIN_REFUSAL_CODES,
  type ExternalBrainRefusalCode,
  type ExternalBrainResult,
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
