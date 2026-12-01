import { invoke } from "@tauri-apps/api/core";
import type { ProbeReport } from "@mstar-factory/hub";

import {
  hubStatus,
  isShellError,
  probePanel,
  type PingOutcome,
  type ProbeOutcome,
  type ProbeRow,
} from "./status.ts";

const statusLine = document.querySelector<HTMLElement>("#hub-status")!;
const tableBody = document.querySelector<HTMLElement>("#probe-table tbody")!;
const errorLine = document.querySelector<HTMLElement>("#probe-error")!;
const refreshButton = document.querySelector<HTMLButtonElement>("#refresh")!;

let rows: ProbeRow[] = [];

function renderStatus(configured: boolean, ping: PingOutcome): void {
  const { label, tone } = hubStatus(configured, ping);
  statusLine.textContent = label;
  statusLine.dataset.tone = tone;
}

function renderPanel(nextRows: ProbeRow[], error: string | null): void {
  rows = nextRows;
  tableBody.replaceChildren(
    ...nextRows.map((row) => {
      const tr = document.createElement("tr");
      for (const value of [row.id, row.version, row.required, row.status]) {
        const td = document.createElement("td");
        td.textContent = value;
        tr.append(td);
      }
      return tr;
    }),
  );
  errorLine.textContent = error ?? "";
  errorLine.hidden = error === null;
}

async function ping(): Promise<PingOutcome> {
  try {
    const { origin } = await invoke<{ origin: string; latencyMs: number }>("ping_hub");
    return { ok: true, origin };
  } catch (error) {
    if (!isShellError(error)) throw error;
    return { ok: false, error };
  }
}

async function probe(): Promise<ProbeOutcome> {
  try {
    return { ok: true, report: await invoke<ProbeReport>("probe_env") };
  } catch (error) {
    if (!isShellError(error)) throw error;
    return { ok: false, error };
  }
}

// One refresh = read_hub_token (fresh managed cell) -> ping_hub -> probe_env,
// the order the commands contract fixes so a regenerated token is picked up.
async function refresh(): Promise<void> {
  refreshButton.disabled = true;
  try {
    // configured=true covers the token-read error path: an unreadable token
    // file is an error to show verbatim, not 未配置; the cell is cleared
    // Rust-side on every failed path, so no stale bearer follows the GETs.
    let configured = true;
    let status: PingOutcome | null = null;
    try {
      configured = (await invoke<{ configured: boolean }>("read_hub_token")).configured;
    } catch (error) {
      if (!isShellError(error)) throw error;
      status = { ok: false, error };
    }
    if (status === null) status = await ping();
    renderStatus(configured, status);
    const panel = probePanel(rows, await probe());
    renderPanel(panel.rows, panel.error);
  } finally {
    refreshButton.disabled = false;
  }
}

refreshButton.addEventListener("click", () => void refresh());
void refresh();
