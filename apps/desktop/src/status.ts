import type { ProbeReport, SigninAttempt, TimelineSnapshot } from "@mstar-factory/hub";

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
 * once configured. `lastEvent` appends the newest real Hub frame after it;
 * `diagnostic` appends a local refusal that is not an event of its own.
 */
export function hubStatus(
  configured: boolean,
  ping: PingOutcome,
  tokenError: ShellError | null = null,
  lastEvent: string | null = null,
  diagnostic: string | null = null,
): HubState {
  const connectivity = ping.ok
    ? { label: `在线 ${ping.origin}`, tone: "ok" as Tone }
    : ping.error.code === "HUB_UNREACHABLE"
      ? { label: "离线", tone: "error" as Tone }
      : { label: ping.error.message, tone: "error" as Tone };
  const suffixes = [
    tokenError?.message ?? (configured ? null : "token 未配置"),
    lastEvent === null ? null : `最近事件 ${lastEvent}`,
    diagnostic === null ? null : `诊断 ${diagnostic}`,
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

export type TimelineOutcome =
  | { readonly ok: true; readonly snapshot: TimelineSnapshot }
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

/** One `hub.summary` frame: the Hub's `{ seq, event }` envelope; `seq` 0 is `hub.disconnected`. */
export interface HubEventFrame {
  readonly seq: number;
  readonly event: { readonly type: string } & Partial<SigninAttempt>;
}

declare global {
  interface Window {
    /** The document epoch Rust injects on `PageLoadEvent::Finished`. */
    __MSTAR_DOC_EPOCH__?: number;
  }
}

/** How often the flow re-checks for the injected epoch. */
const EPOCH_POLL_MS = 50;
/** How long to wait for the `Finished` injection before reporting it missing. */
const EPOCH_WAIT_MS = 2000;

function injectedEpoch(): number | undefined {
  // The same object as `window` in the webview; read through `globalThis` so the
  // flow stays testable without a DOM.
  const value = (globalThis as { __MSTAR_DOC_EPOCH__?: number }).__MSTAR_DOC_EPOCH__;
  return typeof value === "number" ? value : undefined;
}

/**
 * The epoch Rust injected into this document on `Finished`; `null` when it never
 * arrived. Nothing asks Rust for the epoch: an older document must keep seeing
 * the value it was given, or its delayed command would look current.
 */
async function readDocEpoch(): Promise<number | null> {
  const deadline = Date.now() + EPOCH_WAIT_MS;
  for (;;) {
    const epoch = injectedEpoch();
    if (epoch !== undefined) return epoch;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, EPOCH_POLL_MS));
  }
}

/** One `invoke` into the Rust shell; only the flow below calls it. */
export type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

export interface RefreshFlowDeps {
  readonly invoke: Invoke;
  /** A fresh IPC channel that delivers summary frames to `onFrame`. */
  readonly openChannel: (onFrame: (frame: HubEventFrame) => void) => unknown;
  readonly showStatus: (
    configured: boolean,
    ping: PingOutcome,
    tokenError: ShellError | null,
    lastEvent: string | null,
    diagnostic: string | null,
  ) => void;
  readonly showPanel: (panel: ProbePanel) => void;
  readonly rows: () => ProbeRow[];
  /**
   * Sign-in reconciliation (`signin_status`), run inside the authenticated
   * refresh path — after `read_hub_token`, a successful ping and a *live*
   * subscription — so it fires on the initial load and on every later
   * refresh/reconnect, never before the token is known and never for a stream
   * that failed to attach. Receives that subscription's generation. Must not
   * reject.
   */
  readonly reconcile?: (generation: number) => Promise<unknown>;
  /**
   * One timeline read per refresh, between the sign-in reconciliation and the
   * environment probe. Called with `undefined` while the read is pending and then
   * with its settled outcome; a rejected read is a failed outcome, never a thrown
   * error. Must not reject.
   */
  readonly showTimeline?: (outcome: TimelineOutcome | undefined) => void;
}

/** A snapshot of what the flow last told the page. */
export interface FlowState {
  readonly configured: boolean;
  readonly ping: PingOutcome;
  readonly tokenError: ShellError | null;
  readonly lastEvent: string | null;
  /** A local diagnostic (epoch not ready, invoke refusal), never a Hub frame. */
  readonly diagnostic: string | null;
  readonly disposed: boolean;
  /** The installed subscription's generation, or null when none is live. */
  readonly live: number | null;
  /** How many subscribe invokes are still unsettled. */
  readonly pending: number;
  /** Generations that reached an unsubscribe invoke. */
  readonly unsubscribed: readonly number[];
  /** Failures of those invokes, recorded instead of thrown. */
  readonly unsubscribeErrors: readonly ShellError[];
}

