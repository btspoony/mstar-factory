import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { STANDING_END, composeFirstInput } from "./layout.ts";
import {
  judgeLayout,
  layoutOutcome,
  mainLoopBodies,
  MOCK_USAGE,
  requestWireShape,
  sdkWireShape,
  truncatedStops,
  turnFailure,
  usageTranslationStops,
  wireToolStops,
  writeRpcFrame,
  type EpisodeLabel,
  type PromptTurn,
  type RecordedRequest,
} from "./phase0-layout.ts";
import { DSH_PIN } from "./pin.ts";
import { closeAndRelease, homeIdentity, openHome, releaseRoot, TargetInvalidError } from "./snapshot.ts";

/**
 * Phase 0 is a production caller of the console materializer and owns the enclosing temporary root.
 * These regressions pin the boundary that caller uses: a structured refusal with non-disposable
 * evidence must stop the recursive disposal, while an ordinary failure still removes the root.
 */
describe("phase0 root release", () => {
  let base: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "dsh-phase0-release-"));
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  /** The Phase 0 shape: `<root>/home` with one materializer artifact still on disk. */
  const isolatedRoot = (): { readonly root: string; readonly home: string; readonly lock: string } => {
    const root = join(base, "root");
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const lock = join(home, ".guard-materialize.lock");
    writeFileSync(lock, "owner-token");
    return { root, home, lock };
  };

  it("retains the root and its artifacts when the materializer reported recovery", () => {
    const { root, home, lock } = isolatedRoot();
    const failure = new TargetInvalidError("TARGET_INVALID: CANCELLED: the console materialization was cancelled", {
      recovery: [home, lock],
      retainHome: true,
    });

    const released = releaseRoot(root, failure);

    expect(released).toEqual({ ok: true, retained: true, cleanup: [], recovery: [home, lock] });
    // The recovery home and the artifact are evidence: neither is deleted by the enclosing owner.
    expect(existsSync(home)).toBe(true);
    expect(readdirSync(home)).toEqual([".guard-materialize.lock"]);
    expect(existsSync(root)).toBe(true);
  });

  it("retains the root for ownership-only cleanup evidence", () => {
    const { root, home, lock } = isolatedRoot();
    // No recovery path: the materializer removed its own artifacts but refused a foreign entry.
    const retained = [`${lock}.foreign: not this run's acquisition; retained`];
    const failure = new TargetInvalidError("TARGET_INVALID: HOME_BUSY: a foreign lock is present", {
      cleanup: retained,
      retainHome: true,
    });

    const released = releaseRoot(root, failure);

    expect(released.retained).toBe(true);
    expect(released.cleanup).toEqual(retained);
    expect(released.recovery).toEqual([]);
    expect(existsSync(join(home, ".guard-materialize.lock"))).toBe(true);
    expect(existsSync(root)).toBe(true);
  });

  it("still disposes of the root after an ordinary failed assertion", () => {
    const { root, home } = isolatedRoot();

    const released = releaseRoot(root, new Error("diagnostic assertion failed"));

    expect(released).toEqual({ ok: true, retained: false, cleanup: [], recovery: [] });
    expect(existsSync(root)).toBe(false);
    expect(existsSync(home)).toBe(false);
  });

  it("treats a recovery path as a veto even without the explicit flag", () => {
    const { root, home } = isolatedRoot();
    const failure = new TargetInvalidError("TARGET_INVALID: MATERIALIZE_FAILED: not confirmed reaped", {
      recovery: [home],
    });

    expect(releaseRoot(root, failure).retained).toBe(true);
    expect(existsSync(home)).toBe(true);
  });

  it("keeps the retention veto when the held descriptor refuses to close", () => {
    const { root, home, lock } = isolatedRoot();
    const handle = openHome(homeIdentity(home));
    const failure = new TargetInvalidError("TARGET_INVALID: CANCELLED: the console materialization was cancelled", {
      recovery: [home, lock],
      retainHome: true,
    });

    const handoff = closeAndRelease(
      {
        ...handle,
        close: () => {
          handle.close();
          throw Object.assign(new Error("EIO: close failed"), { code: "EIO" });
        },
      },
      root,
      failure,
    );

    // The close failure is secondary; the release still happened and kept the evidence.
    expect(handoff.close).toContain("EIO: close failed");
    expect(handoff.release).toEqual({ ok: true, retained: true, cleanup: [], recovery: [home, lock] });
    expect(existsSync(lock)).toBe(true);
    expect(existsSync(root)).toBe(true);
  });

  it("reports a close-only failure as a named failure and still releases the root", () => {
    const { root, home } = isolatedRoot();
    const handle = openHome(homeIdentity(home));

    const handoff = closeAndRelease(
      {
        ...handle,
        close: () => {
          handle.close();
          throw Object.assign(new Error("EIO: close failed"), { code: "EIO" });
        },
      },
      root,
      new Error("diagnostic assertion failed"),
    );

    expect(handoff.close).toContain("EIO: close failed");
    // No retention evidence: the root's ordinary disposal authority is unchanged.
    expect(handoff.release).toEqual({ ok: true, retained: false, cleanup: [], recovery: [] });
    expect(existsSync(root)).toBe(false);
  });

  it("releases the root when no descriptor is held", () => {
    const { root } = isolatedRoot();

    const handoff = closeAndRelease(undefined, root, undefined);

    expect(handoff.close).toBeUndefined();
    expect(handoff.release).toEqual({ ok: true, retained: false, cleanup: [], recovery: [] });
    expect(existsSync(root)).toBe(false);
  });
});

