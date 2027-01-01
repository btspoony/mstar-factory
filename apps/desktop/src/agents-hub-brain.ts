/**
 * Node-free brain adapter over `agents-hub` (0.7.0+). Host commands, paths, PIDs
 * and credentials stay inside the module; only opaque views cross this boundary.
 */
import { mkdir } from "fs/promises";
import { AgentsHub } from "agents-hub";
import type {
  ContractView, DiscoveryView, FrameView, ModelCatalogView, ModelView, ProviderView,
  ReclaimProofView, RefusalCode, RuntimeSummaryView, RuntimeView, Session, TurnOutcomeView, UsageView,
} from "agents-hub";
import type {
  ExternalBrainFrame, ExternalBrainModel, ExternalBrainModelCatalog, ExternalBrainOpenRequest,
  ExternalBrainPort, ExternalBrainProvider, ExternalBrainReclaimProof, ExternalBrainRefusalCode,
  ExternalBrainResult, ExternalBrainSession, ExternalBrainTarget, ExternalBrainUsage,
} from "../../../packages/hub/src/external-brain-port.ts";
import { truncateUtf8Bytes, type HandoffCompactionRequest, type HandoffCompactorFn } from "../../../packages/hub/src/handoff-header.ts";
import { utf8ByteLength } from "../../../packages/hub/src/mindcore-port.ts";

export type AgentsHubBrainSession = Pick<
  Session, "turn" | "cancel" | "close" | "advertisedModels" | "currentModel" | "resumeToken" | "steer"
> & Partial<Pick<Session, "setModel">>;

export type AgentsHubBrainHub = Pick<AgentsHub, "discover" | "probeFor" | "listModels"> & {
  discoverSummary?: (options?: { loginShell?: boolean }) => Promise<readonly RuntimeSummaryView[]>;
  findRuntime?: (entry: string) => Promise<RuntimeView | null>;
  openSession(runtime: RuntimeView, contract: ContractView): Promise<AgentsHubBrainSession>;
  runOnce?: AgentsHub["runOnce"];
};

interface AgentsHubBrainIo {
  mkdir(path: string, options: { readonly recursive: boolean }): Promise<void>;
}

const NSH_IO: AgentsHubBrainIo = { mkdir: (path, options) => mkdir(path, options) };
type RefusalMode = "probe" | "turn";

const MESSAGES: Readonly<Record<ExternalBrainRefusalCode, string>> = {
  HOST_AUTH_UNAVAILABLE: "The external harness cannot authenticate on this host.",
  UNSUPPORTED: "The external harness operation is unsupported.",
  TIMEOUT: "The external harness operation timed out.",
  CANCELLED: "The external harness operation was cancelled.",
  NOT_INSTALLED: "The external harness is not installed.",
  PROBE_FAILED: "The external harness probe failed.",
  PROVIDER_FAILED: "The external harness provider failed.",
  INVALID_REQUEST: "The external harness request is invalid.",
  RATE_LIMITED: "The external harness rate limited.",
  QUOTA_EXCEEDED: "The external harness quota is exceeded.",
  MODEL_NOT_FOUND: "The external harness model was not found.",
  CONTEXT_OVERFLOW: "The external harness context window overflowed.",
};

const DIRECT_REFUSALS: Partial<Record<RefusalCode, ExternalBrainRefusalCode>> = {
  NOT_INSTALLED: "NOT_INSTALLED", HOST_AUTH_UNAVAILABLE: "HOST_AUTH_UNAVAILABLE",
  TIMEOUT: "TIMEOUT", CANCELLED: "CANCELLED", UNSUPPORTED: "UNSUPPORTED",
  CAPABILITY_UNPROVEN: "UNSUPPORTED", UNKNOWN_RUNTIME: "UNSUPPORTED",
  UNTRUSTED_FILE: "UNSUPPORTED", INVALID_INPUT: "UNSUPPORTED",
  RATE_LIMITED: "RATE_LIMITED", QUOTA_EXCEEDED: "QUOTA_EXCEEDED",
  MODEL_NOT_FOUND: "MODEL_NOT_FOUND", CONTEXT_OVERFLOW: "CONTEXT_OVERFLOW",
};

