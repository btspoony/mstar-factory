import { Channel, invoke } from "@tauri-apps/api/core";

import {
  createRefreshFlow,
  hubStatus,
  onLeave,
  type HubEventFrame,
  type ProbePanel,
  type ProbeRow,
  type ShellError,
  type TimelineOutcome,
} from "./status.ts";
import { timelineModel, timelineView, type TimelineTextPart, type TimelineView } from "./timeline.ts";
import fixtureJson from "../design/foreman-conversation.fixture.json" with { type: "json" };
import type { ConversationFixture } from "../design/fixture.ts";
import {
  applyFocus,
  applyHistoryPlacement,
  conversationModel,
  conversationView,
  createConversationFlow,
  draftTurnId,
  enterSends,
  installOwnerScrollAcknowledgement,
  newReplyVisible,
  planHistoryPaint,
  restoreDraftInto,
  type ConversationModel,
  type ConversationState,
  type ConversationTextPart,
  type ConversationView,
  type HistoryNode,
} from "./conversation.ts";
import {
  canRetry,
  createSigninCard,
  signinTone,
  signinUrl,
  reconcileShellError,
  signinCopy,
  type HintError,
  type SigninState,
} from "./signin.ts";

const statusLine = document.querySelector<HTMLElement>("#hub-status")!;
const tableBody = document.querySelector<HTMLElement>("#probe-table tbody")!;
const errorLine = document.querySelector<HTMLElement>("#probe-error")!;
const refreshButton = document.querySelector<HTMLButtonElement>("#refresh")!;
const signinStatusLine = document.querySelector<HTMLElement>("#signin-status")!;
const signinHintLine = document.querySelector<HTMLElement>("#signin-hint")!;
const signinUrlLine = document.querySelector<HTMLElement>("#signin-authorize-url")!;
const signinPrimaryButton = document.querySelector<HTMLButtonElement>("#signin-primary")!;
const signinCancelButton = document.querySelector<HTMLButtonElement>("#signin-cancel")!;
const timelineSection = document.querySelector<HTMLElement>("#foreman-timeline")!;
const timelineHeading = document.querySelector<HTMLElement>("#foreman-timeline-heading")!;
const timelineStatusLine = document.querySelector<HTMLElement>("#foreman-timeline-status")!;
const timelineRecords = document.querySelector<HTMLOListElement>("#foreman-timeline-records")!;
const timelineAdditions = document.querySelector<HTMLElement>("#foreman-timeline-additions")!;
const conversationLauncher = document.querySelector<HTMLButtonElement>("#foreman-conversation")!;
const conversationPanel = document.querySelector<HTMLElement>("#conversation")!;
const conversationHeading = document.querySelector<HTMLElement>("#conversation-heading")!;
const conversationClose = document.querySelector<HTMLButtonElement>("#conversation-close")!;
const conversationStatusLine = document.querySelector<HTMLElement>("#conversation-status")!;
const conversationRetry = document.querySelector<HTMLButtonElement>("#conversation-retry")!;
const conversationHistory = document.querySelector<HTMLElement>("#conversation-history")!;
const conversationMessages = document.querySelector<HTMLOListElement>("#conversation-messages")!;
const conversationAdditions = document.querySelector<HTMLElement>("#conversation-additions")!;
const conversationNewReply = document.querySelector<HTMLButtonElement>("#conversation-new-reply")!;
const conversationForm = document.querySelector<HTMLFormElement>("#conversation-form")!;
const conversationInput = document.querySelector<HTMLTextAreaElement>("#conversation-input")!;
const conversationSend = document.querySelector<HTMLButtonElement>("#conversation-send")!;
const conversationFixture = fixtureJson as unknown as ConversationFixture;

let rows: ProbeRow[] = [];

function renderPanel(panel: ProbePanel): void {
  rows = panel.rows;
  tableBody.replaceChildren(
    ...panel.rows.map((row) => {
      const tr = document.createElement("tr");
      for (const value of [row.id, row.version, row.required, row.status]) {
        const td = document.createElement("td");
        td.textContent = value;
        tr.append(td);
      }
      return tr;
    }),
  );
  errorLine.textContent = panel.error ?? "";
  errorLine.hidden = panel.error === null;
}

/** The background shell error the card renders, tagged with what raised it. */
let shellError: HintError | null = null;

function renderSignin(state: SigninState): void {
  const copy = signinCopy(state, shellError?.error ?? null);
  signinStatusLine.textContent = copy.statusText;
  signinStatusLine.dataset.tone = signinTone(state);
  signinPrimaryButton.textContent = copy.primaryLabel;
  signinPrimaryButton.disabled = !canRetry(state);
  signinCancelButton.hidden = !copy.showCancel;
  signinHintLine.hidden = copy.hint === null;
  signinHintLine.textContent = copy.hint ?? "";
  const url = signinUrl(state);
  signinUrlLine.hidden = url === undefined;
  signinUrlLine.textContent = url ?? "";
}

