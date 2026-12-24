/**
 * The Node-free brain adapter over the linked `agents-hub` Native Shell module.
 * Host commands, paths, PIDs and credentials stay inside the module; this file
 * only translates opaque views into the `ExternalBrainPort` contract.
 */
import { AgentsHub } from "agents-hub";
import type {
  ContractView,
  DiscoveryView,
  FrameView,
  OpenOptions,
  ReclaimProofView,
  RefusalCode,
  RuntimeView,
  Session,
} from "agents-hub";
import type {
  ExternalBrainFrame,
  ExternalBrainOpenRequest,
  ExternalBrainPort,
  ExternalBrainReclaimProof,
  ExternalBrainRefusalCode,
  ExternalBrainResult,
  ExternalBrainSession,
  ExternalBrainTarget,
  ExternalBrainUsage,
} from "../../../packages/hub/src/external-brain-port.ts";

/** The session surface this adapter needs from an `agents-hub` session. */
export type AgentsHubBrainSession = Pick<Session, "turn" | "cancel" | "close">;

/** The hub surface this adapter needs from an `agents-hub` boundary. */
export type AgentsHubBrainHub = Pick<AgentsHub, "discover" | "probeFor"> & {
  openSession(runtime: RuntimeView, contract: ContractView): Promise<AgentsHubBrainSession>;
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
};

function refusal(error: unknown, mode: RefusalMode): ExternalBrainResult<never> {
  const parsed = AgentsHub.parseRefusal(error);
  const fallback: ExternalBrainRefusalCode =
    mode === "turn" ? "PROVIDER_FAILED" : "PROBE_FAILED";
  const code = parsed ? (DIRECT_REFUSALS[parsed.code] ?? fallback) : fallback;
  return { ok: false, code, message: MESSAGES[code] };
}

function mapFrame(frame: FrameView): ExternalBrainFrame {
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
        status: "completed",
        output: frame.output,
      };
    case "status":
      return { kind: "status", status: frame.message };
  }
}

function mapUsage(inputTokens: number, outputTokens: number): ExternalBrainUsage {
  return {
    inputTokens,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    outputTokens,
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
          const outcome = await session.turn({ prompt }, (frame) => {
            if (!aborted) onFrame(mapFrame(frame));
          });
          if (aborted) return cancelled;
          const trailing: ExternalBrainFrame = outcome.usage
            ? {
                kind: "status",
                status: outcome.stop.reason,
                usage: mapUsage(outcome.usage.inputTokens, outcome.usage.outputTokens),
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
  };
}

/** Builds the `ExternalBrainPort` adapter over an opened or injected `agents-hub` hub. */
export function createAgentsHubBrainPort(hub: AgentsHubBrainHub): ExternalBrainPort {
  const runtimes = new Map<string, RuntimeView>();

  const runtimeFor = (target: ExternalBrainTarget): RuntimeView | null =>
    runtimes.get(target.id) ?? null;

  const missing = (): ExternalBrainResult<never> => ({
    ok: false,
    code: "UNSUPPORTED",
    message: MESSAGES.UNSUPPORTED,
  });

  return {
    async discover() {
      let view: DiscoveryView;
      try {
        view = await hub.discover();
      } catch (error) {
        return refusal(error, "probe");
      }
      const agenticEntries = new Set(
        view.adaptations
          .filter((row) => row.supportedProfiles.includes("agentic"))
          .map((row) => row.entry),
      );
      const targets: ExternalBrainTarget[] = [];
      const seen = new Set<string>();
      runtimes.clear();
      for (const runtime of view.runtimes) {
        if (!agenticEntries.has(runtime.entry) || seen.has(runtime.entry)) continue;
        seen.add(runtime.entry);
        runtimes.set(runtime.entry, runtime);
        targets.push({ id: runtime.entry, executable: runtime.entry });
      }
      return { ok: true, value: targets };
    },

    async probe(target) {
      const runtime = runtimeFor(target);
      if (!runtime) return missing();
      try {
        await hub.probeFor(runtime, "agentic");
        return { ok: true, value: undefined };
      } catch (error) {
        return refusal(error, "probe");
      }
    },

    async openSession(request: ExternalBrainOpenRequest) {
      const runtime = runtimeFor(request.target);
      if (!runtime) return missing();
      const contract: ContractView = {
        profile: "agentic",
        ...(request.model ? { model: { modelId: request.model } } : {}),
      };
      try {
        return { ok: true, value: adaptSession(await hub.openSession(runtime, contract)) };
      } catch (error) {
        return refusal(error, "turn");
      }
    },
  };
}

/** Opens a fresh `agents-hub` boundary and exposes it through the brain port. */
export async function openAgentsHubBrainPort(
  options?: OpenOptions | null,
): Promise<ExternalBrainPort> {
  return createAgentsHubBrainPort(await AgentsHub.open(options));
}