export interface RefreshFlow {
  refresh(): Promise<void>;
  ensureSummarySubscription(): Promise<void>;
  /** The page is going away: waits for every invoke, then retires each generation once. */
  dispose(): Promise<void>;
  state(): FlowState;
}

/** The page's own navigation surface; a real `Window` satisfies it. */
export interface NavigationTarget {
  addEventListener(type: "pagehide" | "beforeunload", listener: () => void): void;
}

/**
 * Leaving the page disposes the flow. Both hooks share the flow's one disposal,
 * so a navigation cannot outlive a half-finished retirement.
 */
export function onLeave(target: NavigationTarget, dispose: () => void): void {
  target.addEventListener("pagehide", dispose);
  target.addEventListener("beforeunload", dispose);
}

/**
 * One refresh = `read_hub_token` → `ping_hub` → summary subscription → `probe_env`.
 * The subscription starts once the token and the Hub are known good and before the
 * probe, so a slow probe cannot hide events; it is idempotent while a generation is
 * live or an invoke is pending, and only a `hub.disconnected` frame (or a refresh
 * after it) starts a new one — never a reconnect loop.
 *
 * Each subscribe invoke is tracked on its own, so overlapping completions never
 * clear another invoke's state, and every generation is unsubscribed at most once.
 * `dispose()` (pagehide/beforeunload) is checked at every async boundary, waits for
 * the invokes still in flight, and retires only the generations this flow received.
 */
