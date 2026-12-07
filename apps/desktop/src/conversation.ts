import type { ConversationEntry, ConversationSnapshot } from "@mstar-factory/hub";

import type { ConversationFixture, StateRule } from "../design/fixture.ts";
import { timelineTime } from "./timeline.ts";

/** The eleven approved states; `conversationState` also answers `idle`, which has no copy row. */
export type ConversationState =
  | "empty"
  | "loading history"
  | "sending"
  | "thinking"
  | "busy"
  | "success"
  | "failure before admission"
  | "failure after admission"
  | "stale"
  | "unavailable"
  | "reconnect";

export type Connection = "ready" | "stale" | "unavailable" | "reconnecting";

/** `TurnRefusal` in `foreman-resident.ts`, as the Hub writes it into `details.reason`. */
export type RefusalReason =
  | "unmeasurable"
  | "over-bound"
  // Retained for older Hubs: no current Hub emits `sdk-unavailable`; carrier gaps are
  // `carrier-unavailable`.
  | "sdk-unavailable"
  | "carrier-unavailable"
  | "latched"
  | "hub-stopping";

/** The shell's judged answer; the caller's own `turnId` is never echoed back. */
export type MessageOutcome =
  | { readonly status: "admitted"; readonly humanSequence: number }
  | { readonly status: "duplicate"; readonly humanSequence: number }
  | { readonly status: "busy" }
  | { readonly status: "refused"; readonly reason: RefusalReason };

export interface LocalCandidate {
  readonly turnId: string;
  readonly text: string;
  readonly phase: "sending" | "unknown";
}

export interface ConversationView {
  readonly factoryName: string | null;
  /** Last-good entries, in Archive order. */
  readonly entries: readonly ConversationEntry[];
  readonly connection: Connection;
  readonly turn: { readonly inFlight: boolean; readonly humanSequence: number | null };
  readonly candidate: LocalCandidate | null;
  /** `pre-failure` restores the draft; `success` keeps its copy until the next draft edit. */
  readonly lastOutcome: {
    readonly kind: "success" | "pre-failure" | "post-failure";
    readonly sequence: number | null;
  } | null;
  /** A draft edit cleared a success; only a new send may announce one again. */
  readonly dismissedSuccess: boolean;
  /** The refused candidate: `applied` once the painter put it back in an empty composer. */
  readonly restoredDraft: { readonly text: string; readonly turnId: string; readonly applied: boolean } | null;
  readonly hasLoaded: boolean;
  /** Bumped by every admitted or duplicate settlement; a read carrying an older value is discarded. */
  readonly admissionGeneration: number;
  /** The Foreman entries the latest successful read added over the ones on screen. */
  readonly arrived: readonly ConversationEntry[];
  /** Whether the latest successful read completed while the panel was open. */
  readonly arrivalsVisible: boolean;
  /** Sequences of Foreman entries the owner has not reached or acknowledged; survives unchanged polls. */
  readonly unseen: readonly number[];
  /** A read that followed a failed connection; its `connected` copy holds until the next read or edit. */
  readonly reconnected: boolean;
}

export type ConversationEvent =
  | { readonly type: "opened" }
  | {
      readonly type: "read";
      /** The view's `admissionGeneration`, captured when the read started. */
      readonly generation: number;
      /** The panel was open when this read completed. */
      readonly visible: boolean;
      readonly outcome:
        | { readonly ok: true; readonly snapshot: ConversationSnapshot }
        | { readonly ok: false };
    }
  | { readonly type: "send-started"; readonly turnId: string; readonly text: string }
  | { readonly type: "send-settled"; readonly turnId: string; readonly outcome: MessageOutcome }
  | { readonly type: "send-failed"; readonly turnId: string; readonly text: string }
  | { readonly type: "retry-started" }
  | { readonly type: "seen" }
  | { readonly type: "draft-edited" }
  /** The painter restored the retained candidate: the copy may now claim it is back. */
  | { readonly type: "draft-applied" }
  /** The owner was at the visible bottom for this read: only its arrivals are seen, not older ones. */
  | { readonly type: "followed" };

/** Whether the recorded human turn `sequence` already has a Foreman reply after it. */
function hasForemanReply(
  entries: readonly ConversationEntry[],
  sequence: number,
): boolean {
  const own = entries.findIndex(
    (entry) => entry.sequence === sequence && entry.role === "human",
  );
  return own !== -1 && entries.slice(own + 1).some((entry) => entry.role === "foreman");
}

