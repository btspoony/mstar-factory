import { Channel, invoke } from "@tauri-apps/api/core";

import {
  createRefreshFlow,
  hubStatus,
  toShellError,
  type HubEventFrame,
  type ProbePanel,
  type ProbeRow,
} from "./status.ts";
import {
  attemptState,
  canRetry,
  reduceSignin,
  signinCopy,
  type SigninState,
} from "./signin.ts";
import type { SigninAttempt } from "@mstar-factory/hub";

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

let signinState: SigninState = { status: "idle" };

function renderSignin(): void {
  const copy = signinCopy(signinState);
  signinStatusLine.textContent = copy.statusText;
  signinPrimaryButton.textContent = copy.primaryLabel;
  signinPrimaryButton.disabled = !canRetry(signinState);
  signinCancelButton.hidden = !copy.showCancel;
  signinHintLine.hidden = copy.hint === null;
  signinHintLine.textContent = copy.hint ?? "";
  const url = signinState.status === "idle" ? undefined : signinState.authorizeUrl;
  signinUrlLine.hidden = url === undefined;
  signinUrlLine.textContent = url ?? "";
}

/** `signin_start` answers the started or adopted attempt; `signin_status` the current one. */
interface SigninStartResult {
  readonly started: boolean;
  readonly attempt: SigninAttempt;
}

interface SigninStatusResult {
  readonly available: boolean;
  readonly reason?: string;
  readonly attempt: SigninAttempt | null;
}

signinPrimaryButton.addEventListener("click", () => {
  if (!canRetry(signinState)) return;
  // The state moves to `starting` before the invoke, so no event can precede
  // the id it belongs to.
  const attemptId = crypto.randomUUID();
  signinState = { status: "starting", attemptId };
  renderSignin();
  invoke("signin_start", { attemptId })
    .then((result) => {
      signinState = attemptState((result as SigninStartResult).attempt);
      renderSignin();
    })
    .catch((error: unknown) => {
      const shellError = toShellError(error);
      signinState = { status: "idle" };
      renderSignin();
      signinHintLine.hidden = false;
      signinHintLine.textContent = shellError.message;
    });
});

signinCancelButton.addEventListener("click", () => {
  if (signinState.status === "idle") return;
  invoke("signin_cancel", { attemptId: signinState.attemptId })
    .then((attempt) => {
      signinState = attemptState(attempt as SigninAttempt);
      renderSignin();
    })
    .catch(() => {
      // The Hub reconciles through the next signin.attempt frame or refresh.
    });
});

// A reloaded page restores the card from the Hub; the reducer's stale rule
// keeps guarding the live event stream.
void invoke("signin_status")
  .then((result) => {
    const { attempt } = result as SigninStatusResult;
    if (attempt !== null && signinState.status === "idle") {
      signinState = attemptState(attempt);
      renderSignin();
    }
  })
  .catch(() => {
    // No Hub yet: the card stays on its idle copy.
  });

const flow = createRefreshFlow({
  invoke: (command, args) => invoke(command, args),
  openChannel: (onFrame) =>
    new Channel<HubEventFrame>((frame) => {
      const next = reduceSignin(signinState, frame.event);
      if (next !== signinState) {
        signinState = next;
        renderSignin();
      }
      onFrame(frame);
    }),
  showStatus: (configured, ping, tokenError, lastEvent) => {
    const { label, tone } = hubStatus(configured, ping, tokenError, lastEvent);
    statusLine.textContent = label;
    statusLine.dataset.tone = tone;
  },
  showPanel: renderPanel,
  rows: () => rows,
});

window.addEventListener("pagehide", () => void flow.dispose());
window.addEventListener("beforeunload", () => void flow.dispose());

refreshButton.addEventListener("click", () => {
  refreshButton.disabled = true;
  void flow.refresh().finally(() => {
    refreshButton.disabled = false;
  });
});

void flow.refresh();
