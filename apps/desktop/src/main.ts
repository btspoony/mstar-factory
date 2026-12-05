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

refreshButton.addEventListener("click", () => {
  refreshButton.disabled = true;
  void flow.refresh().finally(() => {
    refreshButton.disabled = false;
  });
});

void flow.refresh();
