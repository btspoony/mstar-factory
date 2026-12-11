/**
 * The factory carrier supervision plugin: lifecycle evidence and admission only.
 *
 * It mounts one stdio MCP client through the pinned runtime's public `McpClientHost`, proves the
 * exact tool generation is registered, writes `dsh-ready.json`, and rejects every `agent/pre-step`
 * until that succeeds and after the connection is lost. It executes no tool semantics: the stdio
 * MCP server and the Plan 32 core remain the only action implementation.
 *
 * It must load without a Hub dependency: DSH imports this file from the managed runtime, whose module
 * graph is the pinned installation. Only Node builtins and the receipt codec are imported at load
 * time; the MCP client itself is a dynamic import of the exact pinned entry the Hub resolved.
 */
import { pathToFileURL } from "node:url";
import {
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_TOOL_NAME,
  acceptReadyReceipt,
  type ClosedReason,
} from "../../factory-mcp/receipt-codec.ts";
import {
  readAttemptId as attemptIdOf,
  readServerReadyReceipt,
  writeClientReadyReceipt,
  writeClosedReceipt,
} from "../../factory-mcp/receipts.ts";

/** The pinned MCP client root entrypoint the Hub resolved from the managed executable. */
export const DSH_MCP_CLIENT_ENTRY_ENV = "MSTAR_FACTORY_DSH_MCP_CLIENT_ENTRY";

/** The registration must be this exact generation: one tool, under this one public name. */
const PUBLIC_TOOL_NAME = `mcp__${MCP_SERVER_NAME}__${MCP_TOOL_NAME}`;

/** Cordis only evaluates this entry once the tool registry it reads is available. */
export const inject = ["tools"];

export const name = "factory-carrier";

/** The parts of the pinned client's public API this plugin uses, structurally. */
interface McpConnectionStatus {
  readonly state: "closed" | "waiting-credentials" | "waiting-authorization" | "connecting" | "connected" | "reconnecting" | "failed";
  readonly toolCount?: number;
  readonly reason?: string;
}

interface McpConnectionStatusHandle {
  current(): McpConnectionStatus;
  onChange(callback: (status: McpConnectionStatus) => void | Promise<void>): () => void;
  registers(definition: unknown): boolean;
}

interface McpServerInstance {
  readonly ready: Promise<McpConnectionStatusHandle>;
  dispose(): Promise<unknown>;
}

interface McpClientHostLike {
  validate(input: Record<string, unknown>, path: readonly string[]): unknown;
  mount(config: unknown): McpServerInstance;
}

interface PreStepPayload {
  readonly signal: AbortSignal;
}

type PreStepDecision = { readonly kind: "reject" } | { readonly kind: "enter"; readonly messages: readonly unknown[] };

