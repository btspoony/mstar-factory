/**
 * The Node-free brain adapter over the linked `agents-hub` Native Shell module.
 * Host commands, paths, PIDs and credentials stay inside the module; this file
 * only translates opaque views into the `ExternalBrainPort` contract.
 */
import { mkdir } from "fs/promises";
import { AgentsHub } from "agents-hub";
import type {
  ContractView,
  DiscoveryView,
  FrameView,
  ModelCatalogView,
  ModelView,
  ProviderView,
  ReclaimProofView,
  RefusalCode,
  RuntimeView,
  Session,
  UsageView,
} from "agents-hub";
import type {
  ExternalBrainFrame,
  ExternalBrainModel,
  ExternalBrainModelCatalog,
  ExternalBrainOpenRequest,
  ExternalBrainPort,
  ExternalBrainProvider,
  ExternalBrainReclaimProof,
  ExternalBrainRefusalCode,
  ExternalBrainResult,
  ExternalBrainSession,
  ExternalBrainTarget,
  ExternalBrainUsage,
} from "../../../packages/hub/src/external-brain-port.ts";
import {
  truncateUtf8Bytes,
  type HandoffCompactionRequest,
  type HandoffCompactorFn,
} from "../../../packages/hub/src/handoff-header.ts";
import { utf8ByteLength } from "../../../packages/hub/src/mindcore-port.ts";

/** The session surface this adapter needs from an `agents-hub` session. */
export type AgentsHubBrainSession = Pick<
  Session,
  "turn" | "cancel" | "close" | "advertisedModels" | "currentModel" | "resumeToken" | "steer"
> &
  Partial<Pick<Session, "setModel">>;

/** The hub surface this adapter needs from an `agents-hub` boundary. */
export type AgentsHubBrainHub = Pick<AgentsHub, "discover" | "probeFor" | "listModels"> & {
  findRuntime?: (entry: string) => Promise<RuntimeView | null>;
  openSession(runtime: RuntimeView, contract: ContractView): Promise<AgentsHubBrainSession>;
};

/** The filesystem call a session open needs to prepare its working directory. */
interface AgentsHubBrainIo {
  mkdir(path: string, options: { readonly recursive: boolean }): Promise<void>;
}

const NSH_IO: AgentsHubBrainIo = {
  mkdir: (path, options) => mkdir(path, options),
};

type RefusalMode = "probe" | "turn";

/** Constant caller-facing messages; host paths and PIDs never cross this boundary. */
const MESSAGES: Readonly<Record<ExternalBrainRefusalCode, string>> = {
  HOST_AUTH_UNAVAILABLE: "The external harness cannot authenticate on this host.",
  UNSUPPORTED: "The external harness operation is unsupported.",
  TIMEOUT: "The external harness operation timed out.",
  CANCELLED: "The external harness operation was cancelled.",
  NOT_INSTALLED: "The external harness is not installed.",
  PROBE_FAILED: "The external harness probe failed.",
  PROVIDER_FAILED: "The external harness provider failed.",
  INVALID_REQUEST: "The external harness request is invalid.",
  RATE_LIMITED: "The external harness is rate limited.",
  QUOTA_EXCEEDED: "The external harness quota is exceeded.",
  MODEL_NOT_FOUND: "The external harness model was not found.",
  CONTEXT_OVERFLOW: "The external harness context window overflowed.",
};

/** Whether a caller may retry a refusal with the same request. */
const RETRYABLE: Readonly<Record<ExternalBrainRefusalCode, boolean>> = {
  RATE_LIMITED: true,
  TIMEOUT: true,
  PROVIDER_FAILED: true,
  QUOTA_EXCEEDED: false,
  MODEL_NOT_FOUND: false,
  CONTEXT_OVERFLOW: false,
  HOST_AUTH_UNAVAILABLE: false,
  UNSUPPORTED: false,
  CANCELLED: false,
  NOT_INSTALLED: false,
  PROBE_FAILED: false,
  INVALID_REQUEST: false,
};

