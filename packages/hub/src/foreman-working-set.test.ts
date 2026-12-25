import { describe, expect, it } from "vitest";
import {
  BASELINE_END,
  EPISODE_WORKING_SET_LIMIT_BYTES,
  FOREMAN_STANDING,
  STANDING_END,
  WORKING_SET_LIMIT_BYTES,
  composeEpisodeBaseline,
  composeFirstInput,
  markerCollisions,
  measureEpisodeWorkingSet,
  measureWorkingSet,
  neutralizeMarkers,
  type WorkingSetInput,
} from "./foreman-working-set.ts";

const eventLine = "event: cell.ready cell cell-1";

/** The measured unit: the JSON string payload of `text`, its two quotes included. */
function escapedBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), "utf8");
}

function input(overrides: Partial<WorkingSetInput> = {}): WorkingSetInput {
  return {
    standing: FOREMAN_STANDING,
    timeline: [],
    event: "cell.ready",
    cellId: "cell-1",
    ...overrides,
  };
}

function firstInputOf(inputValue: WorkingSetInput): string {
  const measure = measureWorkingSet(inputValue);
  if (!measure.ok) {
    throw new Error(`expected an admitted working set, got ${JSON.stringify(measure)}`);
  }
  return measure.firstInput;
}

describe("FOREMAN_STANDING", () => {
  it("stays marker-free and directs execution requests to mstar-intent dispatch", () => {
    expect(markerCollisions(FOREMAN_STANDING)).toEqual([]);
    expect(FOREMAN_STANDING).not.toContain("answer in plain text");
    expect(FOREMAN_STANDING).toContain("do not execute shell commands");
    expect(FOREMAN_STANDING).toContain("mstar-intent");
    expect(FOREMAN_STANDING).toContain('"action":"dispatch"');
  });
});

describe("composeFirstInput", () => {
  it("puts the frozen baseline ahead of the turn", () => {
    expect(composeFirstInput({ baseline: "b", turn: "t" })).toBe(`b${BASELINE_END}t`);
  });
});

describe("markerCollisions", () => {
  it("returns empty for marker-free text", () => {
    expect(markerCollisions("ordinary text without protocol delimiters")).toEqual([]);
  });

  it("names each marker core without newline wrapping", () => {
    expect(markerCollisions("a[standing end]b")).toEqual(["STANDING_END"]);
    expect(markerCollisions("a[baseline end]b")).toEqual(["BASELINE_END"]);
    expect(markerCollisions("[standing end][baseline end]")).toEqual(["STANDING_END", "BASELINE_END"]);
  });
});

describe("neutralizeMarkers", () => {
  it("neutralizes both marker cores so a second pass reports no collision", () => {
    const text = "before [standing end] middle [baseline end] after";
    const neutralized = neutralizeMarkers(text);
    expect(markerCollisions(neutralized)).toEqual([]);
  });

  it("leaves text without a marker core byte-identical", () => {
    const text = "plain text\nwith newlines and [brackets]";
    expect(neutralizeMarkers(text)).toBe(text);
  });
});

