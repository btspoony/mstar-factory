import type { ArchiveKind } from "@mstar-factory/node";
import { markerCollisions } from "./framing.ts";
import { BASELINE_END, STANDING_END, composeFirstInput } from "./layout.ts";

/** The frozen standing text: the only content of an Identity snapshot (compass D14, the Working Set decision). */
export const FOREMAN_STANDING = [
  "You are the factory foreman.",
  "Standing rule 01: the frozen baseline is the first bytes of every first input; the turn's own input follows the baseline marker.",
  "Standing rule 02: admitted history is appended, never replaced; the timeline lines below are that history.",
  "Standing rule 03: no shell, filesystem write, subagent dispatch or workflow control is enabled; answer in plain text.",
].join("\n");

/** Limit of the composed first input, measured on its JSON string payload (the two quotes included), in UTF-8 bytes. */
export const WORKING_SET_LIMIT_BYTES = 128 * 1024;

/** The growth bound seeds, owned here: the seal threshold and the hard admission ceiling are one arithmetic. */
export const EPISODE_GROWTH_BOUND_BYTES = 524_288;
export const EPISODE_RESERVED_MARGIN_BYTES = 32_768;

/** The resident projection's hard ceiling: the growth bound plus the reserved margin a fresh episode may admit. */
export const EPISODE_WORKING_SET_LIMIT_BYTES = EPISODE_GROWTH_BOUND_BYTES + EPISODE_RESERVED_MARGIN_BYTES;

export interface WorkingSetInput {
  /** The Identity snapshot's standing text. */
  readonly standing: string;
  /** Replayed Archive rows in ascending `sequence` order. */
  readonly timeline: readonly { readonly sequence: number; readonly kind: ArchiveKind; readonly text: string }[];
  readonly event: "cell.ready";
  readonly cellId: string;
}

export type UnmeasurableReason = "marker-collision" | "malformed-snapshot";

/** `bytes` is always `Buffer.byteLength(JSON.stringify(firstInput), "utf8")`: the JSON-escaped payload, never the raw input length. */
export type WorkingSetMeasure =
  | { readonly ok: true; readonly firstInput: string; readonly bytes: number }
  | { readonly ok: false; readonly refusal: "unmeasurable"; readonly reason: UnmeasurableReason }
  | { readonly ok: false; readonly refusal: "over-bound"; readonly bytes: number; readonly limit: number };

export function measureWorkingSet(input: WorkingSetInput): WorkingSetMeasure {
  if (typeof input.standing !== "string" || input.standing.length === 0) {
    return { ok: false, refusal: "unmeasurable", reason: "malformed-snapshot" };
  }
  const eventLine = `event: ${input.event} cell ${input.cellId}`;
  const turn = [
    ...input.timeline.map((row) => {
      const prefix = `timeline ${row.sequence} ${row.kind}: `;
      return prefix + row.text.replaceAll("\n", "\n" + prefix);
    }),
    eventLine,
  ].join("\n");
  const firstInput = composeFirstInput({ baseline: input.standing + STANDING_END, turn });
  // Detect collisions in caller text: the composer's own markers always occur once in firstInput.
  const callerText = input.standing + "\n" + input.timeline.map((row) => row.text).join("\n");
  if (
    markerCollisions(callerText).length > 0 ||
    firstInput.split("[standing end]").length !== 2 ||
    firstInput.split("[baseline end]").length !== 2
  ) {
    return { ok: false, refusal: "unmeasurable", reason: "marker-collision" };
  }
  const bytes = Buffer.byteLength(JSON.stringify(firstInput), "utf8");
  if (bytes > WORKING_SET_LIMIT_BYTES) {
    return { ok: false, refusal: "over-bound", bytes, limit: WORKING_SET_LIMIT_BYTES };
  }
  return { ok: true, firstInput, bytes };
}

export interface EpisodeWorkingSetInput {
  readonly standing: string;
  /** Tail rows already selected under the byte budget, oldest first. */
  readonly tail: readonly { readonly sequence: number; readonly kind: ArchiveKind; readonly text: string }[];
  /** Text admitted so far in this episode, in order. */
  readonly admitted: readonly string[];
  readonly candidate: string;
}

export type EpisodeWorkingSetMeasure =
  | { readonly ok: true; readonly baseline: string; readonly bytes: number }
  | { readonly ok: false; readonly refusal: "unmeasurable"; readonly reason: UnmeasurableReason }
  | { readonly ok: false; readonly refusal: "over-bound"; readonly bytes: number; readonly limit: number };

/** `standing` + `STANDING_END` + the tail lines, each prefixed with its `sequence` and `kind`. */
export function composeEpisodeBaseline(input: Pick<EpisodeWorkingSetInput, "standing" | "tail">): string {
  const lines = input.tail.map((row) => {
    const prefix = `timeline ${row.sequence} ${row.kind}: `;
    return prefix + row.text.replaceAll("\n", "\n" + prefix);
  });
  return input.standing + STANDING_END + lines.join("\n");
}

/** Measures the would-be-resent projection: baseline, admitted text and the candidate, JSON-serialized, in UTF-8 bytes. Reads no counter. */
export function measureEpisodeWorkingSet(input: EpisodeWorkingSetInput): EpisodeWorkingSetMeasure {
  if (typeof input.standing !== "string" || input.standing.length === 0) {
    return { ok: false, refusal: "unmeasurable", reason: "malformed-snapshot" };
  }
  const baseline = composeEpisodeBaseline(input);
  const callerText = [
    input.standing,
    ...input.tail.map((row) => row.text),
    ...input.admitted,
    input.candidate,
  ].join("\n");
  if (markerCollisions(callerText).length > 0) {
    return { ok: false, refusal: "unmeasurable", reason: "marker-collision" };
  }
  const bytes = Buffer.byteLength(
    JSON.stringify({ baseline, admitted: input.admitted, candidate: input.candidate }),
    "utf8",
  );
  if (bytes > EPISODE_WORKING_SET_LIMIT_BYTES) {
    return { ok: false, refusal: "over-bound", bytes, limit: EPISODE_WORKING_SET_LIMIT_BYTES };
  }
  return { ok: true, baseline, bytes };
}