/** Refusal codes with a direct meaning in the port vocabulary. */
const DIRECT_REFUSALS: Partial<Record<RefusalCode, ExternalBrainRefusalCode>> = {
  NOT_INSTALLED: "NOT_INSTALLED",
  HOST_AUTH_UNAVAILABLE: "HOST_AUTH_UNAVAILABLE",
  TIMEOUT: "TIMEOUT",
  CANCELLED: "CANCELLED",
  UNSUPPORTED: "UNSUPPORTED",
  CAPABILITY_UNPROVEN: "UNSUPPORTED",
  UNKNOWN_RUNTIME: "UNSUPPORTED",
  UNTRUSTED_FILE: "UNSUPPORTED",
  INVALID_INPUT: "UNSUPPORTED",
  RATE_LIMITED: "RATE_LIMITED",
  QUOTA_EXCEEDED: "QUOTA_EXCEEDED",
  MODEL_NOT_FOUND: "MODEL_NOT_FOUND",
  CONTEXT_OVERFLOW: "CONTEXT_OVERFLOW",
};

function refusal(error: unknown, mode: RefusalMode): ExternalBrainResult<never> {
  const parsed = AgentsHub.parseRefusal(error);
  const fallback: ExternalBrainRefusalCode =
    mode === "turn" ? "PROVIDER_FAILED" : "PROBE_FAILED";
  const code = parsed ? (DIRECT_REFUSALS[parsed.code] ?? fallback) : fallback;
  const promptDispatched =
    parsed !== null && typeof parsed.promptDispatched === "boolean" ? parsed.promptDispatched : undefined;
  const hasStaticHelpers =
    typeof AgentsHub.refusalRetryable === "function" &&
    typeof AgentsHub.refusalRecoveryClass === "function" &&
    typeof AgentsHub.refusalTrustReason === "function";
  if (parsed !== null && hasStaticHelpers) {
    const trustReason = AgentsHub.refusalTrustReason(error);
    return {
      ok: false,
      code,
      message: MESSAGES[code],
      ...(promptDispatched !== undefined ? { promptDispatched } : {}),
      retryable: AgentsHub.refusalRetryable(error),
      recoveryClass: AgentsHub.refusalRecoveryClass(error),
      ...(trustReason !== null ? { trustReason } : {}),
    };
  }
  return {
    ok: false,
    code,
    message: MESSAGES[code],
    ...(promptDispatched !== undefined ? { promptDispatched } : {}),
    retryable: RETRYABLE[code],
  };
}

