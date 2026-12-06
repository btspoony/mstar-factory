#!/usr/bin/env node
/**
 * The one factory MCP stdio server over the accepted Plan 32 core.
 *
 * This file owns transport shape only: one tool, one schema, one readiness receipt. Every semantic
 * decision — closed input, claim/token/expiry, intent, alarm, idempotency, result copy — belongs to
 * `escalateToHuman`, so an MCP call and a CLI call produce the same logical receipt.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Server, type CallToolResult, type Tool } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import {
  CALLER_REASON_CODES,
  escalateToHuman,
  openFactoryNotepad,
  readFactoryRuntimeContextFromEnv,
  type FactoryNotepadOwner,
} from "@mstar-factory/node";
import {
  FACTORY_READY_DIR_ENV,
  MCP_SERVER_NAME,
  MCP_TOOL_NAME,
  writeReadyReceipt,
} from "./readiness.ts";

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

async function main(): Promise<void> {
  const resolved = readFactoryRuntimeContextFromEnv(process.env);
  if (!resolved.ok) {
    process.stderr.write("factory-mcp: the trusted factory context is invalid\n");
    process.exitCode = 2;
    return;
  }
  const context = resolved.value;
  const readyDir = process.env[FACTORY_READY_DIR_ENV] ?? "";

  let owner: FactoryNotepadOwner;
  try {
    owner = openFactoryNotepad(context);
  } catch {
    process.stderr.write("factory-mcp: the factory notepad could not be opened\n");
    process.exitCode = 2;
    return;
  }

  let closing = false;
  // The core is synchronous, so EOF is only ever observed between calls: nothing can still be in
  // flight, and the transport aborts whatever it cannot answer. Closing the owner precedes exit.
  const stop = (code: number): void => {
    if (closing) return;
    closing = true;
    try {
      owner.close();
    } finally {
      process.exit(code);
    }
  };

  const server = new Server(
    { name: MCP_SERVER_NAME, version: "0.0.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler("tools/list", () => {
    // Readiness is proven only for a negotiated session; an uninitialized list proves nothing.
    const protocolVersion = server.getNegotiatedProtocolVersion();
    if (protocolVersion !== undefined) {
      const written = writeReadyReceipt({
        readyDir,
        factoryId: context.factoryId,
        protocolVersion,
        tools: [MCP_TOOL_NAME],
      });
      if (written === "refused") {
        process.stderr.write("factory-mcp: the readiness receipt was not written\n");
      }
    }
    return { tools: [TOOL] };
  });

  server.setRequestHandler("tools/call", (request): CallToolResult => {
    if (request.params.name !== MCP_TOOL_NAME) {
      return { content: [{ type: "text", text: "Unknown tool." }], isError: true };
    }
    const result = escalateToHuman(owner, request.params.arguments);
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  });

  const transport = new StdioServerTransport();
  transport.onclose = () => stop(0);
  await server.connect(transport);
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

if (invokedDirectly()) await main();