// The card gates every mutation on the flow's live/disposed boundary; `flow`
// is only read inside callbacks, which first run after it exists.
const card = createSigninCard({
  invoke: (command, args) => invoke(command, args),
  render: renderSignin,
  isLive: () => !flow.state().disposed,
  onShellError: (error, origin) => showShellError(origin)(error),
});

/** One owner: store the error with its origin and repaint through `renderSignin`. */
function showShellError(origin: HintError["origin"]) {
  return (error: ShellError | null): void => {
    if (error === null || flow.state().disposed) return;
    shellError = { error, origin };
    renderSignin(card.state());
  };
}

const showActionError = showShellError("action");

let timeline: TimelineView = {
  state: "loading",
  busy: true,
  factoryName: null,
  records: [],
  appended: [],
};
// The static document already shows the initial model, so the first paint key
// is that model's and an unchanged model repaints nothing.
let lastTimelinePaint = JSON.stringify(timelineModel(timeline));

/** A row, heading or announcement part: the arrow is visual only, assistive copy is visually hidden. */
function partNode(part: TimelineTextPart): Node {
  if (part.presentation === "text" && part.lang === undefined) return document.createTextNode(part.text);
  const span = document.createElement("span");
  if (part.lang !== undefined) span.lang = part.lang;
  if (part.presentation === "decorative") span.setAttribute("aria-hidden", "true");
  else if (part.presentation === "assistive") span.className = "sr-only";
  span.textContent = part.text;
  return span;
}

function renderTimeline(outcome: TimelineOutcome | undefined): void {
  timeline = timelineView(timeline, outcome);
  const model = timelineModel(timeline);
  const paint = JSON.stringify(model);
  if (paint === lastTimelinePaint) return;
  lastTimelinePaint = paint;
  timelineHeading.replaceChildren(...model.headingParts.map(partNode));
  timelineStatusLine.textContent = model.status ?? "";
  timelineSection.setAttribute("aria-busy", model.busy ? "true" : "false");
  timelineRecords.replaceChildren(
    ...model.rows.map((row) => {
      const li = document.createElement("li");
      const time = document.createElement("time");
      time.lang = row.timeLang;
      time.dateTime = row.datetime;
      const visibleTime = document.createElement("span");
      visibleTime.setAttribute("aria-hidden", "true");
      visibleTime.textContent = row.visibleTime;
      const accessibleTime = document.createElement("span");
      accessibleTime.className = "sr-only";
      accessibleTime.textContent = row.accessibleTime;
      time.append(visibleTime, accessibleTime);
      li.append(time, " ", ...row.parts.map(partNode));
      return li;
    }),
  );
  timelineAdditions.replaceChildren(
    ...model.announcements.map((announcement) => {
      const span = document.createElement("span");
      span.className = "sr-only";
      const time = document.createElement("time");
      time.lang = announcement.timeLang;
      time.dateTime = announcement.datetime;
      time.textContent = announcement.time;
      // The region inherits the document's language; the time and each English part carry theirs.
      span.append(time, ", ", ...announcement.parts.map(partNode));
      return span;
    }),
  );
}

signinPrimaryButton.addEventListener("click", () => {
  // An explicit action clears the previous error; the result replaces it.
  shellError = null;
  void card.start().then(showActionError);
});

signinCancelButton.addEventListener("click", () => {
  shellError = null;
  void card.cancel().then(showActionError);
});

/** A heading, status or announcement part: controlled English carries its own language tag. */
function conversationPartNode(part: ConversationTextPart): Node {
  if (part.lang === undefined) return document.createTextNode(part.text);
  const span = document.createElement("span");
  span.lang = part.lang;
  span.textContent = part.text;
  return span;
}

function conversationUnit(name: string): HTMLElement {
  const template = document.querySelector<HTMLTemplateElement>(`template[data-unit="${name}"]`);
  const node = template?.content.firstElementChild;
  if (node === null || node === undefined) throw new Error(`missing conversation template ${name}`);
  return node.cloneNode(true) as HTMLElement;
}

