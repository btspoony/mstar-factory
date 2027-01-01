import { describe, expect, it } from "vitest";
import {
  EXTERNAL_BRAIN_REFUSAL_CODES,
  type ExternalBrainRefusalCode,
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
});