/** The reply to the turn the last read still showed in flight, if this read settled it with one. */
function settledOutcome(
  previous: ConversationView,
  snapshot: ConversationSnapshot,
): ConversationView["lastOutcome"] {
  const sequence = previous.turn.humanSequence;
  if (
    !previous.turn.inFlight ||
    snapshot.turn.inFlight ||
    sequence === null
  ) {
    return previous.lastOutcome;
  }
  return hasForemanReply(snapshot.entries, sequence)
    ? { kind: "success", sequence }
    : previous.lastOutcome;
}

export function conversationView(
  previous: ConversationView,
  event: ConversationEvent,
): ConversationView {
  switch (event.type) {
    case "opened":
      // A read is about to run: a failed connection shows the reconnect copy while it does.
      return previous.connection === "stale" || previous.connection === "unavailable"
        ? { ...previous, connection: "reconnecting" }
        : previous;
    case "read": {
      // A read that started before the latest admission cannot describe it.
      if (event.generation < previous.admissionGeneration) return previous;
      if (!event.outcome.ok) {
        // A failed first read has no last-good history to keep; a later one keeps all of it.
        return { ...previous, connection: previous.hasLoaded ? "stale" : "unavailable", reconnected: false };
      }
      const snapshot = event.outcome.snapshot;
      const lastOutcome = settledOutcome(previous, snapshot);
      const shown = new Set(previous.entries.map((entry) => entry.sequence));
      // Initial history loading restores the dialogue; only a later read announces what is new.
      const fresh = previous.hasLoaded
        ? snapshot.entries.filter(
            (entry) => entry.role === "foreman" && !shown.has(entry.sequence),
          )
        : [];
      return {
        ...previous,
        factoryName: snapshot.factoryName,
        entries: snapshot.entries,
        turn: snapshot.turn,
        connection: "ready",
        // History never identifies this send: only its settlement or its own retry may clear it.
        lastOutcome,
        // A success this read records is new, so an edit made before it cannot keep it dismissed.
        dismissedSuccess:
          lastOutcome?.kind === "success" && previous.lastOutcome?.kind !== "success"
            ? false
            : previous.dismissedSuccess,
        hasLoaded: true,
        // The reconnect copy holds for exactly one successful read after the failure.
        reconnected: previous.connection !== "ready",
        arrived: fresh,
        arrivalsVisible: event.visible,
        // The New reply affordance is durable: only an unchanged read or the owner clears it.
        unseen: previous.hasLoaded
          ? [...previous.unseen, ...fresh.map((entry) => entry.sequence)]
          : [],
      };
    }
    case "send-started": {
      // Text is never trimmed, and a second activation under a live candidate creates no turn.
      if (event.text.trim().length === 0) return previous;
      const candidate = previous.candidate;
      if (candidate !== null) {
        // A lost answer is re-armed only by the retry of that same turn.
        if (candidate.phase !== "unknown" || candidate.turnId !== event.turnId) return previous;
        return {
          ...previous,
          candidate: { turnId: event.turnId, text: event.text, phase: "sending" },
          reconnected: false,
        };
      }
      return {
        ...previous,
        candidate: { turnId: event.turnId, text: event.text, phase: "sending" },
        lastOutcome: null,
        dismissedSuccess: false,
        // A retained draft the owner never saw survives this send; an applied one is spent.
        restoredDraft: previous.restoredDraft?.applied === true ? null : previous.restoredDraft,
        reconnected: false,
      };
    }
    case "send-settled": {
      const candidate = previous.candidate;
      // A settlement for a turn that is no longer the candidate cannot overwrite it.
      if (candidate === null || candidate.turnId !== event.turnId) return previous;
      const { outcome } = event;
      if (outcome.status === "busy" || outcome.status === "refused") {
        // Nothing was written: the exact text and its id go back for the next attempt.
        return {
          ...previous,
          candidate: null,
          lastOutcome:
            outcome.status === "refused" ? { kind: "pre-failure", sequence: null } : null,
          restoredDraft: { text: candidate.text, turnId: candidate.turnId, applied: false },
        };
      }
      const sequence = outcome.humanSequence;
      if (outcome.status === "admitted") {
        return {
          ...previous,
          candidate: null,
          admissionGeneration: previous.admissionGeneration + 1,
          turn: { inFlight: true, humanSequence: sequence },
          lastOutcome: null,
          restoredDraft: previous.restoredDraft?.applied === true ? null : previous.restoredDraft,
        };
      }
      // A duplicate is a turn already recorded: its reply, if any, is what keeps the success.
      const prior = previous.lastOutcome;
      const success = previous.dismissedSuccess
        ? null
        : prior?.kind === "success" && prior.sequence === sequence
          ? prior
          : hasForemanReply(previous.entries, sequence)
            ? { kind: "success" as const, sequence }
            : null;
      return {
        ...previous,
        candidate: null,
        admissionGeneration: previous.admissionGeneration + 1,
        turn: { inFlight: previous.turn.inFlight, humanSequence: sequence },
        lastOutcome: success,
        restoredDraft: previous.restoredDraft?.applied === true ? null : previous.restoredDraft,
      };
    }
    case "send-failed": {
      const candidate = previous.candidate;
      if (candidate === null || candidate.turnId !== event.turnId) return previous;
      // The answer is lost, not the send: the id and text stay for one reconciliation.
      return {
        ...previous,
        candidate: { turnId: candidate.turnId, text: candidate.text, phase: "unknown" },
      };
    }
    case "retry-started":
      // Synchronous: Retry disables and the history goes busy before the read starts.
      return previous.connection === "reconnecting"
        ? previous
        : { ...previous, connection: "reconnecting" };
    case "seen":
      return previous.unseen.length === 0 ? previous : { ...previous, unseen: [] };
    case "draft-edited": {
      // A retained draft the owner never saw stays recoverable; editing an applied one dismisses it.
      const retained = previous.restoredDraft !== null && !previous.restoredDraft.applied;
      return {
        ...previous,
        restoredDraft: retained ? previous.restoredDraft : null,
        lastOutcome: retained ? previous.lastOutcome : null,
        dismissedSuccess: true,
        reconnected: false,
      };
    }
    case "draft-applied": {
      const draft = previous.restoredDraft;
      if (draft === null || draft.applied) return previous;
      // Only now is "Your draft is back in the composer" true.
      return {
        ...previous,
        restoredDraft: { ...draft, applied: true },
        lastOutcome: { kind: "pre-failure", sequence: null },
      };
    }
    case "followed": {
      // A hidden read's arrivals were never painted for the owner: the reopen cannot spend them.
      if (!previous.arrivalsVisible) return previous;
      // The bottom-follow clears the arrival it followed, never an older pending acknowledgement.
      const followed = new Set(previous.arrived.map((entry) => entry.sequence));
      const unseen = previous.unseen.filter((sequence) => !followed.has(sequence));
      return unseen.length === previous.unseen.length ? previous : { ...previous, unseen };
    }
  }
}

