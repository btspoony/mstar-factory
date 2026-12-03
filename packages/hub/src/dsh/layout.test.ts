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
  readonly messages: readonly (string | readonly string[])[];
  readonly tools?: readonly string[];
}): string {
  const systems = typeof input.system === "string" ? [input.system] : input.system;
  return JSON.stringify({
    model: "deepseek-chat",
    messages: [
      ...systems.map((text) => ({ role: "system", content: text })),
      ...input.messages.map((content) => ({
        role: "user",
        content: typeof content === "string" ? content : content.map((text) => ({ type: "text", text })),
      })),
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

  it("returns null when the literal marker is absent", () => {
    expect(prefixThrough("no marker here", BASELINE_END)).toBeNull();
  });

  it("does not treat a serialized escape as the literal marker", () => {
    expect(prefixThrough(JSON.stringify({ content: `a${BASELINE_END}b` }), BASELINE_END)).toBeNull();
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

  it("returns null rather than throwing on an unparsable body", () => {
    expect(firstInputText('{"messages": [')).toBeNull();
    expect(systemText('{"messages": [')).toBeNull();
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

  it("reports every check as a finding, without throwing, on invalid or truncated JSON", () => {
    const cut = episode[0]!.slice(0, -2);

    const findings = checkLayout({
      baseline: BASELINE,
      turn: TURN,
      episode: [cut, episode[1]!],
      episodeFirsts: [cut, episode[1]!],
    });

    expect(findings.map((finding) => finding.check).sort()).toEqual([
      "cross-episode-prefix",
      "first-step-order",
      "request-shape",
      "system-prompt-constant",
      "within-episode-prefix",
    ]);
  });

  /** The request-shape findings one body produces when it is the only judged request. */
  const shapeDetails = (body: string): string[] =>
    checkLayout({ baseline: BASELINE, turn: TURN, episode: [body], episodeFirsts: [body, body] })
      .filter((finding) => finding.check === "request-shape")
      .map((finding) => finding.detail);

  it("accepts a chat-completions body with messages and tools arrays", () => {
    expect(shapeDetails(episode[0]!)).toEqual([]);
  });

  it("reports request-shape for a missing tools or messages array", () => {
    const parsed = JSON.parse(episode[0]!) as Record<string, unknown>;
    const { tools: _tools, ...withoutTools } = parsed;
    const { messages: _messages, ...withoutMessages } = parsed;

    expect(shapeDetails(JSON.stringify(withoutTools))).toEqual(["request 0: tools is missing or not an array"]);
    expect(shapeDetails(JSON.stringify({ ...withoutMessages, tools: [] }))).toEqual([
      "request 0: messages is missing or not an array",
    ]);
  });

  it("reports request-shape for invalid JSON and for a non-object body", () => {
    expect(shapeDetails(episode[0]!.slice(0, -2))).toEqual(["request 0: body is not valid JSON"]);
    expect(shapeDetails("[]")).toEqual(["request 0: body is not a JSON object"]);
  });

  it("rejects a duplicate top-level messages key instead of letting the scan and the parse disagree", () => {
    const user = JSON.stringify([{ role: "user", content: FIRST }]);
    const duplicated = `{"model":"deepseek-chat","messages":[],"messages":${user},"tools":[],"stream":true}`;

    expect(shapeDetails(duplicated)).toEqual(["request 0: duplicate top-level messages key"]);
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

  it("reports cross-episode-prefix when either episode first lacks the standing marker", () => {
    const plain = chatRequest({ system: SYSTEM, messages: [composeFirstInput({ baseline: "plain baseline", turn: TURN })] });
    const checks = (firsts: readonly [string, string]): string[] =>
      checkLayout({ baseline: BASELINE, turn: TURN, episode, episodeFirsts: firsts }).map((finding) => finding.check);

    expect(checks([plain, episode[0]!])).toEqual(["cross-episode-prefix"]);
    expect(checks([plain, plain])).toEqual(["cross-episode-prefix"]);
  });

  it("does not accept literal backslash text as a standing marker", () => {
    const decoy = "\\n[standing end]\\n";
    const one = chatRequest({ system: SYSTEM, messages: [composeFirstInput({ baseline: `same${decoy}standing one`, turn: TURN })] });
    const two = chatRequest({ system: SYSTEM, messages: [composeFirstInput({ baseline: `same${decoy}standing two`, turn: TURN })] });

    const findings = checkLayout({ baseline: BASELINE, turn: TURN, episode, episodeFirsts: [one, two] });

    expect(findings.map((finding) => finding.check)).toEqual(["cross-episode-prefix"]);
  });

  it("locates the actual user text part rather than an identical earlier system value", () => {
    const markerPart = `same${STANDING_END}tail`;
    const system = [SYSTEM, markerPart];
    const one = chatRequest({ system, messages: [["standing one", markerPart]] });
    const two = chatRequest({ system, messages: [["standing two", markerPart]] });

    const findings = checkLayout({ baseline: BASELINE, turn: TURN, episode, episodeFirsts: [one, two] });

    expect(findings.map((finding) => finding.check)).toEqual(["cross-episode-prefix"]);
  });

  it("ignores a real standing marker that only the system message carries", () => {
    const systemWithMarker = `${SYSTEM}${STANDING_END}shared standing text`;
    const one = chatRequest({ system: systemWithMarker, messages: [composeFirstInput({ baseline: "standing one", turn: TURN })] });
    const two = chatRequest({ system: systemWithMarker, messages: [composeFirstInput({ baseline: "standing two", turn: TURN })] });

    const findings = checkLayout({ baseline: BASELINE, turn: TURN, episode, episodeFirsts: [one, two] });

    expect(findings.map((finding) => finding.check)).toEqual(["cross-episode-prefix"]);
  });

  it("cuts at the first user message's boundary rather than a system boundary", () => {
    const systemWithMarker = `${SYSTEM}${STANDING_END}system standing`;
    const one = chatRequest({
      system: systemWithMarker,
      messages: [composeFirstInput({ baseline: `same standing one${STANDING_END}tail`, turn: TURN })],
    });
    const two = chatRequest({
      system: systemWithMarker,
      messages: [composeFirstInput({ baseline: `same standing two${STANDING_END}tail`, turn: TURN })],
    });

    const findings = checkLayout({ baseline: BASELINE, turn: TURN, episode, episodeFirsts: [one, two] });

    expect(findings.map((finding) => finding.check)).toEqual(["cross-episode-prefix"]);
  });

  it("cuts at the real first-user boundary after a backslash decoy", () => {
    const decoy = "\\n[standing end]\\n";
    const one = chatRequest({
      system: SYSTEM,
      messages: [composeFirstInput({ baseline: `same${decoy}standing one${STANDING_END}tail`, turn: TURN })],
    });
    const two = chatRequest({
      system: SYSTEM,
      messages: [composeFirstInput({ baseline: `same${decoy}standing two${STANDING_END}tail`, turn: TURN })],
    });

    const findings = checkLayout({ baseline: BASELINE, turn: TURN, episode, episodeFirsts: [one, two] });

    expect(findings.map((finding) => finding.check)).toEqual(["cross-episode-prefix"]);
  });

  it("ignores a real baseline marker that only the system message carries", () => {
    const systemWithMarker = `${SYSTEM}${BASELINE_END}system tail`;
    const shared = `standing prefix${STANDING_END}timeline tail`;
    const drifted = [
      chatRequest({ system: systemWithMarker, messages: [composeFirstInput({ baseline: shared, turn: TURN })] }),
      chatRequest({
        system: systemWithMarker,
        messages: [composeFirstInput({ baseline: `different standing${STANDING_END}timeline tail`, turn: TURN })],
      }),
    ];
    const matching = chatRequest({ system: SYSTEM, messages: [composeFirstInput({ baseline: shared, turn: TURN })] });

    const findings = checkLayout({
      baseline: shared,
      turn: TURN,
      episode: drifted,
      episodeFirsts: [matching, matching],
    });

    expect(findings.map((finding) => finding.check)).toEqual(["within-episode-prefix"]);
  });

  it("reports cross-episode-prefix and system-prompt-constant when the episode firsts differ in system text", () => {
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

    expect(findings.map((finding) => finding.check).sort()).toEqual(["cross-episode-prefix", "system-prompt-constant"]);
  });
});
