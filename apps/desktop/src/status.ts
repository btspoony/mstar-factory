import type { ProbeReport } from "@mstar-factory/hub";

/** The serialized shape a rejected `invoke` carries for a `Result<_, ShellError>` command. */
export interface ShellError {
  readonly code: string;
  readonly message: string;
}

/** Tauri rejects a failed command with the serialized `{ code, message }` object. */
export function isShellError(value: unknown): value is ShellError {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ShellError).code === "string" &&
    typeof (value as ShellError).message === "string"
  );
}

/**
 * Every rejection as a `ShellError`, so the renderers below handle it instead of the page going
 * stale on an unhandled one. The reachable non-`ShellError` case is documented: over plain Vite
 * (`pnpm dev:frontend`) there is no Tauri IPC host, so `invoke()` throws a `TypeError`.
 */
export function toShellError(error: unknown): ShellError {
  if (isShellError(error)) return error;
  return { code: "SHELL_UNAVAILABLE", message: `桌面端不可用：${String(error)}` };
}

export type Tone = "ok" | "pending" | "error";

export interface HubState {
  readonly label: string;
  readonly tone: Tone;
}

export type PingOutcome =
  | { readonly ok: true; readonly origin: string }
  | { readonly ok: false; readonly error: ShellError };

/**
 * Status line per the corrected front-end table: connectivity first —
 * 在线/离线 or another error verbatim — with the token state as a suffix,
 * never replacing it. The suffix is `token 未配置` when unconfigured, the
 * read error's message verbatim when the token file cannot be read; none
 * once configured. `lastEvent` appends the newest summary event after it.
 */
export function hubStatus(
  configured: boolean,
  ping: PingOutcome,
  tokenError: ShellError | null = null,
  lastEvent: string | null = null,
): HubState {
  const connectivity = ping.ok
    ? { label: `在线 ${ping.origin}`, tone: "ok" as Tone }
    : ping.error.code === "HUB_UNREACHABLE"
      ? { label: "离线", tone: "error" as Tone }
      : { label: ping.error.message, tone: "error" as Tone };
  const suffixes = [
    tokenError?.message ?? (configured ? null : "token 未配置"),
    lastEvent === null ? null : `最近事件 ${lastEvent}`,
  ].filter((suffix): suffix is string => suffix !== null);
  if (suffixes.length === 0) return connectivity;
  return {
    label: `${connectivity.label} · ${suffixes.join(" · ")}`,
    tone: tokenError === null ? connectivity.tone : "error",
  };
}

export interface ProbeRow {
  readonly id: string;
  readonly version: string;
  readonly required: string;
  readonly status: string;
}

const STATUS_LABELS = {
  pass: "通过",
  fail: "未通过",
  reported: "仅报告（待升级 0.2.3）",
} as const;

/** One table row per probe; `-` where the Hub reported no version or requirement. */
export function probeRows(report: ProbeReport): ProbeRow[] {
  return report.probes.map((probe) => ({
    id: probe.id,
    version: probe.version ?? "-",
    required: probe.required ?? "-",
    status: STATUS_LABELS[probe.status],
  }));
}

/**
 * Text under the table for a failed probe. The renderer keeps the previous rows on
 * `HUB_UNREACHABLE` (the Hub is simply gone); every other message is the shell's
 * own, shown verbatim — this function never invents one.
 */
export function probeError(error: ShellError): string {
  return error.code === "HUB_UNREACHABLE" ? "Hub 未运行" : error.message;
}

export type ProbeOutcome =
  | { readonly ok: true; readonly report: ProbeReport }
  | { readonly ok: false; readonly error: ShellError };

export interface ProbePanel {
  readonly rows: ProbeRow[];
  readonly error: string | null;
}

/**
 * One refresh of the environment table. A report replaces the rows and clears
 * the error; a failed probe keeps the previous rows untouched and shows the
 * error text under them — never emptying the table because the Hub is gone.
 */
export function probePanel(previous: ProbeRow[], outcome: ProbeOutcome): ProbePanel {
  if (outcome.ok) return { rows: probeRows(outcome.report), error: null };
  return { rows: previous, error: probeError(outcome.error) };
}
