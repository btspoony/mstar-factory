import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { ConversationEntry, ConversationSnapshot } from "@mstar-factory/hub";

import type { ConversationFixture } from "../design/fixture.ts";
import {
  conversationModel,
  conversationState,
  conversationView,
  sendingNode,
  type ConversationEvent,
  type ConversationView,
  type MessageOutcome,
} from "./conversation.ts";
import { timelineTime } from "./timeline.ts";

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
  arrived: [],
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

/** The one state row with a second copy-and-control case needs a probe without the variant. */
const matrixProbes: Readonly<Record<string, readonly ConversationEvent[]>> = {
  ...PROBES,
  reconnect: [readFailed, opened],
};

describe("conversationModel fixture rows", () => {
  for (const row of fixture.states) {
    it(`state ${row.name} takes its status, controls and focus rule from the fixture`, () => {
      const probe = matrixProbes[row.name];
      if (probe === undefined) throw new Error(`no probe for fixture row ${row.name}`);
      const model = conversationModel(drive(probe), fixture, true);
      expect(model.state).toBe(row.name);
      expect(model.status).toEqual(
        row.status === null ? null : { text: fixture.copy[row.status], lang: "en" },
      );
      expect(model.controls.sendDisabled).toBe(row.send !== "text");
      expect(model.controls.retryVisible).toBe(row.retry !== "hidden");
      expect(model.controls.retryDisabled).toBe(row.retry === "disabled");
      expect(model.controls.composerEditable).toBe(row.composer === "editable");
      expect(model.focus).toBe(row.focus);
      expect(model.historyBusy).toBe(row.history === "loading");
      expect(model.attention).toBe(
        row.name === "failure before admission" || row.name === "failure after admission",
      );
    });
  }

  it("every copy string the model emits is the fixture's", () => {
    const copy = new Set(Object.values(fixture.copy));
    for (const events of Object.values(PROBES)) {
      const model = conversationModel(drive(events), fixture, true);
      if (model.status !== null) {
        expect(copy.has(model.status.text)).toBe(true);
        expect(model.status.lang).toBe("en");
      }
      for (const node of model.nodes) {
        if (node.kind !== "group") continue;
        for (const item of node.items) {
          if (item.kind === "send-state") expect(item.text).toBe(fixture.copy["sending"]);
        }
      }
    }
  });

  it("the heading is the fixture template around the name the read carried", () => {
    const loaded = conversationModel(drive([read(snapshot())]), fixture, true);
    const [prefix] = fixture.heading.template.split("{factory_display_name}");
    expect(loaded.heading).toEqual([{ text: prefix, lang: "en" }, { text: "acme" }]);
    const loading = conversationModel(drive([]), fixture, true);
    expect(loading.heading).toEqual([{ text: fixture.heading.foremanName, lang: "en" }]);
    expect(loading.state).toBe("loading history");
    expect(loading.status).toEqual({ text: fixture.copy["loading"], lang: "en" });
    expect(loading.historyBusy).toBe(true);
  });

  it("an unknown settlement shows the fixture's lost copy and an available Retry", () => {
    const model = conversationModel(drive(PROBES["reconnect"]!), fixture, true);
    expect(model.state).toBe("reconnect");
    expect(model.status).toEqual({ text: fixture.copy["lost"], lang: "en" });
    expect(model.attention).toBe(true);
    expect(model.controls.retryVisible).toBe(true);
    expect(model.controls.retryDisabled).toBe(false);
  });
});