function mapFrame(frame: FrameView): ExternalBrainFrame | null {
  switch (frame.kind) {
    case "text":
      return { kind: "text", text: frame.delta };
    case "thought":
      return { kind: "thought", text: frame.delta };
    case "tool_call":
      return { kind: "tool_call", callId: frame.id, name: frame.name, input: frame.input };
    case "tool_call_update":
      return {
        kind: "tool_call_update",
        callId: frame.id,
        status: frame.status ?? "completed",
        output: frame.output,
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

function mapModel(model: ModelView): ExternalBrainModel {
  return {
    modelId: model.modelId,
    ...(model.displayName != null ? { displayName: model.displayName } : {}),
    isDefault: model.isDefault,
    ...(model.contextWindow != null ? { contextWindow: model.contextWindow } : {}),
    capabilities: [...model.capabilities],
    reasoningEfforts: [...model.reasoningEfforts],
  };
}

function mapProvider(provider: ProviderView): ExternalBrainProvider {
  return {
    id: provider.id,
    kind: provider.kind,
    ...(provider.displayName != null ? { displayName: provider.displayName } : {}),
    isDefault: provider.isDefault,
    models: provider.models.map(mapModel),
  };
}

function mapCatalog(catalog: ModelCatalogView): ExternalBrainModelCatalog {
  return {
    providers: catalog.providers.map(mapProvider),
    ...(catalog.defaultProvider != null ? { defaultProvider: catalog.defaultProvider } : {}),
    ...(catalog.defaultModel != null ? { defaultModel: catalog.defaultModel } : {}),
    customizable: catalog.customizable,
    source: catalog.source,
  };
}

function mapUsage(usage: UsageView): ExternalBrainUsage {
  return {
    inputTokens: usage.inputTokens ?? null,
    cacheReadTokens: usage.cacheReadTokens ?? null,
    cacheWriteTokens: usage.cacheWriteTokens ?? null,
    outputTokens: usage.outputTokens ?? null,
    reasoningTokens: usage.reasoningTokens ?? null,
    costUsd: usage.costUsd ?? null,
    contextWindowUsed: usage.contextWindowUsed ?? null,
    contextWindowSize: usage.contextWindowSize ?? null,
  };
}

function mapTreeExit(treeExit: string): ExternalBrainReclaimProof["treeState"] {
  if (treeExit === "gone" || treeExit === "zombies_only") return "gone";
  if (treeExit === "alive") return "alive";
  return "unverified";
}

function mapProof(proof: ReclaimProofView): ExternalBrainReclaimProof {
  // Process ids stay inside the module boundary.
  return { pgid: null, treeState: mapTreeExit(proof.treeExit) };
}

function adaptSession(session: AgentsHubBrainSession): ExternalBrainSession {
  const cancel = (): void => {
    void session.cancel().then(
      () => undefined,
      () => undefined,
    );
  };
  const cancelled: ExternalBrainResult<void> = {
    ok: false,
    code: "CANCELLED",
    message: MESSAGES.CANCELLED,
  };
  return {
    pgid: null,
    async turn(prompt, onFrame, signal) {
      if (typeof prompt !== "string") {
        return { ok: false, code: "INVALID_REQUEST", message: MESSAGES.INVALID_REQUEST };
      }
      if (signal?.aborted) return cancelled;
      let aborted = false;
      let settleAbort: (() => void) | null = null;
      const onAbort = (): void => {
        if (aborted) return;
        aborted = true;
        cancel();
        settleAbort?.();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const native = (async (): Promise<ExternalBrainResult<void>> => {
        try {
          let latestUsage: UsageView | null = null;
          const outcome = await session.turn({ prompt }, (frame) => {
            if (aborted) return;
            if (frame.kind === "usage") {
              latestUsage = frame.usage;
              return;
            }
            const mapped = mapFrame(frame);
            if (mapped !== null) onFrame(mapped);
          });
          if (aborted) return cancelled;
          const finalUsage = outcome.usage ?? latestUsage;
          const trailing: ExternalBrainFrame =
            finalUsage !== null
              ? {
                  kind: "status",
                  status: outcome.stop.reason,
                  usage: mapUsage(finalUsage),
                }
              : { kind: "status", status: outcome.stop.reason };
          onFrame(trailing);
          return { ok: true, value: undefined };
        } catch (error) {
          return aborted ? cancelled : refusal(error, "turn");
        }
      })();
      try {
        return await new Promise<ExternalBrainResult<void>>((resolve) => {
          settleAbort = () => resolve(cancelled);
          void native.then(resolve);
        });
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    },
    cancel,
    async close() {
      try {
        return mapProof(await session.close());
      } catch {
        return { pgid: null, treeState: "unverified" };
      }
    },
    async advertisedModels() {
      try {
        return { ok: true, value: (await session.advertisedModels()).map(mapModel) };
      } catch (error) {
        return refusal(error, "probe");
      }
    },
    async currentModel() {
      try {
        const model = await session.currentModel();
        return { ok: true, value: model === null ? null : mapModel(model) };
      } catch (error) {
        return refusal(error, "probe");
      }
    },
    resumeToken: () => session.resumeToken() ?? null,
    async steer(prompt) {
      try {
        await session.steer(prompt);
        return { ok: true, value: { sent: true } };
      } catch (error) {
        return refusal(error, "turn");
      }
    },
    async setModel(model) {
      if (typeof session.setModel !== "function") {
        return { ok: false, code: "UNSUPPORTED", message: MESSAGES.UNSUPPORTED };
      }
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

  const runtimeFor = (target: ExternalBrainTarget): RuntimeView | null =>
    runtimes.get(target.id) ?? null;

  const missing = (): ExternalBrainResult<never> => ({
    ok: false,
    code: "UNSUPPORTED",
    message: MESSAGES.UNSUPPORTED,
  });

  const refreshRuntimes = async (input?: { readonly loginShell?: boolean }): Promise<void> => {
    const hasLoginShell = input?.loginShell !== undefined;
    while (refreshing) {
      if (!hasLoginShell) {
        await refreshing;
        return;
      }
      await refreshing.catch(() => {});
    }
    const run = (async () => {
      const view: DiscoveryView = hasLoginShell
        ? await hub.discover({ loginShell: input.loginShell })
        : await hub.discover();
      const catalogTiers = new Map<string, ExternalBrainTarget["catalogTier"]>();
      for (const row of view.adaptations) {
        if (row.supportedProfiles.includes("agentic") && !catalogTiers.has(row.entry)) {
          catalogTiers.set(row.entry, row.catalogTier);
        }
      }
      const nextTargets: ExternalBrainTarget[] = [];
      const nextRuntimes = new Map<string, RuntimeView>();
      const seen = new Set<string>();
      for (const runtime of view.runtimes) {
        if (!catalogTiers.has(runtime.entry) || seen.has(runtime.entry)) continue;
        seen.add(runtime.entry);
        nextRuntimes.set(runtime.entry, runtime);
        nextTargets.push({
          id: runtime.entry,
          executable: runtime.entry,
          catalogTier: catalogTiers.get(runtime.entry) ?? "unavailable",
        });
      }
      runtimes.clear();
      for (const [entry, runtime] of nextRuntimes) runtimes.set(entry, runtime);
      targets = nextTargets;
    })();
    refreshing = run;
    try {
      await run;
    } finally {
      if (refreshing === run) refreshing = null;
    }
  };

  const runtimeOrRefresh = async (
    target: ExternalBrainTarget,
    mode: RefusalMode,
  ): Promise<RuntimeView | ExternalBrainResult<never>> => {
    let runtime = runtimeFor(target);
    if (runtime) return runtime;
    if (typeof hub.findRuntime === "function") {
      try {
        const found = await hub.findRuntime(target.id);
        if (found) {
          runtimes.set(target.id, found);
          return found;
        }
      } catch {
        // A failed single-entry lookup falls back to full discovery.
      }
    }
    try {
      await refreshRuntimes();
    } catch (error) {
      return refusal(error, mode);
    }
    runtime = runtimeFor(target);
    return runtime ?? missing();
  };

  return {
    async discover(input) {
      try {
        await refreshRuntimes(input);
      } catch (error) {
        return refusal(error, "probe");
      }
      return { ok: true, value: [...targets] };
    },

    async probe(target) {
      const runtime = await runtimeOrRefresh(target, "probe");
      if ("ok" in runtime) return runtime;
      try {
        await hub.probeFor(runtime, "agentic");
        return { ok: true, value: undefined };
      } catch (error) {
        return refusal(error, "probe");
      }
    },

    async openSession(request: ExternalBrainOpenRequest) {
      const runtime = await runtimeOrRefresh(request.target, "turn");
      if ("ok" in runtime) return runtime;
      let model: ContractView["model"];
      let reasoningEffort: ContractView["reasoningEffort"];
      if (request.model) {
        const effort =
          request.reasoningBudget !== undefined
            ? (request.model.reasoningEffort ?? request.reasoningBudget)
            : request.model.reasoningEffort;
        model = {
          modelId: request.model.modelId,
          ...(request.model.provider ? { provider: request.model.provider } : {}),
          ...(effort != null ? { reasoningEffort: effort } : {}),
        };
      } else if (request.reasoningBudget !== undefined) {
        reasoningEffort = request.reasoningBudget;
      }
      const contract: ContractView = {
        profile: "agentic",
        ...(request.cwd ? { cwd: request.cwd } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      };
      try {
        if (request.cwd) await io.mkdir(request.cwd, { recursive: true });
        return { ok: true, value: adaptSession(await hub.openSession(runtime, contract)) };
      } catch (error) {
        return refusal(error, "turn");
      }
    },

    async listModels(target) {
      const runtime = await runtimeOrRefresh(target, "probe");
      if ("ok" in runtime) return runtime;
      try {
        return { ok: true, value: mapCatalog(await hub.listModels(runtime)) };
      } catch (error) {
        return refusal(error, "probe");
      }
    },
  };
}

const DEFAULT_HANDOFF_COMPACT_TIMEOUT_MS = 30_000;

function handoffCompactionPrompt(request: HandoffCompactionRequest): string {
  return [
    `Summarize the previous handoff header and transcript into at most ${request.maxBytes} UTF-8 bytes.`,
    `Use a concise low-effort summary (reasoning budget: ${request.reasoningBudget}); output only the summary body.`,
    "You MUST preserve all constraints, decisions, file paths, TODOs, failures, and open questions.",
    "",
    "Previous handoff header:",
    request.previousHeader ?? "(none)",
    "",
    "Transcript:",
    request.transcript,
  ].join("\n");
}

/** Deterministic fallback: cap the previous header so recent transcript keeps budget. */
function fallbackHandoffHeader(
  previousHeader: string | null | undefined,
  transcript: string,
  maxBytes: number,
): string {
  const limit = Math.floor(maxBytes);
  if (limit <= 0) return "";
  if (previousHeader == null || previousHeader.length === 0) {
    return truncateUtf8Bytes(transcript, limit);
  }
  const headerBudget = Math.max(0, Math.floor((limit - 1) / 2));
  const header = truncateUtf8Bytes(previousHeader, headerBudget);
  const separatorBytes = header.length > 0 ? 1 : 0;
  const transcriptBudget = limit - utf8ByteLength(header) - separatorBytes;
  if (transcriptBudget <= 0) return truncateUtf8Bytes(transcript, limit);
  const body = truncateUtf8Bytes(transcript, transcriptBudget);
  return header.length > 0 ? `${header}\n${body}` : body;
}

/**
 * Builds the default `0.6E` handoff compactor over an `ExternalBrainPort`: one
 * low-effort background session per compaction, bounded by `timeoutMs`, with a
 * deterministic `truncateUtf8Bytes` fallback on any failure, empty reply, or timeout.
 */
export function createDefaultHandoffCompactor(input: {
  readonly brain: ExternalBrainPort;
  readonly target: ExternalBrainTarget;
  readonly timeoutMs?: number;
}): HandoffCompactorFn {
  const timeoutMs = input.timeoutMs ?? DEFAULT_HANDOFF_COMPACT_TIMEOUT_MS;
  return async (request: HandoffCompactionRequest): Promise<string> => {
    const fallback = fallbackHandoffHeader(request.previousHeader, request.transcript, request.maxBytes);
    let session: ExternalBrainSession | null = null;
    try {
      const opened = await input.brain.openSession({ target: input.target, reasoningBudget: "low" });
      if (!opened.ok) return fallback;
      const active = opened.value;
      session = active;
      const controller = new AbortController();
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          active.cancel();
          resolve(null);
        }, timeoutMs);
      });
      const chunks: string[] = [];
      const turn = active
        .turn(
          handoffCompactionPrompt(request),
          (frame) => {
            if (frame.kind === "text") chunks.push(frame.text);
          },
          controller.signal,
        )
        .catch(() => null);
      const result = await Promise.race([turn, timeout]);
      clearTimeout(timer);
      if (timedOut || result === null || !result.ok) return fallback;
      const trimmed = chunks.join("").trim();
      if (trimmed.length === 0) return fallback;
      return truncateUtf8Bytes(trimmed, request.maxBytes);
    } catch {
      return fallback;
    } finally {
      if (session !== null) {
        try {
          await session.close();
        } catch {
          // Best-effort close; the fallback or summary is already decided.
        }
      }
    }
  };
}
