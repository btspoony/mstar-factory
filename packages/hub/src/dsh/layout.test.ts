import { describe, expect, it } from "vitest";
import {
  BASELINE_END,
  STANDING_END,
  checkLayout,
  composeFirstInput,
  firstInputText,
  prefixThrough,
  systemText,
} from "./layout.ts";

// Synthetic OpenAI chat-completions bodies in the key order dsh writes them.
function chatRequest(input: {
  readonly system: string | readonly string[];
  readonly messages: readonly string[];
  readonly tools?: readonly string[];
}): string {
  const systems = typeof input.system === "string" ? [input.system] : input.system;
  return JSON.stringify({
    model: "deepseek-chat",
    messages: [
      ...systems.map((text) => ({ role: "system", content: text })),
      ...input.messages.map((text) => ({ role: "user", content: text })),
    ],
    tools: input.tools ?? [],
    stream: true,
  });
}

const SYSTEM = "You are the foreman.";
const BASELINE = `stand-in standing prompt.${STANDING_END}timeline tail: 0`;
const TURN = "ping";
const FIRST = composeFirstInput({ baseline: BASELINE, turn: TURN });
const CLOCK = "clock: 2026-12-03T00:00:00Z";

const episode = [
  chatRequest({ system: SYSTEM, messages: [FIRST] }),
  chatRequest({ system: SYSTEM, messages: [FIRST, CLOCK], tools: ["bash"] }),
];
const episodeFirsts = [
  episode[0]!,
  chatRequest({ system: SYSTEM, messages: [composeFirstInput({ baseline: BASELINE, turn: "next" })] }),
] as const;

describe("composeFirstInput", () => {
  it("puts the frozen baseline ahead of the turn", () => {
    expect(composeFirstInput({ baseline: "b", turn: "t" })).toBe(`b${BASELINE_END}t`);
  });
});

describe("prefixThrough", () => {
  it("cuts inclusively on UTF-8 bytes, keeping multi-byte characters whole", () => {
    expect(prefixThrough(`héllo${BASELINE_END}tail`, BASELINE_END)).toBe(`héllo${BASELINE_END}`);
  });

  it("returns null when the marker is absent", () => {
    expect(prefixThrough("no marker here", BASELINE_END)).toBeNull();
  });
});

describe("firstInputText and systemText", () => {
  it("reads the first user text and concatenates the system messages", () => {
    const body = chatRequest({ system: ["alpha", "beta"], messages: ["hello", "again"] });

    expect(firstInputText(body)).toBe("hello");
    expect(systemText(body)).toBe("alphabeta");
  });

  it("returns null when the body has no user or no system message", () => {
    expect(firstInputText(chatRequest({ system: SYSTEM, messages: [] }))).toBeNull();
    expect(systemText(chatRequest({ system: [], messages: ["hello"] }))).toBeNull();
  });
});

describe("checkLayout", () => {
  it("passes a two-request episode and two matching episode firsts", () => {
    expect(checkLayout({ baseline: BASELINE, turn: TURN, episode, episodeFirsts })).toEqual([]);
  });

  it("passes when a clock appears only in the second request's trailing user message", () => {
    const clocked = [
      chatRequest({ system: SYSTEM, messages: [FIRST] }),
      chatRequest({ system: SYSTEM, messages: [FIRST, `${CLOCK} +1s`] }),
    ];

    expect(checkLayout({ baseline: BASELINE, turn: TURN, episode: clocked, episodeFirsts })).toEqual([]);
  });

  it("reports first-step-order when the first user text puts the turn before the baseline", () => {
    const swapped = chatRequest({ system: SYSTEM, messages: [`${TURN}${BASELINE_END}${BASELINE}`] });

    const findings = checkLayout({
      baseline: BASELINE,
      turn: TURN,
      episode: [swapped],
      episodeFirsts: [swapped, swapped],
    });

    expect(findings.map((finding) => finding.check)).toEqual(["first-step-order"]);
    expect(findings[0]!.detail).not.toHaveLength(0);
  });

  it("reports within-episode-prefix when a later request changes the system text", () => {
    const drifted = [
      chatRequest({ system: SYSTEM, messages: [FIRST] }),
      chatRequest({ system: `${SYSTEM}\n${CLOCK}`, messages: [FIRST] }),
    ];

    const findings = checkLayout({ baseline: BASELINE, turn: TURN, episode: drifted, episodeFirsts });

    expect(findings.map((finding) => finding.check)).toEqual(["within-episode-prefix"]);
  });

  it("reports cross-episode-prefix when a second episode adds a line before the standing end", () => {
    const grown = chatRequest({
      system: SYSTEM,
      messages: [composeFirstInput({ baseline: `extra line\n${BASELINE}`, turn: TURN })],
    });

    const findings = checkLayout({
      baseline: BASELINE,
      turn: TURN,
      episode,
      episodeFirsts: [episode[0]!, grown],
    });

    expect(findings.map((finding) => finding.check)).toEqual(["cross-episode-prefix"]);
  });

  it("reports system-prompt-constant when the two episode firsts differ in system text", () => {
    const first = chatRequest({ system: SYSTEM, messages: [composeFirstInput({ baseline: "b", turn: TURN })] });
    const second = chatRequest({
      system: `${SYSTEM} v2`,
      messages: [composeFirstInput({ baseline: "b", turn: TURN })],
    });

    const findings = checkLayout({
      baseline: BASELINE,
      turn: TURN,
      episode,
      episodeFirsts: [first, second],
    });

    expect(findings.map((finding) => finding.check)).toEqual(["system-prompt-constant"]);
  });
});
