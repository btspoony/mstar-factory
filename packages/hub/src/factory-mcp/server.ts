#!/usr/bin/env node
/**
 * The one factory MCP stdio server over the accepted Plan 32 core.
 *
 * This file owns transport shape only: one tool, one schema, one readiness receipt. Every semantic
 * decision — closed input, claim/token/expiry, intent, alarm, idempotency, result copy — belongs to
 * `escalateToHuman`, so an MCP call and a CLI call produce the same logical receipt.
 *
 * A trusted-context or notepad-open failure before the first claim must still answer over the wire:
 * the tool is registered regardless, and `tools/call` returns the shared controlled pre-open
 * receipt. Only a live owner writes the readiness receipt.
 */
import { realpathSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Server, type CallToolResult, type Tool } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import {
  CALLER_REASON_CODES,
  escalateToHuman,
  escalationInput,
  FACTORY_ID_ENV,
  failedEscalation,
  openFactoryNotepad,
  readFactoryRuntimeContextFromEnv,
  refusedEscalation,
  type EscalationResult,
  type FactoryNotepadOwner,
} from "@mstar-factory/node";
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.js";
import {
  FACTORY_READY_DIR_ENV,
  MCP_SERVER_NAME,
  MCP_TOOL_NAME,
  writeServerReadyReceipt,
} from "./readiness.ts";

/** The profile row's `toolCallTimeoutMs`: how long EOF waits for an in-flight call before abort. */
const MCP_TOOL_TIMEOUT_MS = 60_000;

/** Advertised only so the model knows the exact closed input; the core still refuses any other. */
const TOOL: Tool = {
  name: MCP_TOOL_NAME,
  description:
    "Escalate this factory action to a human operator. Exactly one durable alarm is recorded per requestId; redelivering the same requestId returns the original result.",
  inputSchema: {
    type: "object",
    properties: {
      requestId: { type: "string", minLength: 1, maxLength: 128 },
      reasonCode: { type: "string", enum: [...CALLER_REASON_CODES] },
    },
    required: ["requestId", "reasonCode"],
    additionalProperties: false,
  },
};

export type FactoryMcpEscalation = (
  owner: FactoryNotepadOwner,
  args: unknown,
) => EscalationResult | Promise<EscalationResult>;

export interface FactoryMcpServerOptions {
  /** Trusted environment; the production default is `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Transport streams; the production default is the process stdio. */
  readonly input?: Readable;
  readonly output?: Writable;
  /** The core call; injectable so a test can hold one call in flight across EOF. */
  readonly escalate?: FactoryMcpEscalation;
  /** EOF bounds waiting for an in-flight call before abort; `0` aborts immediately. */
  readonly toolTimeoutMs?: number;
  /** Runs after the owner is closed; the entry uses it for `process.exit`. */
  readonly onStopped?: () => void;
}

export interface FactoryMcpServerHandle {
  /** `null` when the trusted context or the notepad could not be opened. */
  readonly owner: FactoryNotepadOwner | null;
  /** Resolves after the owner is closed, whether the in-flight call settled or was aborted. */
  readonly closed: Promise<void>;
  stop(): Promise<void>;
}

type ApplyCall = (args: unknown) => EscalationResult | Promise<EscalationResult>;

/**
 * The model-safe envelope: acknowledgement proves an operator saw the alarm, and the operator's
 * identity never crosses the MCP boundary. Logical status, alarm state, ids, the acknowledged
 * timestamp, and fixed copy are unchanged; authenticated operator reads keep the full actor.
 */
function modelSafe(result: EscalationResult): EscalationResult {
  if (result.alarm === null || result.alarm.acknowledgedBy === null) return result;
  return { ...result, alarm: { ...result.alarm, acknowledgedBy: null } };
}

/**
 * Starts the server and registers the one tool. Pre-open failures do not throw: they select a
 * controlled receipt, so the client always gets an answer rather than a dead transport.
 */
