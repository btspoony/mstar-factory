import { checkLayout, systemText, type LayoutCheck, type LayoutFinding } from "./layout.ts";

/**
 * Prefix of the pinned dsh `session-title-llm` system prompt. Only this known auxiliary shape is
 * excluded from layout judging; anything else stays a main-loop candidate so an unknown request
 * fails closed instead of silently shrinking the episode.
 */
export const TITLE_SYSTEM_PREFIX = "Create a concise title for an AI coding-assistant session from the supplied human messages.";

/** The checks one surface can exercise; a one-shot has no within-episode later request. */
export const SDK_CHECKS: readonly LayoutCheck[] = ["request-shape", "first-step-order", "within-episode-prefix"];
export const HEADLESS_CHECKS: readonly LayoutCheck[] = [
  "request-shape",
  "first-step-order",
  "cross-episode-prefix",
  "system-prompt-constant",
];

export interface LayoutRequest {
  readonly episode: string;
  /** Recorder-assigned position within the episode; the truncation stop names it. */
  readonly index: number;
  /** The recorder's 256 KiB cap cut this body: kept as evidence, never judged as a request. */
  readonly truncated: boolean;
  readonly body: string;
}

export interface LayoutJudgeInput {
  readonly baseline: string;
  readonly sdkTurn: string;
  readonly headlessTurns: readonly [string, string];
  readonly sdk: readonly string[];
  readonly headless1: readonly string[];
  readonly headless2: readonly string[];
  /** Total requests recorded per episode, including classified auxiliary ones. */
  readonly recorded: readonly [number, number, number];
}

export interface LayoutVerdict {
  /** Findings from owned checks only. */
  readonly findings: readonly LayoutFinding[];
  /** Checks whose evidence was actually exercised. */
  readonly exercised: readonly LayoutCheck[];
  /** Episodes with zero recorded requests. */
  readonly noRequest: readonly string[];
  /** Episodes with recorded requests whose main-loop count is not exact. */
  readonly mainCount: readonly string[];
}

/** True only for the pinned dsh title request; every other body stays a main-loop candidate. */
export function isTitleRequest(body: string): boolean {
  const system = systemText(body);
  return system !== null && system.startsWith(TITLE_SYSTEM_PREFIX);
}

/** Main-loop bodies of one episode, in order; the caller keeps every request for JSONL/COUNT. */
export function mainLoopBodies(requests: readonly LayoutRequest[], episode: string): string[] {
  return requests
    .filter((request) => request.episode === episode && !request.truncated && !isTitleRequest(request.body))
    .map((request) => request.body);
}

/** Stops for recorder-truncated bodies: a cropped body is evidence, never an invalid request. */
export function truncatedStops(requests: readonly LayoutRequest[]): string[] {
  return requests
    .filter((request) => request.truncated)
    .map((request) => `layout:request-truncated:${request.episode}#${request.index}`);
}

/** One SDK prompt turn's own outcome: its failure, if any, and whether its stream carried the model final signal. */
export interface PromptTurn {
  readonly failure: string | null;
  readonly finalSeen: boolean;
}

/**
 * The first SDK turn's own stream must carry the model final signal; a later turn never covers it.
 * The runtime builds one `PromptTurn` per prompt, so no latch can be shared across turns.
 */
export function turnFailure(label: string, turn: PromptTurn): string | null {
  if (turn.failure !== null) return turn.failure;
  return turn.finalSeen ? null : `${label} turn emitted no assistant final/finishReason`;
}

/** Judges each surface's main-loop bodies with only the checks that surface can own. */
export function judgeLayout(input: LayoutJudgeInput): LayoutVerdict {
  const findings: LayoutFinding[] = [];
  const exercised = new Set<LayoutCheck>();
  /** Marks the checks one call actually ran; a malformed body short-circuits after request-shape. */
  const claim = (call: readonly LayoutFinding[], checks: readonly LayoutCheck[]): void => {
    const ran = call.some((finding) => finding.check === "request-shape") ? (["request-shape"] as const) : checks;
    for (const check of ran) exercised.add(check);
  };
  // Exact main-loop counts: the SDK takes two turns; each headless one-shot takes one task request.
  // A zero-request episode is a missing-request stop; an episode that recorded only auxiliary
  // requests has no main candidate and is an inexact count. An unknown auxiliary shape stays a
  // main candidate, so an extra body fails here even after the first request.
  const counts = (
    [
      ["sdk", input.sdk.length, 2, input.recorded[0]],
      ["headless-1", input.headless1.length, 1, input.recorded[1]],
      ["headless-2", input.headless2.length, 1, input.recorded[2]],
    ] as const
  );
  const noRequest = counts.filter(([, , , recorded]) => recorded === 0).map(([episode]) => episode);
  const mainCount = counts
    .filter(([, count, expected, recorded]) => recorded > 0 && count !== expected)
    .map(([episode]) => episode);

  if (input.sdk.length > 0) {
    const first = input.sdk[0]!;
    // The SDK self-comparison is not cross-episode evidence; only its two owned checks are counted.
    const judged = checkLayout({
      baseline: input.baseline,
      turn: input.sdkTurn,
      episode: input.sdk,
      episodeFirsts: [first, first],
    }).filter((finding) => SDK_CHECKS.includes(finding.check));
    // A one-request episode cannot exercise a later-request prefix: never claim it did.
    claim(judged, input.sdk.length >= 2 ? SDK_CHECKS : SDK_CHECKS.filter((check) => check !== "within-episode-prefix"));
    findings.push(...judged);
  }

  if (input.headless1.length > 0 && input.headless2.length > 0) {
    const first1 = input.headless1[0]!;
    const first2 = input.headless2[0]!;
    // Wake 1 owns the cross-episode and system comparisons; its later requests never count.
    const wake1 = checkLayout({
      baseline: input.baseline,
      turn: input.headlessTurns[0],
      episode: input.headless1,
      episodeFirsts: [first1, first2],
    }).filter((finding) => HEADLESS_CHECKS.includes(finding.check));
    claim(wake1, HEADLESS_CHECKS);
    findings.push(...wake1);
    // Wake 2 independently owns first-step-order against its own composed input; a malformed body
    // is reported as request-shape rather than silently dropped as an unrelated check.
    const wake2 = checkLayout({
      baseline: input.baseline,
      turn: input.headlessTurns[1],
      episode: input.headless2,
      episodeFirsts: [first2, first2],
    }).filter((finding) => finding.check === "first-step-order" || finding.check === "request-shape");
    claim(wake2, ["first-step-order"]);
    findings.push(...wake2);
  }

  return { findings, exercised: [...exercised], noRequest, mainCount };
}