const CANCELLED: ExternalBrainResult<never> = { ok: false, code: "CANCELLED", message: MESSAGES.CANCELLED };
const UNSUPPORTED: ExternalBrainResult<never> = { ok: false, code: "UNSUPPORTED", message: MESSAGES.UNSUPPORTED };

function refusal(error: unknown, mode: RefusalMode): ExternalBrainResult<never> {
  const parsed = AgentsHub.parseRefusal(error);
  const fallback: ExternalBrainRefusalCode = mode === "turn" ? "PROVIDER_FAILED" : "PROBE_FAILED";
  const code = parsed ? (DIRECT_REFUSALS[parsed.code] ?? fallback) : fallback;
  if (parsed === null) return { ok: false, code, message: MESSAGES[code], retryable: mode === "turn" };
  const trustReason = AgentsHub.refusalTrustReason(error);
  return {
    ok: false, code, message: MESSAGES[code],
    ...(typeof parsed.promptDispatched === "boolean" ? { promptDispatched: parsed.promptDispatched } : {}),
    retryable: AgentsHub.refusalRetryable(error),
    recoveryClass: AgentsHub.refusalRecoveryClass(error),
    ...(trustReason !== null ? { trustReason } : {}),
  };
}

function mapFrame(frame: FrameView): ExternalBrainFrame | null {
  switch (frame.kind) {
    case "text":
    case "thought":
      return { kind: frame.kind, text: frame.delta };
    case "tool_call":
      return { kind: "tool_call", callId: frame.id, name: frame.name, input: frame.input };
    case "tool_call_update":
      return {
        kind: "tool_call_update", callId: frame.id, status: frame.status ?? "completed", output: frame.output,
        ...(frame.isError != null ? { isError: frame.isError } : {}),
        ...(frame.exitCode != null ? { exitCode: frame.exitCode } : {}),
        ...(frame.diff != null ? { diff: frame.diff } : {}),
      };
    case "status":
      return { kind: "status", status: frame.message };
    case "plan":
      return { kind: "status", status: "plan", detail: frame.text };
    case "usage":
      return null;
  }
}

const mapModel = (m: ModelView): ExternalBrainModel => ({
  modelId: m.modelId, ...(m.displayName != null ? { displayName: m.displayName } : {}),
  isDefault: m.isDefault, ...(m.contextWindow != null ? { contextWindow: m.contextWindow } : {}),
  capabilities: [...m.capabilities], reasoningEfforts: [...m.reasoningEfforts],
});

const mapProvider = (p: ProviderView): ExternalBrainProvider => ({
  id: p.id, kind: p.kind, ...(p.displayName != null ? { displayName: p.displayName } : {}),
  isDefault: p.isDefault, models: p.models.map(mapModel),
});

const mapCatalog = (c: ModelCatalogView): ExternalBrainModelCatalog => ({
  providers: c.providers.map(mapProvider),
  ...(c.defaultProvider != null ? { defaultProvider: c.defaultProvider } : {}),
  ...(c.defaultModel != null ? { defaultModel: c.defaultModel } : {}),
  customizable: c.customizable, source: c.source,
});

const mapUsage = (u: UsageView): ExternalBrainUsage => ({
  inputTokens: u.inputTokens ?? null, cacheReadTokens: u.cacheReadTokens ?? null,
  cacheWriteTokens: u.cacheWriteTokens ?? null, outputTokens: u.outputTokens ?? null,
  reasoningTokens: u.reasoningTokens ?? null, costUsd: u.costUsd ?? null,
  contextWindowUsed: u.contextWindowUsed ?? null, contextWindowSize: u.contextWindowSize ?? null,
});

const mapProof = (proof: ReclaimProofView): ExternalBrainReclaimProof => ({
  pgid: null,
  treeState: proof.treeExit === "gone" || proof.treeExit === "zombies_only" ? "gone" : proof.treeExit === "alive" ? "alive" : "unverified",
});

