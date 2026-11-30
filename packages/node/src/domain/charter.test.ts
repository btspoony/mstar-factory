import { describe, expect, it } from "vitest";
import { SPEC_REFACTOR_PRESET, parsePipeline, validateCharter } from "./charter.js";

describe("parsePipeline", () => {
  it("accepts each pipeline value", () => {
    for (const pipeline of ["quick-fix", "standard-feature", "compete-and-pick"]) {
      const parsed = parsePipeline(pipeline);
      expect(parsed).toEqual({ ok: true, value: pipeline });
    }
  });

  it("refuses spec-refactor, which is a preset and not a pipeline", () => {
    const parsed = parsePipeline("spec-refactor");

    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error.code).toBe("CHARTER_INVALID");
  });

  it("refuses anything else", () => {
    const parsed = parsePipeline("nonsense");

    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error.code).toBe("CHARTER_INVALID");
  });
});

describe("validateCharter", () => {
  it("refuses quick-fix with a required prototype", () => {
    const validated = validateCharter({
      pipeline: "quick-fix",
      requirePrototype: true,
      verifyProfile: "fast",
      mindcoreReview: false,
    });

    expect(validated.ok).toBe(false);
    if (validated.ok) return;
    expect(validated.error.code).toBe("CHARTER_INVALID");
  });

  it("accepts quick-fix without a prototype", () => {
    const charter = {
      pipeline: "quick-fix",
      requirePrototype: false,
      verifyProfile: "fast",
      mindcoreReview: false,
    } as const;

    expect(validateCharter(charter)).toEqual({ ok: true, value: charter });
  });

  it("accepts the spec-refactor preset", () => {
    expect(validateCharter(SPEC_REFACTOR_PRESET)).toEqual({ ok: true, value: SPEC_REFACTOR_PRESET });
  });
});

describe("SPEC_REFACTOR_PRESET", () => {
  it("is standard-feature with a prototype, full verification and inert mindcore review", () => {
    expect(SPEC_REFACTOR_PRESET.pipeline).toBe("standard-feature");
    expect(SPEC_REFACTOR_PRESET.requirePrototype).toBe(true);
    expect(SPEC_REFACTOR_PRESET.verifyProfile).toBe("full");
    expect(SPEC_REFACTOR_PRESET.mindcoreReview).toBe(false);
  });
});
