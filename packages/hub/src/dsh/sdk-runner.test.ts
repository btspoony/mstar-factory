import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guardedEnv } from "./guard.ts";
import { openManagedHome, resolveManagedHome, type ManagedHome } from "./managed-home.ts";
import { treeState } from "./process.ts";
import { openSdkSession, type SdkSession } from "./sdk-runner.ts";

let base: string;
let home: ManagedHome;
let session: SdkSession | null;

/** The fake speaks the recorded frame shapes: one JSON-RPC frame per line on stdio. */
const FAKE = (body: string): string => `
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const record = (name, value) => writeFileSync(new URL("./" + name + ".json", import.meta.url), JSON.stringify(value));
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const reply = (id, result = {}) => send({ jsonrpc: "2.0", id, result });
const event = (type, data) => send({ jsonrpc: "2.0", method: "session.event", params: { sessionId: "resident", event: { type, data } } });
const handlers = new Map();
const on = (method, handler) => handlers.set(method, handler);
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const frame = JSON.parse(line);
  const handler = handlers.get(frame.method);
  if (handler === undefined) reply(frame.id);
  else handler(frame);
});
on("initialize", (frame) => {
  record("init", frame.params);
  reply(frame.id, { serverInfo: { name: "fake", version: "0" } });
});
${body}
`;

function writeFake(name: string, body = ""): string {
  const file = join(home.identity.path, "bin", `${name}.mjs`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, FAKE(body));
  return file;
}

function readRecord(name: string): unknown {
  return JSON.parse(readFileSync(join(home.identity.path, "bin", `${name}.json`), "utf8"));
}

async function open(
  executable: string,
  options: { readonly initializeTimeoutMs?: number; readonly promptTimeoutMs?: number } = {},
) {
  return openSdkSession(
    { home, executable, patch: join(home.identity.path, "sdk.yml") },
    {
      initializeTimeoutMs: options.initializeTimeoutMs ?? 5_000,
      promptTimeoutMs: options.promptTimeoutMs ?? 5_000,
    },
  );
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "dsh-sdk-runner-"));
  const stateDir = join(base, "state");
  mkdirSync(stateDir);
  const resolved = resolveManagedHome(join(base, "home"), stateDir);
  if (!resolved.ok) throw new Error(resolved.message);
  home = openManagedHome(resolved);
  session = null;
});

afterEach(async () => {
  // A failed assertion must still release the child the test opened.
  await session?.kill();
  home.close();
  rmSync(base, { recursive: true, force: true });
});