function buildContract(request: ExternalBrainOpenRequest & { readonly timeoutMs?: number }): ContractView {
  const effort = request.model?.reasoningEffort ?? request.reasoningBudget;
  return {
    profile: "agentic",
    ...(request.cwd ? { cwd: request.cwd } : {}),
    ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
    ...(request.model
      ? { model: { modelId: request.model.modelId, ...(request.model.provider ? { provider: request.model.provider } : {}), ...(effort != null ? { reasoningEffort: effort } : {}) } }
      : request.reasoningBudget !== undefined ? { reasoningEffort: request.reasoningBudget } : {}),
  };
}

/** Runs a turn-like call while buffering mid-turn usage frames into the trailing status frame. */
async function runWithFrames(
  invoke: (onRaw: (frame: FrameView) => void) => Promise<TurnOutcomeView>,
  onFrame: (frame: ExternalBrainFrame) => void,
  signal?: AbortSignal,
): Promise<ExternalBrainResult<void>> {
  if (signal?.aborted) return CANCELLED;
  try {
    let latestUsage: UsageView | null = null;
    const outcome = await invoke((frame) => {
      if (signal?.aborted) return;
      if (frame.kind === "usage") { latestUsage = frame.usage; return; }
      const mapped = mapFrame(frame);
      if (mapped !== null) onFrame(mapped);
    });
    if (signal?.aborted) return CANCELLED;
    const finalUsage = outcome.usage ?? latestUsage;
    onFrame(finalUsage !== null ? { kind: "status", status: outcome.stop.reason, usage: mapUsage(finalUsage) } : { kind: "status", status: outcome.stop.reason });
    return { ok: true, value: undefined };
  } catch (error) {
    return signal?.aborted ? CANCELLED : refusal(error, "turn");
  }
}

function adaptSession(session: AgentsHubBrainSession): ExternalBrainSession {
  return {
    pgid: null,
    turn: (prompt, onFrame, signal) =>
      typeof prompt !== "string"
        ? Promise.resolve({ ok: false, code: "INVALID_REQUEST", message: MESSAGES.INVALID_REQUEST })
        : runWithFrames((cb) => session.turn({ prompt, ...(signal ? { signal } : {}) }, cb), onFrame, signal),
    cancel: () => { void session.cancel().then(() => undefined, () => undefined); },
    close: () => session.close().then(mapProof, () => ({ pgid: null, treeState: "unverified" as const })),
    advertisedModels: () => session.advertisedModels().then((ms) => ({ ok: true as const, value: ms.map(mapModel) }), (e) => refusal(e, "probe")),
    currentModel: () => session.currentModel().then((m) => ({ ok: true as const, value: m === null ? null : mapModel(m) }), (e) => refusal(e, "probe")),
    resumeToken: () => session.resumeToken() ?? null,
    steer: (prompt) => session.steer(prompt).then(() => ({ ok: true as const, value: { sent: true } }), (e) => refusal(e, "turn")),
    async setModel(model) {
      if (typeof session.setModel !== "function") return UNSUPPORTED;
      try {
        await session.setModel({
          modelId: model.modelId,
          ...(model.provider ? { provider: model.provider } : {}),
          ...(model.reasoningEffort != null ? { reasoningEffort: model.reasoningEffort } : {}),
        });
        return { ok: true, value: undefined };
      } catch (error) {
        return refusal(error, "probe");
      }
    },
  };
}

