import { checkLayout, systemText, type LayoutCheck, type LayoutFinding } from "./layout.ts";

/**
 * Prefix of the pinned dsh `session-title-llm` system prompt. Only this known auxiliary shape is
 * excluded from layout judging; anything else stays a main-loop candidate so an unknown request
 * fails closed instead of silently shrinking the episode.
 */
export const TITLE_SYSTEM_PREFIX = "Create a concise title for an AI coding-assistant session from the supplied human messages.";

/** The checks one surface can exercise; a one-shot has no within-episode later request. */
export const SDK_CHECKS: readonly LayoutCheck[] = ["first-step-order", "within-episode-prefix"];
export const HEADLESS_CHECKS: readonly LayoutCheck[] = ["first-step-order", "cross-episode-prefix", "system-prompt-constant"];

export interface LayoutRequest {
  readonly episode: string;
  readonly body: string;
}

export interface LayoutJudgeInput {
  readonly baseline: string;
  readonly sdkTurn: string;
  readonly headlessTurns: readonly [string, string];
  readonly sdk: readonly string[];
  readonly headless1: readonly string[];
  readonly headless2: readonly string[];
}

export interface LayoutVerdict {
  /** Findings from owned checks only. */
  readonly findings: readonly LayoutFinding[];
  /** Checks whose evidence was actually exercised. */
  readonly exercised: readonly LayoutCheck[];
  /** Episodes whose main-loop request count is not exact. */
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
    .filter((request) => request.episode === episode && !isTitleRequest(request.body))
    .map((request) => request.body);
}

/** Judges each surface's main-loop bodies with only the checks that surface can own. */
export function judgeLayout(input: LayoutJudgeInput): LayoutVerdict {
  const findings: LayoutFinding[] = [];
  const exercised = new Set<LayoutCheck>();
  // Exact main-loop counts: the SDK takes two turns; each headless one-shot takes one task request.
  // An unknown auxiliary shape stays a main candidate, so an extra or missing body fails here even
  // when it arrives after the first request and no owned layout check inspects it.
  const mainCount = (
    [
      ["sdk", input.sdk.length, 2],
      ["headless-1", input.headless1.length, 1],
      ["headless-2", input.headless2.length, 1],
    ] as const
  )
    .filter(([, count, expected]) => count !== expected)
    .map(([episode]) => episode);

  if (input.sdk.length > 0) {
    exercised.add("first-step-order");
    // A one-request episode cannot exercise a later-request prefix: never claim it did.
    if (input.sdk.length >= 2) exercised.add("within-episode-prefix");
    const first = input.sdk[0]!;
    // The SDK self-comparison is not cross-episode evidence; only its two owned checks are counted.
    findings.push(
      ...checkLayout({ baseline: input.baseline, turn: input.sdkTurn, episode: input.sdk, episodeFirsts: [first, first] }).filter(
        (finding) => SDK_CHECKS.includes(finding.check),
      ),
    );
  }

  if (input.headless1.length > 0 && input.headless2.length > 0) {
    const first1 = input.headless1[0]!;
    const first2 = input.headless2[0]!;
    for (const check of HEADLESS_CHECKS) exercised.add(check);
    // Wake 1 owns the cross-episode and system comparisons; its later requests never count.
    findings.push(
      ...checkLayout({
        baseline: input.baseline,
        turn: input.headlessTurns[0],
        episode: input.headless1,
        episodeFirsts: [first1, first2],
      }).filter((finding) => HEADLESS_CHECKS.includes(finding.check)),
    );
    // Wake 2 independently owns first-step-order against its own composed input.
    findings.push(
      ...checkLayout({
        baseline: input.baseline,
        turn: input.headlessTurns[1],
        episode: input.headless2,
        episodeFirsts: [first2, first2],
      }).filter((finding) => finding.check === "first-step-order"),
    );
  }

  return { findings, exercised: [...exercised], mainCount };
}
