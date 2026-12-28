/**
 * Zero-LLM consumer for `hc events --json` subscriptions via `factory-exec`.
 *
 * Enforces Spike F2 constraints:
 * - Filters/coalesces terminal title and spinner churn before `AttentionGate` / `hub_inbox`.
 * - Handles `foreground` events explicitly as L0 Canvas state.
 * - Detects `--keep` bare-shell fallbacks on `restarted` and escalates `session.shell_fallback`.
 * - Validates `first_message.sent` ONLY on template runs; raw runs verify `SendResult`.
 * - Enforces Codex initial readiness wait >= 10_000 ms.
 */
import type { AttentionGate } from "../../../packages/hub/src/hub-events.ts";
import type { FactoryExecCode, FactoryExecPort, FactoryExecResult } from "./factory-exec";

export const CODEX_READINESS_WAIT_MS = 10_000;
export const DEFAULT_READINESS_WAIT_MS = 2_000;
export const DEFAULT_HC_EVENTS_POLL_MS = 250;
export const RESOLVED_FACTORY_CACHE_LIMIT = 256;
/** Misses expire so a terminal registered or relabeled after its first event can be resolved again. */
export const NEGATIVE_CACHE_TTL_MS = 3_000;

const SHELL_NAMES = new Set([
  "zsh",
  "bash",
  "sh",
  "fish",
  "dash",
  "ksh",
  "ash",
  "tcsh",
  "csh",
  "pwsh",
  "pwsh.exe",
  "powershell",
  "powershell.exe",
  "cmd",
  "cmd.exe",
]);

const TITLE_EVENT_TYPES = new Set([
  "title",
  "terminal.title",
  "spinner",
  "terminal.spinner",
  "progress.spinner",
]);

// Spinner frames (Braille dots and ASCII bar spinners) and OSC/CSI control sequences.
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const SPINNER_ONLY_RE = /^[\s⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏|/\\\-·.•●○◐◓◑◒]*$/;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function commandBasename(token: string): string {
  const parts = token.split(/[\\/]/);
  const last = parts[parts.length - 1] ?? "";
  return last.replace(/^-+/, "").toLowerCase();
}

/**
 * Returns true when `argv` launches a bare interactive/login shell rather than an agent,
 * which indicates an `hc --keep` restart fell back to a shell after missing OSC 7577.
 */
export function isShellFallbackArgv(argv: readonly string[]): boolean {
  if (argv.length === 0) return false;
  let index = 0;
  // Unwrap leading `env` and KEY=VALUE assignments passed for Mindcore env injection.
  while (index < argv.length) {
    const token = argv[index] ?? "";
    const base = commandBasename(token);
    if (base === "env") {
      index += 1;
      continue;
    }
    if (index > 0 && (ENV_ASSIGNMENT_RE.test(token) || token === "-i" || token === "-u")) {
      index += token === "-u" ? 2 : 1;
      continue;
    }
    break;
  }
  const entry = argv[index];
  if (typeof entry !== "string" || entry.trim().length === 0) return false;
  return SHELL_NAMES.has(commandBasename(entry));
}