/** Builds the `ExternalBrainPort` adapter over an opened or injected `agents-hub` hub. */
export function createAgentsHubBrainPort(hub: AgentsHubBrainHub, io: AgentsHubBrainIo = NSH_IO): ExternalBrainPort {
  const runtimes = new Map<string, RuntimeView>();
  let targets: ExternalBrainTarget[] = [];
  let refreshing: Promise<void> | null = null;

  const refreshRuntimes = async (input?: { readonly loginShell?: boolean }): Promise<void> => {
    const hasLoginShell = input?.loginShell !== undefined;
    while (refreshing) {
      if (!hasLoginShell) { await refreshing; return; }
      await refreshing.catch(() => {});
    }
    const run = (async () => {
      const nextTargets: ExternalBrainTarget[] = [];
      const nextRuntimes = new Map<string, RuntimeView>();
      const seen = new Set<string>();
      const record = (runtime: RuntimeView, catalogTier: ExternalBrainTarget["catalogTier"]): void => {
        if (seen.has(runtime.entry)) return;
        seen.add(runtime.entry);
        nextRuntimes.set(runtime.entry, runtime);
        nextTargets.push({ id: runtime.entry, executable: runtime.entry, catalogTier: catalogTier ?? "unavailable" });
      };
      if (typeof hub.discoverSummary === "function") {
        const rows = await hub.discoverSummary(hasLoginShell ? { loginShell: input.loginShell } : undefined);
        for (const row of rows) {
          if (row.status === "verified" && row.runtime && row.adaptation.supportedProfiles.includes("agentic")) {
            record(row.runtime, row.catalogTier);
          }
        }
      } else {
        const view: DiscoveryView = hasLoginShell ? await hub.discover({ loginShell: input.loginShell }) : await hub.discover();
        const tiers = new Map<string, ExternalBrainTarget["catalogTier"]>();
        for (const row of view.adaptations) {
          if (row.supportedProfiles.includes("agentic") && !tiers.has(row.entry)) tiers.set(row.entry, row.catalogTier);
        }
        for (const runtime of view.runtimes) {
          if (tiers.has(runtime.entry)) record(runtime, tiers.get(runtime.entry));
        }
      }
      runtimes.clear();
      for (const [entry, runtime] of nextRuntimes) runtimes.set(entry, runtime);
      targets = nextTargets;
    })();
    refreshing = run;
    try { await run; } finally { if (refreshing === run) refreshing = null; }
  };

  const runtimeOrRefresh = async (target: ExternalBrainTarget, mode: RefusalMode): Promise<RuntimeView | ExternalBrainResult<never>> => {
    const cached = runtimes.get(target.id);
    if (cached) return cached;
    if (typeof hub.findRuntime === "function") {
      try {
        const found = await hub.findRuntime(target.id);
        if (found) { runtimes.set(target.id, found); return found; }
      } catch { /* Fall back to full discovery. */ }
    }
    try { await refreshRuntimes(); } catch (error) { return refusal(error, mode); }
    return runtimes.get(target.id) ?? UNSUPPORTED;
  };

  const prepareRuntime = async (request: ExternalBrainOpenRequest): Promise<RuntimeView | ExternalBrainResult<never>> => {
    const runtime = await runtimeOrRefresh(request.target, "turn");
    if ("ok" in runtime) return runtime;
    if (request.cwd) {
      try { await io.mkdir(request.cwd, { recursive: true }); } catch (error) { return refusal(error, "turn"); }
    }
    return runtime;
  };

  const port: ExternalBrainPort = {
    discover: (input) => refreshRuntimes(input).then(() => ({ ok: true as const, value: [...targets] }), (e) => refusal(e, "probe")),
    async probe(target) {
      const runtime = await runtimeOrRefresh(target, "probe");
      return "ok" in runtime ? runtime : hub.probeFor(runtime, "agentic").then(() => ({ ok: true as const, value: undefined }), (e) => refusal(e, "probe"));
    },
    async openSession(request) {
      const runtime = await prepareRuntime(request);
      if ("ok" in runtime) return runtime;
      return hub.openSession(runtime, buildContract(request)).then((s) => ({ ok: true as const, value: adaptSession(s) }), (e) => refusal(e, "turn"));
    },
    async listModels(target) {
      const runtime = await runtimeOrRefresh(target, "probe");
      return "ok" in runtime ? runtime : hub.listModels(runtime).then((c) => ({ ok: true as const, value: mapCatalog(c) }), (e) => refusal(e, "probe"));
    },
    async runOnce(request, onFrame = () => {}, signal) {
      if (signal?.aborted) return CANCELLED;
      if (typeof hub.runOnce === "function") {
        const runtime = await prepareRuntime(request);
        if ("ok" in runtime) return runtime;
        const contract = buildContract(request);
        const turnReq = { prompt: request.prompt, ...(signal ? { signal } : {}) };
        return runWithFrames(async (cb) => (await hub.runOnce!(runtime, contract, turnReq, cb)).outcome, onFrame, signal);
      }
      const opened = await port.openSession(request);
      if (!opened.ok) return opened;
      try { return await opened.value.turn(request.prompt, onFrame, signal); } finally { await opened.value.close().catch(() => undefined); }
    },
  };
  return port;
}