describe("conversationModel history", () => {
  it("a new group announces once and only the added group", () => {
    const shown = snapshot([human(3)]);
    const replied = snapshot([human(3), foreman(4, "the reply")]);
    const before = drive([read(shown)]);
    const arrived = conversationView(before, read(replied, before.admissionGeneration));
    expect(conversationModel(arrived, fixture, true).announcement).toEqual([{ text: "the reply" }]);
    const reread = conversationView(arrived, read(replied, arrived.admissionGeneration));
    expect(reread.arrived).toEqual([]);
    expect(conversationModel(reread, fixture, true).announcement).toBeNull();
  });

  it("the first read announces no restored history", () => {
    const view = drive([read(snapshot([human(3), foreman(4)]))]);
    expect(view.arrived).toEqual([]);
    expect(conversationModel(view, fixture, true).announcement).toBeNull();
  });

  it("arrival while scrolled up keeps the position and shows New reply", () => {
    const shown = snapshot([human(3)]);
    const replied = snapshot([human(3), foreman(4, "the reply")]);
    const view = conversationView(drive([read(shown)]), read(replied, 0));
    expect(conversationModel(view, fixture, true).controls.newReplyVisible).toBe(false);
    const scrolledUp = conversationModel(view, fixture, false);
    expect(scrolledUp.controls.newReplyVisible).toBe(true);
    expect(scrolledUp.announcement).toEqual([{ text: "the reply" }]);
  });

  it("a turn-failed entry renders the post-failure copy and no fabricated reply", () => {
    const view = drive([read(snapshot([human(3), turnFailed(4)]))]);
    const model = conversationModel(view, fixture, true);
    expect(model.state).toBe("failure after admission");
    const failed = model.nodes.filter((node) => node.kind === "turn-failed");
    expect(failed).toEqual([{ kind: "turn-failed", key: "4", text: fixture.copy["postFailure"] }]);
    expect(model.nodes.some((node) => node.kind === "group" && node.from === "foreman")).toBe(false);
  });

  it("a human entry renders right and a foreman entry left with the name on the group", () => {
    const view = drive([read(snapshot([human(3, "one"), foreman(4, "two"), foreman(5, "three")]))]);
    const groups = conversationModel(view, fixture, true).nodes.flatMap((node) =>
      node.kind === "group" ? [node] : [],
    );
    // One group per contiguous run: the Foreman name renders once for both of its bubbles.
    expect(groups.map((group) => group.from)).toEqual(["human", "foreman"]);
    expect(groups[1]?.items).toEqual([
      { kind: "bubble", text: "two" },
      { kind: "bubble", text: "three" },
    ]);
  });

  it("date separators and quiet time labels follow Archive order", () => {
    const later = "2026-12-06T00:10:00Z";
    const view = drive([
      read(
        snapshot([
          human(3, "before midnight"),
          { sequence: 4, occurredAt: later, role: "human", text: "after midnight" },
        ]),
      ),
    ]);
    const locale = { locale: "en-GB", timeZone: "UTC" };
    const model = conversationModel(view, fixture, true, locale);
    const kinds = model.nodes.map((node) => node.kind);
    expect(kinds.filter((kind) => kind === "date-separator")).toHaveLength(2);
    const times = model.nodes.flatMap((node) => (node.kind === "time" ? [node] : []));
    expect(times.map((node) => node.datetime)).toEqual([AT, later]);
    const first = timelineTime(AT, locale);
    expect(times[0]).toEqual({
      kind: "time",
      key: "3",
      datetime: AT,
      visible: first.visible,
      accessible: first.accessible,
      lang: first.lang,
    });
  });

  it("sending shows one pending local bubble and never an entry", () => {
    const view = drive([read(snapshot()), started(TURN, "  keep this\n")]);
    expect(view.entries).toEqual([]);
    expect(sendingNode(view)).toEqual({
      kind: "group",
      key: TURN,
      from: "human",
      items: [{ kind: "bubble", text: "  keep this\n" }],
    });
    const model = conversationModel(view, fixture, true);
    expect(model.state).toBe("sending");
    expect(model.status).toEqual({ text: fixture.copy["sending"], lang: "en" });
    expect(model.nodes.at(-1)).toEqual({
      kind: "group",
      key: TURN,
      from: "human",
      items: [
        { kind: "bubble", text: "  keep this\n" },
        { kind: "send-state", text: fixture.copy["sending"] },
      ],
    });
    expect(sendingNode(drive([read(snapshot())]))).toBeNull();
  });
});
