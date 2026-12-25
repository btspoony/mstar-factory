import type { ArchiveKind } from "@mstar-factory/node";

/** The frozen standing text: the only content of an Identity snapshot (compass D14, the Working Set decision). */
export const FOREMAN_STANDING = [
  "You are the factory foreman.",
  "Standing rule 01: the frozen baseline is the first bytes of every first input; the turn's own input follows the baseline marker.",
  "Standing rule 02: admitted history is appended, never replaced; the timeline lines below are that history.",
  "Standing rule 03: do not execute shell commands, filesystem writes, subagents or workflow controls directly in this turn. When the task asks to run commands, tests, edits or commits, request execution by returning one fenced mstar-intent JSON block with \"action\":\"dispatch\" so the Hub's managed worker runs it in its isolated worktree.",
].join("\n");

/** Limit of the composed first input, measured on its JSON string payload (the two quotes included), in UTF-8 bytes. */
export const WORKING_SET_LIMIT_BYTES = 128 * 1024;

/** The growth bound seeds, owned here: the seal threshold and the hard admission ceiling are one arithmetic. */
export const EPISODE_GROWTH_BOUND_BYTES = 524_288;
export const EPISODE_RESERVED_MARGIN_BYTES = 32_768;

/** The resident projection's hard ceiling: the growth bound plus the reserved margin a fresh episode may admit. */
export const EPISODE_WORKING_SET_LIMIT_BYTES = EPISODE_GROWTH_BOUND_BYTES + EPISODE_RESERVED_MARGIN_BYTES;

/**
 * Closes the frozen baseline inside a first input.
 *
 * A protocol delimiter, not content: `composeFirstInput` inserts it and the checks below locate the
 * composer-inserted boundary by this literal. Caller-supplied `baseline` and `turn` text must not
 * contain `BASELINE_END` or `STANDING_END`; the checker is scoped to the fixed Phase 0 inputs that
 * satisfy that precondition, and arbitrary Archive text needs an unambiguous boundary first.
 */
export const BASELINE_END = "\n[baseline end]\n";
/**
 * Closes the standing part of a baseline; the timeline tail follows it. A protocol delimiter with
 * the same precondition as `BASELINE_END`: caller inputs must not contain it.
 */
export const STANDING_END = "\n[standing end]\n";

/** The two protocol markers the composer inserts; the admission count expects each exactly once. */
type ProtocolMarker = "STANDING_END" | "BASELINE_END";

/** The marker core without newline wrapping; this is what caller text must never contain. */
const MARKER_CORES: Readonly<Record<ProtocolMarker, string>> = {
  STANDING_END: "[standing end]",
  BASELINE_END: "[baseline end]",
};

/** Markers whose core (`[standing end]`, `[baseline end]`) occurs in `text`; empty when it is marker-free. */
export function markerCollisions(text: string): readonly ProtocolMarker[] {
  return (Object.keys(MARKER_CORES) as readonly ProtocolMarker[]).filter((marker) =>
    text.includes(MARKER_CORES[marker]),
  );
}

/** Rewrites every marker core in caller text with a full-width `]` (U+FF3D), so `markerCollisions` returns empty. */
export function neutralizeMarkers(text: string): string {
  return text.replaceAll("[standing end]", "[standing end］").replaceAll("[baseline end]", "[baseline end］");
}

/**
 * The first input of an episode: frozen baseline first, then the turn's own input.
 *
 * The caller must not put either protocol marker in `baseline` or `turn`; the layout checks cut at
 * the first marker occurrence and cannot tell an inserted boundary from caller text.
 */
export function composeFirstInput(input: { readonly baseline: string; readonly turn: string }): string {
  return input.baseline + BASELINE_END + input.turn;
}

/**
 * UTF-8 byte length of a string, matching a UTF-8 encoder (a lone surrogate counts as the
 * replacement character's three bytes). Owned here so this module imports neither `node:*` nor a
 * runtime-specific Buffer.
 */
function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else bytes += 3;
  }
  return bytes;
}

export interface WorkingSetInput {
  /** The Identity snapshot's standing text. */
  readonly standing: string;
  /** Replayed Archive rows in ascending `sequence` order. */
  readonly timeline: readonly { readonly sequence: number; readonly kind: ArchiveKind; readonly text: string }[];
  readonly event: "cell.ready";
  readonly cellId: string;
}

type UnmeasurableReason = "marker-collision" | "malformed-snapshot";

/** `bytes` is always the JSON-escaped payload's UTF-8 length: the JSON string payload, never the raw input length. */
type WorkingSetMeasure =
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
  const bytes = utf8ByteLength(JSON.stringify(firstInput));
  if (bytes > WORKING_SET_LIMIT_BYTES) {
    return { ok: false, refusal: "over-bound", bytes, limit: WORKING_SET_LIMIT_BYTES };
  }
  return { ok: true, firstInput, bytes };
}

interface EpisodeWorkingSetInput {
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
  const bytes = utf8ByteLength(
    JSON.stringify({ baseline, admitted: input.admitted, candidate: input.candidate }),
  );
  if (bytes > EPISODE_WORKING_SET_LIMIT_BYTES) {
    return { ok: false, refusal: "over-bound", bytes, limit: EPISODE_WORKING_SET_LIMIT_BYTES };
  }
  return { ok: true, baseline, bytes };
}
