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
  const message = messageList(body).find((entry) => entry.role === "user");
  return message === undefined ? null : textOf(message.content);
}

/** Concatenated text of the `system` message(s) of an OpenAI chat-completions request body; null when there is none. */
export function systemText(body: string): string | null {
  const texts = messageList(body)
    .filter((entry) => entry.role === "system")
    .map((entry) => textOf(entry.content));
  return texts.length === 0 ? null : texts.join("");
}

/** `raw` from its first byte through the first occurrence of `marker`, inclusive; null when the marker is absent. */
export function prefixThrough(raw: string, marker: string): string | null {
  const bytes = Buffer.from(raw, "utf8");
  // Request bodies are JSON, so a marker's newlines reach the wire escaped.
  for (const needle of [marker, JSON.stringify(marker).slice(1, -1)]) {
    const at = bytes.indexOf(needle, 0, "utf8");
    if (at >= 0) return bytes.subarray(0, at + Buffer.byteLength(needle, "utf8")).toString("utf8");
  }
  return null;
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

  const firstCut = first === undefined ? null : prefixThrough(first, BASELINE_END);
  later.forEach((raw, offset) => {
    const cut = prefixThrough(raw, BASELINE_END);
    if (firstCut === null || cut === null || cut !== firstCut) {
      findings.push({
        check: "within-episode-prefix",
        detail: `request ${offset + 1} does not open with the first request's baseline`,
      });
    }
  });

  const [earlierFirst, laterFirst] = input.episodeFirsts;
  if (prefixThrough(earlierFirst, STANDING_END) !== prefixThrough(laterFirst, STANDING_END)) {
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

function messageList(body: string): readonly ChatMessage[] {
  const parsed: unknown = JSON.parse(body);
  if (parsed === null || typeof parsed !== "object" || !("messages" in parsed) || !Array.isArray(parsed.messages)) {
    return [];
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