export function conversationState(view: ConversationView): ConversationState | "idle" {
  if (!view.hasLoaded && view.connection === "unavailable") return "unavailable";
  if (view.connection === "reconnecting") return "reconnect";
  // An unreconciled send outranks the connection copy: its lost warning stays until resolved.
  if (view.candidate?.phase === "unknown") return "reconnect";
  if (view.connection === "stale") return "stale";
  if (view.connection === "unavailable") return "unavailable";
  if (!view.hasLoaded) return "loading history";
  if (view.candidate?.phase === "sending") return "sending";
  const last = view.entries.at(-1);
  if (view.turn.inFlight) {
    return last !== undefined &&
      last.role === "human" &&
      last.sequence === view.turn.humanSequence
      ? "thinking"
      : "busy";
  }
  const latestHuman = view.entries.findLastIndex((entry) => entry.role === "human");
  if (
    last?.role === "turn-failed" &&
    latestHuman === view.entries.length - 2
  ) {
    return "failure after admission";
  }
  if (view.lastOutcome?.kind === "pre-failure" && view.restoredDraft?.applied === true) {
    return "failure before admission";
  }
  if (view.lastOutcome?.kind === "success") return "success";
  return view.entries.length === 0 ? "empty" : "idle";
}

/** Where a state transition sends focus; `none` leaves the owner's focus alone. */
export type FocusTarget = "none" | "composer" | "draft";

/** The states whose row asks focus to move; every other state moves nothing. */
export function focusTarget(state: ConversationState | "idle"): FocusTarget {
  switch (state) {
    case "sending":
      return "composer";
    case "busy":
    case "failure before admission":
      return "draft";
    default:
      return "none";
  }
}