const MAIN_SYSTEM = "You are the factory foreman.";
const TITLE_SYSTEM =
  "Create a concise title for an AI coding-assistant session from the supplied human messages.\nReturn only the title on one line.";
const BASELINE = `standing rules.${STANDING_END}timeline tail: 0`;
const SDK_TURN = "ping";
const HEADLESS_TURNS = ["headless wake one", "headless wake two"] as const;

/** An OpenAI chat-completions body shaped like the mock provider records. */
function chatRequest(system: string, messages: readonly string[]): string {
  return JSON.stringify({
    model: "mock-model",
    messages: [
      { role: "system", content: system },
      ...messages.map((text) => ({ role: "user", content: [{ type: "text", text }] })),
    ],
    tools: [],
    stream: true,
  });
}

function firstRequest(turn: string, baseline: string = BASELINE): string {
  return chatRequest(MAIN_SYSTEM, [composeFirstInput({ baseline, turn })]);
}

const SDK_FIRST = firstRequest(SDK_TURN);
const SDK_SECOND = chatRequest(MAIN_SYSTEM, [
  composeFirstInput({ baseline: BASELINE, turn: SDK_TURN }),
  "clock: 2026-12-03T00:00:00Z; notepad-seq: 2",
]);
const TITLE = chatRequest(TITLE_SYSTEM, ["Generate the session title from this JSON array of human messages:\n[]"]);

function judge(input: {
  sdk: readonly string[];
  headless1: readonly string[];
  headless2: readonly string[];
  recorded?: readonly [number, number, number];
}) {
  return judgeLayout({
    baseline: BASELINE,
    sdkTurn: SDK_TURN,
    headlessTurns: HEADLESS_TURNS,
    sdk: input.sdk,
    headless1: input.headless1,
    headless2: input.headless2,
    recorded: input.recorded ?? [input.sdk.length, input.headless1.length, input.headless2.length],
  });
}

