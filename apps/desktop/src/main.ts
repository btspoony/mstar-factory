import { Channel, invoke } from "@tauri-apps/api/core";

import {
  createRefreshFlow,
  hubStatus,
  type HubEventFrame,
  type ProbePanel,
  type ProbeRow,
} from "./status.ts";

const statusLine = document.querySelector<HTMLElement>("#hub-status")!;
const tableBody = document.querySelector<HTMLElement>("#probe-table tbody")!;
const errorLine = document.querySelector<HTMLElement>("#probe-error")!;
const refreshButton = document.querySelector<HTMLButtonElement>("#refresh")!;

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

const flow = createRefreshFlow({
  invoke: (command, args) => invoke(command, args),
  openChannel: (onFrame) => new Channel<HubEventFrame>(onFrame),
  onPageHide: (handler) => {
    window.addEventListener("pagehide", handler);
    window.addEventListener("beforeunload", handler);
  },
  showStatus: (configured, ping, tokenError, lastEvent) => {
    const { label, tone } = hubStatus(configured, ping, tokenError, lastEvent);
    statusLine.textContent = label;
    statusLine.dataset.tone = tone;
  },
  showPanel: renderPanel,
  rows: () => rows,
});

refreshButton.addEventListener("click", () => {
  refreshButton.disabled = true;
  void flow.refresh().finally(() => {
    refreshButton.disabled = false;
  });
});

void flow.refresh();