export async function activateFactoryMcpServer(
  options: FactoryMcpServerOptions = {},
): Promise<FactoryMcpServerHandle> {
  const env = options.env ?? process.env;
  const readyDir = env[FACTORY_READY_DIR_ENV] ?? "";
  const escalate =
    options.escalate ?? ((opened: FactoryNotepadOwner, args: unknown) => escalateToHuman(opened, args));
  const toolTimeoutMs = options.toolTimeoutMs ?? MCP_TOOL_TIMEOUT_MS;

  let owner: FactoryNotepadOwner | null = null;
  let apply: ApplyCall;
  const resolved = readFactoryRuntimeContextFromEnv(env);
  if (!resolved.ok) {
    // Parameters are judged first, exactly as the core and CLI do: an invalid input is the same
    // parameter refusal even when the trusted context never resolved. The id is echoed only when
    // the core's own boundary considers it a path-safe segment.
    const selected = env[FACTORY_ID_ENV] ?? "";
    apply = (args) =>
      escalationInput(args) === null
        ? refusedEscalation(selected, args, null)
        : refusedEscalation(selected, args, "FACTORY_ROOT_UNSAFE");
    process.stderr.write("factory-mcp: the trusted factory context is invalid\n");
  } else {
    const context = resolved.value;
    try {
      const opened = openFactoryNotepad(context, openStore);
      owner = opened;
      apply = (args) => escalate(opened, args);
    } catch {
      apply = (args) =>
        escalationInput(args) === null
          ? refusedEscalation(context.factoryId, args, null)
          : failedEscalation(context.factoryId, args, "FACTORY_NOTEPAD_OPEN_FAILED");
      process.stderr.write("factory-mcp: the factory notepad could not be opened\n");
    }
  }

  let inFlight = 0;
  const idleWaiters: (() => void)[] = [];
  async function track<T>(work: () => Promise<T> | T): Promise<T> {
    inFlight += 1;
    try {
      return await work();
    } finally {
      inFlight -= 1;
      if (inFlight === 0) for (const wake of idleWaiters.splice(0)) wake();
    }
  }

  /** Waits for in-flight calls up to the budget; once it is spent the call is left to be aborted. */
  function whenIdle(budgetMs: number): Promise<void> {
    if (inFlight === 0 || budgetMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, budgetMs);
      idleWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  let stopping: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    if (stopping !== null) return stopping;
    stopping = (async () => {
      await whenIdle(toolTimeoutMs);
      try {
        owner?.close();
      } catch {
        // A close failure must not hold the process; the OS releases the handle on exit.
      }
      resolveClosed();
      options.onStopped?.();
    })();
    return stopping;
  };

  const server = new Server(
    { name: MCP_SERVER_NAME, version: "0.0.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler("tools/list", () => {
    // Readiness is proven only for a negotiated session with a live owner; a pre-open failure
    // never writes a receipt, so the Hub gate refuses instead of accepting a false proof.
    const protocolVersion = server.getNegotiatedProtocolVersion();
    if (owner !== null && protocolVersion !== undefined) {
      // Server-health evidence only: the client's registration acknowledgement is what admits input.
      // A staging write that throws (ENOSPC/EACCES/ENOENT) must not reject the one request that
      // proves readiness: the receipt is simply not written and the gate refuses as before.
      let written: ReturnType<typeof writeServerReadyReceipt>;
      try {
        written = writeServerReadyReceipt({
          readyDir,
          factoryId: owner.factoryId,
          protocolVersion,
          tools: [MCP_TOOL_NAME],
        });
      } catch {
        written = "refused";
      }
      if (written === "refused") {
        process.stderr.write("factory-mcp: the readiness receipt was not written\n");
      } else if (written === "unproven") {
        // The receipt is on disk and can admit the turn; only its landing time is missing.
        process.stderr.write(
          "factory-mcp: the readiness receipt was written, but its landing proof could not be\n",
        );
      }
    }
    return { tools: [TOOL] };
  });

  server.setRequestHandler("tools/call", (request): Promise<CallToolResult> => {
    if (request.params.name !== MCP_TOOL_NAME) {
      return Promise.resolve({ content: [{ type: "text", text: "Unknown tool." }], isError: true });
    }
    const args = request.params.arguments;
    return track(async () => {
      const result = await apply(args);
      return { content: [{ type: "text", text: JSON.stringify(modelSafe(result)) }] };
    });
  });

  const transport = new StdioServerTransport(options.input, options.output);
  transport.onclose = () => {
    void stop();
  };
  await server.connect(transport);
  return { owner, closed, stop };
}

async function main(): Promise<void> {
  // The owner is closed before exit; the hook runs only after that close.
  await activateFactoryMcpServer({ onStopped: () => process.exit(0) });
}

/** `node <this file>` runs the server; an import must not start one. */
function invokedDirectly(): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return realpathSync(invoked) === realpathSync(self);
  } catch {
    return invoked === self;
  }
}

if (invokedDirectly()) {
  try {
    await main();
  } catch {
    process.stderr.write("factory-mcp: the server could not start\n");
    process.exitCode = 2;
  }
}
