import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { ConversationEntry, ConversationSnapshot } from "@mstar-factory/hub";

import type { ConversationFixture } from "../design/fixture.ts";
import {
  conversationState,
  conversationView,
  type ConversationEvent,
  type ConversationView,
  type MessageOutcome,
} from "./conversation.ts";

const fixture = JSON.parse(
  readFileSync(
    new URL("../design/foreman-conversation.fixture.json", import.meta.url),
    "utf8",
  ),
) as ConversationFixture;

const TURN = "turn-1234";
const AT = "2026-12-05T09:41:00Z";

const human = (sequence: number, text = "hello"): ConversationEntry => ({
  sequence,
  occurredAt: AT,
  role: "human",
  text,
});

const foreman = (sequence: number, text = "hi"): ConversationEntry => ({
  sequence,
  occurredAt: AT,
  role: "foreman",
  text,
});

const turnFailed = (sequence: number): ConversationEntry => ({
  sequence,
  occurredAt: AT,
  role: "turn-failed",
  text: "",
});

const snapshot = (
  entries: readonly ConversationEntry[] = [],
  turn: ConversationSnapshot["turn"] = { inFlight: false, humanSequence: null },
): ConversationSnapshot => ({ factoryName: "acme", entries, turn });

/** The view `main.ts` hands to its first event: nothing read, nothing sent. */
const EMPTY: ConversationView = {
  factoryName: null,
  entries: [],
  connection: "ready",
  turn: { inFlight: false, humanSequence: null },
  candidate: null,
  lastOutcome: null,
  dismissedSuccess: false,
  restoredDraft: null,
  hasLoaded: false,
  admissionGeneration: 0,
};

const read = (value: ConversationSnapshot, generation = 0): ConversationEvent => ({
  type: "read",
  generation,
  outcome: { ok: true, snapshot: value },
});
const readFailed: ConversationEvent = { type: "read", generation: 0, outcome: { ok: false } };
const opened: ConversationEvent = { type: "opened" };
const edited: ConversationEvent = { type: "draft-edited" };
const started = (turnId = TURN, text = "hello"): ConversationEvent => ({
  type: "send-started",
  turnId,
  text,
});
const settled = (outcome: MessageOutcome, turnId = TURN): ConversationEvent => ({
  type: "send-settled",
  turnId,
  outcome,
});
const lost = (turnId = TURN, text = "hello"): ConversationEvent => ({
  type: "send-failed",
  turnId,
  text,
});

const drive = (
  events: readonly ConversationEvent[],
  from: ConversationView = EMPTY,
): ConversationView => events.reduce(conversationView, from);

/** One event sequence per fixture state row, each applied from the empty view. */
const PROBES: Readonly<Record<string, readonly ConversationEvent[]>> = {
  empty: [read(snapshot())],
  "loading history": [],
  sending: [read(snapshot()), started()],
  thinking: [read(snapshot([human(3)], { inFlight: true, humanSequence: 3 }))],
  busy: [read(snapshot([human(3), foreman(4)], { inFlight: true, humanSequence: 5 }))],
  success: [
    read(snapshot([human(3)], { inFlight: true, humanSequence: 3 })),
    read(snapshot([human(3), foreman(4)], { inFlight: false, humanSequence: 3 })),
  ],
  "failure before admission": [
    read(snapshot()),
    started(),
    settled({ status: "refused", reason: "over-bound" }),
  ],
  "failure after admission": [
    read(snapshot([human(3), turnFailed(4)], { inFlight: false, humanSequence: 3 })),
  ],
  stale: [read(snapshot([human(3)])), readFailed],
  unavailable: [readFailed],
  reconnect: [read(snapshot()), started(), lost()],
};

describe("conversationState fixture rows", () => {
  for (const row of fixture.states) {
    it(`state ${row.name} is reached from an event sequence`, () => {
      const probe = PROBES[row.name];
      if (probe === undefined) throw new Error(`no probe for fixture row ${row.name}`);
      expect(conversationState(drive(probe))).toBe(row.name);
    });
  }
});