describe("openSdkSession", () => {
  it("opens a session and resolves initialize", async () => {
    const opened = await open(writeFake("initialize"));

    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;
    expect(session.pgid).toBeGreaterThan(0);
    expect(readRecord("init")).toEqual({ cwd: process.cwd() });
    await expect(session.close()).resolves.toBe("gone");
  });

  it("sends one prompt and folds its turn end and text", async () => {
    const executable = writeFake(
      "prompt",
      `
const prompts = [];
on("session/prompt", (frame) => {
  prompts.push(frame.params);
  record("prompts", prompts);
  reply(frame.id, { messageId: "m1" });
  event("assistant/message", { message: { content: [{ type: "text", text: "pong" }], source: { replayState: { response: { stopReason: "stop" } } } } });
  event("turn/end", { reason: { kind: "completed" } });
});
`,
    );
    const opened = await open(executable);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const outcome = await session.prompt("ping");

    expect(outcome).toEqual({
      ok: true,
      result: { endKind: "completed", finalSeen: true, text: "pong", usage: [] },
    });
    expect(readRecord("prompts")).toEqual([
      { sessionId: "resident", contentBlocks: [{ type: "text", text: "ping" }] },
    ]);
    await expect(session.close()).resolves.toBe("gone");
  });

  it("carries usage reports in event order and keeps an absent count null", async () => {
    const executable = writeFake(
      "usage",
      `
on("session/prompt", (frame) => {
  reply(frame.id, { messageId: "m2" });
  event("assistant/message", { message: { content: [{ type: "text", text: "one" }], source: { replayState: { response: { stopReason: "stop" } } } }, usage: { inputTokens: 5, outputTokens: 2 } });
  event("assistant/message", { message: { content: [{ type: "text", text: "two" }], source: { replayState: { response: { stopReason: "stop" } } } }, usage: { inputTokens: 6, outputTokens: 4, cacheReadTokens: 3, cacheWriteTokens: 1 } });
  event("turn/end", { reason: { kind: "completed" } });
});
`,
    );
    const opened = await open(executable);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const outcome = await session.prompt("count");

    expect(outcome).toEqual({
      ok: true,
      result: {
        endKind: "completed",
        finalSeen: true,
        text: "onetwo",
        usage: [
          { inputTokens: 5, cacheReadTokens: null, cacheWriteTokens: null, outputTokens: 2 },
          { inputTokens: 6, cacheReadTokens: 3, cacheWriteTokens: 1, outputTokens: 4 },
        ],
      },
    });
  });

  it("ends a turn without a final signal as not completed", async () => {
    const executable = writeFake(
      "no-final",
      `
on("session/prompt", (frame) => {
  reply(frame.id, { messageId: "m3" });
  event("assistant/message", { message: { content: [{ type: "text", text: "partial" }] } });
  event("turn/end", { reason: { kind: "completed" } });
});
`,
    );
    const opened = await open(executable);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const outcome = await session.prompt("go");

    // The turn boundary arrived; the model's own final signal did not.
    expect(outcome).toEqual({
      ok: true,
      result: { endKind: "completed", finalSeen: false, text: "partial", usage: [] },
    });
  });

  it("refuses a line that is not a frame as BAD_FRAME", async () => {
    const executable = writeFake(
      "bad-frame",
      `
on("session/prompt", () => {
  process.stdout.write("not a frame\\n");
});
`,
    );
    const opened = await open(executable);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const outcome = await session.prompt("go");

    expect(outcome).toEqual({ ok: false, code: "BAD_FRAME" });
    expect(treeState(session.pgid)).toBe("gone");
  });

  it("times a prompt out, kills the tree and leaves no child", async () => {
    const executable = writeFake(
      "timeout",
      `
on("session/prompt", (frame) => {
  reply(frame.id, { messageId: "m4" });
});
`,
    );
    const opened = await open(executable, { promptTimeoutMs: 200 });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const outcome = await session.prompt("stall");

    expect(outcome).toEqual({ ok: false, code: "PROMPT_TIMEOUT" });
    expect(treeState(session.pgid)).toBe("gone");
  });

  it(
    "close sends shutdown, then EOF, SIGTERM, SIGKILL and proves the tree gone",
    async () => {
      const executable = writeFake(
        "close-ladder",
        `
const steps = [];
const step = (name) => {
  steps.push(name);
  record("steps", steps);
};
on("shutdown", () => step("shutdown"));
rl.on("close", () => step("eof"));
process.on("SIGTERM", () => step("sigterm"));
// Real OS signals need a real process; the interval keeps the fake alive so SIGTERM and SIGKILL are observable.
setInterval(() => undefined, 1_000);
`,
      );
      const opened = await open(executable);
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      session = opened.session;

      await expect(session.close()).resolves.toBe("gone");

      expect(readRecord("steps")).toEqual(["shutdown", "eof", "sigterm"]);
      expect(treeState(session.pgid)).toBe("gone");
    },
    30_000,
  );

  it("a launch failure leaves no child", async () => {
    const executable = writeFake("launch", `record("ran", true);`);

    const opened = await openSdkSession(
      { home, executable, patch: join(home.identity.path, "sdk.yml"), node: join(base, "missing-node") },
      { initializeTimeoutMs: 2_000, promptTimeoutMs: 2_000 },
    );

    expect(opened).toEqual({ ok: false, code: "LAUNCH_FAILED" });
    expect(existsSync(join(home.identity.path, "bin", "ran.json"))).toBe(false);
  });

  it("passes no environment beyond guardedEnv", async () => {
    const executable = writeFake(
      "env",
      `
on("initialize", (frame) => {
  record("init", frame.params);
  record("env", process.env);
  reply(frame.id, { serverInfo: { name: "fake", version: "0" } });
});
`,
    );
    const before = { OPENAI_API_KEY: process.env["OPENAI_API_KEY"], DSH_MODEL: process.env["DSH_MODEL"] };
    process.env["OPENAI_API_KEY"] = "sk-planted-provider-key-000000";
    process.env["DSH_MODEL"] = "leaked-model";
    try {
      const opened = await open(executable);
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      session = opened.session;

      const observed = { ...(readRecord("env") as Record<string, string>) };
      // macOS CoreFoundation adds this in the Node child itself; it is not inherited.
      delete observed["__CF_USER_TEXT_ENCODING"];
      expect(observed).toEqual(guardedEnv(home.identity.path));
    } finally {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("kills the tree when the signal aborts", async () => {
    const executable = writeFake(
      "abort",
      `
on("session/prompt", (frame) => {
  reply(frame.id, { messageId: "m5" });
});
`,
    );
    const opened = await open(executable);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const cancel = new AbortController();
    const ongoing = session.prompt("slow", cancel.signal);
    cancel.abort();

    await expect(ongoing).resolves.toEqual({ ok: false, code: "CANCELLED" });
    expect(treeState(session.pgid)).toBe("gone");
  });
});