/** The model's policy output, spent once: a repaint of the same state moves nothing. */
export function focusTransition(
  previous: ConversationState | "idle" | null,
  model: Pick<ConversationModel, "state" | "focus">,
): FocusTarget {
  return model.state === previous ? "none" : model.focus;
}

/**
 * Applies that policy to the composer; a hidden panel never takes focus, but the transition is
 * still spent so reopening keeps the panel's own focus.
 */
export function applyFocus(
  previous: ConversationState | "idle" | null,
  model: Pick<ConversationModel, "state" | "focus">,
  composer: Pick<ComposerSurface, "focus">,
  panelHidden: boolean,
): ConversationState | "idle" {
  if (!panelHidden && focusTransition(previous, model) !== "none") composer.focus();
  return model.state;
}

export type ConversationTextPart = { readonly text: string; readonly lang?: "en" };

export type HistoryNode =
  | { readonly kind: "date-separator" | "turn-failed"; readonly key: string; readonly text: string }
  | { readonly kind: "time"; readonly key: string; readonly datetime: string; readonly visible: string; readonly accessible: string; readonly lang: string }
  | { readonly kind: "group"; readonly key: string; readonly from: "human" | "foreman"; readonly items: readonly { readonly kind: "bubble" | "send-state"; readonly text: string }[] };

export interface ConversationModel {
  readonly heading: readonly ConversationTextPart[];
  readonly state: ConversationState | "idle";
  /** The fixture copy for the state, `lang: "en"`; `null` for `idle`. */
  readonly status: ConversationTextPart | null;
  readonly attention: boolean;
  readonly controls: { readonly sendDisabled: boolean; readonly retryVisible: boolean; readonly retryDisabled: boolean; readonly composerEditable: boolean; readonly newReplyVisible: boolean };
  readonly focus: FocusTarget;
  readonly historyBusy: boolean;
  readonly nodes: readonly HistoryNode[];
  /** Only the groups the view did not have, keyed by their stable entry sequence; `null` when none. */
  readonly announcement: readonly { readonly key: string; readonly text: string }[] | null;
}

/** One pending local bubble for `sending`, never an entry. */
export function sendingNode(view: ConversationView): HistoryNode | null {
  const candidate = view.candidate;
  if (candidate === null || candidate.phase !== "sending") return null;
  return {
    kind: "group",
    key: candidate.turnId,
    from: "human",
    items: [{ kind: "bubble", text: candidate.text }],
  };
}

function headingParts(view: ConversationView, fixture: ConversationFixture): ConversationTextPart[] {
  if (view.factoryName === null) return [{ text: fixture.heading.foremanName, lang: "en" }];
  const [prefix = fixture.heading.foremanName] = fixture.heading.template.split("{factory_display_name}");
  return [{ text: prefix, lang: "en" }, { text: view.factoryName }];
}

/**
 * Archive order, one time label per entry, a date separator where the local day changes, and
 * one group per contiguous run: the Foreman name renders once above that group's bubbles.
 */
function historyNodes(
  view: ConversationView,
  fixture: ConversationFixture,
  locale?: { readonly locale?: string; readonly timeZone?: string },
): HistoryNode[] {
  const nodes: HistoryNode[] = [];
  const dates = new Intl.DateTimeFormat(locale?.locale, { dateStyle: "long", timeZone: locale?.timeZone });
  let lastDate: string | null = null;
  let group: { kind: "group"; key: string; from: "human" | "foreman"; items: { kind: "bubble" | "send-state"; text: string }[] } | null = null;
  for (const entry of view.entries) {
    const date = dates.format(new Date(entry.occurredAt));
    if (date !== lastDate) {
      nodes.push({ kind: "date-separator", key: `date-${entry.sequence}`, text: date });
      lastDate = date;
      group = null;
    }
    const time = timelineTime(entry.occurredAt, locale);
    nodes.push({
      kind: "time",
      key: String(entry.sequence),
      datetime: entry.occurredAt,
      visible: time.visible,
      accessible: time.accessible,
      lang: time.lang,
    });
    if (entry.role === "turn-failed") {
      // A controlled outcome renders its own copy, never a fabricated reply.
      nodes.push({ kind: "turn-failed", key: String(entry.sequence), text: fixture.copy["postFailure"]! });
      group = null;
      continue;
    }
    if (group === null || group.from !== entry.role) {
      group = { kind: "group", key: String(entry.sequence), from: entry.role, items: [] };
      nodes.push(group);
    }
    group.items.push({ kind: "bubble", text: entry.text });
  }
  return nodes;
}

