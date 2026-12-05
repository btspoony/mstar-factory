import { checkLayout, systemText, type LayoutCheck, type LayoutFinding } from "./layout.ts";
import { DSH_PIN } from "./pin.ts";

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

/**
 * Test 8's wire stop: an otherwise valid main-loop body that still carries a model-visible tool.
 * Shared with Phase 0 so the tested refusal is the one the run applies, never a copy.
 */
export function wireToolStops(requests: readonly RecordedRequest[]): string[] {
  return requests.flatMap((request) => {
    const shape = requestWireShape(request.body);
    return shape === null || shape.tools.length === 0
      ? []
      : [`wire:tools:${request.episode}#${request.index}:${shape.tools[0]!}`];
  });
}

/** The recorded episodes; the wire shape carries one request list per episode. */
export const EPISODES = ["sdk", "headless-1", "headless-2"] as const;
export type EpisodeLabel = (typeof EPISODES)[number];

/** One completion request the mock answered, tagged by its episode. */
export interface RecordedRequest {
  readonly episode: EpisodeLabel;
  readonly index: number;
  readonly path: string;
  readonly truncated: boolean;
  /** Raw decoded body: layout judgment reads it, the JSONL evidence gets its redaction. */
  readonly body: string;
}

/**
 * Sentinel counts the mock provider answers with, so a reported count traces back to its field.
 * `prompt_tokens` is exactly the hit plus miss split, so the runtime's uncached input count is the
 * miss sentinel instead of a count clamped to zero (I-000251).
 */
export const MOCK_USAGE: Readonly<Record<
  "prompt_tokens" | "completion_tokens" | "prompt_cache_hit_tokens" | "prompt_cache_miss_tokens",
  number
>> = {
  prompt_tokens: 2607,
  completion_tokens: 1302,
  prompt_cache_hit_tokens: 1303,
  prompt_cache_miss_tokens: 1304,
};

/** The sentinel values themselves: a dsh count renamed upstream still traces back by its value. */
const USAGE_SENTINELS: readonly number[] = Object.values(MOCK_USAGE);

/** Shape of one chat-completions request as the model sees it: never the messages. */
export interface RequestWireShape {
  readonly model: string | null;
  /** `function.name` of every entry, in order; empty is the stage-1 assertion. */
  readonly tools: readonly string[];
  readonly stream: boolean;
}

/** Parses a main-loop body down to its tool table; null when the body fails the request-shape gate. */
export function requestWireShape(body: string): RequestWireShape | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const fields = parsed as {
    readonly model?: unknown;
    readonly messages?: unknown;
    readonly tools?: unknown;
    readonly stream?: unknown;
  };
  // D22: dsh omits `tools` when the model-visible roster is empty; only a malformed table fails the gate.
  if (!Array.isArray(fields.messages)) return null;
  if (fields.tools !== undefined && !Array.isArray(fields.tools)) return null;
  return {
    model: typeof fields.model === "string" ? fields.model : null,
    tools: Array.isArray(fields.tools) ? fields.tools.map(toolName) : [],
    stream: fields.stream === true,
  };
}

/** `function.name` of one tool entry; an unnamed entry is labelled rather than dropped, so its table still stops. */
function toolName(entry: unknown): string {
  const fn = entry !== null && typeof entry === "object" ? Reflect.get(entry, "function") : undefined;
  const name = fn !== null && typeof fn === "object" ? Reflect.get(fn, "name") : undefined;
  return typeof name === "string" ? name : "<unnamed>";
}

/** Count names the wire may report: the mock provider's fields and dsh's own per-call names. */
const USAGE_FIELDS: readonly string[] = [
  ...Object.keys(MOCK_USAGE),
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "totalTokens",
];

/** One count the runtime reported, tied to the event and turn it belongs to (I-000251). */
export interface WireUsageObservation {
  readonly field: string;
  readonly path: string;
  /** The observed number itself; `sentinel` only says whether it matches a mock field. */
  readonly value: number;
  readonly sentinel: number | null;
  /** `params.event.type` of the frame that carried the count. */
  readonly event: string;
  /** 1-based `turn/start` ordinal the frame belongs to; 0 before the first turn. */
  readonly turn: number;
}

export interface SdkWireShape {
  readonly pin: string;
  readonly initialize: { readonly paramsKeys: readonly string[]; readonly resultKeys: readonly string[] };
  readonly promptResultKeys: readonly string[];
  /** `params.event.type` of every `session.event` notification, in first-seen order. */
  readonly eventTypes: readonly string[];
  /** `data.reason.kind` of every `turn/end` event. */
  readonly turnEndReasonKinds: readonly string[];
  readonly usage: {
    readonly found: boolean;
    /** Each dsh count with its value, exact position, event type and turn ordinal. */
    readonly observed: readonly WireUsageObservation[];
  };
  /** Main-loop bodies per episode, in order. */
  readonly requests: Readonly<Record<EpisodeLabel, readonly RequestWireShape[]>>;
}