/** Every text lands through `textContent`: archive and provider text is never parsed as markup. */
export function conversationNode(node: HistoryNode): HTMLElement {
  switch (node.kind) {
    case "date-separator": {
      const li = conversationUnit("date-separator");
      li.textContent = node.text;
      return li;
    }
    case "time": {
      const li = conversationUnit("time-separator");
      const time = li.querySelector("time");
      if (time !== null) {
        time.dateTime = node.datetime;
        time.lang = node.lang;
        time.setAttribute("aria-label", node.accessible);
        time.textContent = node.visible;
      }
      return li;
    }
    case "turn-failed": {
      // The controlled outcome is a Foreman bubble; no fabricated reply follows it.
      const li = conversationUnit("group-foreman");
      const bubble = li.querySelector<HTMLElement>(".bubble");
      if (bubble !== null) {
        // The fixture copy is English inside the zh-CN document; Archive text is not.
        bubble.lang = "en";
        bubble.textContent = node.text;
      }
      return li;
    }
    case "group": {
      const li = conversationUnit(`group-${node.from}`);
      let bubbles = 0;
      for (const item of node.items) {
        if (item.kind === "bubble") {
          if (bubbles === 0) {
            const bubble = li.querySelector(".bubble");
            if (bubble !== null) bubble.textContent = item.text;
          } else {
            const bubble = document.createElement("div");
            bubble.className = "bubble";
            bubble.textContent = item.text;
            li.append(bubble);
          }
          bubbles += 1;
        } else {
          const marker = document.createElement("span");
          marker.className = "send-state";
          marker.lang = "en";
          marker.textContent = item.text;
          li.append(marker);
        }
      }
      return li;
    }
  }
}

let conversationState: ConversationModel | null = null;
let conversationPaint = "";
/** The history the panel currently shows; the next paint decides from it and the live bottom. */
let paintedHistory: Pick<ConversationView, "hasLoaded" | "entries"> = {
  hasLoaded: false,
  entries: [],
};
/** The arrival keys already announced; a repaint must not announce them again. */
let announcedReply: string | null = null;
/** The turn whose restored draft already took focus, so later repaints leave focus alone. */
let restoredDraftTurn: string | null = null;
/** The state whose focus the policy already applied; a repaint of it moves nothing. */
let focusedState: ConversationState | "idle" | null = null;

function arrivalKey(model: ConversationModel): string | null {
  if (model.announcement === null) return null;
  return model.announcement.map((part) => part.key).join("\u0000");
}

function atBottom(): boolean {
  return conversationHistory.scrollHeight - conversationHistory.scrollTop - conversationHistory.clientHeight <= 4;
}

function paintNewReply(): void {
  // The affordance follows the durable unseen list; a hidden panel has no bottom to report.
  conversationNewReply.hidden =
    conversationPanel.hidden || !newReplyVisible(conversationFlow.state());
}

function renderConversation(view: ConversationView): void {
  // A retained draft is back only when it lands in an empty composer. That write happens before
  // any cached-model return, and only after it does the painter record the draft applied.
  const restored = restoreDraftInto(
    view,
    conversationInput,
    restoredDraftTurn,
    conversationPanel.hidden,
  );
  if (restored) {
    restoredDraftTurn = view.restoredDraft?.turnId ?? null;
    conversationFlow.applied();
  } else if (view.restoredDraft === null) {
    restoredDraftTurn = null;
  }
  const shown = restored ? conversationView(view, { type: "draft-applied" }) : view;
  const model = conversationModel(shown, conversationFixture);
  conversationState = model;
  focusedState = applyFocus(focusedState, model, conversationInput, conversationPanel.hidden);
  const paint = JSON.stringify(model);
  const visible = !conversationPanel.hidden;
  const plan = planHistoryPaint(paintedHistory, view, atBottom(), visible);
  // The restore may have enabled the send button while the model stays cached.
  conversationSend.disabled =
    model.controls.sendDisabled || conversationInput.value.trim().length === 0;
  if (paint === conversationPaint) {
    // A skipped repaint still spends the first placement the owner can actually see.
    applyHistoryPlacement(conversationHistory, plan.placement);
    paintedHistory = plan.painted;
    paintNewReply();
    return;
  }
  conversationPaint = paint;
  conversationHeading.replaceChildren(...model.heading.map(conversationPartNode));
  conversationStatusLine.textContent = model.status?.text ?? "";
  conversationStatusLine.classList.toggle("attention", model.attention);
  conversationRetry.hidden = !model.controls.retryVisible;
  conversationRetry.disabled = model.controls.retryDisabled;
  conversationHistory.setAttribute("aria-busy", model.historyBusy ? "true" : "false");
  conversationInput.readOnly = !model.controls.composerEditable;
  const nodes = model.nodes.map(conversationNode);
  if (model.state === "thinking") {
    const thinking = conversationUnit("thinking");
    const text = thinking.querySelector<HTMLElement>(".thinking-text");
    if (text !== null) {
      text.lang = "en";
      text.textContent = model.status?.text ?? "";
    }
    nodes.push(thinking);
  }
  // A visible bottom-follow keeps the latest reply in view and spends only this read's arrivals.
  const followed =
    visible && plan.placement === "newest" && paintedHistory.hasLoaded && view.arrived.length > 0;
  // The owner's viewport intent is read before the replacement can clamp or grow the history.
  ownerScroll.invalidate();
  conversationMessages.replaceChildren(...nodes);
  applyHistoryPlacement(conversationHistory, plan.placement);
  paintedHistory = plan.painted;
  if (followed) conversationFlow.followed();
  const key = arrivalKey(model);
  if (key !== null && key !== announcedReply) {
    conversationAdditions.replaceChildren(...(model.announcement ?? []).map(conversationPartNode));
    announcedReply = key;
  }
  paintNewReply();
}