describe("phase0 request selection and layout judgment", () => {
  it("drops title-generation requests before and after a main-loop request", () => {
    const before = [
      { episode: "headless-1", index: 0, truncated: false, body: TITLE },
      { episode: "headless-1", index: 1, truncated: false, body: firstRequest(HEADLESS_TURNS[0]) },
    ];
    const after = [
      { episode: "sdk", index: 0, truncated: false, body: SDK_FIRST },
      { episode: "sdk", index: 1, truncated: false, body: TITLE },
      { episode: "sdk", index: 2, truncated: false, body: SDK_SECOND },
    ];

    expect(mainLoopBodies(before, "headless-1")).toEqual([before[1]!.body]);
    expect(mainLoopBodies(after, "sdk")).toEqual([SDK_FIRST, SDK_SECOND]);
    // Selection retains every request for the JSONL/COUNT evidence; it only decides what is judged.
    expect(after.map((request) => request.body)).toEqual([SDK_FIRST, TITLE, SDK_SECOND]);

    const verdict = judge({
      sdk: mainLoopBodies(after, "sdk"),
      headless1: mainLoopBodies(before, "headless-1"),
      headless2: [firstRequest(HEADLESS_TURNS[1])],
      recorded: [3, 2, 1],
    });
    expect(verdict.findings).toEqual([]);
    expect(verdict.noRequest).toEqual([]);
    expect(verdict.mainCount).toEqual([]);
  });

  it("fails an extra main candidate after a headless main request", () => {
    const unknown = chatRequest("Summarize the session so far.", ["x"]);
    const requests = [
      { episode: "headless-1", index: 0, truncated: false, body: firstRequest(HEADLESS_TURNS[0]) },
      { episode: "headless-1", index: 1, truncated: false, body: unknown },
    ];
    const verdict = judge({
      sdk: [SDK_FIRST, SDK_SECOND],
      headless1: mainLoopBodies(requests, "headless-1"),
      headless2: [firstRequest(HEADLESS_TURNS[1])],
      recorded: [2, 2, 1],
    });

    // The first request still passes every owned check; only the exact main-loop count exposes the extra.
    expect(verdict.findings).toEqual([]);
    expect(verdict.mainCount).toEqual(["headless-1"]);
  });

  it("fails when the SDK main-loop count is not exactly two", () => {
    const extra = chatRequest(MAIN_SYSTEM, [
      composeFirstInput({ baseline: BASELINE, turn: SDK_TURN }),
      "clock: 2026-12-03T00:00:00Z; notepad-seq: 2",
    ]);
    const headless = { headless1: [firstRequest(HEADLESS_TURNS[0])], headless2: [firstRequest(HEADLESS_TURNS[1])] };

    expect(judge({ sdk: [SDK_FIRST, SDK_SECOND, extra], ...headless }).mainCount).toEqual(["sdk"]);
    expect(judge({ sdk: [SDK_FIRST], ...headless }).mainCount).toEqual(["sdk"]);
  });

  it("keeps an unknown auxiliary-shaped request as a main candidate", () => {
    const unknown = chatRequest("Summarize the session so far.", ["x"]);
    const requests = [
      { episode: "sdk", index: 0, truncated: false, body: unknown },
      { episode: "sdk", index: 1, truncated: false, body: SDK_FIRST },
      { episode: "sdk", index: 2, truncated: false, body: SDK_SECOND },
    ];
    const selected = mainLoopBodies(requests, "sdk");

    expect(selected).toEqual([unknown, SDK_FIRST, SDK_SECOND]);
    expect(judge({ sdk: selected, headless1: [], headless2: [] }).findings.map((finding) => finding.check)).toContain(
      "first-step-order",
    );
  });

  it("checks the second headless wake against its own composed input", () => {
    const verdict = judge({
      sdk: [SDK_FIRST, SDK_SECOND],
      headless1: [firstRequest(HEADLESS_TURNS[0])],
      headless2: [firstRequest(HEADLESS_TURNS[1])],
    });

    expect(verdict.findings).toEqual([]);
    expect(verdict.noRequest).toEqual([]);
    expect(verdict.mainCount).toEqual([]);
    expect(verdict.exercised).toEqual(
      expect.arrayContaining([
        "request-shape",
        "first-step-order",
        "within-episode-prefix",
        "cross-episode-prefix",
        "system-prompt-constant",
      ]),
    );
  });

  it("fails the second headless wake when its turn or timeline tail differs", () => {
    const wrongTurn = judge({
      sdk: [SDK_FIRST, SDK_SECOND],
      headless1: [firstRequest(HEADLESS_TURNS[0])],
      headless2: [firstRequest(HEADLESS_TURNS[0])],
    });
    const wrongTail = judge({
      sdk: [SDK_FIRST, SDK_SECOND],
      headless1: [firstRequest(HEADLESS_TURNS[0])],
      headless2: [firstRequest(HEADLESS_TURNS[1], BASELINE.replace("timeline tail: 0", "timeline tail: 1"))],
    });

    expect(wrongTurn.findings.map((finding) => finding.check)).toEqual(["first-step-order"]);
    expect(wrongTail.findings.map((finding) => finding.check)).toEqual(["first-step-order"]);
  });

  it("keeps layout:no-request for an episode with zero recorded requests", () => {
    const verdict = judge({ sdk: [], headless1: [], headless2: [], recorded: [0, 0, 0] });

    expect(verdict.noRequest).toEqual(["sdk", "headless-1", "headless-2"]);
    expect(verdict.mainCount).toEqual([]);
  });

  it("reports an auxiliary-only episode as an inexact main count, not a missing request", () => {
    const requests = [{ episode: "headless-1", index: 0, truncated: false, body: TITLE }];
    const verdict = judge({
      sdk: [SDK_FIRST, SDK_SECOND],
      headless1: mainLoopBodies(requests, "headless-1"),
      headless2: [firstRequest(HEADLESS_TURNS[1])],
      recorded: [2, 1, 1],
    });

    expect(verdict.noRequest).toEqual([]);
    expect(verdict.mainCount).toEqual(["headless-1"]);
  });

  it("reports an inexact count for an episode with recorded main requests", () => {
    const verdict = judge({ sdk: [SDK_FIRST], headless1: [firstRequest(HEADLESS_TURNS[0])], headless2: [] });

    expect(verdict.noRequest).toEqual(["headless-2"]);
    expect(verdict.mainCount).toEqual(["sdk"]);
    expect(verdict.exercised).not.toContain("within-episode-prefix");
    expect(verdict.exercised).not.toContain("cross-episode-prefix");
  });

  it("judges a main-loop body without a tools array and refuses a malformed table", () => {
    const parsed = JSON.parse(SDK_SECOND) as Record<string, unknown>;
    const { tools: _tools, ...withoutTools } = parsed;
    const accepted = judge({
      sdk: [SDK_FIRST, JSON.stringify(withoutTools)],
      headless1: [firstRequest(HEADLESS_TURNS[0])],
      headless2: [firstRequest(HEADLESS_TURNS[1])],
    });

    // D22: an omitted table is the empty roster, so the body is judged instead of refused.
    expect(accepted.findings.map((finding) => finding.check)).not.toContain("request-shape");

    const malformed = judge({
      sdk: [SDK_FIRST, JSON.stringify({ ...withoutTools, tools: "bash" })],
      headless1: [firstRequest(HEADLESS_TURNS[0])],
      headless2: [firstRequest(HEADLESS_TURNS[1])],
    });

    expect(malformed.findings.map((finding) => finding.check)).toEqual(["request-shape"]);
    expect(malformed.findings[0]!.detail).toContain("tools");
  });

  it("claims only request-shape exercised when a judged body is malformed", () => {
    const malformed = SDK_SECOND.slice(0, SDK_SECOND.length - 2);
    const verdict = judge({ sdk: [SDK_FIRST, malformed], headless1: [], headless2: [] });

    expect(verdict.findings.map((finding) => finding.check)).toEqual(["request-shape"]);
    expect(verdict.exercised).toEqual(["request-shape"]);
  });

  it("claims no headless prefix or system check for a malformed wake body", () => {
    const malformed = firstRequest(HEADLESS_TURNS[1]).slice(0, -2);
    const verdict = judge({ sdk: [], headless1: [firstRequest(HEADLESS_TURNS[0])], headless2: [malformed] });

    expect(verdict.findings.length).toBeGreaterThan(0);
    expect(verdict.findings.every((finding) => finding.check === "request-shape")).toBe(true);
    expect(verdict.exercised).toEqual(["request-shape"]);
  });

  it("names recorder truncation instead of judging the cropped body", () => {
    const cropped = SDK_SECOND.slice(0, SDK_SECOND.length - 2);
    const requests = [
      { episode: "sdk", index: 0, truncated: false, body: SDK_FIRST },
      { episode: "sdk", index: 1, truncated: true, body: cropped },
    ];

    // The cap is a recorder fact: its body stays evidence, but it is never a judged request.
    expect(mainLoopBodies(requests, "sdk")).toEqual([SDK_FIRST]);
    expect(truncatedStops(requests)).toEqual(["layout:request-truncated:sdk#1"]);

    const verdict = judge({
      sdk: mainLoopBodies(requests, "sdk"),
      headless1: [firstRequest(HEADLESS_TURNS[0])],
      headless2: [firstRequest(HEADLESS_TURNS[1])],
      recorded: [2, 1, 1],
    });

    // The cropped body never reaches requestShape; losing one candidate is what the count stop says.
    expect(verdict.findings).toEqual([]);
    expect(verdict.mainCount).toEqual(["sdk"]);
  });

  it("stops the shared layout verdict for a layout-valid populated roster", () => {
    const request = (episode: EpisodeLabel, index: number, body: string): RecordedRequest => ({
      episode,
      index,
      path: "/v1/chat/completions",
      truncated: false,
      body,
    });
    const withTools = (body: string, tools: readonly string[]): string => {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      return JSON.stringify({ ...parsed, tools: tools.map((name) => ({ type: "function", function: { name } })) });
    };
    const empty = [
      request("sdk", 0, SDK_FIRST),
      request("sdk", 1, SDK_SECOND),
      request("headless-1", 0, firstRequest(HEADLESS_TURNS[0])),
      request("headless-2", 0, firstRequest(HEADLESS_TURNS[1])),
    ];
    const input = { baseline: BASELINE, sdkTurn: SDK_TURN, headlessTurns: HEADLESS_TURNS };

    // The same fixture with empty tables is the passing baseline the populated body is judged against.
    const control = layoutOutcome({ ...input, requests: empty });
    expect(control.stops).toEqual([]);
    expect(control.go).toBe(true);

    const populated = layoutOutcome({
      ...input,
      requests: [request("sdk", 0, withTools(SDK_FIRST, ["bash"])), ...empty.slice(1)],
    });
    // Only the roster changed: the run is layout-valid, so the wire stop is the sole verdict change.
    expect(populated.lines).toEqual(control.lines);
    expect(populated.go).toBe(false);
    expect(populated.stops).toEqual([{ test: 8, stop: "wire:tools:sdk#0:bash" }]);
    expect(populated.stops.map((entry) => `${entry.test}:${entry.stop}`)).toContain("8:wire:tools:sdk#0:bash");
  });
});