export function conversationModel(
  view: ConversationView,
  fixture: ConversationFixture,
  locale?: { readonly locale?: string; readonly timeZone?: string },
): ConversationModel {
  const state = conversationState(view);
  const row: StateRule | undefined = fixture.states.find((rule) => rule.name === state);
  // `idle` is a loaded conversation with nothing transient to say: it has no fixture row, so it
  // takes the normal ready controls the `empty` row declares and shows no status copy.
  const ready = row ?? fixture.states.find((rule) => rule.name === "empty");
  // The lost-settlement case of `reconnect`: unknown settlement, no connection attempt in flight.
  const variant =
    state === "reconnect" && view.connection !== "reconnecting" && view.candidate?.phase === "unknown"
      ? row?.variants?.[0]
      : undefined;
  // A lost settlement keeps its warning over the reconnect acknowledgement until reconciled.
  const statusKey =
    variant?.status ?? (view.reconnected ? "connected" : row?.status ?? null);
  const statusText = statusKey === null ? undefined : fixture.copy[statusKey];
  const retry = variant?.retry ?? ready?.retry ?? "hidden";
  const announcement =
    view.arrived.length === 0
      ? null
      : view.arrived.map((entry) => ({ key: String(entry.sequence), text: entry.text }));
  const nodes = historyNodes(view, fixture, locale);
  const pending = sendingNode(view);
  if (pending !== null && pending.kind === "group") {
    nodes.push({
      ...pending,
      items: [...pending.items, { kind: "send-state", text: fixture.copy["sending"]! }],
    });
  }
  return {
    heading: headingParts(view, fixture),
    state,
    status: statusText === undefined ? null : { text: statusText, lang: "en" },
    attention:
      state === "failure before admission" ||
      state === "failure after admission" ||
      statusKey === "lost",
    controls: {
      sendDisabled: ready?.send !== "text",
      retryVisible: retry !== "hidden",
      retryDisabled: retry === "disabled",
      composerEditable: ready?.composer === "editable",
      newReplyVisible: newReplyVisible(view),
    },
    focus: focusTarget(state),
    historyBusy: ready?.history === "loading",
    nodes,
    announcement,
  };
}

/** The New reply affordance follows durable unseen arrivals; render and geometry never hide it. */
export function newReplyVisible(view: ConversationView): boolean {
  return view.unseen.length > 0;
}

/** Where a repaint leaves the history; anything but `newest` keeps the owner's position. */
export type HistoryPlacement = "newest" | "keep";

/**
 * The first painted history opens at its newest row; a later append follows only for an owner
 * already at the bottom. Older history keeps its place, and a repaint that added nothing moves nothing.
 */
export function historyPlacement(
  previous: Pick<ConversationView, "hasLoaded" | "entries">,
  next: Pick<ConversationView, "entries">,
  atBottom: boolean,
): HistoryPlacement {
  if (!previous.hasLoaded) return next.entries.length > 0 ? "newest" : "keep";
  return next.entries.length > previous.entries.length && atBottom ? "newest" : "keep";
}

/** The scrollable geometry a placement touches; a fake surface stands in for the element. */
export interface HistoryScrollSurface {
  scrollTop: number;
  readonly scrollHeight: number;
}

/** Only the newest placement writes; `keep` leaves the owner's older-history position alone. */
export function applyHistoryPlacement(
  surface: HistoryScrollSurface,
  placement: HistoryPlacement,
): void {
  if (placement === "newest") surface.scrollTop = surface.scrollHeight;
}

/** What a paint does to the viewport, and how much history the owner has actually seen. */
export interface HistoryPaint {
  readonly placement: HistoryPlacement;
  readonly painted: Pick<ConversationView, "hasLoaded" | "entries">;
}

/**
 * A hidden paint has no layout and no owner: it keeps both the viewport and the painted history,
 * so a history that first completed while closed still takes its placement on the first visible
 * render. A visible paint spends the placement and records what the owner saw.
 */