const conversationFlow = createConversationFlow({
  invoke: (command, args) => invoke(command, args),
  publish: renderConversation,
});

function closeConversation(): void {
  if (conversationPanel.hidden) return;
  conversationPanel.hidden = true;
  conversationLauncher.hidden = false;
  conversationLauncher.focus();
  conversationFlow.close();
}

function sendDraft(): void {
  // Send follows the state row, and a whitespace-only draft is no send at all.
  if (conversationState === null || conversationState.controls.sendDisabled) return;
  if (conversationInput.readOnly) return;
  const text = conversationInput.value;
  if (text.trim().length === 0) return;
  conversationInput.value = "";
  void conversationFlow.send(text, draftTurnId(conversationFlow.state(), text, () => crypto.randomUUID()));
}

conversationLauncher.addEventListener("click", () => {
  conversationLauncher.hidden = true;
  conversationPanel.hidden = false;
  conversationPanel.focus();
  void conversationFlow.open();
});

conversationClose.addEventListener("click", closeConversation);

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !conversationPanel.hidden) closeConversation();
});

conversationForm.addEventListener("submit", (event) => {
  event.preventDefault();
  sendDraft();
});

conversationInput.addEventListener("keydown", (event) => {
  // Enter sends; Shift+Enter keeps its newline and a composition-confirming Enter stays put.
  if (!enterSends(event)) return;
  event.preventDefault();
  sendDraft();
});

conversationInput.addEventListener("input", () => {
  conversationSend.disabled =
    (conversationState?.controls.sendDisabled ?? true) || conversationInput.value.trim().length === 0;
  // Emptying the composer is how a retained draft becomes recoverable without overwriting text.
  if (conversationInput.value.trim().length === 0) conversationFlow.restore();
  else conversationFlow.edited();
});

conversationRetry.addEventListener("click", () => {
  void conversationFlow.retry();
});

conversationNewReply.addEventListener("click", () => {
  // The press itself acknowledges the arrivals; this scroll is the owner's own move.
  conversationHistory.scrollTop = conversationHistory.scrollHeight;
  conversationFlow.seen();
  const groups = conversationMessages.querySelectorAll<HTMLElement>('[data-unit="group-foreman"]');
  const last = groups[groups.length - 1];
  if (last !== undefined) {
    last.tabIndex = -1;
    last.focus();
  }
});

const ownerScroll = installOwnerScrollAcknowledgement({
  surface: conversationHistory,
  keySurface: conversationPanel,
  panelOpen: () => !conversationPanel.hidden,
  atBottom,
  acknowledge: () => conversationFlow.seen(),
});

const flow = createRefreshFlow({
  invoke: (command, args) => invoke(command, args),
  openChannel: (onFrame) =>
    new Channel<HubEventFrame>((frame) => {
      card.onFrame(frame.event);
      onFrame(frame);
    }),
  showStatus: (configured, ping, tokenError, lastEvent, diagnostic) => {
    const { label, tone } = hubStatus(configured, ping, tokenError, lastEvent, diagnostic);
    statusLine.textContent = label;
    statusLine.dataset.tone = tone;
  },
  showPanel: renderPanel,
  rows: () => rows,
  // Reconciliation rides the authenticated refresh path: after `read_hub_token`
  // and a good ping, on the initial load and every later refresh/reconnect.
  reconcile: async (generation) => {
    const before = shellError;
    const settled = await card.reconcile(generation);
    const next = reconcileShellError(before, shellError, settled);
    if (next !== shellError) {
      // A successful reconciliation clears only its own stale error; a newer
      // failure raised meanwhile repainted through `showShellError` and stays.
      shellError = next;
      renderSignin(card.state());
    }
  },
  showTimeline: renderTimeline,
});

onLeave(window, () => void flow.dispose());
onLeave(window, () => conversationFlow.dispose());

refreshButton.addEventListener("click", () => {
  refreshButton.disabled = true;
  void flow.refresh().finally(() => {
    refreshButton.disabled = false;
  });
});

void flow.refresh();
