import { describe, expect, it } from "vitest";
import { SPEC_REFACTOR_PRESET, createCharter, parsePipeline, validateCharter } from "./charter.js";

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

  it("never echoes the rejected input into the error", () => {
    const secret = "ghp_doNotEchoThisTokenValue";
    const parsed = parsePipeline(secret);

    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error.message).not.toContain(secret);
    expect(JSON.stringify(parsed.error.details)).not.toContain(secret);
  });
});

describe("createCharter", () => {
  it("defaults the omitted switches to false", () => {
    const created = createCharter({ pipeline: "standard-feature", verifyProfile: "full" });

    expect(created).toEqual({
      ok: true,
      value: {
        pipeline: "standard-feature",
        requirePrototype: false,
        verifyProfile: "full",
        mindcoreReview: false,
      },
    });
  });

  it("keeps the switches it was given", () => {
    const created = createCharter({
      pipeline: "compete-and-pick",
      requirePrototype: true,
      verifyProfile: "fast",
      mindcoreReview: true,
    });

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.requirePrototype).toBe(true);
    expect(created.value.mindcoreReview).toBe(true);
  });

  it("refuses quick-fix with a required prototype", () => {
    const created = createCharter({
      pipeline: "quick-fix",
      requirePrototype: true,
      verifyProfile: "fast",
    });

    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error.code).toBe("CHARTER_INVALID");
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
