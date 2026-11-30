import { err, ok, type Result } from "./errors.js";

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
    return err("CHARTER_INVALID", `unknown pipeline: ${value}`, { pipeline: value });
  }
  return ok(pipeline);
}

export function validateCharter(charter: Charter): Result<Charter> {
  if (charter.pipeline === "quick-fix" && charter.requirePrototype) {
    return err("CHARTER_INVALID", "quick-fix cannot require a prototype", {
      pipeline: charter.pipeline,
    });
  }
  return ok(charter);
}