/** Unwraps `hc 0.1.23` JSON-RPC 2.0 event envelopes and returns `null` for snapshot/heartbeat frames. */
function unwrapHcEvent(
  event: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | null {
  const method = typeof event.method === "string" ? event.method.trim().toLowerCase() : "";
  if (method === "snapshot" || method === "heartbeat") return null;
  if (method === "event" && typeof event.params === "object" && event.params !== null && !Array.isArray(event.params)) {
    return event.params as Readonly<Record<string, unknown>>;
  }
  const type = eventTypeOf(event);
  if (type === "snapshot" || type === "heartbeat") return null;
  return event;
}

function eventTypeOf(event: Readonly<Record<string, unknown>>): string {
  for (const key of ["type", "event", "eventType", "kind"] as const) {
    const value = event[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim().toLowerCase();
    }
  }
  return "";
}

function isSpinnerOnlyString(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const stripped = value.replace(ANSI_ESCAPE_RE, "");
  return stripped.length === 0 || SPINNER_ONLY_RE.test(stripped);
}

/**
 * Returns true for terminal title and spinner-only churn events that must be dropped
 * at the zero-LLM gate before reaching `AttentionGate` / `hub_inbox`.
 */
export function isTitleSpinnerNoise(event: Readonly<Record<string, unknown>>): boolean {
  const type = eventTypeOf(event);
  if (type === "foreground" || type === "restarted") return false;
  if (
    TITLE_EVENT_TYPES.has(type) ||
    type.endsWith(".title") ||
    type.endsWith(".spinner")
  ) {
    return true;
  }
  // Also catch spinner-only churn masquerading under generic title/text payloads.
  if (typeof event.title === "string" && isSpinnerOnlyString(event.title)) {
    return true;
  }
  if (
    (type === "" || type === "terminal.output" || type === "output" || type === "terminal.churn") &&
    isSpinnerOnlyString(event.text ?? event.summary)
  ) {
    return true;
  }
  return false;
}

/**
 * Returns true for terminal `turn`/`status` activity events carrying a known address,
 * unwrapping hc JSON-RPC event envelopes first.
 */
export function isTerminalActivityEvent(event: Readonly<Record<string, unknown>>): boolean {
  const unwrapped = unwrapHcEvent(event) ?? event;
  const type = eventTypeOf(unwrapped);
  if (type !== "turn" && type !== "status") return false;
  return extractAddress(unwrapped) !== "unknown";
}

export interface InitialDispatchVerification {
  readonly ok: boolean;
  readonly source: "first_message.sent" | "send_result";
  readonly reason: string;
  readonly sent?: boolean;
  readonly started?: boolean;
  readonly status?: string;
  readonly turn?: number;
}

/**
 * Verifies the initial prompt dispatch according to Spike F2:
 * - Template runs MUST inspect `first_message.sent` (or `firstMessageSent`).
 * - Raw interactive runs MUST ignore `first_message.sent` and inspect `SendResult`.
 */
export function verifyInitialDispatch(
  result: unknown,
  isTemplateRun: boolean,
): InitialDispatchVerification {
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    return {
      ok: false,
      source: isTemplateRun ? "first_message.sent" : "send_result",
      reason: "result_invalid",
    };
  }
  const record = result as Record<string, unknown>;

  if (isTemplateRun) {
    const firstMessage =
      typeof record.first_message === "object" && record.first_message !== null
        ? (record.first_message as Record<string, unknown>)
        : null;
    const sent =
      firstMessage !== null && typeof firstMessage.sent === "boolean"
        ? firstMessage.sent
        : typeof record.firstMessageSent === "boolean"
          ? record.firstMessageSent
          : undefined;
    if (sent === true) {
      return {
        ok: true,
        source: "first_message.sent",
        reason: "template_first_message_sent",
        sent: true,
      };
    }
    if (sent === false) {
      return {
        ok: false,
        source: "first_message.sent",
        reason: "template_first_message_not_sent",
        sent: false,
      };
    }
    return {
      ok: false,
      source: "first_message.sent",
      reason: "template_first_message_missing",
    };
  }

  // Raw interactive run: ignore `first_message.sent` / `firstMessageSent` completely.
  const started = typeof record.started === "boolean" ? record.started : undefined;
  const status = typeof record.status === "string" ? record.status : undefined;
  const turn = typeof record.turn === "number" ? record.turn : undefined;
  const sent = typeof record.sent === "boolean" ? record.sent : undefined;
  const meta = {
    ...(sent !== undefined ? { sent } : {}),
    ...(started !== undefined ? { started } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(turn !== undefined ? { turn } : {}),
  };

  if (started === false) {
    return { ok: false, source: "send_result", reason: "send_not_started", ...meta };
  }
  if (
    started === true ||
    status === "working" ||
    status === "running" ||
    status === "idle" ||
    (turn !== undefined && turn >= 1)
  ) {
    return { ok: true, source: "send_result", reason: "send_result_confirmed", ...meta };
  }
  if (sent === true) {
    return { ok: true, source: "send_result", reason: "send_accepted", ...meta };
  }
  return { ok: false, source: "send_result", reason: "send_result_unconfirmed", ...meta };
}

export interface HcForegroundEvent {
  readonly address: string;
  readonly terminal?: string;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface HcShellFallbackEvent {
  readonly address: string;
  readonly factoryId?: string;
  readonly argv: readonly string[];
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface HcReadinessTimeoutEvent {
  readonly address: string;
  readonly profile: string;
  readonly startedAt: number;
  readonly waitedMs: number;
  readonly requiredWaitMs: number;
}

export interface HcEventConsumerStats {
  readonly totalEvents: number;
  readonly titleNoiseFiltered: number;
  readonly foregroundSeen: number;
  readonly shellFallbacks: number;
  readonly forwarded: number;
  readonly dropped: number;
  readonly readinessTimeouts: number;
  readonly modelCalls: 0;
}

export interface PendingReadinessRegistration {
  readonly address: string;
  readonly profile: string;
  readonly startedAt?: number;
  readonly waitMs?: number;
}

export interface HcEventConsumerOptions {
  readonly factoryExec: FactoryExecPort;
  readonly factoryId?: string;
  readonly terminal?: string;
  readonly maxBuffer?: number;
  readonly unfiltered?: boolean;
  readonly pollIntervalMs?: number;
  readonly attentionGate?: AttentionGate;
  /** Resolves the owning factory for a terminal address when `factoryId` is absent. */
  readonly resolveFactoryForAddress?: (address: string) => string | null | Promise<string | null>;
  readonly onForeground?: (event: HcForegroundEvent) => void;
  readonly onShellFallback?: (event: HcShellFallbackEvent) => void;
  readonly onReadinessTimeout?: (event: HcReadinessTimeoutEvent) => void;
  readonly onEvent?: (event: Readonly<Record<string, unknown>>) => void;
  readonly now?: () => number;
  readonly setIntervalFn?: typeof setInterval;
  readonly clearIntervalFn?: typeof clearInterval;
}

export interface HcPollResult {
  readonly drainedCount: number;
  readonly dropped: number;
}

export interface HcEventConsumer {
  start(): Promise<FactoryExecResult<{ readonly subscriptionId: string }>>;
  pollOnce(): Promise<HcPollResult>;
  processEvents(events: readonly Record<string, unknown>[]): Promise<number>;
  registerPendingReadiness(input: PendingReadinessRegistration): void;
  checkReadiness(now?: number): readonly HcReadinessTimeoutEvent[];
  stop(): Promise<void>;
  isRunning(): boolean;
  stats(): HcEventConsumerStats;
}

interface PendingReadinessEntry {
  readonly address: string;
  readonly profile: string;
  readonly startedAt: number;
  readonly requiredWaitMs: number;
}

function extractAddress(event: Readonly<Record<string, unknown>>): string {
  for (const key of ["address", "terminal", "id"] as const) {
    const value = event[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  const nested = event.data;
  if (typeof nested === "object" && nested !== null) {
    const data = nested as Record<string, unknown>;
    for (const key of ["address", "terminal", "id"] as const) {
      const value = data[key];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
    }
  }
  return "unknown";
}

function extractArgv(event: Readonly<Record<string, unknown>>): readonly string[] | null {
  const raw =
    event.argv ??
    (typeof event.data === "object" && event.data !== null
      ? (event.data as Record<string, unknown>).argv
      : undefined);
  if (!Array.isArray(raw)) return null;
  if (raw.every((item) => typeof item === "string")) return raw;
  return null;
}

function isReadinessSignal(event: Readonly<Record<string, unknown>>, type: string): boolean {
  if (type === "idle" || type === "ready" || type === "foreground" || type === "working") return true;
  const status = typeof event.status === "string" ? event.status.toLowerCase() : "";
  return status === "idle" || status === "ready" || status === "working";
}

function requiredReadinessWaitMs(profile: string, requested?: number): number {
  const isCodex = profile.trim().toLowerCase() === "codex";
  const floor = isCodex ? CODEX_READINESS_WAIT_MS : DEFAULT_READINESS_WAIT_MS;
  if (requested === undefined) return floor;
  return isCodex ? Math.max(requested, CODEX_READINESS_WAIT_MS) : Math.max(0, requested);
}

export function createHcEventConsumer(options: HcEventConsumerOptions): HcEventConsumer {
  const now = options.now ?? Date.now;
  const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? DEFAULT_HC_EVENTS_POLL_MS);
  const setTimer = options.setIntervalFn ?? setInterval;
  const clearTimer = options.clearIntervalFn ?? clearInterval;

  let subscriptionId: string | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let polling = false;
  let stopped = false;

  let totalEvents = 0;
  let titleNoiseFiltered = 0;
  let foregroundSeen = 0;
  let shellFallbacks = 0;
  let forwarded = 0;
  let dropped = 0;
  let readinessTimeouts = 0;

  const pendingReadiness = new Map<string, PendingReadinessEntry>();
  const resolvedFactoryByAddress = new Map<
    string,
    { readonly value: string | null; readonly expiresAt: number | null }
  >();

  const sessionKey = options.factoryId ?? "default";

  // Positive hits stay cached; negative hits (including resolver failures) expire after
  // NEGATIVE_CACHE_TTL_MS so a transient miss cannot misroute later events forever.
  const cacheResolvedFactory = (address: string, value: string | null): void => {
    resolvedFactoryByAddress.set(address, {
      value,
      expiresAt: value === null ? now() + NEGATIVE_CACHE_TTL_MS : null,
    });
    if (resolvedFactoryByAddress.size > RESOLVED_FACTORY_CACHE_LIMIT) {
      const oldest = resolvedFactoryByAddress.keys().next().value;
      if (oldest !== undefined) resolvedFactoryByAddress.delete(oldest);
    }
  };

  const cachedFactory = (address: string): string | null | undefined => {
    const entry = resolvedFactoryByAddress.get(address);
    if (entry === undefined) return undefined;
    if (entry.expiresAt !== null && now() >= entry.expiresAt) {
      resolvedFactoryByAddress.delete(address);
      return undefined;
    }
    return entry.value;
  };

  const lookupFactory = async (address: string, force = false): Promise<string | null> => {
    if (options.factoryId !== undefined) return options.factoryId;
    if (address.length === 0 || address === "unknown") return null;
    const cached = cachedFactory(address);
    if (cached !== undefined && !(force && cached === null)) return cached;
    const resolver = options.resolveFactoryForAddress;
    if (resolver === undefined) return null;
    try {
      const resolved = await resolver(address);
      if (typeof resolved === "string" && resolved.length > 0) {
        cacheResolvedFactory(address, resolved);
        return resolved;
      }
      cacheResolvedFactory(address, null);
    } catch {
      // An unresolved address keeps the session-scoped fallback key.
      cacheResolvedFactory(address, null);
    }
    return null;
  };

  const lookupFactorySync = (address: string, force = false): string | null => {
    if (options.factoryId !== undefined) return options.factoryId;
    if (address.length === 0 || address === "unknown") return null;
    const cached = cachedFactory(address);
    if (cached !== undefined && !(force && cached === null)) return cached;
    const resolver = options.resolveFactoryForAddress;
    if (resolver === undefined) return null;
    try {
      const resolved = resolver(address);
      if (typeof resolved === "string" && resolved.length > 0) {
        cacheResolvedFactory(address, resolved);
        return resolved;
      }
      if (resolved instanceof Promise) {
        void resolved.then(
          (value) => {
            cacheResolvedFactory(
              address,
              typeof value === "string" && value.length > 0 ? value : null,
            );
          },
          () => {
            cacheResolvedFactory(address, null);
          },
        );
        return null;
      }
      cacheResolvedFactory(address, null);
    } catch {
      // Fall through to the session-scoped key.
      cacheResolvedFactory(address, null);
    }
    return null;
  };

  const resolvePendingReadinessFactories = async (): Promise<void> => {
    if (options.factoryId !== undefined || options.resolveFactoryForAddress === undefined) return;
    for (const address of pendingReadiness.keys()) {
      await lookupFactory(address, true);
    }
  };

  const checkReadiness = (at: number = now()): readonly HcReadinessTimeoutEvent[] => {
    const expired: HcReadinessTimeoutEvent[] = [];
    for (const [address, entry] of [...pendingReadiness.entries()]) {
      const waitedMs = at - entry.startedAt;
      if (waitedMs < entry.requiredWaitMs) continue;
      pendingReadiness.delete(address);
      readinessTimeouts += 1;
      const timeoutEvent: HcReadinessTimeoutEvent = {
        address,
        profile: entry.profile,
        startedAt: entry.startedAt,
        waitedMs,
        requiredWaitMs: entry.requiredWaitMs,
      };
      expired.push(timeoutEvent);
      const factoryId = lookupFactorySync(address);
      const key = factoryId ?? sessionKey;
      options.attentionGate?.ingest({
        sessionKey: key,
        ...(factoryId !== null ? { factoryId } : {}),
        nodeKey: address,
        source: "hc.events",
        eventType: "session.readiness_timeout",
        explicitTier: "L2",
        summary: `session ${address} (${entry.profile}) missed initial idle after ${waitedMs}ms`,
        dedupeKey: `session.readiness_timeout:${key}:${address}:${entry.startedAt}`,
        payload: timeoutEvent,
        at,
      });
      options.onReadinessTimeout?.(timeoutEvent);
    }
    return expired;
  };

  const processSingle = async (rawEvent: Readonly<Record<string, unknown>>): Promise<boolean> => {
    const event = unwrapHcEvent(rawEvent);
    if (event === null) return false;
    totalEvents += 1;

    if (isTitleSpinnerNoise(event)) {
      titleNoiseFiltered += 1;
      return false;
    }

    const type = eventTypeOf(event);
    const address = extractAddress(event);
    const at = now();
    const resolvedFactory = await lookupFactory(address);
    const factoryKey = resolvedFactory ?? sessionKey;
    const factoryField = resolvedFactory !== null ? { factoryId: resolvedFactory } : {};

    if (isReadinessSignal(event, type) && address !== "unknown") {
      pendingReadiness.delete(address);
    }

    if (type === "foreground") {
      foregroundSeen += 1;
      const fg: HcForegroundEvent = {
        address,
        ...(typeof event.terminal === "string" ? { terminal: event.terminal } : {}),
        raw: event,
      };
      options.attentionGate?.ingest({
        sessionKey: factoryKey,
        ...factoryField,
        nodeKey: address,
        source: "hc.events",
        eventType: "foreground",
        explicitTier: "L0",
        state: "foreground",
        summary: `foreground ${address}`,
        at,
      });
      options.onForeground?.(fg);
      return true;
    }

    if (type === "restarted") {
      let argv = extractArgv(event);
      let workerShellFallback = false;
      if (
        argv === null &&
        address !== "unknown" &&
        options.factoryId !== undefined &&
        options.factoryExec.getWorker !== undefined
      ) {
        const fetched = await options.factoryExec.getWorker({
          address,
          expectedFactoryId: options.factoryId,
        });
        if (fetched.ok) {
          argv = fetched.value.argv;
          workerShellFallback = fetched.value.shellFallback;
        }
      }
      if (workerShellFallback || (argv !== null && isShellFallbackArgv(argv))) {
        const resolvedArgv = argv ?? [];
        shellFallbacks += 1;
        const fallbackEvent: HcShellFallbackEvent = {
          address,
          ...(resolvedFactory !== null ? { factoryId: resolvedFactory } : {}),
          argv: resolvedArgv,
          raw: event,
        };
        options.attentionGate?.ingest({
          sessionKey: factoryKey,
          ...factoryField,
          nodeKey: address,
          source: "hc.events",
          eventType: "session.shell_fallback",
          explicitTier: "L2",
          summary: `session ${address} restarted into shell fallback (${resolvedArgv.join(" ") || "unknown"})`,
          dedupeKey: `session.shell_fallback:${factoryKey}:${address}:${at}`,
          payload: { address, argv: resolvedArgv },
          at,
        });
        options.onShellFallback?.(fallbackEvent);
        return true;
      }
    }

    forwarded += 1;
    options.attentionGate?.ingest({
      sessionKey: factoryKey,
      ...factoryField,
      nodeKey: address,
      source: "hc.events",
      eventType: type || "hc.event",
      summary:
        typeof event.summary === "string"
          ? event.summary
          : typeof event.status === "string"
            ? `${address}: ${event.status}`
            : type || "hc.event",
      payload: event,
      at,
    });
    options.onEvent?.(event);
    return true;
  };

  const processEvents = async (events: readonly Record<string, unknown>[]): Promise<number> => {
    let count = 0;
    for (const event of events) {
      if (await processSingle(event)) count += 1;
    }
    return count;
  };

  const pollOnce = async (): Promise<HcPollResult> => {
    if (stopped || subscriptionId === null || polling || options.factoryExec.drainHcEvents === undefined) {
      await resolvePendingReadinessFactories();
      checkReadiness();
      return { drainedCount: 0, dropped: 0 };
    }
    polling = true;
    try {
      const activeId = subscriptionId;
      const result = await options.factoryExec.drainHcEvents({ subscriptionId: activeId });
      if (!result.ok) {
        await resolvePendingReadinessFactories();
        checkReadiness();
        return { drainedCount: 0, dropped: 0 };
      }
      if (result.value.dropped > 0) dropped += result.value.dropped;
      const processed = await processEvents(result.value.events);
      if (result.value.closed && subscriptionId === activeId) {
        subscriptionId = null;
        if (timer !== null) {
          clearTimer(timer);
          timer = null;
        }
        await options.factoryExec.stopHcEvents?.({ subscriptionId: activeId });
      }
      await resolvePendingReadinessFactories();
      checkReadiness();
      return { drainedCount: processed, dropped: result.value.dropped };
    } finally {
      polling = false;
    }
  };

  const start = async (): Promise<FactoryExecResult<{ readonly subscriptionId: string }>> => {
    if (subscriptionId !== null) {
      return { ok: true, value: { subscriptionId } };
    }
    if (options.factoryExec.startHcEvents === undefined) {
      return { ok: false, code: "IO_FAILED" as FactoryExecCode };
    }
    stopped = false;
    const result = await options.factoryExec.startHcEvents({
      ...(options.factoryId !== undefined ? { factoryId: options.factoryId } : {}),
      ...(options.terminal !== undefined ? { terminal: options.terminal } : {}),
      ...(options.maxBuffer !== undefined ? { maxBuffer: options.maxBuffer } : {}),
      ...(options.unfiltered === true ? { unfiltered: true } : {}),
    });
    if (!result.ok) return result;
    if (stopped) {
      await options.factoryExec.stopHcEvents?.({ subscriptionId: result.value.subscriptionId });
      return { ok: false, code: "IO_FAILED" };
    }
    subscriptionId = result.value.subscriptionId;
    if (timer === null) {
      timer = setTimer(() => {
        void pollOnce();
      }, pollIntervalMs);
    }
    return { ok: true, value: { subscriptionId: result.value.subscriptionId } };
  };

  const stop = async (): Promise<void> => {
    stopped = true;
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    const activeId = subscriptionId;
    subscriptionId = null;
    pendingReadiness.clear();
    if (activeId !== null && options.factoryExec.stopHcEvents !== undefined) {
      await options.factoryExec.stopHcEvents({ subscriptionId: activeId });
    }
  };

  return {
    start,
    pollOnce,
    processEvents,
    registerPendingReadiness: (input) => {
      const startedAt = input.startedAt ?? now();
      const waitMs = requiredReadinessWaitMs(input.profile, input.waitMs);
      pendingReadiness.set(input.address, {
        address: input.address,
        profile: input.profile,
        startedAt,
        requiredWaitMs: waitMs,
      });
    },
    checkReadiness,
    stop,
    isRunning: () => subscriptionId !== null && !stopped,
    stats: () => ({
      totalEvents,
      titleNoiseFiltered,
      foregroundSeen,
      shellFallbacks,
      forwarded,
      dropped,
      readinessTimeouts,
      modelCalls: 0,
    }),
  };
}
