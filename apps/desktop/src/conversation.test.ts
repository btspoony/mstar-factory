import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import type { ConversationEntry, ConversationSnapshot } from "@mstar-factory/hub";

import type { ConversationFixture } from "../design/fixture.ts";
import {
  applyFocus,
  applyHistoryPlacement,
  conversationModel,
  conversationState,
  conversationView,
  createConversationFlow,
  draftTurnId,
  enterSends,
  focusRestoredDraft,
  focusTarget,
  historyPlacement,
  installOwnerScrollAcknowledgement,
  OWNER_INTENT_WINDOW_MS,
  planHistoryPaint,
  POLL_INTERVAL_MS,
  restoreDraftInto,
  restoredDraftText,
  sendingNode,
  type ConversationEvent,
  type ConversationFlow,
  type ConversationView,
  type MessageOutcome,
  type ScrollSurface,
} from "./conversation.ts";
import { timelineTime } from "./timeline.ts";

// Rendering `conversationNode` in this DOM-free suite: the Tauri bridge must never run.
vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => new Promise(() => {}),
  Channel: class {},
}));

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
  arrivalsVisible: false,
  unseen: [],
  reconnected: false,
};

const read = (value: ConversationSnapshot, generation = 0, visible = true): ConversationEvent => ({
  type: "read",
  generation,
  visible,
  outcome: { ok: true, snapshot: value },
});
const readFailed: ConversationEvent = { type: "read", generation: 0, visible: true, outcome: { ok: false } };
const opened: ConversationEvent = { type: "opened" };
const edited: ConversationEvent = { type: "draft-edited" };
const appliedDraft: ConversationEvent = { type: "draft-applied" };
const followed: ConversationEvent = { type: "followed" };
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
    appliedDraft,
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

  it("a refused send retains the exact draft until the painter restores it", () => {
    const text = "  keep this\n";
    const view = drive([
      read(snapshot()),
      started(TURN, text),
      settled({ status: "refused", reason: "unmeasurable" }),
    ]);
    expect(view.restoredDraft).toEqual({ text, turnId: TURN, applied: false });
    expect(view.candidate).toBeNull();
    // Nothing claims the draft is back until it is actually in the composer.
    expect(conversationState(view)).toBe("empty");
    const applied = conversationView(view, appliedDraft);
    expect(applied.restoredDraft).toEqual({ text, turnId: TURN, applied: true });
    expect(conversationState(applied)).toBe("failure before admission");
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

  it("a draft edit clears an applied draft and its stale outcome copy", () => {
    const refused = drive([
      read(snapshot()),
      started(),
      settled({ status: "refused", reason: "latched" }),
      appliedDraft,
    ]);
    const view = conversationView(refused, edited);
    expect(view.restoredDraft).toBeNull();
    expect(view.lastOutcome).toBeNull();
    expect(conversationState(view)).toBe("empty");
  });

  it("a retained draft survives newer text and is recovered only when the composer empties", () => {
    const refused = drive([
      read(snapshot()),
      started(TURN, "hello"),
      settled({ status: "refused", reason: "over-bound" }),
      edited,
    ]);
    // The owner typed a newer draft: the candidate is kept, but nothing claims a restoration.
    expect(refused.restoredDraft).toEqual({ text: "hello", turnId: TURN, applied: false });
    expect(conversationState(refused)).toBe("empty");
    expect(restoredDraftText(refused, "follow-up")).toBeNull();
    expect(restoredDraftText(refused, "")).toBe("hello");
    // Only an applied, unedited restoration may reuse the refused submission id.
    expect(draftTurnId(refused, "hello", () => "minted")).toBe("minted");
    const applied = conversationView(refused, appliedDraft);
    expect(draftTurnId(applied, "hello", () => "minted")).toBe(TURN);
    expect(conversationState(applied)).toBe("failure before admission");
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
    expect(view.restoredDraft).toEqual({ text, turnId: TURN, applied: false });
    expect(conversationState(view)).toBe("idle");
  });

  it("identical earlier text never swallows a busy answer", () => {
    const view = drive([
      read(snapshot([human(1)])),
      started(TURN, "hello"),
      read(snapshot([human(1)])),
      settled({ status: "busy" }),
    ]);
    expect(view.candidate).toBeNull();
    expect(view.restoredDraft).toEqual({ text: "hello", turnId: TURN, applied: false });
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

  it("an unreconciled send keeps the lost copy after a failed retry read", () => {
    const view = drive([
      read(snapshot([human(3)])),
      started(TURN, "hello"),
      lost(),
      readFailed,
    ]);
    expect(view.connection).toBe("stale");
    expect(view.candidate?.phase).toBe("unknown");
    expect(conversationState(view)).toBe("reconnect");
    const model = conversationModel(view, fixture);
    expect(model.state).toBe("reconnect");
    expect(model.status).toEqual({ text: fixture.copy["lost"], lang: "en" });
    expect(model.attention).toBe(true);
    expect(model.controls.retryVisible).toBe(true);
    expect(model.controls.retryDisabled).toBe(false);
    expect(model.controls.sendDisabled).toBe(true);
    // Without an unreconciled candidate the ordinary connection copy still applies.
    const ordinary = drive([read(snapshot([human(3)])), readFailed]);
    expect(conversationModel(ordinary, fixture).status).toEqual({
      text: fixture.copy["stale"],
      lang: "en",
    });
  });
});

/** The one state row with a second copy-and-control case needs a probe without the variant. */
const matrixProbes: Readonly<Record<string, readonly ConversationEvent[]>> = {
  ...PROBES,
  reconnect: [readFailed, opened],
};

describe("conversationModel fixture rows", () => {
  for (const row of fixture.states) {
    it(`state ${row.name} takes its status, controls and focus policy from the fixture`, () => {
      const probe = matrixProbes[row.name];
      if (probe === undefined) throw new Error(`no probe for fixture row ${row.name}`);
      const model = conversationModel(drive(probe), fixture);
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
      const model = conversationModel(drive(events), fixture);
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
    const loaded = conversationModel(drive([read(snapshot())]), fixture);
    const [prefix] = fixture.heading.template.split("{factory_display_name}");
    expect(loaded.heading).toEqual([{ text: prefix, lang: "en" }, { text: "acme" }]);
    const loading = conversationModel(drive([]), fixture);
    expect(loading.heading).toEqual([{ text: fixture.heading.foremanName, lang: "en" }]);
    expect(loading.state).toBe("loading history");
    expect(loading.status).toEqual({ text: fixture.copy["loading"], lang: "en" });
    expect(loading.historyBusy).toBe(true);
  });

  it("a successful reconnect shows the connected copy until the next read or draft edit", () => {
    const recovered = drive([
      read(snapshot([human(3)])),
      readFailed,
      read(snapshot([human(3)]), 0),
    ]);
    expect(conversationModel(recovered, fixture).status).toEqual({
      text: fixture.copy["connected"],
      lang: "en",
    });
    const reread = conversationView(recovered, read(snapshot([human(3)]), 0));
    expect(conversationModel(reread, fixture).status).toBeNull();
    const edited = conversationView(recovered, { type: "draft-edited" });
    expect(conversationModel(edited, fixture).status).toBeNull();
  });

  it("an unknown settlement shows the fixture's lost copy and an available Retry", () => {
    const model = conversationModel(drive(PROBES["reconnect"]!), fixture);
    expect(model.state).toBe("reconnect");
    expect(model.status).toEqual({ text: fixture.copy["lost"], lang: "en" });
    expect(model.attention).toBe(true);
    expect(model.controls.retryVisible).toBe(true);
    expect(model.controls.retryDisabled).toBe(false);
  });

  it("idle keeps normal send eligibility and an editable composer without status copy", () => {
    const shown = snapshot([human(3), foreman(4)]);
    const reopened = drive([read(shown), opened, read(shown)]);
    expect(conversationState(reopened)).toBe("idle");
    const model = conversationModel(reopened, fixture);
    expect(model.status).toBeNull();
    expect(model.controls.sendDisabled).toBe(false);
    expect(model.controls.composerEditable).toBe(true);
    expect(model.controls.retryVisible).toBe(false);
    expect(model.focus).toBe("none");
  });

  it("a success cleared by the next draft edit is idle and accepts a follow-up", () => {
    const answered = snapshot([human(3), foreman(4)]);
    const success = drive([
      read(snapshot([human(3)], { inFlight: true, humanSequence: 3 })),
      read(answered),
    ]);
    expect(conversationState(success)).toBe("success");
    const followUp = conversationView(success, edited);
    expect(conversationState(followUp)).toBe("idle");
    const model = conversationModel(followUp, fixture);
    expect(model.status).toBeNull();
    expect(model.controls.sendDisabled).toBe(false);
    expect(model.controls.composerEditable).toBe(true);
  });
});

describe("focus policy", () => {
  const composer = { focus: vi.fn() };

  it("the design states map to their focus target and every other state moves nothing", () => {
    expect(focusTarget("sending")).toBe("composer");
    expect(focusTarget("busy")).toBe("draft");
    expect(focusTarget("failure before admission")).toBe("draft");
    expect(focusTarget("failure after admission")).toBe("none");
    expect(focusTarget("idle")).toBe("none");
  });

  it("focus is spent once per state change; a repaint and a none target leave focus alone", () => {
    composer.focus.mockClear();
    const sending = { state: "sending" as const, focus: "composer" as const };
    let previous = applyFocus(null, sending, composer, false);
    expect(composer.focus).toHaveBeenCalledTimes(1);
    previous = applyFocus(previous, sending, composer, false);
    expect(composer.focus).toHaveBeenCalledTimes(1);
    previous = applyFocus(previous, { state: "thinking", focus: "none" }, composer, false);
    expect(composer.focus).toHaveBeenCalledTimes(1);
    expect(previous).toBe("thinking");
  });

  it("a closed panel never takes focus, and its transition is still spent", () => {
    composer.focus.mockClear();
    const next = applyFocus(null, { state: "busy", focus: "draft" }, composer, true);
    expect(next).toBe("busy");
    expect(composer.focus).not.toHaveBeenCalled();
    applyFocus(next, { state: "busy", focus: "draft" }, composer, false);
    expect(composer.focus).not.toHaveBeenCalled();
  });
});

describe("conversationModel history", () => {
  it("a new group announces once and only the added group", () => {
    const shown = snapshot([human(3)]);
    const replied = snapshot([human(3), foreman(4, "the reply")]);
    const before = drive([read(shown)]);
    const arrived = conversationView(before, read(replied, before.admissionGeneration));
    expect(conversationModel(arrived, fixture).announcement).toEqual([
      { key: "4", text: "the reply" },
    ]);
    const reread = conversationView(arrived, read(replied, arrived.admissionGeneration));
    expect(reread.arrived).toEqual([]);
    expect(conversationModel(reread, fixture).announcement).toBeNull();
  });

  it("the first read announces no restored history", () => {
    const view = drive([read(snapshot([human(3), foreman(4)]))]);
    expect(view.arrived).toEqual([]);
    expect(conversationModel(view, fixture).announcement).toBeNull();
  });

  it("an arrival shows New reply whatever the scroll geometry until the owner acknowledges it", () => {
    const shown = snapshot([human(3)]);
    const replied = snapshot([human(3), foreman(4, "the reply")]);
    const view = conversationView(drive([read(shown)]), read(replied, 0));
    // Geometry is not an acknowledgement: the durable arrival keeps the affordance.
    expect(conversationModel(view, fixture).controls.newReplyVisible).toBe(true);
    expect(conversationModel(view, fixture).announcement).toEqual([
      { key: "4", text: "the reply" },
    ]);
  });

  it("unseen arrivals survive unchanged polls until the owner acknowledges them", () => {
    const shown = snapshot([human(3)]);
    const replied = snapshot([human(3), foreman(4, "the reply")]);
    const arrived = conversationView(drive([read(shown)]), read(replied, 0));
    expect(arrived.unseen).toEqual([4]);
    const replayed = conversationView(arrived, read(replied, 0));
    expect(replayed.arrived).toEqual([]);
    expect(replayed.unseen).toEqual([4]);
    expect(conversationModel(replayed, fixture).controls.newReplyVisible).toBe(true);
    const seen = conversationView(replayed, { type: "seen" });
    expect(seen.unseen).toEqual([]);
    expect(conversationModel(seen, fixture).controls.newReplyVisible).toBe(false);
  });

  it("a hidden arrival survives reopen and only an owner action acknowledges it", () => {
    const shown = snapshot([human(3)]);
    const replied = snapshot([human(3), foreman(4, "the reply")]);
    const arrived = conversationView(drive([read(shown)]), read(replied, 0));
    // The reopen at the bottom and its unchanged read keep the arrival and its affordance.
    const reopened = conversationView(arrived, opened);
    const replayed = conversationView(reopened, read(replied, 0));
    expect(replayed.unseen).toEqual([4]);
    expect(conversationModel(replayed, fixture).controls.newReplyVisible).toBe(true);
    // Only the explicit acknowledgement clears it.
    expect(conversationView(replayed, { type: "seen" }).unseen).toEqual([]);
  });

  it("a render at the bottom cannot consume the owner's later scroll acknowledgement", () => {
    const shown = snapshot([human(3)]);
    const replied = snapshot([human(3), foreman(4, "the reply")]);
    const arrived = conversationView(drive([read(shown)]), read(replied, 0));
    // The paint's own render at the bottom is not the owner reaching it.
    expect(conversationModel(arrived, fixture).controls.newReplyVisible).toBe(true);
    const seen = conversationView(arrived, { type: "seen" });
    expect(seen.unseen).toEqual([]);
    expect(conversationModel(seen, fixture).controls.newReplyVisible).toBe(false);
  });

  it("identical consecutive replies are announced separately by entry sequence", () => {
    const first = conversationView(
      drive([read(snapshot([human(3)]))]),
      read(snapshot([human(3), foreman(4, "same")]), 0),
    );
    const second = conversationView(
      first,
      read(snapshot([human(3), foreman(4, "same"), foreman(5, "same")]), 0),
    );
    expect(conversationModel(first, fixture).announcement).toEqual([
      { key: "4", text: "same" },
    ]);
    expect(conversationModel(second, fixture).announcement).toEqual([
      { key: "5", text: "same" },
    ]);
    expect(second.unseen).toEqual([4, 5]);
  });

  it("a turn-failed entry renders the post-failure copy and no fabricated reply", async () => {
    const view = drive([read(snapshot([human(3), turnFailed(4)]))]);
    const model = conversationModel(view, fixture);
    expect(model.state).toBe("failure after admission");
    const failed = model.nodes.filter((node) => node.kind === "turn-failed");
    expect(failed).toEqual([{ kind: "turn-failed", key: "4", text: fixture.copy["postFailure"] }]);
    expect(model.nodes.some((node) => node.kind === "group" && node.from === "foreman")).toBe(false);
    // The controlled bubble renders the copy as English; an Archive bubble stays untagged.
    const bubbleTemplate = () => {
      const bubble = { lang: "", textContent: "" };
      return {
        content: {
          firstElementChild: {
            cloneNode: () => ({
              querySelector: (selector: string) => (selector === ".bubble" ? bubble : null),
            }),
          },
        },
      };
    };
    vi.stubGlobal("document", {
      querySelector: (selector: string) =>
        selector.startsWith("template[") ? bubbleTemplate() : { addEventListener: () => {} },
      createElement: () => ({ className: "", textContent: "", lang: "", append: () => {} }),
      addEventListener: () => {},
    });
    vi.stubGlobal("window", { addEventListener: () => {} });
    // The stubs must exist before main.ts boots, so a static import cannot work here.
    const { conversationNode } = await import("./main.ts");
    const postFailure = fixture.copy["postFailure"]!;
    const controlled = conversationNode({
      kind: "turn-failed",
      key: "4",
      text: postFailure,
    }).querySelector<HTMLElement>(".bubble");
    expect(controlled?.lang).toBe("en");
    expect(controlled?.textContent).toBe(postFailure);
    const archive = conversationNode({
      kind: "group",
      key: "3",
      from: "human",
      items: [{ kind: "bubble", text: "hello" }],
    }).querySelector<HTMLElement>(".bubble");
    expect(archive?.lang).toBe("");
    expect(archive?.textContent).toBe("hello");
  });

  it("a human entry renders right and a foreman entry left with the name on the group", () => {
    const view = drive([read(snapshot([human(3, "one"), foreman(4, "two"), foreman(5, "three")]))]);
    const groups = conversationModel(view, fixture).nodes.flatMap((node) =>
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
    const model = conversationModel(view, fixture, locale);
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
    const model = conversationModel(view, fixture);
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

interface FlowCall {
  readonly command: string;
  readonly args?: Record<string, unknown>;
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function flowHarness(
  respond: (command: string, args?: Record<string, unknown>) => Promise<unknown>,
): { readonly flow: ConversationFlow; readonly calls: FlowCall[]; readonly published: ConversationView[] } {
  const calls: FlowCall[] = [];
  const published: ConversationView[] = [];
  const flow = createConversationFlow({
    invoke: (command, args) => {
      calls.push(args === undefined ? { command } : { command, args });
      return respond(command, args);
    },
    publish: (view) => published.push(view),
  });
  return { flow, calls, published };
}

const readCalls = (calls: readonly FlowCall[]): number =>
  calls.filter((call) => call.command === "read_foreman_conversation").length;
const sendCalls = (calls: readonly FlowCall[]): FlowCall[] =>
  calls.filter((call) => call.command === "send_foreman_message");

describe("conversation flow", () => {
  it("opening reads once and does not focus the composer", async () => {
    const harness = flowHarness(async () => snapshot([human(3)]));
    await harness.flow.open();
    expect(readCalls(harness.calls)).toBe(1);
    expect(sendCalls(harness.calls)).toHaveLength(0);
    expect(conversationModel(harness.flow.state(), fixture).focus).toBe("none");
    expect(harness.flow.state().entries).toEqual([human(3)]);
    harness.flow.dispose();
  });

  it("close and reopen render the same entries and send nothing", async () => {
    const shown = [human(3), foreman(4)];
    const harness = flowHarness(async () => snapshot(shown));
    await harness.flow.open();
    const opened = harness.flow.state();
    harness.flow.close();
    await harness.flow.open();
    expect(readCalls(harness.calls)).toBe(2);
    expect(sendCalls(harness.calls)).toHaveLength(0);
    expect(harness.flow.state().entries).toEqual(opened.entries);
    expect(harness.flow.state().entries).toEqual(shown);
    harness.flow.dispose();
  });

  it("only the latest read publishes", async () => {
    const first = deferred<ConversationSnapshot>();
    const second = deferred<ConversationSnapshot>();
    const queued = [first, second];
    const harness = flowHarness(async () => (queued.shift() ?? second).promise);
    const opened = harness.flow.open();
    const retried = harness.flow.retry();
    second.resolve(snapshot([human(7)]));
    await retried;
    first.resolve(snapshot([human(3)]));
    await opened;
    expect(harness.published.at(-1)?.entries).toEqual([human(7)]);
    expect(harness.flow.state().entries).toEqual([human(7)]);
    harness.flow.dispose();
  });

  it("a send whose answer is lost keeps its turnId and is re-sent once after a successful reconnect", async () => {
    let answers = 0;
    const harness = flowHarness(async (command) => {
      if (command === "send_foreman_message") {
        answers += 1;
        if (answers === 1) throw new Error("CONVERSATION_UNAVAILABLE");
        return { status: "duplicate", humanSequence: 3 } satisfies MessageOutcome;
      }
      return snapshot([human(3), foreman(4)]);
    });
    await harness.flow.open();
    await harness.flow.send("hello", TURN);
    expect(harness.flow.state().candidate).toEqual({ turnId: TURN, text: "hello", phase: "unknown" });
    expect(conversationModel(harness.flow.state(), fixture).status).toEqual({
      text: fixture.copy["lost"],
      lang: "en",
    });
    await harness.flow.retry();
    const sent = sendCalls(harness.calls);
    expect(sent).toHaveLength(2);
    expect(sent[0]?.args).toEqual({ turnId: TURN, text: "hello" });
    expect(sent[1]?.args).toEqual({ turnId: TURN, text: "hello" });
    expect(harness.flow.state().candidate).toBeNull();
    harness.flow.dispose();
  });

  it("text is never trimmed and whitespace-only never sends", async () => {
    const harness = flowHarness(async (command) =>
      command === "send_foreman_message" ? { status: "busy" } : snapshot(),
    );
    await harness.flow.open();
    await harness.flow.send("  \n\t ", TURN);
    expect(sendCalls(harness.calls)).toHaveLength(0);
    await harness.flow.send("  keep this\n", "turn-2");
    expect(sendCalls(harness.calls)).toHaveLength(1);
    expect(sendCalls(harness.calls)[0]?.args).toEqual({ turnId: "turn-2", text: "  keep this\n" });
    expect(harness.flow.state().restoredDraft).toEqual({
      text: "  keep this\n",
      turnId: "turn-2",
      applied: false,
    });
    harness.flow.dispose();
  });

  it("a settled send is followed by one read and then the turn poll", async () => {
    vi.useFakeTimers();
    try {
      const harness = flowHarness(async (command) =>
        command === "send_foreman_message"
          ? ({ status: "admitted", humanSequence: 3 } satisfies MessageOutcome)
          : snapshot([human(3)], { inFlight: true, humanSequence: 3 }),
      );
      await harness.flow.open();
      await harness.flow.send("hello", TURN);
      expect(readCalls(harness.calls)).toBe(2);
      harness.flow.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the poll runs only while a turn is in flight and stops on the settling read", async () => {
    vi.useFakeTimers();
    try {
      const snapshots: ConversationSnapshot[] = [
        snapshot([human(3)], { inFlight: true, humanSequence: 3 }),
        snapshot([human(3)], { inFlight: true, humanSequence: 3 }),
        snapshot([human(3), foreman(4)]),
      ];
      let index = 0;
      const harness = flowHarness(async () => snapshots[Math.min(index++, snapshots.length - 1)]!);
      await harness.flow.open();
      expect(readCalls(harness.calls)).toBe(1);
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      expect(readCalls(harness.calls)).toBe(2);
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      expect(readCalls(harness.calls)).toBe(3);
      expect(conversationModel(harness.flow.state(), fixture).state).toBe("success");
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 5);
      expect(readCalls(harness.calls)).toBe(3);
      harness.flow.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a pending send is polled while its candidate is unsettled and never re-sent", async () => {
    vi.useFakeTimers();
    try {
      const pending = deferred<MessageOutcome>();
      const harness = flowHarness(async (command) =>
        command === "send_foreman_message" ? pending.promise : snapshot([human(3)]),
      );
      await harness.flow.open();
      const sending = harness.flow.send("hello", TURN);
      expect(harness.flow.state().candidate?.phase).toBe("sending");
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      expect(readCalls(harness.calls)).toBe(2);
      expect(sendCalls(harness.calls)).toHaveLength(1);
      expect(harness.flow.state().candidate?.phase).toBe("sending");
      pending.resolve({ status: "busy" });
      await sending;
      expect(harness.flow.state().candidate).toBeNull();
      expect(sendCalls(harness.calls)).toHaveLength(1);
      harness.flow.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("Retry reconnects synchronously, blocks overlap and keeps the lost copy until reconciled", async () => {
    const hold = deferred<ConversationSnapshot>();
    let holding = false;
    let sends = 0;
    const harness = flowHarness(async (command) => {
      if (command === "send_foreman_message") {
        sends += 1;
        if (sends === 1) throw new Error("CONVERSATION_UNAVAILABLE");
        return { status: "duplicate", humanSequence: 3 } satisfies MessageOutcome;
      }
      return holding ? hold.promise : snapshot([human(3), foreman(4)]);
    });
    await harness.flow.open();
    await harness.flow.send("hello", TURN);
    expect(harness.flow.state().candidate?.phase).toBe("unknown");
    holding = true;
    const retried = harness.flow.retry();
    const reconnecting = conversationModel(harness.flow.state(), fixture);
    expect(harness.flow.state().connection).toBe("reconnecting");
    expect(reconnecting.state).toBe("reconnect");
    expect(reconnecting.status).toEqual({ text: fixture.copy["reconnecting"], lang: "en" });
    expect(reconnecting.controls.retryDisabled).toBe(true);
    expect(reconnecting.historyBusy).toBe(true);
    const reads = readCalls(harness.calls);
    await harness.flow.retry();
    expect(readCalls(harness.calls)).toBe(reads);
    hold.resolve(snapshot([human(3), foreman(4)]));
    await retried;
    const recovered = harness.published.find(
      (view) =>
        view.connection === "ready" && view.reconnected && view.candidate?.phase === "unknown",
    );
    expect(recovered).toBeDefined();
    const recoveredModel = conversationModel(recovered!, fixture);
    expect(recoveredModel.state).toBe("reconnect");
    expect(recoveredModel.status).toEqual({ text: fixture.copy["lost"], lang: "en" });
    expect(recoveredModel.attention).toBe(true);
    expect(harness.flow.state().candidate).toBeNull();
    harness.flow.dispose();
  });

  it("a failed retry leaves the lost candidate and an available Retry", async () => {
    let reads = 0;
    const harness = flowHarness(async (command) => {
      if (command === "send_foreman_message") throw new Error("CONVERSATION_UNAVAILABLE");
      reads += 1;
      if (reads >= 3) throw new Error("CONVERSATION_UNAVAILABLE");
      return snapshot([human(3), foreman(4)]);
    });
    await harness.flow.open();
    await harness.flow.send("hello", TURN);
    expect(harness.flow.state().candidate?.phase).toBe("unknown");
    await harness.flow.retry();
    expect(harness.flow.state().connection).toBe("stale");
    expect(harness.flow.state().candidate?.phase).toBe("unknown");
    const model = conversationModel(harness.flow.state(), fixture);
    expect(model.state).toBe("reconnect");
    expect(model.status).toEqual({ text: fixture.copy["lost"], lang: "en" });
    expect(model.attention).toBe(true);
    expect(model.controls.retryVisible).toBe(true);
    expect(model.controls.retryDisabled).toBe(false);
    expect(model.controls.sendDisabled).toBe(true);
    expect(sendCalls(harness.calls)).toHaveLength(1);
    harness.flow.dispose();
  });

  for (const outcome of [
    { status: "refused", reason: "latched" },
    { status: "busy" },
  ] as const) {
    it(`a ${outcome.status} that settles after close restores the draft without focusing the hidden panel`, async () => {
      const pending = deferred<MessageOutcome>();
      const harness = flowHarness(async (command) =>
        command === "send_foreman_message" ? pending.promise : snapshot(),
      );
      await harness.flow.open();
      const sending = harness.flow.send("keep this\n", TURN);
      harness.flow.close();
      pending.resolve(outcome);
      await sending;
      const view = harness.flow.state();
      expect(view.restoredDraft).toEqual({ text: "keep this\n", turnId: TURN, applied: false });
      expect(focusRestoredDraft(view, null, true)).toBe(false);
      expect(focusRestoredDraft(view, null, false)).toBe(true);
      harness.flow.dispose();
    });
  }
});

describe("history viewport placement", () => {
  const surface = (scrollTop: number, scrollHeight: number) => ({ scrollTop, scrollHeight });

  it("pins the first painted history to its newest row", () => {
    const view = drive([read(snapshot([human(1), foreman(2)]))]);
    expect(historyPlacement(EMPTY, view, false)).toBe("newest");
    const history = surface(0, 900);
    applyHistoryPlacement(history, historyPlacement(EMPTY, view, false));
    expect(history.scrollTop).toBe(900);
  });

  it("spends the first placement on the first visible render, not on a hidden one", () => {
    const view = drive([read(snapshot([human(1), foreman(2)]))]);
    const hidden = planHistoryPaint(EMPTY, view, true, false);
    expect(hidden.placement).toBe("keep");
    expect(hidden.painted).toEqual(EMPTY);
    const visible = planHistoryPaint(hidden.painted, view, true, true);
    expect(visible.placement).toBe("newest");
    expect(visible.painted).toEqual({ hasLoaded: view.hasLoaded, entries: view.entries });
    const history = surface(0, 900);
    applyHistoryPlacement(history, visible.placement);
    expect(history.scrollTop).toBe(900);
  });

  it("keeps a same-history reopen where the owner left it", () => {
    const view = drive([read(snapshot([human(1)]))]);
    const first = planHistoryPaint(EMPTY, view, false, true);
    expect(first.placement).toBe("newest");
    expect(planHistoryPaint(first.painted, view, true, true).placement).toBe("keep");
  });

  it("leaves an empty first read and a repaint that added nothing where they are", () => {
    expect(historyPlacement(EMPTY, drive([read(snapshot())]), true)).toBe("keep");
    const loaded = drive([read(snapshot([human(1)]))]);
    const history = surface(120, 700);
    applyHistoryPlacement(history, historyPlacement(loaded, loaded, true));
    expect(history.scrollTop).toBe(120);
  });

  it("follows a bottom-pinned arrival and keeps an older-history position", () => {
    const before = drive([read(snapshot([human(1)]))]);
    const after = conversationView(before, read(snapshot([human(1), foreman(2)]), 0));
    expect(historyPlacement(before, after, true)).toBe("newest");
    expect(historyPlacement(before, after, false)).toBe("keep");
    const older = surface(120, 700);
    applyHistoryPlacement(older, historyPlacement(before, after, false));
    expect(older.scrollTop).toBe(120);
    const bottom = surface(480, 700);
    applyHistoryPlacement(bottom, historyPlacement(before, after, true));
    expect(bottom.scrollTop).toBe(700);
  });

  it("acknowledges only the arrival a visible bottom-follow saw", () => {
    const before = drive([read(snapshot([human(1)]))]);
    const arrived = conversationView(before, read(snapshot([human(1), foreman(2)]), 0));
    const paintedBefore = { hasLoaded: before.hasLoaded, entries: before.entries };
    expect(planHistoryPaint(paintedBefore, arrived, true, true).placement).toBe("newest");
    const seen = conversationView(arrived, followed);
    expect(seen.unseen).toEqual([]);
    expect(conversationModel(seen, fixture).controls.newReplyVisible).toBe(false);
    // Older history keeps its position and the arrival still needs the owner.
    expect(planHistoryPaint(paintedBefore, arrived, false, true).placement).toBe("keep");
    expect(conversationModel(arrived, fixture).controls.newReplyVisible).toBe(true);
    // A hidden follow spends no placement and acknowledges nothing.
    expect(planHistoryPaint(paintedBefore, arrived, true, false).placement).toBe("keep");
    expect(arrived.unseen).toEqual([2]);
  });

  it("a bottom-follow never clears an older pending acknowledgement", () => {
    const first = conversationView(
      drive([read(snapshot([human(1)]))]),
      read(snapshot([human(1), foreman(2)]), 0),
    );
    const second = conversationView(
      first,
      read(snapshot([human(1), foreman(2), foreman(3)]), 0),
    );
    expect(second.unseen).toEqual([2, 3]);
    const seen = conversationView(second, followed);
    expect(seen.unseen).toEqual([2]);
    expect(conversationModel(seen, fixture).controls.newReplyVisible).toBe(true);
  });
});

describe("draft dispatch", () => {
  const refused = (text = "keep this"): ConversationView =>
    drive([
      read(snapshot()),
      started(TURN, text),
      settled({ status: "refused", reason: "sdk-unavailable" }),
    ]);
  const restored = (text = "keep this"): ConversationView =>
    conversationView(refused(text), appliedDraft);

  it("reuses the refused turnId only for an applied unchanged draft", () => {
    expect(draftTurnId(refused(), "keep this", () => "minted")).toBe("minted");
    const view = restored();
    expect(draftTurnId(view, "keep this", () => "minted")).toBe(TURN);
    expect(draftTurnId(view, "keep this!", () => "minted")).toBe("minted");
    expect(draftTurnId(conversationView(view, edited), "keep this", () => "minted")).toBe("minted");
    expect(draftTurnId(EMPTY, "keep this", () => "minted")).toBe("minted");
  });

  it("never replaces a newer draft with the recovered original text", () => {
    const view = refused();
    expect(restoredDraftText(view, "follow-up")).toBeNull();
    expect(restoredDraftText(view, "  ")).toBe("keep this");
    expect(restoredDraftText(EMPTY, "")).toBeNull();
  });

  it("restoring a retained draft marks it applied only after the painter writes the textarea", async () => {
    const harness = flowHarness(async (command) =>
      command === "send_foreman_message"
        ? ({ status: "refused", reason: "latched" } satisfies MessageOutcome)
        : snapshot(),
    );
    await harness.flow.open();
    await harness.flow.send("keep this", TURN);
    expect(harness.flow.state().restoredDraft?.applied).toBe(false);
    expect(conversationState(harness.flow.state())).toBe("empty");
    harness.flow.edited();
    expect(harness.flow.state().restoredDraft?.applied).toBe(false);
    harness.flow.restore();
    // No textarea write has happened yet, so the draft stays unapplied and recoverable.
    expect(harness.flow.state().restoredDraft?.applied).toBe(false);
    expect(conversationState(harness.flow.state())).toBe("empty");
    // The painter emits this only after it assigns the textarea value.
    harness.flow.applied();
    expect(harness.flow.state().restoredDraft?.applied).toBe(true);
    expect(conversationState(harness.flow.state())).toBe("failure before admission");
    harness.flow.dispose();
  });

  it("a cached painter still writes the retained draft before it records it applied", () => {
    const history = drive([
      read(snapshot([human(3), turnFailed(4)], { inFlight: false, humanSequence: 3 })),
      started(TURN, "original"),
      settled({ status: "refused", reason: "latched" }),
    ]);
    // The post-failure state outranks the pre-failure copy, so applying the draft changes no model.
    const cached = JSON.stringify(conversationModel(history, fixture));
    expect(JSON.stringify(conversationModel(conversationView(history, appliedDraft), fixture))).toBe(
      cached,
    );
    const composer = { value: "", focus: vi.fn(), select: vi.fn() };
    expect(restoreDraftInto(history, composer, null, false)).toBe(true);
    expect(composer.value).toBe("original");
    expect(composer.focus).toHaveBeenCalledTimes(1);
    const appliedView = conversationView(history, appliedDraft);
    expect(appliedView.restoredDraft).toEqual({ text: "original", turnId: TURN, applied: true });
    expect(draftTurnId(appliedView, "original", () => "minted")).toBe(TURN);
    expect(restoreDraftInto(appliedView, composer, TURN, false)).toBe(false);
  });

  it("following a read clears only its arrivals", async () => {
    let entries: ConversationEntry[] = [human(3)];
    const harness = flowHarness(async () => snapshot(entries));
    await harness.flow.open();
    entries = [human(3), foreman(4)];
    await harness.flow.retry();
    expect(harness.flow.state().unseen).toEqual([4]);
    harness.flow.followed();
    expect(harness.flow.state().unseen).toEqual([]);
    harness.flow.dispose();
  });

  it("a reply that arrived while the panel was closed survives the reopening follow", async () => {
    let entries: ConversationEntry[] = [human(3)];
    let offline = false;
    const harness = flowHarness(async () => {
      if (offline) throw new Error("CONVERSATION_UNAVAILABLE");
      return snapshot(entries);
    });
    await harness.flow.open();
    harness.flow.close();
    entries = [human(3), foreman(4)];
    await harness.flow.retry();
    expect(harness.flow.state().arrivalsVisible).toBe(false);
    expect(harness.flow.state().unseen).toEqual([4]);
    offline = true;
    await harness.flow.retry();
    expect(harness.flow.state().connection).toBe("stale");
    const reopening = harness.flow.open();
    // The reopen paint runs before its own read completes: it cannot spend the hidden arrival.
    harness.flow.followed();
    expect(harness.flow.state().unseen).toEqual([4]);
    await reopening;
    expect(harness.flow.state().unseen).toEqual([4]);
    expect(conversationModel(harness.flow.state(), fixture).controls.newReplyVisible).toBe(true);
    harness.flow.dispose();
  });

  it("a follow-up typed during reconnect survives a same-ID retry refusal", async () => {
    let sends = 0;
    const harness = flowHarness(async (command) => {
      if (command === "send_foreman_message") {
        sends += 1;
        if (sends === 1) throw new Error("CONVERSATION_UNAVAILABLE");
        return { status: "refused", reason: "over-bound" } satisfies MessageOutcome;
      }
      return snapshot();
    });
    await harness.flow.open();
    await harness.flow.send("original", TURN);
    harness.flow.edited();
    await harness.flow.retry();
    const view = harness.flow.state();
    expect(sendCalls(harness.calls).map((call) => call.args)).toEqual([
      { turnId: TURN, text: "original" },
      { turnId: TURN, text: "original" },
    ]);
    expect(restoredDraftText(view, "follow-up")).toBeNull();
    expect(restoredDraftText(view, "")).toBe("original");
    harness.flow.dispose();
  });
});

describe("composer Enter", () => {
  const key = (
    over: Partial<Pick<KeyboardEvent, "key" | "shiftKey" | "isComposing" | "keyCode">> = {},
  ) => ({ key: "Enter", shiftKey: false, isComposing: false, keyCode: 13, ...over });

  it("sends on Enter and keeps Shift+Enter's newline", () => {
    expect(enterSends(key())).toBe(true);
    expect(enterSends(key({ shiftKey: true }))).toBe(false);
  });

  it("ignores the Enter that only confirms an IME composition", () => {
    expect(enterSends(key({ isComposing: true }))).toBe(false);
    expect(enterSends(key({ keyCode: 229 }))).toBe(false);
    expect(enterSends(key({ key: "a" }))).toBe(false);
  });
});

describe("conversation flow lifecycle", () => {
  it("a read that completes after close reconciles but cannot re-arm the poll until reopen", async () => {
    vi.useFakeTimers();
    try {
      const pending = deferred<ConversationSnapshot>();
      const live = snapshot([human(3)], { inFlight: true, humanSequence: 3 });
      let first = true;
      const harness = flowHarness(async () => {
        if (first) {
          first = false;
          return pending.promise;
        }
        return live;
      });
      const opened = harness.flow.open();
      harness.flow.close();
      pending.resolve(live);
      await opened;
      expect(harness.flow.state().turn.inFlight).toBe(true);
      expect(readCalls(harness.calls)).toBe(1);
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
      expect(readCalls(harness.calls)).toBe(1);
      await harness.flow.open();
      expect(readCalls(harness.calls)).toBe(2);
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      expect(readCalls(harness.calls)).toBe(3);
      harness.flow.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a send that settles after close reads once and starts no poll", async () => {
    vi.useFakeTimers();
    try {
      const pending = deferred<MessageOutcome>();
      const harness = flowHarness(async (command) =>
        command === "send_foreman_message"
          ? pending.promise
          : snapshot([human(3)], { inFlight: true, humanSequence: 3 }),
      );
      await harness.flow.open();
      const sending = harness.flow.send("hello", TURN);
      harness.flow.close();
      pending.resolve({ status: "admitted", humanSequence: 3 });
      await sending;
      expect(readCalls(harness.calls)).toBe(2);
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
      expect(readCalls(harness.calls)).toBe(2);
      expect(harness.flow.state().turn.inFlight).toBe(true);
      harness.flow.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("shipped template language", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");

  // Static control copy, the composer placeholder, language and label are the strict comparator's contract.
  it("tags both template Foreman names as English regardless of attribute order", () => {
    const names = [...html.matchAll(/<span\b([^>]*)>Foreman<\/span>/g)].map((match) => match[1] ?? "");
    expect(names).toHaveLength(2);
    for (const attrs of names) expect(attrs.split(/\s+/)).toContain('lang="en"');
  });
});

interface FakeInput {
  readonly isTrusted: boolean;
  readonly key?: string;
  readonly deltaY?: number;
  readonly target?: unknown;
  readonly clientX?: number;
  readonly clientY?: number;
}

/** One listener table per surface, so the tests drive the paths the panel installs. */
function scrollSurface(top: () => number): {
  surface: ScrollSurface;
  emit: (type: string, event: FakeInput) => void;
} {
  const listeners = new Map<string, ((event: Event) => void)[]>();
  return {
    surface: {
      addEventListener(type, listener) {
        listeners.set(type, [...(listeners.get(type) ?? []), listener]);
      },
      get scrollTop() {
        return top();
      },
    },
    emit(type, event) {
      for (const listener of listeners.get(type) ?? []) listener(event as Event);
    },
  };
}

describe("owner scroll acknowledgement at the installed listener", () => {
  const div = { tagName: "DIV" };

  function harness() {
    let top = 400;
    const history = scrollSurface(() => top);
    const dialog = scrollSurface(() => 0);
    let panelOpen = true;
    let bottom = true;
    const acknowledge = vi.fn();
    const ownerScroll = installOwnerScrollAcknowledgement({
      surface: history.surface,
      keySurface: dialog.surface,
      panelOpen: () => panelOpen,
      atBottom: () => bottom,
      acknowledge,
    });
    return {
      surface: history.surface,
      emit: history.emit,
      keys: dialog.emit,
      acknowledge,
      /** What `renderConversation` does before it replaces the history. */
      invalidate: () => ownerScroll.invalidate(),
      setTop: (value: number) => {
        top = value;
      },
      hide: () => {
        panelOpen = false;
      },
      show: () => {
        panelOpen = true;
      },
      away: () => {
        bottom = false;
      },
      back: () => {
        bottom = true;
      },
    };
  }

  it("a trusted layout or script scroll at the bottom acknowledges nothing without owner input", () => {
    const page = harness();
    page.emit("scroll", { isTrusted: true });
    page.emit("scroll", { isTrusted: true });
    page.emit("scroll", { isTrusted: false });
    expect(page.acknowledge).not.toHaveBeenCalled();
  });

  it("only a trusted scroll after owner input acknowledges", () => {
    const page = harness();
    page.emit("wheel", { isTrusted: false });
    page.emit("scroll", { isTrusted: true });
    expect(page.acknowledge).not.toHaveBeenCalled();
    page.emit("wheel", { isTrusted: true, target: div });
    page.emit("scroll", { isTrusted: false });
    expect(page.acknowledge).not.toHaveBeenCalled();
    page.setTop(500);
    page.emit("scroll", { isTrusted: true });
    expect(page.acknowledge).toHaveBeenCalledTimes(1);
  });

  it("a scroll that leaves the history where it was acknowledges nothing and spends the intent", () => {
    const page = harness();
    page.emit("wheel", { isTrusted: true, target: div });
    page.emit("scroll", { isTrusted: true });
    expect(page.acknowledge).not.toHaveBeenCalled();
    // The spent gesture cannot be replayed by the layout scroll a later render causes.
    page.setTop(500);
    page.emit("scroll", { isTrusted: true });
    expect(page.acknowledge).not.toHaveBeenCalled();
  });

  it("a wheel at the boundary followed by a render clamp acknowledges nothing", () => {
    const page = harness();
    page.setTop(0);
    page.away();
    // Already at the upper limit: the wheel moves nothing and no scroll event follows it.
    page.emit("wheel", { isTrusted: true, target: div, deltaY: -120 });
    // The pending read's render replaces the history; the shorter content clamps to the bottom.
    page.invalidate();
    page.setTop(500);
    page.back();
    page.emit("scroll", { isTrusted: true });
    expect(page.acknowledge).not.toHaveBeenCalled();
  });

  it("a scroll key at the boundary followed by a render clamp acknowledges nothing", () => {
    const page = harness();
    page.setTop(0);
    page.away();
    page.keys("keydown", { isTrusted: true, key: "PageUp", target: div });
    page.invalidate();
    page.setTop(500);
    page.back();
    page.emit("scroll", { isTrusted: true });
    expect(page.acknowledge).not.toHaveBeenCalled();
  });

  it("a render during owner intent spends the gesture", () => {
    const page = harness();
    page.emit("wheel", { isTrusted: true, target: div, deltaY: 120 });
    page.invalidate();
    page.setTop(500);
    page.emit("scroll", { isTrusted: true });
    expect(page.acknowledge).not.toHaveBeenCalled();
  });

  it("movement against the intent direction is not the owner's scroll", () => {
    const page = harness();
    page.emit("wheel", { isTrusted: true, target: div, deltaY: -120 });
    // A layout clamp moved the history down while the owner's gesture pointed up.
    page.setTop(480);
    page.emit("scroll", { isTrusted: true });
    expect(page.acknowledge).not.toHaveBeenCalled();
  });

  it("an ordinary press on history content never authorizes a later layout scroll", () => {
    const page = harness();
    page.emit("pointerdown", { isTrusted: true, target: div, clientX: 10, clientY: 10 });
    page.emit("pointerup", { isTrusted: true, target: div, clientX: 10, clientY: 10 });
    page.emit("click", { isTrusted: true, target: div });
    page.emit("touchstart", { isTrusted: true, target: div });
    // A text-selection drag on a child is movement without a history scroll.
    page.emit("pointermove", { isTrusted: true, target: div, clientX: 10, clientY: 90 });
    // The clamped layout scroll after the pending read replaces the content.
    page.emit("scroll", { isTrusted: true });
    expect(page.acknowledge).not.toHaveBeenCalled();
  });

  it("wheel, touch movement, a scrollbar drag and a scroll key each carry owner intent", () => {
    const gestures: readonly (readonly [string, FakeInput])[] = [
      ["wheel", { isTrusted: true, target: div }],
      ["touchmove", { isTrusted: true, target: div }],
    ];
    for (const [type, input] of gestures) {
      const page = harness();
      page.emit(type, input);
      page.setTop(500);
      page.emit("scroll", { isTrusted: true });
      expect(page.acknowledge, type).toHaveBeenCalledTimes(1);
    }
    const drag = harness();
    drag.emit("pointerdown", { isTrusted: true, target: drag.surface, clientX: 20, clientY: 20 });
    drag.emit("pointermove", { isTrusted: true, target: drag.surface, clientX: 20, clientY: 64 });
    drag.setTop(500);
    drag.emit("scroll", { isTrusted: true });
    expect(drag.acknowledge).toHaveBeenCalledTimes(1);
    const key = harness();
    key.keys("keydown", { isTrusted: true, key: "PageDown", target: div });
    key.setTop(500);
    key.emit("scroll", { isTrusted: true });
    expect(key.acknowledge).toHaveBeenCalledTimes(1);
  });

  it("a drag shorter than the threshold is a press, not a history scroll", () => {
    const page = harness();
    page.emit("pointerdown", { isTrusted: true, target: page.surface, clientX: 20, clientY: 20 });
    page.emit("pointermove", { isTrusted: true, target: page.surface, clientX: 21, clientY: 21 });
    page.emit("scroll", { isTrusted: true });
    expect(page.acknowledge).not.toHaveBeenCalled();
  });

  it("one owner gesture keeps its intent across intermediate scroll events until the bottom", () => {
    const page = harness();
    page.away();
    page.keys("keydown", { isTrusted: true, key: "End", target: div });
    page.setTop(450);
    page.emit("scroll", { isTrusted: true });
    expect(page.acknowledge).not.toHaveBeenCalled();
    page.setTop(480);
    page.emit("scroll", { isTrusted: true });
    expect(page.acknowledge).not.toHaveBeenCalled();
    page.setTop(500);
    page.back();
    page.emit("scroll", { isTrusted: true });
    expect(page.acknowledge).toHaveBeenCalledTimes(1);
  });

  it("a layout scroll after an acknowledgement cannot acknowledge again", () => {
    const page = harness();
    page.emit("wheel", { isTrusted: true, target: div });
    page.setTop(500);
    page.emit("scroll", { isTrusted: true });
    expect(page.acknowledge).toHaveBeenCalledTimes(1);
    page.setTop(520);
    page.emit("scroll", { isTrusted: true });
    page.setTop(540);
    page.emit("scroll", { isTrusted: true });
    expect(page.acknowledge).toHaveBeenCalledTimes(1);
  });

  it("the owner may scroll away and back to the bottom", () => {
    const page = harness();
    page.emit("wheel", { isTrusted: true, target: div, deltaY: -120 });
    page.setTop(300);
    page.away();
    page.emit("scroll", { isTrusted: true });
    expect(page.acknowledge).not.toHaveBeenCalled();
    page.emit("wheel", { isTrusted: true, target: div, deltaY: 120 });
    page.setTop(400);
    page.back();
    page.emit("scroll", { isTrusted: true });
    expect(page.acknowledge).toHaveBeenCalledTimes(1);
  });

  it("expired owner intent no longer acknowledges a later bottom scroll", () => {
    vi.useFakeTimers();
    try {
      const page = harness();
      page.emit("wheel", { isTrusted: true, target: div });
      vi.advanceTimersByTime(OWNER_INTENT_WINDOW_MS + 1);
      page.setTop(500);
      page.emit("scroll", { isTrusted: true });
      expect(page.acknowledge).not.toHaveBeenCalled();
      page.emit("wheel", { isTrusted: true, target: div });
      page.setTop(520);
      page.emit("scroll", { isTrusted: true });
      expect(page.acknowledge).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a hidden panel acknowledges nothing even while the owner's intent is recent", () => {
    const page = harness();
    page.emit("wheel", { isTrusted: true, target: div });
    page.hide();
    page.emit("scroll", { isTrusted: true });
    expect(page.acknowledge).not.toHaveBeenCalled();
    page.show();
    page.setTop(500);
    page.emit("scroll", { isTrusted: true });
    expect(page.acknowledge).toHaveBeenCalledTimes(1);
  });

  it("a scroll key works from the focused dialog while composer and non-scroll keys do not", () => {
    const dialog = harness();
    dialog.keys("keydown", { isTrusted: true, key: "ArrowDown", target: div });
    dialog.setTop(500);
    dialog.emit("scroll", { isTrusted: true });
    expect(dialog.acknowledge).toHaveBeenCalledTimes(1);
    const cases: readonly (readonly [string, FakeInput])[] = [
      ["ArrowDown", { isTrusted: true, key: "ArrowDown", target: { tagName: "TEXTAREA" } }],
      ["ArrowDown", { isTrusted: true, key: "ArrowDown", target: { tagName: "INPUT" } }],
      ["PageDown", { isTrusted: true, key: "PageDown", target: { tagName: "BUTTON" } }],
      ["a", { isTrusted: true, key: "a", target: div }],
      ["PageDown", { isTrusted: false, key: "PageDown", target: div }],
    ];
    for (const [name, input] of cases) {
      const page = harness();
      page.keys("keydown", input);
      page.emit("scroll", { isTrusted: true });
      expect(page.acknowledge, name).not.toHaveBeenCalled();
    }
  });

  it("a wheel or press inside a control is not owner scroll intent", () => {
    const wheel = harness();
    wheel.emit("wheel", { isTrusted: true, target: { tagName: "BUTTON" } });
    wheel.emit("scroll", { isTrusted: true });
    expect(wheel.acknowledge).not.toHaveBeenCalled();
    const drag = harness();
    drag.emit("pointerdown", { isTrusted: true, target: { tagName: "BUTTON" }, clientX: 10, clientY: 10 });
    drag.emit("pointermove", { isTrusted: true, target: { tagName: "BUTTON" }, clientX: 10, clientY: 90 });
    drag.emit("scroll", { isTrusted: true });
    expect(drag.acknowledge).not.toHaveBeenCalled();
  });
});