describe("sdk smoke turn final signal", () => {
  const turn = (finalSeen: boolean): PromptTurn => ({ failure: null, finalSeen });

  it("requires each prompt turn to carry its own model final signal", () => {
    expect(turnFailure("first", turn(true))).toBeNull();
    expect(turnFailure("first", turn(false))).toBe("first turn emitted no assistant final/finishReason");
  });

  it("fails the first turn when only the second turn emitted the model final signal", () => {
    expect(turnFailure("first", turn(false))).not.toBeNull();
    expect(turnFailure("second", turn(true))).toBeNull();
  });

  it("keeps a turn failure ahead of the final-signal verdict", () => {
    expect(turnFailure("second", { failure: 'turn ended {"kind":"error"}', finalSeen: true })).toBe(
      'turn ended {"kind":"error"}',
    );
  });
});

describe("sdk wire shape", () => {
  /** A chat-completions body carrying the named tool table. */
  const wireRequest = (model: string, tools: readonly string[]): string =>
    JSON.stringify({
      model,
      messages: [{ role: "system", content: MAIN_SYSTEM }],
      tools: tools.map((name) => ({ type: "function", function: { name } })),
      stream: true,
    });

  const recorded = (episode: EpisodeLabel, index: number, body: string): RecordedRequest => ({
    episode,
    index,
    path: "/v1/chat/completions",
    truncated: false,
    body,
  });

  /** One `session.event` notification line, as the SDK smoke's transcript keeps it. */
  const event = (type: string, data: object): string =>
    JSON.stringify({ jsonrpc: "2.0", method: "session.event", params: { sessionId: "phase0", event: { type, data } } });

  it("reads an empty tool table from a main-loop body", () => {
    expect(requestWireShape(SDK_FIRST)).toEqual({ model: "mock-model", tools: [], stream: true });
  });

  it("names every tool of a non-empty table in order", () => {
    expect(requestWireShape(wireRequest("mock-model", ["bash", "edit"]))?.tools).toEqual(["bash", "edit"]);
  });

  it("reads an omitted tools table as the empty roster", () => {
    const { tools: _tools, ...rest } = JSON.parse(SDK_FIRST) as Record<string, unknown>;
    expect(requestWireShape(JSON.stringify(rest))).toEqual({ model: "mock-model", tools: [], stream: true });
  });

  it("returns null for a body that fails the shape gate", () => {
    const parsed = JSON.parse(SDK_FIRST) as Record<string, unknown>;
    const { messages: _messages, ...withoutMessages } = parsed;
    expect(requestWireShape(JSON.stringify({ ...parsed, tools: "bash" }))).toBeNull();
    expect(requestWireShape(JSON.stringify(withoutMessages))).toBeNull();
    expect(requestWireShape(SDK_SECOND.slice(0, -2))).toBeNull();
  });

  it("records initialize, prompt and turn-end keys and event types from transcript lines", () => {
    const shape = sdkWireShape({
      transcript: [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { cwd: "/run", provider: "mock", model: "mock-model" } }),
        event("turn/start", {}),
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { sessionId: "phase0", server: { name: "dsh" } } }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "phase0", contentBlocks: [] } }),
        event("assistant/message", { message: {} }),
        event("turn/end", { reason: { kind: "completed" } }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, result: { turn: { id: "t1" }, stopReason: "end_turn" } }),
        event("assistant/message", { message: {} }),
      ],
      requests: [],
    });

    expect(shape.pin).toBe(DSH_PIN.version);
    expect(shape.initialize.paramsKeys).toEqual(["cwd", "provider", "model"]);
    expect(shape.initialize.resultKeys).toEqual(["sessionId", "server"]);
    expect(shape.promptResultKeys).toEqual(["turn", "stopReason"]);
    expect(shape.eventTypes).toEqual(["turn/start", "assistant/message", "turn/end"]);
    expect(shape.turnEndReasonKinds).toEqual(["completed"]);
  });

  it("reports usage absent when no count name appears in any session event", () => {
    const shape = sdkWireShape({ transcript: [event("turn/end", { reason: { kind: "completed" } })], requests: [] });

    expect(shape.usage).toEqual({ found: false, observed: [] });
  });

  it("traces each reported count to its sentinel and path", () => {
    const shape = sdkWireShape({
      transcript: [
        event("turn/end", {
          reason: { kind: "completed" },
          usage: { prompt_tokens: MOCK_USAGE.prompt_tokens, completion_tokens: MOCK_USAGE.completion_tokens },
          calls: [{ cacheReadTokens: MOCK_USAGE.prompt_cache_hit_tokens }],
        }),
      ],
      requests: [],
    });

    expect(shape.usage.found).toBe(true);
    expect(shape.usage.observed).toEqual([
      {
        field: "prompt_tokens",
        path: "params.event.data.usage.prompt_tokens",
        value: MOCK_USAGE.prompt_tokens,
        sentinel: MOCK_USAGE.prompt_tokens,
        event: "turn/end",
        turn: 0,
      },
      {
        field: "completion_tokens",
        path: "params.event.data.usage.completion_tokens",
        value: MOCK_USAGE.completion_tokens,
        sentinel: MOCK_USAGE.completion_tokens,
        event: "turn/end",
        turn: 0,
      },
      {
        field: "cacheReadTokens",
        path: "params.event.data.calls[0].cacheReadTokens",
        value: MOCK_USAGE.prompt_cache_hit_tokens,
        sentinel: MOCK_USAGE.prompt_cache_hit_tokens,
        event: "turn/end",
        turn: 0,
      },
    ]);
  });

  it("associates every usage count with its event and turn", () => {
    const shape = sdkWireShape({
      transcript: [
        event("turn/start", {}),
        event("assistant/message", { usage: { inputTokens: 1 } }),
        event("turn/end", { reason: { kind: "completed" } }),
        event("turn/start", {}),
        event("assistant/message", { usage: { inputTokens: 2 } }),
        event("turn/end", { reason: { kind: "completed" } }),
      ],
      requests: [],
    });

    expect(shape.usage.observed.map((entry) => [entry.field, entry.event, entry.turn])).toEqual([
      ["inputTokens", "assistant/message", 1],
      ["inputTokens", "assistant/message", 2],
    ]);
    expect(shape.turnEndReasonKinds).toEqual(["completed", "completed"]);
  });

  it("reports the pinned input-token translation instead of an uninterpreted count", () => {
    // What the runtime must report for the mock: uncached input is the prompt minus the cache hit.
    const input = MOCK_USAGE.prompt_tokens - MOCK_USAGE.prompt_cache_hit_tokens;
    const reported = {
      inputTokens: input,
      outputTokens: MOCK_USAGE.completion_tokens,
      cacheReadTokens: MOCK_USAGE.prompt_cache_hit_tokens,
      totalTokens: input + MOCK_USAGE.prompt_cache_hit_tokens + MOCK_USAGE.completion_tokens,
    };
    const shape = sdkWireShape({
      transcript: [
        event("turn/start", {}),
        event("assistant/message", { usage: reported }),
        event("turn/end", { reason: { kind: "completed" } }),
      ],
      requests: [],
    });
    const values = new Map(shape.usage.observed.map((entry) => [entry.field, entry.value]));

    expect(values.get("inputTokens")).toBe(MOCK_USAGE.prompt_cache_miss_tokens);
    expect(values.get("outputTokens")).toBe(MOCK_USAGE.completion_tokens);
    expect(values.get("cacheReadTokens")).toBe(MOCK_USAGE.prompt_cache_hit_tokens);
    expect(values.get("totalTokens")).toBe(MOCK_USAGE.prompt_tokens + MOCK_USAGE.completion_tokens);
    expect(usageTranslationStops(shape.usage.observed)).toEqual([]);
    // A clamped zero — the pre-fix wire — is named by location, never accepted as a translation.
    const clamped = shape.usage.observed.map((entry) =>
      entry.field === "inputTokens" ? { ...entry, value: 0 } : entry,
    );
    expect(usageTranslationStops(clamped)).toEqual([
      `usage:inputTokens:assistant/message#1:params.event.data.usage.inputTokens:expected ${input}, observed 0`,
    ]);
  });

  it("stops an otherwise valid populated roster with its request location", () => {
    const populated = wireRequest("mock-model", ["bash", "edit"]);

    // The body passes the request-shape gate; only the non-empty table is the refusal.
    expect(requestWireShape(populated)).not.toBeNull();
    expect(wireToolStops([recorded("sdk", 0, populated)])).toEqual(["wire:tools:sdk#0:bash"]);
    expect(wireToolStops([recorded("headless-1", 0, wireRequest("mock-model", []))])).toEqual([]);
  });

  it("records every outbound frame through the smoke's own writer", () => {
    const transcript: string[] = [];
    const written: string[] = [];
    const io = { transcript, stdin: { write: (text: string) => written.push(text) } };
    writeRpcFrame(io, 1, "initialize", { cwd: "/run", provider: "mock" });
    writeRpcFrame(io, 2, "session/prompt", { sessionId: "phase0", text: "a\nb" });

    const shape = sdkWireShape({
      transcript: [
        ...transcript,
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { sessionId: "phase0" } }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, result: { turn: { id: "t1" } } }),
      ],
      requests: [],
    });

    // The transcript is what the reader sees; stdin receives the same bytes plus one newline each.
    expect(written).toEqual(transcript.map((line) => `${line}\n`));
    expect(shape.initialize.paramsKeys).toEqual(["cwd", "provider"]);
    expect(shape.initialize.resultKeys).toEqual(["sessionId"]);
    expect(shape.promptResultKeys).toEqual(["turn"]);
    // A frame never carries a newline of its own: the writer appends exactly one.
    expect(written.every((text) => text.indexOf("\n") === text.length - 1)).toBe(true);
  });

  it("keeps request order per episode", () => {
    const shape = sdkWireShape({
      transcript: [],
      requests: [
        recorded("headless-1", 0, wireRequest("headless-model", [])),
        recorded("sdk", 0, wireRequest("first-model", [])),
        recorded("sdk", 1, wireRequest("second-model", ["read"])),
      ],
    });

    expect(shape.requests.sdk.map((entry) => entry.model)).toEqual(["first-model", "second-model"]);
    expect(shape.requests["headless-1"].map((entry) => entry.model)).toEqual(["headless-model"]);
    expect(shape.requests["headless-2"]).toEqual([]);
  });
});
