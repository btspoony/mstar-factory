#!/usr/bin/env node
// Minimal stdio ACP JSON-RPC 2.0 mock for the Layer 2 agents-hub integration test.
// Default mode streams thought and text chunks then ends the turn; --mode=hang
// emits one thought frame once the prompt is active, then holds until
// session/cancel and answers with a cancelled stop.
import { createInterface } from "node:readline";

const mode = process.argv.includes("--mode=hang") ? "hang" : "stream";
const sessionId = "mock-session-1";
let pendingPromptId = null;
let cancelPending = false;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function respond(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function notifyThought(session, text) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: session,
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text },
      },
    },
  });
}

function notifyText(session, text) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: session,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    },
  });
}

function handlePrompt(id, params) {
  const session = typeof params?.sessionId === "string" ? params.sessionId : sessionId;
  if (mode === "hang") {
    if (cancelPending) {
      cancelPending = false;
      respond(id, { stopReason: "cancelled" });
    } else {
      pendingPromptId = id;
      notifyThought(session, "Waiting for cancel.");
    }
    return;
  }
  notifyThought(session, "Thinking about the mock.");
  notifyText(session, "Hello ");
  notifyText(session, "from mock-acp.");
  respond(id, { stopReason: "end_turn" });
}

function handleCancel(params) {
  const session = typeof params?.sessionId === "string" ? params.sessionId : sessionId;
  if (pendingPromptId !== null) {
    const id = pendingPromptId;
    pendingPromptId = null;
    respond(id, { stopReason: "cancelled" });
    return;
  }
  cancelPending = true;
  void session;
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (!message || typeof message.method !== "string") return;
  const { id, method, params } = message;
  if (method === "initialize") {
    respond(id, {
      protocolVersion: typeof params?.protocolVersion === "number" ? params.protocolVersion : 1,
      agentCapabilities: {},
      authMethods: [],
    });
    return;
  }
  if (method === "session/new") {
    respond(id, { sessionId });
    return;
  }
  if (method === "session/prompt") {
    handlePrompt(id, params);
    return;
  }
  if (method === "session/cancel") {
    handleCancel(params);
  }
});
lines.on("close", () => {
  process.exit(0);
});