export function createRefreshFlow(deps: RefreshFlowDeps): RefreshFlow {
  let disposed = false;
  let live: number | null = null;
  const pending = new Set<{ promise: Promise<number | null> }>();
  // One in-flight unsubscribe per generation: every caller — a completion
  // handler or dispose() — awaits the same promise, never just a marker.
  const unsubscribes = new Map<number, Promise<unknown>>();
  const unsubscribeErrors: ShellError[] = [];
  // A frame can arrive while its own invoke is still settling; count them so a
  // completion never records a generation the stream already ended.
  let ends = 0;
  let configured = true;
  let tokenError: ShellError | null = null;
  let ping: PingOutcome = {
    ok: false,
    error: { code: "HUB_UNREACHABLE", message: "no ping yet" },
  };
  let lastEvent: string | null = null;
  /** A local refusal that is not a Hub frame: shown separately from the event. */
  let diagnostic: string | null = null;
  /** The attachment every refresh awaits, or null when none is in flight. */
  let readiness: Promise<void> | null = null;
  /** Timeline read generation: monotonically increasing, never reset, so only the latest read publishes. */
  let timelineReads = 0;

  const paint = (): void => {
    if (!disposed) deps.showStatus(configured, ping, tokenError, lastEvent, diagnostic);
  };

  // One unsubscribe per generation, whichever path reaches it first: later
  // callers share the same promise, so dispose() cannot outlive its retirement.
  const unsubscribeGeneration = (generation: number): Promise<unknown> => {
    const inFlight = unsubscribes.get(generation);
    if (inFlight !== undefined) return inFlight;
    const invocation = deps.invoke("unsubscribe_hub_events", { generation }).catch((error: unknown) => {
      // The page is going away; the failure is recorded instead of reported.
      unsubscribeErrors.push(toShellError(error));
    });
    unsubscribes.set(generation, invocation);
    return invocation;
  };

  /**
   * One subscribe attempt: the epoch wait plus the invoke, tracked in `pending`
   * so disposal retires a generation that lands after the page left. The
   * generation becomes `live` only while no frame ended the stream meanwhile.
   */
  const subscribeOnce = async (): Promise<void> => {
    const endsAtStart = ends;
    const channel = deps.openChannel((frame) => {
      if (disposed) return;
      if (frame.event.type === "hub.disconnected") {
        ends += 1;
        live = null;
      }
      lastEvent = frame.event.type;
      paint();
    });
    // The epoch wait and the subscribe are one tracked entry: adding it keeps
    // idempotence across the two steps, and the epoch is the one this document
    // was given, so a reload's page-load hook refuses the command as stale.
    const entry: { promise: Promise<number | null> } = {
      promise: (async () => {
        const epoch = await readDocEpoch();
        if (epoch === null) {
          if (!disposed) {
            // No injection arrived: report it instead of subscribing with a
            // guessed epoch; a later user refresh tries once more.
            diagnostic = "EPOCH_NOT_READY";
            paint();
          }
          return null;
        }
        if (disposed) return null; // nothing was sent, so nothing to retire
        return (await deps.invoke("subscribe_hub_events", {
          epoch,
          kind: "summary",
          factoryId: null,
          channel,
        })) as number;
      })(),
    };
    pending.add(entry);
    let generation: number | null;
    try {
      generation = await entry.promise;
    } catch (error) {
      pending.delete(entry);
      if (!disposed) {
        // A refusal (a stale epoch carries no generation) becomes the status
        // suffix; nothing exists to unsubscribe and no retry is started.
        diagnostic = toShellError(error).code;
        paint();
      }
      return;
    }
    pending.delete(entry);
    if (generation === null) return;
    if (diagnostic !== null) {
      // The attachment succeeded: a previous refusal no longer explains the
      // line, so repaint it now rather than waiting for the next frame.
      diagnostic = null;
      paint();
    }
    if (disposed) {
      // The page left while this invoke was starting: retire its generation now.
      await unsubscribeGeneration(generation);
      return;
    }
    // The stream already reported its end while this invoke was settling; a dead
    // generation must not block the next refresh.
    if (ends === endsAtStart) live = generation;
  };

  const ensureSummarySubscription = async (): Promise<void> => {
    if (disposed || live !== null || !configured || tokenError !== null || !ping.ok) return;
    // Every refresh that reaches this point awaits the same attachment: a
    // second click cannot take a snapshot ahead of the stream it is waiting for,
    // and a failed handshake is reported as such instead of as a generation.
    if (readiness === null) {
      readiness = subscribeOnce().finally(() => {
        readiness = null;
      });
    }
    await readiness;
  };

  const refresh = async (): Promise<void> => {
    if (disposed) return;
    // The ping runs whatever the token state is: connectivity and token state
    // are independent, and a token-read error becomes the status suffix. The
    // cell is cleared Rust-side on every failed path, so no stale bearer
    // follows the GETs.
    try {
      const state = (await deps.invoke("read_hub_token")) as { configured: boolean };
      configured = state.configured;
      tokenError = null;
    } catch (error) {
      configured = false;
      tokenError = toShellError(error);
    }
    if (disposed) return;
    try {
      const { origin } = (await deps.invoke("ping_hub")) as { origin: string };
      ping = { ok: true, origin };
    } catch (error) {
      ping = { ok: false, error: toShellError(error) };
    }
    if (disposed) return;
    paint();
    await ensureSummarySubscription();
    if (disposed) return;
    // A restore needs a live stream: the summary has no replay, so a snapshot
    // taken without one could show an attempt whose terminal never arrives.
    // A refused or already-ended attachment skips the restore but not the
    // independent environment probe; the next refresh retries the attachment.
    if (configured && tokenError === null && ping.ok && live !== null) {
      await deps.reconcile?.(live);
    }
    if (disposed) return;
    // A snapshot read: it needs only the bearer `read_hub_token` cached, so it
    // rides every refresh and never waits for a live stream. Only the latest
    // read may publish: an older one must neither clear `busy` nor overwrite
    // newer records.
    if (deps.showTimeline !== undefined) {
      const generation = ++timelineReads;
      deps.showTimeline(undefined);
      try {
        const snapshot = (await deps.invoke("read_foreman_timeline")) as TimelineSnapshot;
        if (!disposed && generation === timelineReads) deps.showTimeline({ ok: true, snapshot });
      } catch (error) {
        if (!disposed && generation === timelineReads) {
          deps.showTimeline({ ok: false, error: toShellError(error) });
        }
      }
      if (disposed) return;
    }
    try {
      const report = (await deps.invoke("probe_env")) as ProbeReport;
      if (!disposed) deps.showPanel(probePanel(deps.rows(), { ok: true, report }));
    } catch (error) {
      if (!disposed) deps.showPanel(probePanel(deps.rows(), { ok: false, error: toShellError(error) }));
    }
  };

  let disposal: Promise<void> | null = null;

  // Every caller shares one disposal promise, so a second pagehide/beforeunload
  // cannot observe completion before the first retirement has finished.
  const dispose = (): Promise<void> => {
    if (disposal !== null) return disposal;
    disposal = (async (): Promise<void> => {
      disposed = true;
      // Wait for every invoke already sent: its entry may exist a moment later.
      const settled = await Promise.allSettled([...pending].map((entry) => entry.promise));
      for (const result of settled) {
        if (result.status === "fulfilled" && result.value !== null) {
        void unsubscribeGeneration(result.value);
      }
      }
      if (live !== null) void unsubscribeGeneration(live);
      // Await the shared promises, including the one a completion handler started
      // while the subscribe entries were settling.
      await Promise.allSettled(unsubscribes.values());
    })();
    return disposal;
  };

  return {
    refresh,
    ensureSummarySubscription,
    dispose,
    state: () => ({
      configured,
      ping,
      tokenError,
      lastEvent,
      diagnostic,
      disposed,
      live,
      pending: pending.size,
      unsubscribed: [...unsubscribes.keys()],
      unsubscribeErrors: [...unsubscribeErrors],
    }),
  };
}