export function planHistoryPaint(
  painted: Pick<ConversationView, "hasLoaded" | "entries">,
  next: Pick<ConversationView, "hasLoaded" | "entries">,
  atBottom: boolean,
  visible: boolean,
): HistoryPaint {
  if (!visible) return { placement: "keep", painted };
  return {
    placement: historyPlacement(painted, next, atBottom),
    painted: { hasLoaded: next.hasLoaded, entries: next.entries },
  };
}

/** Keys that scroll the history while focus is outside a text control, and which way. */
const OWNER_SCROLL_KEYS: Record<string, -1 | 1> = {
  ArrowDown: 1,
  ArrowUp: -1,
  End: 1,
  Home: -1,
  PageDown: 1,
  PageUp: -1,
  " ": 1,
};

/** How recently the owner must have moved the history for a scroll event to be theirs. */
export const OWNER_INTENT_WINDOW_MS = 1_000;

/** The one listener call a surface needs, so a fake surface can stand in for the panel. */
export interface EventSurface {
  addEventListener(type: string, listener: (event: Event) => void): void;
}

/** History, plus where it sits: a scroll that leaves this unchanged moved nothing. */
export interface ScrollSurface extends EventSurface {
  readonly scrollTop: number;
}

export interface OwnerScrollDeps {
  readonly surface: ScrollSurface;
  /** The dialog: a keydown from any focused panel child bubbles here, unlike the history element. */
  readonly keySurface: EventSurface;
  readonly panelOpen: () => boolean;
  readonly atBottom: () => boolean;
  readonly acknowledge: () => void;
}

/** A press inside a control edits or activates it; it does not move the history. */
function scrollGesture(event: Event): boolean {
  const target = event.target as { tagName?: string; isContentEditable?: boolean } | null;
  const tag = target?.tagName;
  return (
    tag !== "BUTTON" &&
    tag !== "INPUT" &&
    tag !== "SELECT" &&
    tag !== "TEXTAREA" &&
    target?.isContentEditable !== true
  );
}

/** A drag shorter than this is a press; only travel means the owner moved the history. */
const DRAG_THRESHOLD_PX = 4;

/** The owner's live gesture: when it ran, where the history stood, and which way it should move. */
interface OwnerIntent {
  readonly at: number;
  readonly from: number;
  readonly dir: number;
}

export interface OwnerScrollHandle {
  /** Drop owner intent: a render may clamp the history, and that scroll is not the owner's. */
  invalidate(): void;
}

/**
 * Acknowledge unseen replies only for a trusted scroll to the bottom of the open panel that
 * follows the owner actually moving the history: a wheel, touch or scrollbar drag that travelled,
 * or a scroll key. An input that moved nothing authorizes nothing, and a render — which can clamp
 * the history — invalidates intent before it replaces the content. One gesture acknowledges once.
 */
export function installOwnerScrollAcknowledgement(deps: OwnerScrollDeps): OwnerScrollHandle {
  // Compared with the history element itself: a scrollbar or gutter drag targets it, while a
  // press on content targets a child and only selects text.
  const ownSurface: unknown = deps.surface;
  let intent: OwnerIntent | null = null;
  let dragFrom: { x: number; y: number } | null = null;
  // Captured before the input's default scroll: only movement from here is the owner's.
  const arm = (dir: number): void => {
    intent = { at: Date.now(), from: deps.surface.scrollTop, dir };
  };
  const wheel = (event: Event): void => {
    if (!event.isTrusted || !scrollGesture(event)) return;
    arm(Math.sign((event as WheelEvent).deltaY || 0));
  };
  const touchmove = (event: Event): void => {
    // Only movement scrolls; a touchstart merely places the finger.
    if (event.isTrusted && scrollGesture(event)) arm(0);
  };
  const pointerdown = (event: Event): void => {
    dragFrom = null;
    if (!event.isTrusted || !scrollGesture(event) || event.target !== ownSurface) return;
    const press = event as PointerEvent;
    dragFrom = { x: press.clientX, y: press.clientY };
  };
  const pointermove = (event: Event): void => {
    const move = event as PointerEvent;
    // `buttons === 0` is a hover, so a drag whose release was missed cannot arm later.
    if (dragFrom === null || !event.isTrusted || move.buttons === 0) return;
    if (Math.hypot(move.clientX - dragFrom.x, move.clientY - dragFrom.y) < DRAG_THRESHOLD_PX) return;
    arm(0);
  };
  const release = (): void => {
    dragFrom = null;
  };
  const key = (event: Event): void => {
    const dir = OWNER_SCROLL_KEYS[(event as KeyboardEvent).key];
    if (event.isTrusted && scrollGesture(event) && dir !== undefined) arm(dir);
  };
  const scroll = (event: Event): void => {
    if (!event.isTrusted || intent === null || !deps.panelOpen()) return;
    // One gesture can arrive as several scroll events. Only a scroll that moved nothing, went
    // the wrong way or arrived too late spends it; intermediate movement retains it for the
    // event that finally reaches the bottom.
    const { at, from, dir } = intent;
    const moved = deps.surface.scrollTop - from;
    const stale = Date.now() - at > OWNER_INTENT_WINDOW_MS;
    if (moved === 0 || (dir !== 0 && Math.sign(moved) !== dir) || stale) {
      intent = null;
      return;
    }
    if (!deps.atBottom()) {
      intent = { at, from: deps.surface.scrollTop, dir };
      return;
    }
    intent = null;
    deps.acknowledge();
  };
  deps.surface.addEventListener("wheel", wheel);
  deps.surface.addEventListener("touchmove", touchmove);
  deps.surface.addEventListener("pointerdown", pointerdown);
  deps.surface.addEventListener("pointermove", pointermove);
  deps.surface.addEventListener("pointerup", release);
  deps.surface.addEventListener("pointercancel", release);
  deps.surface.addEventListener("scroll", scroll);
  deps.keySurface.addEventListener("keydown", key);
  return {
    invalidate: () => {
      intent = null;
    },
  };
}