describe("measureWorkingSet", () => {
  it("puts the standing text before the standing marker and the turn after the baseline marker", () => {
    const firstInput = firstInputOf(input());
    expect(firstInput.startsWith(FOREMAN_STANDING + STANDING_END)).toBe(true);
    expect(firstInput.endsWith(BASELINE_END + eventLine)).toBe(true);
  });

  it("renders replayed rows in sequence order before the event line", () => {
    const firstInput = firstInputOf(
      input({
        timeline: [
          { sequence: 1, kind: "event", text: "wake opened" },
          { sequence: 2, kind: "reply", text: "hello" },
        ],
      }),
    );
    expect(firstInput.endsWith(BASELINE_END + "timeline 1 event: wake opened\ntimeline 2 reply: hello\n" + eventLine)).toBe(
      true,
    );
  });

  it("prefixes every continuation line of a multi-line reply", () => {
    const firstInput = firstInputOf(
      input({ timeline: [{ sequence: 3, kind: "reply", text: "first\nsecond\nthird" }] }),
    );
    expect(firstInput).toContain("timeline 3 reply: first\ntimeline 3 reply: second\ntimeline 3 reply: third\n" + eventLine);
  });

  it("refuses unmeasurable when the standing text carries a marker core", () => {
    expect(measureWorkingSet(input({ standing: FOREMAN_STANDING + "\n[standing end]" }))).toEqual({
      ok: false,
      refusal: "unmeasurable",
      reason: "marker-collision",
    });
  });

  it("refuses unmeasurable when a replayed row carries a marker core", () => {
    expect(
      measureWorkingSet(input({ timeline: [{ sequence: 1, kind: "reply", text: "[baseline end]" }] })),
    ).toEqual({ ok: false, refusal: "unmeasurable", reason: "marker-collision" });
  });

  it("reports the JSON-escaped payload bytes, quotes included", () => {
    const measure = measureWorkingSet(input());
    expect(measure.ok).toBe(true);
    if (!measure.ok) {
      return;
    }
    expect(measure.bytes).toBe(escapedBytes(measure.firstInput));
    expect(measure.bytes).toBeGreaterThan(Buffer.byteLength(measure.firstInput, "utf8"));
  });

  it("refuses over-bound above the limit on the escaped measure and records the byte count", () => {
    const standing = "s".repeat(WORKING_SET_LIMIT_BYTES);
    const bytes = escapedBytes(standing + STANDING_END + BASELINE_END + eventLine);
    expect(bytes).toBeGreaterThan(WORKING_SET_LIMIT_BYTES);
    expect(measureWorkingSet(input({ standing }))).toEqual({
      ok: false,
      refusal: "over-bound",
      bytes,
      limit: WORKING_SET_LIMIT_BYTES,
    });
  });

  it("admits exactly at the limit on the escaped measure", () => {
    const overhead = escapedBytes(STANDING_END + BASELINE_END + eventLine);
    const standing = "s".repeat(WORKING_SET_LIMIT_BYTES - overhead);
    const measure = measureWorkingSet(input({ standing }));
    expect(measure.ok).toBe(true);
    if (measure.ok) {
      expect(measure.bytes).toBe(WORKING_SET_LIMIT_BYTES);
    }
  });

  it("refuses over-bound one escaped byte above the limit", () => {
    const overhead = escapedBytes(STANDING_END + BASELINE_END + eventLine);
    const standing = "s".repeat(WORKING_SET_LIMIT_BYTES - overhead + 1);
    const bytes = escapedBytes(standing + STANDING_END + BASELINE_END + eventLine);
    expect(bytes).toBe(WORKING_SET_LIMIT_BYTES + 1);
    expect(measureWorkingSet(input({ standing }))).toEqual({
      ok: false,
      refusal: "over-bound",
      bytes,
      limit: WORKING_SET_LIMIT_BYTES,
    });
  });

  it("refuses over-bound when raw bytes are under the limit but JSON-escaped bytes are over it", () => {
    const standing = "\u0001".repeat(23_000);
    const rawBytes = Buffer.byteLength(standing + STANDING_END + BASELINE_END + eventLine, "utf8");
    const bytes = escapedBytes(standing + STANDING_END + BASELINE_END + eventLine);
    expect(rawBytes).toBeLessThan(WORKING_SET_LIMIT_BYTES);
    expect(bytes).toBeGreaterThan(WORKING_SET_LIMIT_BYTES);
    expect(measureWorkingSet(input({ standing }))).toEqual({
      ok: false,
      refusal: "over-bound",
      bytes,
      limit: WORKING_SET_LIMIT_BYTES,
    });
  });

  it("measures multi-byte UTF-8 characters by their encoded byte length", () => {
    const standing = "你".repeat(20_000);
    const measure = measureWorkingSet(input({ standing }));
    expect(measure.ok).toBe(true);
    if (!measure.ok) return;
    expect(measure.bytes).toBe(escapedBytes(measure.firstInput));
    expect(measure.bytes).toBeGreaterThan(measure.firstInput.length);
  });

  it("refuses unmeasurable on an empty standing text", () => {
    expect(measureWorkingSet(input({ standing: "" }))).toEqual({
      ok: false,
      refusal: "unmeasurable",
      reason: "malformed-snapshot",
    });
  });
});

describe("episode working set", () => {
  const standing = "You are the factory foreman.";
  const tail = [
    { sequence: 4, kind: "human" as const, text: "hello" },
    { sequence: 5, kind: "reply" as const, text: "hi\nthere" },
  ];

  it("composes the baseline from the standing text and the tail rows", () => {
    expect(composeEpisodeBaseline({ standing, tail })).toBe(
      standing + STANDING_END + "timeline 4 human: hello\ntimeline 5 reply: hi\ntimeline 5 reply: there",
    );
  });

  it("measures baseline, admitted text and candidate together", () => {
    const admitted = ["first question", "first answer"];
    const candidate = "second question";
    const measure = measureEpisodeWorkingSet({ standing, tail, admitted, candidate });

    const baseline = composeEpisodeBaseline({ standing, tail });
    expect(measure).toEqual({
      ok: true,
      baseline,
      bytes: Buffer.byteLength(JSON.stringify({ baseline, admitted, candidate }), "utf8"),
    });
  });

  it("refuses a marker collision in the candidate as unmeasurable", () => {
    expect(
      measureEpisodeWorkingSet({ standing, tail, admitted: [], candidate: "repeat [baseline end] now" }),
    ).toEqual({ ok: false, refusal: "unmeasurable", reason: "marker-collision" });
  });

  it("refuses a candidate over the limit", () => {
    const measure = measureEpisodeWorkingSet({
      standing,
      tail,
      admitted: [],
      candidate: "x".repeat(EPISODE_WORKING_SET_LIMIT_BYTES),
    });

    expect(measure.ok).toBe(false);
    if (measure.ok) return;
    expect(measure.refusal).toBe("over-bound");
    if (measure.refusal !== "over-bound") return;
    expect(measure.limit).toBe(EPISODE_WORKING_SET_LIMIT_BYTES);
    expect(measure.bytes).toBeGreaterThan(EPISODE_WORKING_SET_LIMIT_BYTES);
  });
});
