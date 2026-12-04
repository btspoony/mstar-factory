import { Channel, invoke } from "@tauri-apps/api/core";

import {
  createRefreshFlow,
  hubStatus,
  onLeave,
  type HubEventFrame,
  type ProbePanel,
  type ProbeRow,
} from "./status.ts";
import {
  canRetry,
  createSigninCard,
  reconcileShellError,
  signinCopy,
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

/** The background shell error the card renders; it outlives frames. */
let shellError: { code: string; message: string } | null = null;

function renderSignin(state: SigninState): void {
  const copy = signinCopy(state, shellError);
  signinStatusLine.textContent = copy.statusText;
  signinPrimaryButton.textContent = copy.primaryLabel;
  signinPrimaryButton.disabled = !canRetry(state);
  signinCancelButton.hidden = !copy.showCancel;
  signinHintLine.hidden = copy.hint === null;
  signinHintLine.textContent = copy.hint ?? "";
  const url = state.status === "idle" ? undefined : state.authorizeUrl;
  signinUrlLine.hidden = url === undefined;
  signinUrlLine.textContent = url ?? "";
}

// The card gates every mutation on the flow's live/disposed boundary; `flow`
// is only read inside callbacks, which first run after it exists.
const card = createSigninCard({
  invoke: (command, args) => invoke(command, args),
  render: renderSignin,
  isLive: () => !flow.state().disposed,
  onShellError: showShellError,
});

/** One owner: store the error and repaint through `renderSignin`. */
function showShellError(error: { code: string; message: string } | null): void {
  if (error === null || flow.state().disposed) return;
  shellError = error;
  renderSignin(card.state());
}

signinPrimaryButton.addEventListener("click", () => {
  // An explicit action clears the previous error; the result replaces it.
  shellError = null;
  void card.start().then(showShellError);
});

signinCancelButton.addEventListener("click", () => {
  shellError = null;
  void card.cancel().then(showShellError);
});

const flow = createRefreshFlow({
  invoke: (command, args) => invoke(command, args),
  openChannel: (onFrame) =>
    new Channel<HubEventFrame>((frame) => {
      card.onFrame(frame.event);
      onFrame(frame);
    }),
  showStatus: (configured, ping, tokenError, lastEvent) => {
    const { label, tone } = hubStatus(configured, ping, tokenError, lastEvent);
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
});

onLeave(window, () => void flow.dispose());

refreshButton.addEventListener("click", () => {
  refreshButton.disabled = true;
  void flow.refresh().finally(() => {
    refreshButton.disabled = false;
  });
});

void flow.refresh();