/** A restored draft takes focus only in the open panel; a late settlement never reaches a closed one. */
export function focusRestoredDraft(
  view: ConversationView,
  appliedTurn: string | null,
  panelHidden: boolean,
): boolean {
  return (
    !panelHidden &&
    view.restoredDraft !== null &&
    view.restoredDraft.turnId !== appliedTurn
  );
}

/** The text a repaint restores: a refused message refills an empty composer, never a newer draft. */
export function restoredDraftText(view: ConversationView, current: string): string | null {
  if (view.restoredDraft === null || current.trim().length > 0) return null;
  return view.restoredDraft.text;
}

/** The textarea a repaint writes before it compares its cached model. */
export interface ComposerSurface {
  value: string;
  focus(): void;
  select(): void;
}

/** The recovery write lands before the cached-model return, so it reports whether it actually wrote. */
export function restoreDraftInto(
  view: ConversationView,
  composer: ComposerSurface,
  appliedTurn: string | null,
  panelHidden: boolean,
): boolean {
  const text = restoredDraftText(view, composer.value);
  if (text === null) return false;
  const focus = focusRestoredDraft(view, appliedTurn, panelHidden);
  composer.value = text;
  if (focus) {
    composer.focus();
    composer.select();
  }
  return true;
}

/** The submission id at dispatch: only an applied, unedited restored draft keeps its candidate id. */
export function draftTurnId(view: ConversationView, text: string, mint: () => string): string {
  return view.restoredDraft !== null && view.restoredDraft.applied && view.restoredDraft.text === text
    ? view.restoredDraft.turnId
    : mint();
}

/** Enter sends, except Shift+Enter's newline and the Enter that only confirms an IME composition. */
export function enterSends(
  event: Pick<KeyboardEvent, "key" | "shiftKey" | "isComposing" | "keyCode">,
): boolean {
  return (
    event.key === "Enter" &&
    !event.shiftKey &&
    !event.isComposing &&
    // WebKit reports the composition-confirming Enter after `compositionend` with this code.
    event.keyCode !== 229
  );
}

export const POLL_INTERVAL_MS = 1_000;

