import { Channel, invoke } from "@tauri-apps/api/core";
import type { ProbeReport } from "@mstar-factory/hub";

import {
  hubStatus,
  probePanel,
  toShellError,
  type PingOutcome,
  type ProbeOutcome,
  type ProbeRow,
  type ShellError,
} from "./status.ts";

const statusLine = document.querySelector<HTMLElement>("#hub-status")!;
const tableBody = document.querySelector<HTMLElement>("#probe-table tbody")!;
const errorLine = document.querySelector<HTMLElement>("#probe-error")!;
const refreshButton = document.querySelector<HTMLButtonElement>("#refresh")!;

let rows: ProbeRow[] = [];

/** One `hub.summary` frame: the Hub's `{ seq, event }` envelope; `seq` 0 is `hub.disconnected`. */
interface HubEventFrame {
  readonly seq: number;
  readonly event: { readonly type: string };
}

let lastEvent: string | null = null;
let status: { configured: boolean; ping: PingOutcome; tokenError: ShellError | null } | null =
  null;

function paintStatus(): void {
  if (status === null) return;
  const { label, tone } = hubStatus(status.configured, status.ping, status.tokenError, lastEvent);
  statusLine.textContent = label;
  statusLine.dataset.tone = tone;
}

function renderStatus(
  configured: boolean,
  ping: PingOutcome,
  tokenError: ShellError | null,
): void {
  status = { configured, ping, tokenError };
  paintStatus();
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
    return { ok: false, error: toShellError(error) };
  }
}

async function probe(): Promise<ProbeOutcome> {
  try {
    return { ok: true, report: await invoke<ProbeReport>("probe_env") };
  } catch (error) {
    return { ok: false, error: toShellError(error) };
  }
}

// One refresh = read_hub_token (fresh managed cell) -> ping_hub -> probe_env,
// the order the commands contract fixes so a regenerated token is picked up.
async function refresh(): Promise<void> {
  refreshButton.disabled = true;
  try {
    // The ping runs whatever the token state is: connectivity and token state
    // are independent, and a token-read error becomes the status suffix. The
    // cell is cleared Rust-side on every failed path, so no stale bearer
    // follows the GETs.
    let configured = true;
    let tokenError: ShellError | null = null;
    try {
      configured = (await invoke<{ configured: boolean }>("read_hub_token")).configured;
    } catch (error) {
      tokenError = toShellError(error);
    }
    renderStatus(configured, await ping(), tokenError);
    const panel = probePanel(rows, await probe());
    renderPanel(panel.rows, panel.error);
  } finally {
    refreshButton.disabled = false;
  }
}

refreshButton.addEventListener("click", () => void refresh());

// One subscription for the window's lifetime. It follows the first refresh
// because the socket needs the token the managed cell reads; a closed socket
// ends it and the page shows the last event instead of reconnecting (A-22
// defers reconnect).
async function subscribe(): Promise<void> {
  const channel = new Channel<HubEventFrame>((frame) => {
    lastEvent = frame.event.type;
    paintStatus();
  });
  try {
    await invoke("subscribe_hub_events", { kind: "summary", factoryId: null, channel });
  } catch (error) {
    // No event arrived: the shell's code stands in, so the line names why.
    lastEvent = toShellError(error).code;
    paintStatus();
  }
}

void refresh().then(subscribe);
