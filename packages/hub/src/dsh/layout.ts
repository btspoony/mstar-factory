/** Closes the frozen baseline inside a first input. */
export const BASELINE_END = "\n[baseline end]\n";
/** Closes the standing part of a baseline; the timeline tail follows it. */
export const STANDING_END = "\n[standing end]\n";

/** The first input of an episode: frozen baseline first, then the turn's own input. */
export function composeFirstInput(input: { readonly baseline: string; readonly turn: string }): string {
  return input.baseline + BASELINE_END + input.turn;
}

/** Text of the first `user` message of an OpenAI chat-completions request body; null when there is none. */
export function firstInputText(body: string): string | null {
  const texts = firstUserTexts(body);
  return texts.length === 0 ? null : texts.join("");
}

/** Concatenated text of the `system` message(s) of an OpenAI chat-completions request body; null when there is none. */
export function systemText(body: string): string | null {
  const texts = (messageList(body) ?? [])
    .filter((entry) => entry.role === "system")
    .map((entry) => textOf(entry.content));
  return texts.length === 0 ? null : texts.join("");
}

/** `raw` from its first byte through the first literal occurrence of `marker`, inclusive; null when the literal marker is absent. */
export function prefixThrough(raw: string, marker: string): string | null {
  const bytes = Buffer.from(raw, "utf8");
  const at = bytes.indexOf(marker, 0, "utf8");
  return at < 0 ? null : bytes.subarray(0, at + Buffer.byteLength(marker, "utf8")).toString("utf8");
}

export type LayoutCheck = "first-step-order" | "within-episode-prefix" | "cross-episode-prefix" | "system-prompt-constant";
export interface LayoutFinding {
  readonly check: LayoutCheck;
  readonly detail: string;
}
export interface LayoutInput {
  readonly baseline: string;
  readonly turn: string;
  /** Raw request bodies of one episode, in order. */
  readonly episode: readonly string[];
  /** First request bodies of two episodes of one profile. */
  readonly episodeFirsts: readonly [string, string];
}

/** Every check the input can exercise; an empty list is a pass. */
export function checkLayout(input: LayoutInput): LayoutFinding[] {
  const findings: LayoutFinding[] = [];
  const [first, ...later] = input.episode;
  const expectedFirst = composeFirstInput({ baseline: input.baseline, turn: input.turn });

  if (first === undefined || firstInputText(first) !== expectedFirst) {
    findings.push({ check: "first-step-order", detail: "first user text is not the baseline followed by the turn" });
  }

  const firstCut = first === undefined ? null : serializedPrefixThrough(first, BASELINE_END);
  later.forEach((raw, offset) => {
    const cut = serializedPrefixThrough(raw, BASELINE_END);
    if (firstCut === null || cut === null || cut !== firstCut) {
      findings.push({
        check: "within-episode-prefix",
        detail: `request ${offset + 1} does not share the first request's baseline prefix`,
      });
    }
  });

  const [earlierFirst, laterFirst] = input.episodeFirsts;
  const standingCut = serializedPrefixThrough(earlierFirst, STANDING_END);
  if (standingCut === null || standingCut !== serializedPrefixThrough(laterFirst, STANDING_END)) {
    findings.push({ check: "cross-episode-prefix", detail: "episode firsts do not share one standing prefix" });
  }

  const system = systemText(earlierFirst);
  if (system === null || system !== systemText(laterFirst)) {
    findings.push({ check: "system-prompt-constant", detail: "episode firsts do not share one system prompt" });
  }

  return findings;
}

interface ChatMessage {
  readonly role?: unknown;
  readonly content?: unknown;
}

/** The raw-body prefix through `marker` inside the first user message's own escaped text; null when it cannot be located there. */
function serializedPrefixThrough(body: string, marker: string): string | null {
  const needle = JSON.stringify(marker).slice(1, -1);
  for (const text of firstUserTexts(body)) {
    const token = JSON.stringify(text);
    const end = escapedMarkerEnd(token.slice(1, -1), needle);
    if (end < 0) continue;
    const at = body.indexOf(token);
    if (at >= 0) return body.slice(0, at + 1 + end);
  }
  return null;
}

/** End of the first genuine escaped occurrence of `needle` inside a JSON string body; -1 when there is none. */
function escapedMarkerEnd(escaped: string, needle: string): number {
  for (let at = escaped.indexOf(needle); at >= 0; at = escaped.indexOf(needle, at + 1)) {
    if (startsEscapes(escaped, at, needle)) return at + needle.length;
  }
  return -1;
}

/** True when every backslash of `needle` at `at` starts a JSON escape, not a literal backslash run (`\\n` is text, `\n` is a newline). */
function startsEscapes(escaped: string, at: number, needle: string): boolean {
  for (let index = 0; index < needle.length; index++) {
    if (needle[index] !== "\\") continue;
    let run = 0;
    while (at + index - run - 1 >= 0 && escaped[at + index - run - 1] === "\\") run++;
    if (run % 2 === 1) return false;
  }
  return true;
}

/** Decoded texts of the first `user` message: its string content, or the text parts of an array content; empty when there is none. */
function firstUserTexts(body: string): readonly string[] {
  const content = messageList(body)?.find((entry) => entry.role === "user")?.content;
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) =>
    part !== null && typeof part === "object" && "text" in part && typeof part.text === "string" ? [part.text] : [],
  );
}

function messageList(body: string): readonly ChatMessage[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || !("messages" in parsed) || !Array.isArray(parsed.messages)) {
    return null;
  }
  return parsed.messages.filter(
    (entry): entry is ChatMessage => entry !== null && typeof entry === "object",
  );
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part !== null && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : "",
    )
    .join("");
}