export interface ConversationFlowDeps {
  readonly invoke: (
    command: "read_foreman_conversation" | "send_foreman_message",
    args?: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly publish: (view: ConversationView) => void;
}

export interface ConversationFlow {
  readonly state: () => ConversationView;
  /** One read; the view keeps its entries, and no draft is focused. */
  readonly open: () => Promise<void>;
  readonly close: () => void;
  readonly send: (text: string, turnId: string) => Promise<void>;
  /** One read; an unknown settlement is re-sent once under its own id after a successful one. */
  readonly retry: () => Promise<void>;
  /** Clear the durable unseen arrivals; the owner reached the bottom or activated New reply. */
  readonly seen: () => void;
  readonly edited: () => void;
  /** The owner emptied the composer: restore the retained candidate, if any. */
  readonly restore: () => void;
  /** The painter restored a retained draft; record it without a second paint. */
  readonly applied: () => void;
  /** A visible bottom-follow saw this read's arrivals; older pending ones still need the owner. */
  readonly followed: () => void;
  readonly dispose: () => void;
}

const INITIAL_VIEW: ConversationView = {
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

export function createConversationFlow(deps: ConversationFlowDeps): ConversationFlow {
  let state = INITIAL_VIEW;
  let disposed = false;
  let open = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** Read generation: monotonically increasing, never reset, so only the latest read publishes. */
  let reads = 0;

  const stop = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const publish = (event: ConversationEvent): void => {
    state = conversationView(state, event);
    if (!disposed) deps.publish(state);
  };

  // A settlement without its own paint: the read that follows publishes it with the new history.
  const update = (event: ConversationEvent): void => {
    state = conversationView(state, event);
  };

  const pollable = (): boolean => state.turn.inFlight || state.candidate !== null;

  const schedule = (): void => {
    // A read or send that lands after close still reconciles, but only an open panel polls again.
    if (disposed || !open || timer !== null || state.connection !== "ready" || !pollable()) return;
    timer = setTimeout(() => {
      timer = null;
      void read();
    }, POLL_INTERVAL_MS);
  };

  const readOnce = async (): Promise<{ readonly latest: boolean; readonly ok: boolean }> => {
    stop();
    const started = ++reads;
    // Captured before the invoke: an admission that lands meanwhile must discard this read.
    const generation = state.admissionGeneration;
    try {
      const snapshot = (await deps.invoke("read_foreman_conversation")) as ConversationSnapshot;
      if (disposed || started !== reads) return { latest: false, ok: false };
      publish({ type: "read", generation, visible: open, outcome: { ok: true, snapshot } });
      return { latest: true, ok: true };
    } catch {
      if (disposed || started !== reads) return { latest: false, ok: false };
      publish({ type: "read", generation, visible: open, outcome: { ok: false } });
      return { latest: true, ok: false };
    }
  };

  // Poll while the turn is live or a local candidate is unsettled, including a send IPC still
  // pending. Reads never re-send: only the owner's Retry reconciles an unknown settlement.
  const read = async (): Promise<void> => {
    const result = await readOnce();
    if (result.latest && pollable()) schedule();
  };

  const send = async (text: string, turnId: string): Promise<void> => {
    if (disposed || text.trim().length === 0) return;
    publish({ type: "send-started", turnId, text });
    const candidate = state.candidate;
    // A second activation while sending, or under another id, creates no turn.
    if (candidate === null || candidate.turnId !== turnId || candidate.phase !== "sending") return;
    // A slow admission still gets its one-second reads; settlement or Retry ends them.
    schedule();
    try {
      const outcome = (await deps.invoke("send_foreman_message", { turnId, text })) as MessageOutcome;
      if (disposed) return;
      update({ type: "send-settled", turnId, outcome });
    } catch {
      if (disposed) return;
      update({ type: "send-failed", turnId, text });
    }
    await read();
  };

  return {
    state: () => state,
    open: async () => {
      if (disposed) return;
      open = true;
      publish({ type: "opened" });
      await read();
    },
    close: () => {
      open = false;
      stop();
    },
    send,
    retry: async () => {
      // Synchronous reconnecting also blocks a second click's read while this one is outstanding.
      if (disposed || state.connection === "reconnecting") return;
      publish({ type: "retry-started" });
      const result = await readOnce();
      if (!result.latest) return;
      if (!result.ok) return;
      const candidate = state.candidate;
      if (candidate !== null && candidate.phase === "unknown") {
        await send(candidate.text, candidate.turnId);
        return;
      }
      if (pollable()) schedule();
    },
    seen: () => {
      if (disposed || state.unseen.length === 0) return;
      publish({ type: "seen" });
    },
    edited: () => {
      if (disposed) return;
      publish({ type: "draft-edited" });
    },
    restore: () => {
      if (disposed) return;
      // The painter writes the textarea; only then does it record the draft applied.
      publish({ type: "draft-edited" });
    },
    applied: () => {
      if (!disposed) update({ type: "draft-applied" });
    },
    followed: () => {
      if (!disposed) update({ type: "followed" });
    },
    dispose: () => {
      disposed = true;
      open = false;
      stop();
    },
  };
}
