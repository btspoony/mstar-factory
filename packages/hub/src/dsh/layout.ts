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

/**
 * The first input of an episode: frozen baseline first, then the turn's own input.
 *
 * The caller must not put either protocol marker in `baseline` or `turn`; the layout checks cut at
 * the first marker occurrence and cannot tell an inserted boundary from caller text.
 */
export function composeFirstInput(input: { readonly baseline: string; readonly turn: string }): string {
  return input.baseline + BASELINE_END + input.turn;
}

/** Text of the first `user` message of an OpenAI chat-completions request body; null when there is none. */
export function firstInputText(body: string): string | null {
  const message = messageList(body)?.find((entry) => entry.role === "user");
  return message === undefined ? null : textOf(message.content);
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

export type LayoutCheck =
  | "request-shape"
  | "first-step-order"
  | "within-episode-prefix"
  | "cross-episode-prefix"
  | "system-prompt-constant";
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

  // Shape first: a malformed body is one explicit finding instead of several misleading
  // comparisons over a request that is not a chat-completions body at all.
  const shaped = new Set<string>();
  const shape = (body: string, where: string): void => {
    if (shaped.has(body)) return;
    shaped.add(body);
    const detail = requestShape(body);
    if (detail !== null) findings.push({ check: "request-shape", detail: `${where}: ${detail}` });
  };
  input.episode.forEach((body, index) => shape(body, `request ${index}`));
  input.episodeFirsts.forEach((body, index) => shape(body, `episode first ${index + 1}`));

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

interface SourceSpan {
  /** Index of the first raw character inside a JSON string's quotes. */
  readonly start: number;
  /** Index of the string's closing quote. */
  readonly end: number;
}

interface ObjectFields {
  readonly role: string | null;
  readonly text: SourceSpan | null;
  readonly content: readonly SourceSpan[] | null;
  readonly next: number;
}

/** The raw-body prefix through `marker` inside the actual first user message text part; null when the body is unparsable or that text carries no marker. */
function serializedPrefixThrough(body: string, marker: string): string | null {
  try {
    JSON.parse(body);
  } catch {
    return null;
  }
  const needle = JSON.stringify(marker).slice(1, -1);
  for (const span of firstUserTextSpans(body)) {
    const end = escapedMarkerEnd(body.slice(span.start, span.end), needle);
    if (end >= 0) return body.slice(0, span.start + end);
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

/** Raw string spans of the actual first `user` message's text in the body; empty when it is absent or the JSON is malformed. */
function firstUserTextSpans(body: string): readonly SourceSpan[] {
  let cursor = skipWhitespace(body, 0);
  if (cursor >= body.length || body[cursor] !== "{") return [];
  cursor = skipWhitespace(body, cursor + 1);
  while (cursor >= 0 && cursor < body.length && body[cursor] !== "}") {
    const key = stringSpan(body, cursor);
    if (key === null) return [];
    cursor = skipWhitespace(body, key.next);
    if (body[cursor] !== ":") return [];
    cursor = skipWhitespace(body, cursor + 1);
    if (decodeString(body, key.span) === "messages" && body[cursor] === "[") return userTextSpans(body, cursor);
    cursor = skipWhitespace(body, skipValue(body, cursor));
    if (cursor >= 0 && body[cursor] === ",") cursor = skipWhitespace(body, cursor + 1);
    else break;
  }
  return [];
}

/** Raw text spans of the first `user` element of the messages array at `arrayAt`. */
function userTextSpans(body: string, arrayAt: number): readonly SourceSpan[] {
  let cursor = skipWhitespace(body, arrayAt + 1);
  while (cursor >= 0 && cursor < body.length && body[cursor] !== "]") {
    if (body[cursor] === "{") {
      const fields = objectFields(body, cursor);
      if (fields === null) return [];
      if (fields.role === "user") return fields.content ?? [];
      cursor = skipWhitespace(body, fields.next);
    } else {
      cursor = skipWhitespace(body, skipValue(body, cursor));
    }
    if (cursor >= 0 && body[cursor] === ",") cursor = skipWhitespace(body, cursor + 1);
    else break;
  }
  return [];
}

/** Shallow object fields a layout check needs, with the raw span of each string value. */
function objectFields(body: string, objectAt: number): ObjectFields | null {
  let cursor = skipWhitespace(body, objectAt + 1);
  let role: string | null = null;
  let text: SourceSpan | null = null;
  let content: readonly SourceSpan[] | null = null;
  while (cursor >= 0 && cursor < body.length && body[cursor] !== "}") {
    const key = stringSpan(body, cursor);
    if (key === null) return null;
    cursor = skipWhitespace(body, key.next);
    if (body[cursor] !== ":") return null;
    cursor = skipWhitespace(body, cursor + 1);
    const name = decodeString(body, key.span);
    if (name === "role" || name === "text") {
      const value = stringSpan(body, cursor);
      if (value === null) return null;
      if (name === "role") role = decodeString(body, value.span);
      else text = value.span;
      cursor = skipWhitespace(body, value.next);
    } else if (name === "content") {
      content = contentSpans(body, cursor);
      cursor = skipWhitespace(body, skipValue(body, cursor));
    } else {
      cursor = skipWhitespace(body, skipValue(body, cursor));
    }
    if (cursor >= 0 && body[cursor] === ",") cursor = skipWhitespace(body, cursor + 1);
    else break;
  }
  return cursor >= 0 && body[cursor] === "}" ? { role, text, content, next: cursor + 1 } : null;
}

/** Raw text spans of a message `content` value: the string itself, or every text part of an array. */
function contentSpans(body: string, at: number): readonly SourceSpan[] {
  const single = stringSpan(body, at);
  if (single !== null) return [single.span];
  if (body[at] !== "[") return [];
  const spans: SourceSpan[] = [];
  let cursor = skipWhitespace(body, at + 1);
  while (cursor >= 0 && cursor < body.length && body[cursor] !== "]") {
    if (body[cursor] === "{") {
      const part = objectFields(body, cursor);
      if (part === null) return [];
      if (part.text !== null) spans.push(part.text);
      cursor = skipWhitespace(body, part.next);
    } else {
      cursor = skipWhitespace(body, skipValue(body, cursor));
    }
    if (cursor >= 0 && body[cursor] === ",") cursor = skipWhitespace(body, cursor + 1);
    else break;
  }
  return spans;
}

/** The JSON string starting at `at`, as its raw inner span and the index after its closing quote. */
function stringSpan(body: string, at: number): { readonly span: SourceSpan; readonly next: number } | null {
  if (body[at] !== '"') return null;
  for (let index = at + 1; index < body.length; index++) {
    if (body[index] === "\\") {
      index++;
      continue;
    }
    if (body[index] === '"') return { span: { start: at + 1, end: index }, next: index + 1 };
  }
  return null;
}

function decodeString(body: string, span: SourceSpan): string {
  try {
    return JSON.parse(body.slice(span.start - 1, span.end + 1)) as string;
  } catch {
    return "";
  }
}

/** Index after the JSON value starting at `at`; -1 when the value is unbalanced. */
function skipValue(body: string, at: number): number {
  let cursor = skipWhitespace(body, at);
  if (cursor >= body.length) return -1;
  if (body[cursor] === '"') {
    const value = stringSpan(body, cursor);
    return value === null ? -1 : value.next;
  }
  if (body[cursor] === "{" || body[cursor] === "[") {
    let depth = 0;
    while (cursor < body.length) {
      const char = body[cursor];
      if (char === '"') {
        const value = stringSpan(body, cursor);
        if (value === null) return -1;
        cursor = value.next;
        continue;
      }
      if (char === "{" || char === "[") depth++;
      else if (char === "}" || char === "]") {
        depth--;
        if (depth === 0) return cursor + 1;
      }
      cursor++;
    }
    return -1;
  }
  while (cursor < body.length && !",]}\t\n\r ".includes(body[cursor]!)) cursor++;
  return cursor;
}

function skipWhitespace(body: string, at: number): number {
  let index = at;
  while (index < body.length && " \t\n\r".includes(body[index]!)) index++;
  return index;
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

/** Why `body` is not a chat-completions object with `messages` and `tools` arrays; null when it is. */
function requestShape(body: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return "body is not valid JSON";
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return "body is not a JSON object";
  const keys = topLevelKeys(body);
  if (keys === null) return "body is not a JSON object";
  // The raw scan enters the first `messages` field while JSON.parse keeps the last; a duplicate
  // would let the two paths judge different arrays, so it is refused rather than reconciled.
  if (keys.indexOf("messages") !== keys.lastIndexOf("messages")) return "duplicate top-level messages key";
  const fields = parsed as { readonly messages?: unknown; readonly tools?: unknown };
  if (!Array.isArray(fields.messages)) return "messages is missing or not an array";
  if (!Array.isArray(fields.tools)) return "tools is missing or not an array";
  return null;
}

/** Top-level keys of a JSON object body in document order; null when the body is not a balanced object. */
function topLevelKeys(body: string): string[] | null {
  let cursor = skipWhitespace(body, 0);
  if (body[cursor] !== "{") return null;
  const keys: string[] = [];
  cursor = skipWhitespace(body, cursor + 1);
  while (cursor < body.length && body[cursor] !== "}") {
    const key = stringSpan(body, cursor);
    if (key === null) return null;
    keys.push(decodeString(body, key.span));
    cursor = skipWhitespace(body, key.next);
    if (body[cursor] !== ":") return null;
    cursor = skipValue(body, cursor + 1);
    if (cursor < 0) return null;
    cursor = skipWhitespace(body, cursor);
    if (body[cursor] === ",") cursor = skipWhitespace(body, cursor + 1);
    else break;
  }
  return body[cursor] === "}" ? keys : null;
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