describe("conversationView", () => {
  it("a failed read keeps the last-good entries", () => {
    const shown = [human(1), foreman(2)];
    const view = drive([read(snapshot(shown)), readFailed]);
    expect(view.entries).toEqual(shown);
    expect(view.hasLoaded).toBe(true);
    expect(view.connection).toBe("stale");
    expect(conversationState(view)).toBe("stale");
  });

  it("a lost send answer keeps its turnId and enters unknown settlement", () => {
    const view = drive([read(snapshot()), started(), lost()]);
    expect(view.candidate).toEqual({ turnId: TURN, text: "hello", phase: "unknown" });
    expect(conversationState(view)).toBe("reconnect");
  });

  it("a duplicate reconciles the candidate to its human sequence", () => {
    const view = drive([
      read(snapshot([human(4)])),
      started(),
      settled({ status: "duplicate", humanSequence: 4 }),
    ]);
    expect(view.candidate).toBeNull();
    expect(view.turn.humanSequence).toBe(4);
  });

  it("a lost answer settled by its same-ID duplicate keeps the success", () => {
    const answered = snapshot([human(3), foreman(4)]);
    const view = drive([
      read(snapshot()),
      started(TURN, "hello"),
      lost(),
      read(snapshot([human(3)], { inFlight: true, humanSequence: 3 })),
      read(answered),
      started(TURN, "hello"),
      settled({ status: "duplicate", humanSequence: 3 }),
    ]);
    expect(view.candidate).toBeNull();
    expect(view.lastOutcome).toEqual({ kind: "success", sequence: 3 });
    expect(conversationState(view)).toBe("success");
    const reread = conversationView(view, read(answered, view.admissionGeneration));
    expect(reread.lastOutcome).toEqual({ kind: "success", sequence: 3 });
    expect(conversationState(reread)).toBe("success");
  });

  it("a duplicate cannot resurrect a success dismissed by a draft edit", () => {
    const answered = snapshot([human(3), foreman(4)]);
    const view = drive([
      read(snapshot()),
      started(TURN),
      lost(),
      read(snapshot([human(3)], { inFlight: true, humanSequence: 3 })),
      read(answered),
      edited,
      started(TURN),
      settled({ status: "duplicate", humanSequence: 3 }),
    ]);
    expect(view.lastOutcome).toBeNull();
    expect(conversationState(view)).toBe("idle");
    const reread = conversationView(view, read(answered, view.admissionGeneration));
    expect(reread.lastOutcome).toBeNull();
    expect(conversationState(reread)).toBe("idle");
  });

  it("a draft edit before the reply cannot dismiss the success that reply records", () => {
    const answered = snapshot([human(3), foreman(4)]);
    const view = drive([
      read(snapshot()),
      started(TURN),
      lost(),
      edited,
      read(snapshot([human(3)], { inFlight: true, humanSequence: 3 })),
      read(answered),
      started(TURN),
      settled({ status: "duplicate", humanSequence: 3 }),
    ]);
    expect(view.candidate).toBeNull();
    expect(view.lastOutcome).toEqual({ kind: "success", sequence: 3 });
    expect(conversationState(view)).toBe("success");
    const reread = conversationView(view, read(answered, view.admissionGeneration));
    expect(reread.lastOutcome).toEqual({ kind: "success", sequence: 3 });
    expect(conversationState(reread)).toBe("success");
  });

  it("a duplicate derives the success from an already observed reply", () => {
    const view = drive([
      read(snapshot([human(3), foreman(4)])),
      started(),
      settled({ status: "duplicate", humanSequence: 3 }),
    ]);
    expect(view.lastOutcome).toEqual({ kind: "success", sequence: 3 });
    expect(conversationState(view)).toBe("success");
  });

  it("a new send clears the dismissal so its own reply announces success", () => {
    const view = drive(
      [
        started("turn-next", "again"),
        settled({ status: "admitted", humanSequence: 5 }, "turn-next"),
        read(snapshot([human(5)], { inFlight: true, humanSequence: 5 }), 1),
        read(snapshot([human(5), foreman(6)]), 1),
      ],
      conversationView(EMPTY, edited),
    );
    expect(view.lastOutcome).toEqual({ kind: "success", sequence: 5 });
    expect(conversationState(view)).toBe("success");
  });

  it("a duplicate without a reply does not invent a success", () => {
    const view = drive([
      read(snapshot([human(4)])),
      started(),
      settled({ status: "duplicate", humanSequence: 4 }),
    ]);
    expect(view.candidate).toBeNull();
    expect(view.turn).toEqual({ inFlight: false, humanSequence: 4 });
    expect(view.lastOutcome).toBeNull();
    expect(conversationState(view)).toBe("idle");
  });

  it("a refused send restores the exact draft and the same turnId", () => {
    const text = "  keep this\n";
    const view = drive([
      read(snapshot()),
      started(TURN, text),
      settled({ status: "refused", reason: "unmeasurable" }),
    ]);
    expect(view.restoredDraft).toEqual({ text, turnId: TURN });
    expect(view.candidate).toBeNull();
    expect(conversationState(view)).toBe("failure before admission");
  });

  it("whitespace-only text never starts a send", () => {
    for (const text of ["", "  \n\t "]) {
      const view = drive([read(snapshot()), started(TURN, text)]);
      expect(view.candidate).toBeNull();
      expect(conversationState(view)).toBe("empty");
    }
  });

  it("a second activation during sending is ignored", () => {
    const view = drive([
      read(snapshot()),
      started("turn-first", "one"),
      started("turn-second", "two"),
    ]);
    expect(view.candidate).toEqual({ turnId: "turn-first", text: "one", phase: "sending" });
  });

  it("a turn-failed entry clears the in-flight turn", () => {
    const view = drive([
      read(snapshot([human(3)], { inFlight: true, humanSequence: 3 })),
      read(snapshot([human(3), turnFailed(4)], { inFlight: false, humanSequence: 3 })),
    ]);
    expect(view.turn.inFlight).toBe(false);
    expect(conversationState(view)).toBe("failure after admission");
  });

  it("a settlement for another turn never replaces the current candidate", () => {
    const view = drive([read(snapshot()), started("turn-current", "now")]);
    const refusal = settled({ status: "refused", reason: "latched" }, "turn-old");
    const unknown = lost("turn-old", "then");
    expect(conversationView(view, refusal)).toBe(view);
    expect(conversationView(view, unknown)).toBe(view);
  });

  it("an open after a failed read announces the reconnect while its read runs", () => {
    const view = drive([readFailed, opened]);
    expect(view.connection).toBe("reconnecting");
    expect(conversationState(view)).toBe("reconnect");
  });

  it("a draft edit clears the restored draft and the stale outcome copy", () => {
    const refused = drive([
      read(snapshot()),
      started(),
      settled({ status: "refused", reason: "latched" }),
    ]);
    const view = conversationView(refused, edited);
    expect(view.restoredDraft).toBeNull();
    expect(view.lastOutcome).toBeNull();
    expect(conversationState(view)).toBe("empty");
  });

  it("identical earlier text never clears a pending candidate", () => {
    const view = drive([
      read(snapshot([human(1)])),
      started(TURN, "hello"),
      read(snapshot([human(1)])),
    ]);
    expect(view.candidate).toEqual({ turnId: TURN, text: "hello", phase: "sending" });
    expect(conversationState(view)).toBe("sending");
  });

  it("identical earlier text never swallows a refusal or its draft", () => {
    const text = "  hello\n";
    const view = drive([
      read(snapshot([human(1, text)])),
      started(TURN, text),
      read(snapshot([human(1, text)])),
      settled({ status: "refused", reason: "over-bound" }),
    ]);
    expect(view.candidate).toBeNull();
    expect(view.restoredDraft).toEqual({ text, turnId: TURN });
    expect(conversationState(view)).toBe("failure before admission");
  });

  it("identical earlier text never swallows a busy answer", () => {
    const view = drive([
      read(snapshot([human(1)])),
      started(TURN, "hello"),
      read(snapshot([human(1)])),
      settled({ status: "busy" }),
    ]);
    expect(view.candidate).toBeNull();
    expect(view.restoredDraft).toEqual({ text: "hello", turnId: TURN });
    expect(view.turn.inFlight).toBe(false);
  });

  it("identical earlier text never clears a lost answer, and a same-ID retry re-arms it", () => {
    const view = drive([
      read(snapshot([human(1)])),
      started(TURN, "hello"),
      read(snapshot([human(1)])),
      lost(),
    ]);
    expect(view.candidate).toEqual({ turnId: TURN, text: "hello", phase: "unknown" });
    expect(conversationState(view)).toBe("reconnect");
    expect(conversationView(view, started(TURN, "hello")).candidate).toEqual({
      turnId: TURN,
      text: "hello",
      phase: "sending",
    });
    expect(conversationView(view, started("turn-other", "hello")).candidate).toEqual(view.candidate);
  });

  it("a read started before an admission cannot overwrite the newer turn", () => {
    const before = drive([read(snapshot([human(3)])), started()]);
    const staleRead = read(snapshot([human(3)]), 0);
    const admitted = conversationView(before, settled({ status: "admitted", humanSequence: 5 }));
    expect(admitted.admissionGeneration).toBe(1);
    expect(admitted.turn).toEqual({ inFlight: true, humanSequence: 5 });
    expect(conversationView(admitted, staleRead)).toBe(admitted);
    const applied = conversationView(
      admitted,
      read(snapshot([human(3), human(5)], { inFlight: true, humanSequence: 5 }), 1),
    );
    expect(applied.entries).toHaveLength(2);
    expect(applied.turn).toEqual({ inFlight: true, humanSequence: 5 });
  });

  it("a stale read failure cannot mark a newer admission stale", () => {
    const before = drive([read(snapshot([human(3)])), started()]);
    const admitted = conversationView(before, settled({ status: "duplicate", humanSequence: 3 }));
    const late = conversationView(admitted, readFailed);
    expect(late).toBe(admitted);
    expect(late.connection).toBe("ready");
  });
});