/**
 * The one outbound-frame recorder: the transcript keeps the line before the child sees it, so the
 * wire shape reads exactly the bytes this run sent. Both steps live here so neither can be skipped.
 */
export function writeRpcFrame(
  io: {
    readonly transcript: string[];
    readonly stdin: { write(text: string): unknown } | null;
    readonly observe?: (line: string) => void;
  },
  id: number,
  method: string,
  params: unknown,
): void {
  const line = JSON.stringify({ jsonrpc: "2.0", id, method, params });
  io.transcript.push(line);
  io.stdin?.write(`${line}\n`);
  io.observe?.(line);
}

/** Reads the SDK transcript lines and the recorded request bodies. Pure: the tests import it. */
export function sdkWireShape(input: {
  readonly transcript: readonly string[];
  readonly requests: readonly RecordedRequest[];
}): SdkWireShape {
  let initializeParams: readonly string[] = [];
  let initializeResult: readonly string[] = [];
  let promptResultKeys: readonly string[] = [];
  const eventTypes: string[] = [];
  const turnEndReasonKinds: string[] = [];
  const observed: WireUsageObservation[] = [];
  /** Request id → method, so a response is read as the answer to the call it closes. */
  const pending = new Map<number, string>();
  /** `turn/start` ordinal the following frames belong to; 0 before the first turn opens. */
  let turn = 0;

  for (const line of input.transcript) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const frame = parsed as Record<string, unknown>;
    const method = frame["method"];
    const id = typeof frame["id"] === "number" ? frame["id"] : null;
    if (typeof method === "string") {
      if (id !== null) pending.set(id, method);
      if (method === "initialize") initializeParams = keysOf(frame["params"]);
      if (method === "session.event") {
        const event = objectAt(objectAt(frame, "params"), "event");
        const type = event?.["type"];
        if (typeof type === "string") {
          if (!eventTypes.includes(type)) eventTypes.push(type);
          if (type === "turn/start") turn += 1;
          const kind = objectAt(objectAt(event, "data"), "reason")?.["kind"];
          if (type === "turn/end" && typeof kind === "string") turnEndReasonKinds.push(kind);
          countUsage(frame, "", type, turn, observed);
        }
      }
      continue;
    }
    if (id === null) continue;
    if (pending.get(id) === "initialize") initializeResult = keysOf(frame["result"]);
    if (pending.get(id) === "session/prompt") promptResultKeys = keysOf(frame["result"]);
  }

  const shapesOf = (episode: EpisodeLabel): readonly RequestWireShape[] =>
    mainLoopBodies(input.requests, episode)
      .map(requestWireShape)
      .filter((shape): shape is RequestWireShape => shape !== null);

  return {
    pin: DSH_PIN.version,
    initialize: { paramsKeys: initializeParams, resultKeys: initializeResult },
    promptResultKeys,
    eventTypes,
    turnEndReasonKinds,
    usage: { found: observed.length > 0, observed },
    requests: {
      sdk: shapesOf("sdk"),
      "headless-1": shapesOf("headless-1"),
      "headless-2": shapesOf("headless-2"),
    },
  };
}