const DEFAULT_HANDOFF_COMPACT_TIMEOUT_MS = 30_000;

function handoffCompactionPrompt(request: HandoffCompactionRequest): string {
  return [
    `Summarize the previous handoff header and transcript into at most ${request.maxBytes} UTF-8 bytes.`,
    `Use a concise low-effort summary (reasoning budget: ${request.reasoningBudget}); output only the summary body.`,
    "You MUST preserve all constraints, decisions, file paths, TODOs, failures, and open questions.",
    "", "Previous handoff header:", request.previousHeader ?? "(none)", "", "Transcript:", request.transcript,
  ].join("\n");
}

function fallbackHandoffHeader(previousHeader: string | null | undefined, transcript: string, maxBytes: number): string {
  const limit = Math.floor(maxBytes);
  if (limit <= 0) return "";
  if (!previousHeader) return truncateUtf8Bytes(transcript, limit);
  const header = truncateUtf8Bytes(previousHeader, Math.max(0, Math.floor((limit - 1) / 2)));
  const transcriptBudget = limit - utf8ByteLength(header) - (header.length > 0 ? 1 : 0);
  if (transcriptBudget <= 0) return truncateUtf8Bytes(transcript, limit);
  const body = truncateUtf8Bytes(transcript, transcriptBudget);
  return header.length > 0 ? `${header}\n${body}` : body;
}

/**
 * Default `0.6E` handoff compactor over `ExternalBrainPort`: runs one low-effort
 * turn via `brain.runOnce` (or `openSession`+`turn`+`close` fallback) with a
 * deterministic `truncateUtf8Bytes` fallback on failure, empty reply, or timeout.
 */
export function createDefaultHandoffCompactor(input: {
  readonly brain: ExternalBrainPort;
  readonly target: ExternalBrainTarget;
  readonly timeoutMs?: number;
}): HandoffCompactorFn {
  const timeoutMs = input.timeoutMs ?? DEFAULT_HANDOFF_COMPACT_TIMEOUT_MS;
  return async (request: HandoffCompactionRequest): Promise<string> => {
    const fallback = fallbackHandoffHeader(request.previousHeader, request.transcript, request.maxBytes);
    const prompt = handoffCompactionPrompt(request);
    const chunks: string[] = [];
    const onFrame = (frame: ExternalBrainFrame): void => { if (frame.kind === "text") chunks.push(frame.text); };
    const controller = new AbortController();
    const state: { active: ExternalBrainSession | null } = { active: null };
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        state.active?.cancel();
        resolve(null);
      }, timeoutMs);
    });
    const run = (async (): Promise<ExternalBrainResult<void> | null> => {
      if (typeof input.brain.runOnce === "function") {
        return await input.brain.runOnce(
          { target: input.target, reasoningBudget: "low", prompt, timeoutMs },
          onFrame,
          controller.signal,
        );
      }
      const opened = await input.brain.openSession({ target: input.target, reasoningBudget: "low" });
      if (!opened.ok) return null;
      if (controller.signal.aborted) {
        await opened.value.close().catch(() => undefined);
        return null;
      }
      state.active = opened.value;
      return await state.active.turn(prompt, onFrame, controller.signal);
    })().catch(() => null);
    try {
      const result = await Promise.race([run, timeout]);
      if (timedOut || controller.signal.aborted || result === null || !result.ok) return fallback;
      const trimmed = chunks.join("").trim();
      return trimmed.length > 0 ? truncateUtf8Bytes(trimmed, request.maxBytes) : fallback;
    } catch {
      return fallback;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      await state.active?.close().catch(() => undefined);
    }
  };
}