/** The Cordis context this plugin needs; the runtime object is passed through, never reconstructed. */
export interface FactoryCarrierPluginContext {
  readonly tools: { get(name: string): unknown };
  get(name: "appExit"): ((code: number) => void) | undefined;
  on(
    name: "agent/pre-step",
    listener: (payload: PreStepPayload, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>,
  ): () => void;
  effect(effect: () => void, label: string): unknown;
}

/** The row config the profile declares; the plugin validates it through the host before mounting. */
interface PluginConfig {
  readonly transport?: string;
  readonly serverName?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Record<string, string>;
  readonly cwd?: string;
  readonly startupTimeoutMs?: number;
  readonly toolCallTimeoutMs?: number;
  readonly closeTimeoutMs?: number;
  readonly failOnStartupError?: boolean;
  readonly reconnect?: { readonly enabled?: boolean };
  readonly toolLoading?: string;
  readonly expandTemplates?: boolean;
}

function envValue(name: string): string | undefined {
  const value = process.env[name];
  return value !== undefined && value.length > 0 ? value : undefined;
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function apply(ctx: FactoryCarrierPluginContext, config: PluginConfig = {}): void {
  // The gate is installed before the first await: a prompt may arrive before activation settles.
  let open = false;
  const gate = async (
    _payload: PreStepPayload,
    next: () => Promise<PreStepDecision>,
  ): Promise<PreStepDecision> => (open ? next() : { kind: "reject" });
  ctx.on("agent/pre-step", gate);

  const exit = ctx.get("appExit");
  const readyDir = envValue("MSTAR_FACTORY_READY_DIR");
  const factoryId = envValue("MSTAR_FACTORY_ID");
  const clientEntry = envValue(DSH_MCP_CLIENT_ENTRY_ENV);
  const attemptAvailable = readyDir !== undefined && factoryId !== undefined;

  /**
   * One closed receipt per attempt, and one bounded exit request only for an unexpected loss. The
   * receipt write can fail (a vanished attempt directory, a full disk); that failure must never
   * suppress the exit or the cleanup that follows, and `sealed` records only what was written.
   */
  let sealed: ClosedReason | null = null;
  /** Whether this generation published its acknowledgement; only then is `disposed` meaningful. */
  let ready = false;
  const close = (reason: ClosedReason): void => {
    open = false;
    if (sealed !== null) return;
    try {
      if (attemptAvailable && writeClosedReceipt({ readyDir, factoryId, reason }) !== "refused") {
        sealed = reason;
      }
    } catch {
      // The receipt is evidence, not the failure itself: the exit below still runs.
    } finally {
      // Resolve lazily: the host may register `appExit` after this entry is evaluated, and a load-time
      // capture would make the bounded exit a silent no-op.
      if (reason !== "disposed") (exit ?? ctx.get("appExit"))?.(1);
    }
  };

  ctx.effect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    let instance: McpServerInstance | null = null;
    let disposal: Promise<unknown> | null = null;
    /**
     * Dispose the mounted instance exactly once. A fiber discarded while the client import is
     * still pending sees `instance === null` in the cleanup, so the resumed body must be able to
     * dispose what it mounts afterwards; the reverse order must not dispose twice.
     */
    const disposeInstance = (): void => {
      if (disposal !== null || instance === null) return;
      disposal = instance.dispose().catch(() => {
        // The runtime's own shutdown bound owns the cleanup proof.
      });
    };
    void (async () => {
      try {
        if (readyDir === undefined || factoryId === undefined || clientEntry === undefined) {
          throw new Error("the carrier environment is incomplete");
        }
        const { McpClientHost } = (await import(pathToFileURL(clientEntry).href)) as {
          McpClientHost: new (ctx: unknown) => McpClientHostLike;
        };
        const host = new McpClientHost(ctx);
        const resolved = host.validate(
          {
            transport: "stdio",
            serverName: MCP_SERVER_NAME,
            command: config.command ?? process.execPath,
            args: config.args ?? [],
            env: config.env ?? {},
            cwd: config.cwd ?? process.cwd(),
            startupTimeoutMs: config.startupTimeoutMs ?? 10_000,
            toolCallTimeoutMs: config.toolCallTimeoutMs ?? 60_000,
            closeTimeoutMs: config.closeTimeoutMs ?? 5_000,
            failOnStartupError: config.failOnStartupError ?? true,
            reconnect: config.reconnect ?? { enabled: false },
            toolLoading: config.toolLoading ?? "eager",
            expandTemplates: config.expandTemplates ?? false,
          },
          ["mcp-factory"],
        );
        instance = host.mount(resolved);
        // A fiber discarded while the client import was pending never saw this mount: dispose it
        // here rather than waiting for a readiness the replacement does not own.
        if (disposed) {
          disposeInstance();
          return;
        }
        const status = await instance.ready;
        if (disposed) {
          disposeInstance();
          return;
        }
        // Observe before publishing readiness: a loss between the check and the receipt is delivered.
        // The listener is unsubscribed before this generation's own disposal, so any terminal state
        // observed here is an unexpected loss, never a normal `disposed` shutdown.
        unsubscribe = status.onChange((next) => {
          if (next.state === "connected" || next.state === "connecting" || next.state === "reconnecting") return;
          close("connection-lost");
        });
        if (!registrationExact(ctx, status)) {
          throw new Error("the mounted client did not register the exact factory tool generation");
        }
        // The server's health proof is the other half of admission: without it the client's
        // registration must not be acknowledged or admitted, even though the tools are live.
        const serverProof = acceptReadyReceipt(readServerReadyReceipt(readyDir), {
          factoryId,
          attemptId: attemptIdOf(readyDir) ?? "",
          serverName: MCP_SERVER_NAME,
          protocolVersion: MCP_PROTOCOL_VERSION,
          tools: [MCP_TOOL_NAME],
        });
        if (!serverProof.ok) {
          throw new Error(`the server health receipt is not the exact one (${serverProof.reason})`);
        }
        const written = writeClientReadyReceipt({
          readyDir,
          factoryId,
          protocolVersion: MCP_PROTOCOL_VERSION,
          tools: [MCP_TOOL_NAME],
        });
        if (written === "refused") throw new Error("the client readiness receipt was not written");
        ready = true;
        open = true;
      } catch (cause) {
        // A rejection that arrives after this fiber was discarded is not this attempt's failure: the
        // replacement owns the attempt, and a late `startup-failed` would poison it. The mounted
        // instance is still ours, though, and must not be orphaned.
        if (disposed) {
          disposeInstance();
          return;
        }
        process.stderr.write(`factory-carrier: ${message(cause)}\n`);
        // The exit request may have no listener, so the already-mounted instance is disposed here
        // instead of being left running behind a closed generation.
        disposeInstance();
        close("startup-failed");
      }
    })();

    return () => {
      // Normal disposal of a generation that never opened is not evidence about this attempt: a
      // fiber that reloads before readiness must not write a closed receipt the replacement would
      // then refuse. Only a ready generation leaves the monotonic `disposed` marker behind.
      disposed = true;
      open = false;
      unsubscribe?.();
      if (sealed === null && !ready) {
        disposeInstance();
        return;
      }
      close("disposed");
      disposeInstance();
    };
  }, "factory-carrier.mount");
}

/** Both halves: one connected generation with one tool, and that exact definition registered. */
function registrationExact(ctx: FactoryCarrierPluginContext, status: McpConnectionStatusHandle): boolean {
  const current = status.current();
  if (current.state !== "connected" || current.toolCount !== 1) return false;
  let definition: unknown;
  try {
    definition = ctx.tools.get(PUBLIC_TOOL_NAME);
  } catch {
    return false;
  }
  return definition !== undefined && status.registers(definition);
}