/** The object value at `key`; null when the holder or the value is not a plain object. */
function objectAt(holder: unknown, key: string): Record<string, unknown> | null {
  if (holder === null || typeof holder !== "object") return null;
  const value = Reflect.get(holder, key);
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function keysOf(value: unknown): readonly string[] {
  return value !== null && typeof value === "object" ? Object.keys(value) : [];
}

/** What the pinned runtime reports for the mock's provider counts: the one translation to assert. */
function mockUsageTranslation(mock: typeof MOCK_USAGE): Readonly<Record<string, number>> {
  const input = mock.prompt_tokens - mock.prompt_cache_hit_tokens;
  return {
    inputTokens: input,
    outputTokens: mock.completion_tokens,
    cacheReadTokens: mock.prompt_cache_hit_tokens,
    cacheWriteTokens: 0,
    totalTokens: input + mock.prompt_cache_hit_tokens + mock.completion_tokens,
  };
}

/**
 * Stops for any reported count that does not match that translation (I-000251). The expectation is
 * derived from the mock the run answered, never a hand-inserted count, so a lost mapping fails.
 */
export function usageTranslationStops(
  observed: readonly WireUsageObservation[],
  mock: typeof MOCK_USAGE = MOCK_USAGE,
): string[] {
  const expected = mockUsageTranslation(mock);
  return observed.flatMap((entry) => {
    const target = expected[entry.field];
    if (target === undefined || entry.value === target) return [];
    return [`usage:${entry.field}:${entry.event}#${entry.turn}:${entry.path}:expected ${target}, observed ${entry.value}`];
  });
}

/** Records every usage count inside one `session.event` frame with its exact position and turn. */
function countUsage(
  value: unknown,
  path: string,
  event: string,
  turn: number,
  observed: WireUsageObservation[],
): void {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((entry, index) => countUsage(entry, `${path}[${index}]`, event, turn, observed));
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    const at = path.length === 0 ? key : `${path}.${key}`;
    if (typeof nested === "number" && USAGE_FIELDS.includes(key)) {
      observed.push({
        field: key,
        path: at,
        value: nested,
        sentinel: USAGE_SENTINELS.includes(nested) ? nested : null,
        event,
        turn,
      });
      continue;
    }
    countUsage(nested, at, event, turn, observed);
  }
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

/** The checks the layout evidence reports, in output order. */
export const LAYOUT_CHECKS: readonly LayoutCheck[] = [
  "request-shape",
  "first-step-order",
  "within-episode-prefix",
  "cross-episode-prefix",
  "system-prompt-constant",
];

/** One must-test 8 stop exactly as the report records it. */
export interface LayoutStop {
  readonly test: 8;
  readonly stop: string;
}

export interface LayoutOutcome {
  /** `PASS`/`FAIL` lines for every exercised check, then one `COUNT` line per episode. */
  readonly lines: readonly string[];
  /** Stops in report order; a non-empty list means the run cannot be `go`. */
  readonly stops: readonly LayoutStop[];
  /** True only when every owned check was exercised and no stop was recorded. */
  readonly go: boolean;
}

export interface LayoutEvidenceInput {
  readonly baseline: string;
  readonly sdkTurn: string;
  readonly headlessTurns: readonly [string, string];
  /** Every recorded request, including classified auxiliary bodies. */
  readonly requests: readonly RecordedRequest[];
}

/**
 * The production layout verdict: must-test 8's stops, report lines and go decision (I-000253).
 * Phase 0 records exactly what this returns, so the tested refusal is the run's own decision.
 */
export function layoutOutcome(input: LayoutEvidenceInput): LayoutOutcome {
  const recordedCount = (episode: EpisodeLabel): number =>
    input.requests.filter((entry) => entry.episode === episode).length;
  const stops: LayoutStop[] = [];
  // A cropped body is evidence, not a request: name the recorder's cap before any shape finding.
  for (const stop of truncatedStops(input.requests)) stops.push({ test: 8, stop });
  // Stage 1's assertion is on the wire, not on row names: any non-empty tool table stops.
  for (const stop of wireToolStops(input.requests)) stops.push({ test: 8, stop });
  const verdict = judgeLayout({
    baseline: input.baseline,
    sdkTurn: input.sdkTurn,
    headlessTurns: input.headlessTurns,
    sdk: mainLoopBodies(input.requests, "sdk"),
    headless1: mainLoopBodies(input.requests, "headless-1"),
    headless2: mainLoopBodies(input.requests, "headless-2"),
    recorded: [recordedCount("sdk"), recordedCount("headless-1"), recordedCount("headless-2")],
  });
  const reported = new Set<string>();
  const details = new Map<LayoutCheck, string>();
  for (const finding of verdict.findings) {
    if (!details.has(finding.check)) details.set(finding.check, finding.detail);
    const stop = `layout:${finding.check}:${finding.detail}`;
    if (reported.has(stop)) continue;
    reported.add(stop);
    stops.push({ test: 8, stop });
  }
  for (const episode of verdict.noRequest) stops.push({ test: 8, stop: `layout:no-request:${episode}` });
  // A missing or extra main candidate is a stop even when every owned layout check passes.
  for (const episode of verdict.mainCount) stops.push({ test: 8, stop: `layout:main-count:${episode}` });

  const exercised = new Set(verdict.exercised);
  const lines: string[] = [];
  for (const check of LAYOUT_CHECKS) {
    if (!exercised.has(check)) continue;
    const detail = details.get(check);
    lines.push(detail === undefined ? `PASS ${check}` : `FAIL ${check}: ${detail}`);
  }
  // COUNT keeps every recorded request visible, including the classified title requests.
  for (const episode of EPISODES) lines.push(`COUNT ${episode} ${recordedCount(episode)}`);
  // Exact counts plus every implemented check are what make test 8 evaluated; any stop fails it.
  const complete =
    verdict.noRequest.length === 0 &&
    verdict.mainCount.length === 0 &&
    LAYOUT_CHECKS.every((check) => exercised.has(check));
  return { lines, stops, go: complete && stops.length === 0 };
}
