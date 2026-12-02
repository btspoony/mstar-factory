import { err, ok, type Result } from "./errors.ts";

export type Pipeline = "quick-fix" | "standard-feature" | "compete-and-pick";

export interface Charter {
  readonly pipeline: Pipeline;
  readonly requirePrototype: boolean;
  readonly verifyProfile: "fast" | "full";
  readonly mindcoreReview: boolean;
}

export const SPEC_REFACTOR_PRESET: Readonly<Charter> = {
  pipeline: "standard-feature",
  requirePrototype: true,
  verifyProfile: "full",
  mindcoreReview: false,
};

const PIPELINES: readonly Pipeline[] = ["quick-fix", "standard-feature", "compete-and-pick"];

export function parsePipeline(value: string): Result<Pipeline> {
  const pipeline = PIPELINES.find((candidate) => candidate === value);
  if (pipeline === undefined) {
    // The rejected value may be a mistyped secret; neither message nor details echo it.
    return err("CHARTER_INVALID", "unknown pipeline", { field: "pipeline" });
  }
  return ok(pipeline);
}

export interface CharterInput {
  readonly pipeline: Pipeline;
  readonly verifyProfile: "fast" | "full";
  readonly requirePrototype?: boolean;
  readonly mindcoreReview?: boolean;
}

/** The only way to build a Charter from caller input: omitted switches take their `false` default. */
export function createCharter(input: CharterInput): Result<Charter> {
  return validateCharter({
    pipeline: input.pipeline,
    requirePrototype: input.requirePrototype ?? false,
    verifyProfile: input.verifyProfile,
    mindcoreReview: input.mindcoreReview ?? false,
  });
}

export function validateCharter(charter: Charter): Result<Charter> {
  if (charter.pipeline === "quick-fix" && charter.requirePrototype) {
    return err("CHARTER_INVALID", "quick-fix cannot require a prototype", {
      pipeline: charter.pipeline,
    });
  }
  return ok(charter);
}
