import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { factoryId, type FactoryRuntimeContext } from "@mstar-factory/node";
import { guardedEnv } from "./guard.ts";
import { openManagedHome, resolveManagedHome, type ManagedHome } from "./managed-home.ts";
import { treeState, type TreeState } from "./process.ts";
import {
  createAttemptReadyDir,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_TOOL_NAME,
} from "../factory-mcp/readiness.ts";
import type { CarrierLaunch } from "../factory-carrier.ts";
import {
  admissionWindow,
  readinessWait,
  openSdkSession,
  type PromptOutcome,
  type PromptResult,
  type SdkOpenOptions,
  type SdkOpenOutcome,
  type SdkSession,
} from "./sdk-runner.ts";

let base: string;
let home: ManagedHome;
let session: SdkSession | null;

/** The fold of a turn that carried no assistant event; the expectation for early failures. */
const EMPTY_FOLD: PromptResult = { endKind: null, finalSeen: false, text: "", usage: [], rpc: "unanswered" };

/** The fake speaks the recorded frame shapes: one JSON-RPC frame per line on stdio. */
const FAKE = (body: string): string => `
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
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

function recordPath(name: string): string {
  return join(home.identity.path, "bin", `${name}.json`);
}

/** Bounded poll for a killed process to leave the process table; real process death is the behavior under test. */
async function awaitDead(pid: number): Promise<boolean> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * Counts the timers this process has armed, by their requested delay, so a driver timer that is
 * cleared (`clearTimeout`) is distinguishable from one that stays armed and would fire later.
 * Delegates to the real timer functions; restore() must run in a `finally`.
 */
interface TimerTracker {
  count(ms: number): number;
  arms(): { at: number; ms: number }[];
  restore(): void;
}

function trackTimers(): TimerTracker {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const pending = new Map<NodeJS.Timeout, { at: number; ms: number }>();
  globalThis.setTimeout = ((
    handler: (...args: unknown[]) => void,
    timeout?: number,
    ...args: unknown[]
  ): NodeJS.Timeout => {
    const at = performance.now();
    let handle: NodeJS.Timeout;
    handle = realSetTimeout((...inner: unknown[]) => {
      pending.delete(handle);
      handler(...inner, ...args);
    }, timeout);
    pending.set(handle, { at, ms: timeout ?? 0 });
    return handle;
  }) as unknown as typeof globalThis.setTimeout;
  globalThis.clearTimeout = ((handle: NodeJS.Timeout | undefined) => {
    if (handle !== undefined) pending.delete(handle);
    realClearTimeout(handle);
  }) as typeof globalThis.clearTimeout;
  return {
    count: (ms) => [...pending.values()].filter((arm) => arm.ms === ms).length,
    arms: () => [...pending.values()],
    restore: () => {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    },
  };
}

/**
 * A controlled admission clock: `expire()` makes every later deadline check read past any budget,
 * so expiry is proven without sleeping across, or racing, a real-time window.
 */
function expiringClock(): { expire: () => void; restore: () => void } {
  const now = vi.spyOn(performance, "now");
  return {
    expire: () => now.mockReturnValue(Number.MAX_SAFE_INTEGER),
    restore: () => now.mockRestore(),
  };
}

/** The `open` helper's default turn bound; a leaked turn timer would stay armed at this delay. */
const TEST_PROMPT_TIMEOUT_MS = 5_000;

async function open(
  executable: string,
  options: Partial<SdkOpenOptions> = {},
  context?: FactoryRuntimeContext,
  carrier?: CarrierLaunch,
) {
  return openSdkSession(
    {
      home,
      node: process.execPath,
      executable,
      patch: join(home.identity.path, "sdk.yml"),
      ...(context === undefined ? {} : { context }),
      ...(carrier === undefined ? {} : { carrier }),
    },
    {
      initializeTimeoutMs: options.initializeTimeoutMs ?? 5_000,
      promptTimeoutMs: options.promptTimeoutMs ?? 5_000,
      processLifetimeMs: options.processLifetimeMs ?? 60_000,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.onLaunched === undefined ? {} : { onLaunched: options.onLaunched }),
      ...(options.admissionTimeoutMs === undefined ? {} : { admissionTimeoutMs: options.admissionTimeoutMs }),
      ...(options.admissionProbe === undefined ? {} : { admissionProbe: options.admissionProbe }),
      ...(options.closedReadProbe === undefined ? {} : { closedReadProbe: options.closedReadProbe }),
    },
  );
}

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "dsh-sdk-runner-"));
  const stateDir = join(base, "state");
  mkdirSync(stateDir);
  const resolved = resolveManagedHome(join(base, "home"), stateDir);
  if (!resolved.ok) throw new Error(resolved.message);
  home = await openManagedHome(resolved);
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
      result: { endKind: "completed", finalSeen: true, text: "pong", usage: [], rpc: "result" },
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
        rpc: "result",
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
      result: { endKind: "completed", finalSeen: false, text: "partial", usage: [], rpc: "result" },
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

    expect(outcome).toEqual({ ok: false, code: "BAD_FRAME", partial: EMPTY_FOLD });
    expect(treeState(session.pgid)).toBe("gone");
  });

  it("times a prompt out from the driver's timer, kills the tree and leaves no child", async () => {
    const executable = writeFake(
      "timeout",
      `
on("session/prompt", (frame) => {
  reply(frame.id, { messageId: "m4" });
});
`,
    );
    const opened = await open(executable, { promptTimeoutMs: 150 });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const outcome = await session.prompt("stall");

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("PROMPT_TIMEOUT");
    expect(outcome.partial?.text).toBe("");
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

  it("a launch that started no process returns a null reclaim proof", async () => {
    const executable = writeFake("launch", `record("ran", true);`);

    const outside = await openSdkSession(
      { home, executable: process.execPath, node: process.execPath, patch: join(home.identity.path, "sdk.yml") },
      { initializeTimeoutMs: 1_000, promptTimeoutMs: 1_000, processLifetimeMs: 60_000 },
    );
    expect(outside).toEqual({ ok: false, code: "HOME_CHANGED", reclaim: { pgid: null, treeState: null } });

    const spawned = await openSdkSession(
      { home, executable, patch: join(home.identity.path, "sdk.yml"), node: join(base, "missing-node") },
      { initializeTimeoutMs: 1_000, promptTimeoutMs: 1_000, processLifetimeMs: 60_000 },
    );
    expect(spawned).toEqual({ ok: false, code: "LAUNCH_FAILED", reclaim: { pgid: null, treeState: null } });
    expect(existsSync(recordPath("ran"))).toBe(false);
  });

  it("an initialize that times out returns INIT_TIMEOUT with the reclaim proof", async () => {
    const executable = writeFake("init-timeout", `on("initialize", () => {});`);

    const opened = await open(executable, { initializeTimeoutMs: 150 });

    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    expect(opened.code).toBe("INIT_TIMEOUT");
    expect(opened.reclaim.pgid).toBeGreaterThan(0);
    expect(opened.reclaim.treeState).toBe("gone");
    expect(await awaitDead(opened.reclaim.pgid as number)).toBe(true);
  });

  it(
    "an open whose tree survives the reclaim returns alive and the proof is not dropped",
    async () => {
      const executable = writeFake("survivor", `on("initialize", () => {});`);
      const realKill = process.kill;
      // An unprovable group: every `kill(-pgid, 0)` probe reports a survivor while real signals still land.
      process.kill = ((pid: number, signal?: string | number) => {
        if (pid < 0 && signal === 0) return true;
        return realKill.call(process, pid, signal);
      }) as typeof process.kill;
      let opened: SdkOpenOutcome;
      try {
        opened = await open(executable, { initializeTimeoutMs: 150 });
      } finally {
        process.kill = realKill;
      }

      expect(opened.ok).toBe(false);
      if (opened.ok) return;
      expect(opened.code).toBe("INIT_TIMEOUT");
      expect(opened.reclaim.pgid).toBeGreaterThan(0);
      expect(opened.reclaim.treeState).toBe("alive");
      expect(await awaitDead(opened.reclaim.pgid as number)).toBe(true);
    },
    30_000,
  );

  it(
    "an open whose group stays unverified keeps the proof",
    async () => {
      const executable = writeFake("unverified", `on("initialize", () => {});`);
      const realKill = process.kill;
      // A probe the OS refuses: the group state stays unproven while the real leader kill still lands.
      process.kill = ((pid: number, signal?: string | number) => {
        if (pid < 0) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        return realKill.call(process, pid, signal);
      }) as typeof process.kill;
      let opened: SdkOpenOutcome;
      try {
        opened = await open(executable, { initializeTimeoutMs: 150 });
      } finally {
        process.kill = realKill;
      }

      expect(opened.ok).toBe(false);
      if (opened.ok) return;
      expect(opened.code).toBe("INIT_TIMEOUT");
      expect(opened.reclaim.pgid).toBeGreaterThan(0);
      expect(opened.reclaim.treeState).toBe("unverified");
      expect(await awaitDead(opened.reclaim.pgid as number)).toBe(true);
    },
    30_000,
  );

  it("calls onLaunched with the pgid before initialize is written", async () => {
    const executable = writeFake("on-launched");
    const launched: number[] = [];
    let initWritten = false;

    const opened = await open(executable, {
      onLaunched: (pgid) => {
        launched.push(pgid);
        initWritten = existsSync(recordPath("init"));
      },
    });

    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;
    expect(launched).toEqual([session.pgid]);
    expect(initWritten).toBe(false);
  });

  it("a throwing onLaunched after spawn returns the reclaim proof and writes no initialize", async () => {
    const executable = writeFake("throw-on-launched");

    const opened = await open(executable, {
      onLaunched: () => {
        throw new Error("process record failed");
      },
    });

    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    expect(opened.code).toBe("LAUNCH_FAILED");
    // The launched tree is reclaimed, not stranded, and its proof reaches the holder.
    expect(opened.reclaim.pgid).toBeGreaterThan(0);
    expect(opened.reclaim.treeState).toBe("gone");
    expect(existsSync(recordPath("init"))).toBe(false);
    expect(await awaitDead(opened.reclaim.pgid as number)).toBe(true);
  });

  it("fails a prompt promptly on an RPC error response and keeps the events folded so far", async () => {
    const executable = writeFake(
      "refused",
      `
on("session/prompt", (frame) => {
  event("assistant/message", { message: { content: [{ type: "text", text: "half" }] } });
  send({ jsonrpc: "2.0", id: frame.id, error: { code: 400, message: "refused" } });
});
`,
    );
    const opened = await open(executable, { promptTimeoutMs: 5_000 });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const outcome = await session.prompt("go");

    expect(outcome).toEqual({
      ok: false,
      code: "PROMPT_REFUSED",
      partial: { endKind: null, finalSeen: false, text: "half", usage: [], rpc: { refused: 400 } },
    });
  });

  it("keeps a turn that already ended when its RPC error arrives late", async () => {
    const executable = writeFake(
      "late-error",
      `
on("session/prompt", (frame) => {
  reply(frame.id, { messageId: "m" });
  event("assistant/message", { message: { content: [{ type: "text", text: "done" }], source: { replayState: { response: { stopReason: "stop" } } } } });
  event("turn/end", { reason: { kind: "completed" } });
  send({ jsonrpc: "2.0", id: frame.id, error: { code: 500, message: "late" } });
});
`,
    );
    const opened = await open(executable);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const first = await session.prompt("first");
    const second = await session.prompt("second");

    expect(first).toMatchObject({ ok: true, result: { endKind: "completed", finalSeen: true, text: "done" } });
    // The late error for the first turn must not refuse or latch the session.
    expect(second).toMatchObject({ ok: true, result: { endKind: "completed", text: "done" } });
  });

  it("drops an error message and keeps only a numeric code", async () => {
    const coded = writeFake(
      "refused-coded",
      `
on("session/prompt", (frame) => {
  send({ jsonrpc: "2.0", id: frame.id, error: { code: 427, message: "provider secret text", data: { detail: "hidden payload" } } });
});
`,
    );
    const uncoded = writeFake(
      "refused-uncoded",
      `
on("session/prompt", (frame) => {
  send({ jsonrpc: "2.0", id: frame.id, error: { message: "no code here" } });
});
`,
    );

    const first = await open(coded);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    session = first.session;
    const withCode = await first.session.prompt("go");

    expect(withCode).toMatchObject({ ok: false, code: "PROMPT_REFUSED", partial: { rpc: { refused: 427 } } });
    expect(JSON.stringify(withCode)).not.toContain("provider secret text");
    expect(JSON.stringify(withCode)).not.toContain("hidden payload");
    await first.session.kill();

    const second = await open(uncoded);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    session = second.session;
    const withoutCode = await second.session.prompt("go");

    expect(withoutCode).toMatchObject({ ok: false, code: "PROMPT_REFUSED", partial: { rpc: { refused: null } } });
  });

  it(
    "clears every timer when its request settles, its turn ends or the session closes",
    async () => {
      const executable = writeFake(
        "timers",
        `
on("session/prompt", (frame) => {
  reply(frame.id, { messageId: "m" });
  // "in-flight" is accepted but never ends its turn: only a close can settle it.
  if (frame.params.contentBlocks[0].text === "in-flight") return;
  event("assistant/message", { message: { content: [{ type: "text", text: "ok" }], source: { replayState: { response: { stopReason: "stop" } } } } });
  event("turn/end", { reason: { kind: "completed" } });
});
`,
      );

      // The bound is generous because this test watches the timer registry, not a wall-clock race
      // against child spawn: a tight bound makes spawn contention look like a product timer leak.
      const probe = trackTimers();
      try {
        const opened = await open(executable, { initializeTimeoutMs: 2_000 });
        expect(opened.ok).toBe(true);
        if (!opened.ok) return;
        session = opened.session;
        // The answered initialize disarmed its own timer instead of leaving it to fire later.
        expect(probe.count(2_000)).toBe(0);

        // The baseline is taken before any turn: a leak on the first turn must not become it.
        const beforeAnyTurn = probe.count(TEST_PROMPT_TIMEOUT_MS);
        await expect(session.prompt("after-init")).resolves.toMatchObject({ ok: true, result: { text: "ok" } });
        // The finished turn disarmed its own prompt timer rather than leaving one armed.
        expect(probe.count(TEST_PROMPT_TIMEOUT_MS)).toBe(beforeAnyTurn);

        await expect(session.prompt("after-turn")).resolves.toMatchObject({ ok: true, result: { text: "ok" } });
        expect(probe.count(TEST_PROMPT_TIMEOUT_MS)).toBe(beforeAnyTurn);

        // A prompt still in flight when the session closes: the driver writes the frame, its timer is
        // armed, and nothing settles it until the close ladder latches the tree. This child accepts
        // the prompt but never writes `turn/end`, so only close can own the outcome.
        const pending = session.prompt("in-flight");
        await vi.waitFor(() => expect(probe.count(TEST_PROMPT_TIMEOUT_MS)).toBe(beforeAnyTurn + 1));
        // Close is the only thing that can settle it, and the latched tree clears its timer with it.
        await expect(session.close()).resolves.toBe("gone");
        await expect(pending).resolves.toMatchObject({ ok: false, code: "CHILD_EXITED" });
        expect(probe.count(TEST_PROMPT_TIMEOUT_MS)).toBe(beforeAnyTurn);

        // A closed session refuses the next prompt before any frame or timer.
        await expect(session.prompt("after-close")).resolves.toEqual({ ok: false, code: "CHILD_EXITED", partial: null });
        expect(probe.count(TEST_PROMPT_TIMEOUT_MS)).toBe(beforeAnyTurn);
      } finally {
        probe.restore();
      }
    },
    30_000,
  );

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

  it("passes the trusted factory context to the spawned sdk child", async () => {
    const executable = writeFake(
      "factory-env",
      `
on("initialize", (frame) => {
  record("env", process.env);
  reply(frame.id, { serverInfo: { name: "fake", version: "0" } });
});
`,
    );
    const context: FactoryRuntimeContext = {
      factoryId: factoryId("factory-1"),
      factoryDir: "/state/factories/factory-1",
    };

    const opened = await open(executable, {}, context);

    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;
    const observed = { ...(readRecord("env") as Record<string, string>) };
    delete observed["__CF_USER_TEXT_ENCODING"];
    expect(observed).toEqual(guardedEnv(home.identity.path, context));
    expect(observed["MSTAR_FACTORY_ID"]).toBe("factory-1");
    expect(observed["MSTAR_FACTORY_DIR"]).toBe("/state/factories/factory-1");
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

    const outcome = await ongoing;
    expect(outcome).toMatchObject({ ok: false, code: "CANCELLED" });
    if (!outcome.ok) expect(outcome.partial).not.toBeNull();
    expect(treeState(session.pgid)).toBe("gone");
  });

  it("a prompt on a failed session answers the same code without writing to stdin", async () => {
    const executable = writeFake(
      "failed-session",
      `
const prompts = [];
on("session/prompt", (frame) => {
  prompts.push(frame.params);
  record("prompts", prompts);
  send({ jsonrpc: "2.0", id: frame.id, error: { code: 400, message: "refused" } });
});
`,
    );
    const opened = await open(executable);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const first = await session.prompt("first");
    const second = await session.prompt("second");

    expect(first).toMatchObject({ ok: false, code: "PROMPT_REFUSED" });
    expect(second).toEqual({ ok: false, code: "PROMPT_REFUSED", partial: null });
    expect(readRecord("prompts")).toHaveLength(1);
  });

  it("sends two sequential prompts on one session", async () => {
    const executable = writeFake(
      "sequential",
      `
const prompts = [];
on("session/prompt", (frame) => {
  prompts.push(frame.params.contentBlocks[0].text);
  record("prompts", prompts);
  reply(frame.id, { messageId: "m" });
  event("assistant/message", { message: { content: [{ type: "text", text: "ack:" + frame.params.contentBlocks[0].text }], source: { replayState: { response: { stopReason: "stop" } } } } });
  event("turn/end", { reason: { kind: "completed" } });
});
`,
    );
    const opened = await open(executable);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const first = await session.prompt("one");
    const second = await session.prompt("two");

    expect(first).toMatchObject({ ok: true, result: { text: "ack:one", endKind: "completed" } });
    expect(second).toMatchObject({ ok: true, result: { text: "ack:two", endKind: "completed" } });
    expect(readRecord("prompts")).toEqual(["one", "two"]);
  });

  it("bounds the combined raw output as OUTPUT_BOUND", async () => {
    const executable = writeFake(
      "output-bound",
      `
on("session/prompt", (frame) => {
  reply(frame.id, { messageId: "m" });
  process.stdout.write(Buffer.alloc(64 * 1024 * 1024 + 1, 120));
});
`,
    );
    const opened = await open(executable);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const outcome = await session.prompt("flood");

    expect(outcome).toMatchObject({ ok: false, code: "OUTPUT_BOUND" });
    if (!outcome.ok) expect(outcome.partial).not.toBeNull();
    expect(treeState(session.pgid)).toBe("gone");
  });

  it("writes no frame for an already-aborted signal and reclaims the tree", async () => {
    const executable = writeFake(
      "pre-abort",
      `
const prompts = [];
on("session/prompt", (frame) => {
  prompts.push(frame.params);
  record("prompts", prompts);
});
`,
    );
    const opened = await open(executable);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const cancel = new AbortController();
    cancel.abort();
    const outcome = await session.prompt("never sent", cancel.signal);

    expect(outcome).toEqual({ ok: false, code: "CANCELLED", partial: null });
    expect(existsSync(recordPath("prompts"))).toBe(false);
    expect(treeState(session.pgid)).toBe("gone");
  });

  it("an initialize error response fails promptly with BAD_FRAME and the reclaim proof", async () => {
    const executable = writeFake(
      "init-error",
      `
on("initialize", (frame) => {
  send({ jsonrpc: "2.0", id: frame.id, error: { code: -1, message: "no session" } });
});
`,
    );

    const opened = await open(executable, { initializeTimeoutMs: 5_000 });

    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    expect(opened.code).toBe("BAD_FRAME");
    expect(opened.reclaim.treeState).toBe("gone");
    expect(await awaitDead(opened.reclaim.pgid as number)).toBe(true);
  });

  it("refuses a response that carries neither result nor error", async () => {
    const executable = writeFake(
      "empty-response",
      `
on("initialize", (frame) => {
  send({ jsonrpc: "2.0", id: frame.id });
});
`,
    );

    const opened = await open(executable, { initializeTimeoutMs: 5_000 });

    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    expect(opened.code).toBe("BAD_FRAME");
    expect(opened.reclaim.treeState).toBe("gone");
  });

  it("refuses a client-bound request frame", async () => {
    const executable = writeFake(
      "request-frame",
      `
on("initialize", (frame) => {
  send({ jsonrpc: "2.0", id: frame.id, method: "ping" });
});
`,
    );

    const opened = await open(executable, { initializeTimeoutMs: 5_000 });

    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    expect(opened.code).toBe("BAD_FRAME");
    expect(opened.reclaim.treeState).toBe("gone");
  });

  it("refuses a response that carries both result and error", async () => {
    const executable = writeFake(
      "both-result-error",
      `
on("initialize", (frame) => {
  send({ jsonrpc: "2.0", id: frame.id, result: { serverInfo: {} }, error: { code: 1, message: "both" } });
});
`,
    );

    const opened = await open(executable, { initializeTimeoutMs: 5_000 });

    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    expect(opened.code).toBe("BAD_FRAME");
    expect(opened.reclaim.treeState).toBe("gone");
  });

  it("refuses a response whose error is not an object", async () => {
    const executable = writeFake(
      "error-not-object",
      `
on("session/prompt", (frame) => {
  send({ jsonrpc: "2.0", id: frame.id, error: "refused" });
});
`,
    );

    const opened = await open(executable);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const outcome = await session.prompt("go");

    expect(outcome).toEqual({ ok: false, code: "BAD_FRAME", partial: EMPTY_FOLD });
    expect(treeState(session.pgid)).toBe("gone");
  });

  it("reclaims the tree when a prompt is refused and keeps the proof for close and an abort", async () => {
    const executable = writeFake(
      "refused-reclaim",
      `
on("session/prompt", (frame) => {
  send({ jsonrpc: "2.0", id: frame.id, error: { code: 400, message: "refused" } });
});
`,
    );
    const controller = new AbortController();
    const opened = await open(executable, { signal: controller.signal });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const outcome = await session.prompt("go");

    expect(outcome).toMatchObject({ ok: false, code: "PROMPT_REFUSED" });
    // A refused session is unusable, so the refusal reclaimed the child before the prompt resolved.
    expect(treeState(session.pgid)).toBe("gone");
    controller.abort();
    const [closed, killed] = await Promise.all([session.close(), session.kill()]);
    expect(closed).toBe("gone");
    expect(killed).toBe("gone");
    expect(await awaitDead(session.pgid)).toBe(true);
  });

  it("refuses a prompt when the error response and turn/end share one chunk", async () => {
    const executable = writeFake(
      "chunk-error",
      `
on("session/prompt", (frame) => {
  const notify = (type, data) => ({ jsonrpc: "2.0", method: "session.event", params: { sessionId: "resident", event: { type, data } } });
  const lines = [
    { jsonrpc: "2.0", id: frame.id, error: { code: 400, message: "refused" } },
    notify("turn/end", { reason: { kind: "completed" } }),
  ];
  process.stdout.write(lines.map((line) => JSON.stringify(line)).join("\\n") + "\\n");
});
`,
    );
    const opened = await open(executable);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const outcome = await session.prompt("go");

    expect(outcome).toMatchObject({ ok: false, code: "PROMPT_REFUSED", partial: { rpc: { refused: 400 }, endKind: null } });
  });

  it("keeps the result when the result and turn/end share one chunk", async () => {
    const executable = writeFake(
      "chunk-result",
      `
on("session/prompt", (frame) => {
  const notify = (type, data) => ({ jsonrpc: "2.0", method: "session.event", params: { sessionId: "resident", event: { type, data } } });
  const lines = [
    { jsonrpc: "2.0", id: frame.id, result: { messageId: "m" } },
    notify("assistant/message", { message: { content: [{ type: "text", text: "done" }], source: { replayState: { response: { stopReason: "stop" } } } } }),
    notify("turn/end", { reason: { kind: "completed" } }),
  ];
  process.stdout.write(lines.map((line) => JSON.stringify(line)).join("\\n") + "\\n");
});
`,
    );
    const opened = await open(executable);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const outcome = await session.prompt("go");

    expect(outcome).toEqual({
      ok: true,
      result: { endKind: "completed", finalSeen: true, text: "done", usage: [], rpc: "result" },
    });
  });

  it("refuses a client-bound frame whose method is not a string", async () => {
    const executable = writeFake(
      "method-null",
      `
on("initialize", (frame) => {
  send({ jsonrpc: "2.0", id: frame.id, method: null, result: { serverInfo: {} } });
});
`,
    );

    const opened = await open(executable, { initializeTimeoutMs: 5_000 });

    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    expect(opened.code).toBe("BAD_FRAME");
    expect(opened.reclaim.treeState).toBe("gone");
  });

  it(
    "keeps the refusal reclaim's proof when the session aborts mid-reclaim",
    async () => {
      const executable = writeFake(
        "refused-abort",
        `
on("session/prompt", (frame) => {
  send({ jsonrpc: "2.0", id: frame.id, error: { code: 400, message: "refused" } });
});
`,
      );
      const controller = new AbortController();
      const opened = await open(executable, { signal: controller.signal });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      session = opened.session;

      // A delayed proof: the group probe keeps the reclaim in flight after its kill, and the first
      // probe after that kill aborts the session while the refusal's reclaim is still running.
      const realKill = process.kill;
      let killed = false;
      let aborted = false;
      process.kill = ((pid: number, signal?: string | number) => {
        if (pid < 0 && signal === 0) {
          if (killed && !aborted) {
            aborted = true;
            controller.abort();
          }
          return true;
        }
        if (pid < 0 && signal === "SIGKILL") killed = true;
        return realKill.call(process, pid, signal);
      }) as typeof process.kill;
      let outcome: PromptOutcome;
      let closed: TreeState;
      try {
        outcome = await opened.session.prompt("go");
        closed = await opened.session.close();
      } finally {
        process.kill = realKill;
      }

      expect(aborted).toBe(true);
      expect(outcome).toMatchObject({ ok: false, code: "PROMPT_REFUSED" });
      // The abort reused the in-flight reclaim: the proof is the same, not a shortened `gone`.
      expect(closed).toBe("alive");
      expect(await opened.session.kill()).toBe("alive");
      expect(await awaitDead(opened.session.pgid)).toBe(true);
    },
    30_000,
  );

  it("settles an in-flight prompt when the session closes and proves the tree gone", async () => {
    const executable = writeFake(
      "close-in-flight",
      `
on("session/prompt", (frame) => {
  reply(frame.id, { messageId: "m" });
});
`,
    );
    const opened = await open(executable, { promptTimeoutMs: 300 });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const ongoing = session.prompt("slow");
    const closing = session.close();
    const [outcome, state] = await Promise.all([ongoing, closing]);

    expect(outcome).toMatchObject({ ok: false, code: "CHILD_EXITED" });
    if (!outcome.ok) expect(outcome.partial).not.toBeNull();
    expect(state).toBe("gone");
    expect(treeState(session.pgid)).toBe("gone");
    // Past the prompt bound the cleared timer cannot rewrite the settled session.
    await new Promise((resolve) => setTimeout(resolve, 400));
    await expect(session.prompt("after")).resolves.toEqual({ ok: false, code: "CHILD_EXITED", partial: null });
  });

  it("settles an in-flight prompt when the session is killed and proves the tree gone", async () => {
    const executable = writeFake(
      "kill-in-flight",
      `
on("session/prompt", (frame) => {
  reply(frame.id, { messageId: "m" });
});
setInterval(() => undefined, 1_000);
`,
    );
    const opened = await open(executable, { promptTimeoutMs: 300 });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const ongoing = session.prompt("slow");
    const killed = session.kill();
    const [outcome, state] = await Promise.all([ongoing, killed]);

    expect(outcome).toMatchObject({ ok: false, code: "CHILD_EXITED" });
    if (!outcome.ok) expect(outcome.partial).not.toBeNull();
    expect(state).toBe("gone");
    expect(treeState(session.pgid)).toBe("gone");
    await new Promise((resolve) => setTimeout(resolve, 400));
    await expect(session.prompt("after")).resolves.toEqual({ ok: false, code: "CHILD_EXITED", partial: null });
  });

  it("clears the in-flight prompt timer synchronously when the session closes", async () => {
    const executable = writeFake(
      "timer-close",
      `
on("session/prompt", (frame) => {
  reply(frame.id, { messageId: "m" });
});
`,
    );
    const opened = await open(executable, { promptTimeoutMs: 400 });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const probe = trackTimers();
    try {
      const ongoing = session.prompt("slow");
      expect(probe.count(400)).toBe(1);
      const closing = session.close();
      // The close path clears the armed turn timer before the turn's own continuation can run.
      expect(probe.count(400)).toBe(0);
      const [outcome, state] = await Promise.all([ongoing, closing]);
      expect(outcome).toMatchObject({ ok: false, code: "CHILD_EXITED" });
      expect(state).toBe("gone");
      expect(probe.count(400)).toBe(0);
    } finally {
      probe.restore();
    }
    expect(treeState(session.pgid)).toBe("gone");
  });

  it("clears the in-flight prompt timer synchronously when the session is killed", async () => {
    const executable = writeFake(
      "timer-kill",
      `
on("session/prompt", (frame) => {
  reply(frame.id, { messageId: "m" });
});
setInterval(() => undefined, 1_000);
`,
    );
    const opened = await open(executable, { promptTimeoutMs: 400 });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    const probe = trackTimers();
    try {
      const ongoing = session.prompt("slow");
      expect(probe.count(400)).toBe(1);
      const killed = session.kill();
      // The kill path clears the armed turn timer before the turn's own continuation can run.
      expect(probe.count(400)).toBe(0);
      const [outcome, state] = await Promise.all([ongoing, killed]);
      expect(outcome).toMatchObject({ ok: false, code: "CHILD_EXITED" });
      expect(state).toBe("gone");
      expect(probe.count(400)).toBe(0);
    } finally {
      probe.restore();
    }
    expect(treeState(session.pgid)).toBe("gone");
  });

  it("refuses a home that changed since it opened with a null reclaim proof", async () => {
    renameSync(home.identity.path, `${home.identity.path}-moved`);
    mkdirSync(home.identity.path);

    const opened = await open(join(home.identity.path, "bin", "gone.mjs"));

    expect(opened).toEqual({ ok: false, code: "HOME_CHANGED", reclaim: { pgid: null, treeState: null } });

    const cancelled = await open(join(home.identity.path, "bin", "gone.mjs"), { signal: AbortSignal.abort() });

    expect(cancelled).toEqual({ ok: false, code: "CANCELLED", reclaim: { pgid: null, treeState: null } });
  });
});

describe("carrier readiness gate", () => {
  const ATTEMPT = "resident:episode:1";
  const factoryContext = () => ({ factoryId: factoryId("factory-1"), factoryDir: join(base, "factory") });

  function launch(tools: readonly string[] = [MCP_TOOL_NAME]): CarrierLaunch {
    const context = factoryContext();
    const readyDir = createAttemptReadyDir(context.factoryDir, ATTEMPT);
    return {
      attemptId: ATTEMPT,
      mcpEntry: "/hub/factory-mcp/server.ts",
      pluginEntry: "/hub/dsh/profiles/factory-carrier-plugin.ts",
      mcpClientEntry: "/managed/runtime/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js",
      readyDir,
      expected: {
        factoryId: context.factoryId,
        attemptId: ATTEMPT,
        serverName: MCP_SERVER_NAME,
        protocolVersion: MCP_PROTOCOL_VERSION,
        tools,
      },
    };
  }

  /**
   * The fake writes both proofs from the trusted environment: the server's health receipt and the
   * client's registration acknowledgement, exactly as the real server and plugin would.
   */
  function writeReceiptBody(tools: readonly string[]): string {
    return `
import { readFileSync } from "node:fs";
on("initialize", (frame) => {
  const dir = process.env.MSTAR_FACTORY_READY_DIR;
  const attemptId = JSON.parse(readFileSync(dir + "/attempt.json", "utf8")).attemptId;
  const receipt = JSON.stringify({
    factoryId: process.env.MSTAR_FACTORY_ID,
    attemptId,
    serverName: "factory",
    protocolVersion: "2025-11-25",
    tools: ${JSON.stringify(tools)},
    readyAt: new Date().toISOString(),
  });
  writeFileSync(dir + "/mcp-ready.json", receipt);
  writeFileSync(dir + "/mcp-landed.json", JSON.stringify({
    factoryId: process.env.MSTAR_FACTORY_ID,
    attemptId,
    serverName: "factory",
    protocolVersion: "2025-11-25",
    landedNs: process.hrtime.bigint().toString(),
  }));
  writeFileSync(dir + "/dsh-ready.json", receipt);
  writeFileSync(dir + "/dsh-landed.json", JSON.stringify({
    factoryId: process.env.MSTAR_FACTORY_ID,
    attemptId,
    serverName: "factory",
    protocolVersion: "2025-11-25",
    landedNs: process.hrtime.bigint().toString(),
  }));
  reply(frame.id, { serverInfo: { name: "fake", version: "0" } });
});
const prompts = [];
on("session/prompt", (frame) => {
  prompts.push(frame.params);
  record("prompts", prompts);
  reply(frame.id, { messageId: "m1" });
  event("turn/end", { reason: { kind: "completed" } });
});
`;
  }

  it("gives the carrier path one 15 s budget from the attempt's launch anchor", () => {
    vi.useFakeTimers({ toFake: ["performance", "hrtime"] });
    try {
      // Both readings start at 0, so a launch anchor of `a` ns is `a / 1e6` ms behind `now`.
      expect(admissionWindow(0, null, true, {})).toEqual({ deadline: 15_000 });
      expect(admissionWindow(1_000, null, true, { admissionTimeoutMs: 2_000 })).toEqual({ deadline: 3_000 });
      expect(admissionWindow(1_000, 0n, true, { admissionTimeoutMs: 2_000 })).toEqual({ deadline: 3_000 });
      // 400 ms of setup before this call is spent from the budget, not added to it.
      expect(admissionWindow(1_000, -400_000_000n, true, { admissionTimeoutMs: 2_000 })).toEqual({
        deadline: 2_600,
      });
      expect(admissionWindow(0, null, false, {})).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops the receipt wait at the shared deadline but proves against the full budget", () => {
    expect(readinessWait({ deadline: 15_000 }, {})).toEqual({ deadline: 15_000, budgetMs: 15_000 });
    expect(readinessWait({ deadline: 9_000 }, { admissionTimeoutMs: 30_000 })).toEqual({
      deadline: 9_000,
      budgetMs: 30_000,
    });
  });

  it("caps the carrier initialize by the admission budget", async () => {
    const executable = writeFake("carrier-init-hang", `on("initialize", () => {});`);
    const started = performance.now();

    const opened = await open(
      executable,
      { initializeTimeoutMs: 60_000, admissionTimeoutMs: 2_000 },
      factoryContext(),
      launch(),
    );

    expect(performance.now() - started).toBeLessThan(5_000);
    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    // The admission budget caps the initialize bound; the session reports that bound's timeout.
    expect(opened.code).toBe("INIT_TIMEOUT");
    expect(opened.reclaim.treeState).toBe("gone");
  });

  /**
   * The one timer whose delay was chosen by the admission arithmetic: the receipt poll also arms a
   * bounded timer, so arms are matched by their requested delay, not merely by being short.
   */
  function admissionArm(probe: TimerTracker, expectedMs: number): { at: number; ms: number } {
    const arms = probe.arms().filter((arm) => arm.ms === expectedMs);
    expect(arms).toHaveLength(1);
    const [arm] = arms;
    if (arm === undefined) throw new Error("the admission timer was never armed");
    return arm;
  }

  it("spends launch/setup before the driver starts out of the carrier admission budget", async () => {
    const executable = writeFake("carrier-slow-setup", `on("initialize", () => {});`);
    // A fully controlled clock: every reading the admission arithmetic takes moves only when this
    // test advances it, so the assertion is an exact relationship, not a band.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "hrtime"] });
    const probe = trackTimers();
    try {
      // 400 ms of setup between the attempt's launch anchor and this call are already spent from
      // the budget, which is what makes the stop and the landing proof share one instant.
      vi.advanceTimersByTime(400);
      const carrier = launch();
      writeFileSync(
        join(carrier.readyDir, "attempt.json"),
        JSON.stringify({ attemptId: ATTEMPT, anchorNs: "0" }),
      );
      const started = performance.now();
      const pending = openSdkSession(
        {
          home,
          node: process.execPath,
          executable,
          patch: join(home.identity.path, "sdk.yml"),
          context: factoryContext(),
          carrier,
        },
        {
          initializeTimeoutMs: 60_000,
          admissionTimeoutMs: 1_000,
          promptTimeoutMs: 2_000,
          processLifetimeMs: 10_000,
        },
      );
      // `initialize` is capped by what the launch left of the 1 s budget: 600 ms, never a fresh 1 s.
      const initArm = admissionArm(probe, 600);
      expect(initArm.at - started).toBe(0);
      expect(initArm.at + initArm.ms - started).toBe(600);
      await vi.advanceTimersByTimeAsync(600);
      const opened = await pending;
      expect(opened.ok).toBe(false);
      if (opened.ok) return;
      // The admission timer fired before any answer: the session never started.
      expect(opened.code).toBe("INIT_TIMEOUT");
    } finally {
      probe.restore();
      vi.useRealTimers();
    }
  });

  it("arms an exhausted admission budget as the product's zero-delay timeout", async () => {
    const executable = writeFake("carrier-exhausted", `on("initialize", () => {});`);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "hrtime"] });
    const probe = trackTimers();
    try {
      const started = performance.now();
      const pending = openSdkSession(
        {
          home,
          node: process.execPath,
          executable,
          patch: join(home.identity.path, "sdk.yml"),
          context: factoryContext(),
          carrier: launch(),
        },
        {
          initializeTimeoutMs: 60_000,
          admissionTimeoutMs: 1_000,
          promptTimeoutMs: 2_000,
          processLifetimeMs: 10_000,
          onLaunched: () => {
            // Setup outruns the whole budget: the arm must clamp to the product's zero-delay
            // timeout, and the clock itself must never be the thing that fails the test.
            vi.advanceTimersByTime(1_200);
          },
        },
      );
      const initArm = admissionArm(probe, 0);
      expect(initArm.at - started).toBe(1_200);
      expect(initArm.ms).toBe(0);
      await vi.advanceTimersByTimeAsync(0);
      const opened = await pending;
      expect(opened.ok).toBe(false);
      if (opened.ok) return;
      // The budget was spent before any answer arrived, so the failure is the initialize timeout.
      expect(opened.code).toBe("INIT_TIMEOUT");
      expect(opened.reclaim.treeState).toBe("gone");
    } finally {
      probe.restore();
      vi.useRealTimers();
    }
  });

  it("opens only after the exact receipt and then prompts", async () => {
    const carrier = launch();
    const opened = await open(writeFake("carrier-ready", writeReceiptBody([MCP_TOOL_NAME])), {}, factoryContext(), carrier);

    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;
    await expect(session.prompt("ping")).resolves.toMatchObject({ ok: true, result: { endKind: "completed" } });
    expect(readRecord("prompts")).toEqual([
      { sessionId: "resident", contentBlocks: [{ type: "text", text: "ping" }] },
    ]);
    await expect(session.close()).resolves.toBe("gone");
  });

  it("maps the shared deadline and the whole budget onto the receipt wait", () => {
    // No child, no timers: the mapping itself is the contract. The wait stops at the shared deadline
    // and proves against the whole budget; a remainder passed as the budget differs by 1200 ms.
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const startedAt = performance.now();
      const admission = { deadline: startedAt + 2_000 };
      vi.advanceTimersByTime(1_200);
      const wait = readinessWait(admission, { admissionTimeoutMs: 2_000 });

      expect(wait).toEqual({ deadline: startedAt + 2_000, budgetMs: 2_000 });
      expect(wait.deadline - performance.now()).toBe(800);
    } finally {
      vi.useRealTimers();
    }
  });

  /** A fake whose `initialize` is slow: it spends part of the shared budget before the receipt. */
  function writeSlowInitializeBody(delayMs: number, tools: readonly string[]): string {
    return `
import { readFileSync } from "node:fs";
on("initialize", (frame) => {
  const dir = process.env.MSTAR_FACTORY_READY_DIR;
  const attemptId = JSON.parse(readFileSync(dir + "/attempt.json", "utf8")).attemptId;
  setTimeout(() => {
    writeFileSync(dir + "/mcp-ready.json", JSON.stringify({
      factoryId: process.env.MSTAR_FACTORY_ID,
      attemptId,
      serverName: "factory",
      protocolVersion: "2025-11-25",
      tools: ${JSON.stringify(tools)},
      readyAt: new Date().toISOString(),
    }));
    writeFileSync(dir + "/mcp-landed.json", JSON.stringify({
      factoryId: process.env.MSTAR_FACTORY_ID,
      attemptId,
      serverName: "factory",
      protocolVersion: "2025-11-25",
      landedNs: process.hrtime.bigint().toString(),
    }));
    writeFileSync(dir + "/dsh-ready.json", JSON.stringify({
      factoryId: process.env.MSTAR_FACTORY_ID,
      attemptId,
      serverName: "factory",
      protocolVersion: "2025-11-25",
      tools: ${JSON.stringify(tools)},
      readyAt: new Date().toISOString(),
    }));
    writeFileSync(dir + "/dsh-landed.json", JSON.stringify({
      factoryId: process.env.MSTAR_FACTORY_ID,
      attemptId,
      serverName: "factory",
      protocolVersion: "2025-11-25",
      landedNs: process.hrtime.bigint().toString(),
    }));
    reply(frame.id, { serverInfo: { name: "fake", version: "0" } });
  }, ${delayMs});
});
`;
  }

  it("keeps a receipt that lands inside the budget after initialize spent part of it", async () => {
    // The receipt lands ~520 ms after the launch anchor of a 2 s budget, so `initialize` spent part
    // of that budget before the wait began and the landing is still accepted end to end.
    const opened = await open(
      writeFake("carrier-slow-init", writeSlowInitializeBody(520, [MCP_TOOL_NAME])),
      { initializeTimeoutMs: 10_000, admissionTimeoutMs: 2_000 },
      factoryContext(),
      launch(),
    );

    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;
    await expect(session.close()).resolves.toBe("gone");
  });

  it("opens and prompts a receipt whose landing proof admits it past the bound", async () => {
    // The fake publishes both proofs on `initialize`; every later observation is 10 s ahead, so the
    // first post-publication sample already lies past the 3 s launch bound. The landing proofs were
    // sampled inside the budget, so the wait returns the proof-admitted verdict, the open honors it,
    // and the first prompt rechecks only the dual proof and the terminal conditions.
    const carrier = launch();
    const realNow = performance.now.bind(performance);
    const clientProof = join(carrier.readyDir, "dsh-ready.json");
    let withProof = 0;
    const spy = vi.spyOn(performance, "now").mockImplementation(() => {
      const real = realNow();
      if (!existsSync(clientProof)) return real;
      return withProof++ === 0 ? real : real + 10_000;
    });
    try {
      const opened = await open(
        writeFake("carrier-late-proof", writeReceiptBody([MCP_TOOL_NAME])),
        { admissionTimeoutMs: 3_000 },
        factoryContext(),
        carrier,
      );

      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      session = opened.session;
      await expect(session.prompt("ping")).resolves.toMatchObject({ ok: true });
      expect(readRecord("prompts")).toEqual([
        { sessionId: "resident", contentBlocks: [{ type: "text", text: "ping" }] },
      ]);
      await expect(session.close()).resolves.toBe("gone");
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses the first prompt once the launch-relative deadline has passed", async () => {
    const opened = await open(
      writeFake("carrier-deadline", writeReceiptBody([MCP_TOOL_NAME])),
      { admissionTimeoutMs: 2_000 },
      factoryContext(),
      launch(),
    );

    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;
    // The generous budget expires on the controlled clock, not by sleeping past a real-time window.
    const clock = expiringClock();
    try {
      clock.expire();
      await expect(session.prompt("ping")).resolves.toMatchObject({ ok: false, code: "CARRIER_UNAVAILABLE" });
    } finally {
      clock.restore();
    }
    // No frame reached the tree, so no provider request could happen.
    expect(() => readRecord("prompts")).toThrow();
    expect(await awaitDead(session.pgid)).toBe(true);
  });

  it("refuses the first prompt when the deadline crosses inside the final proof read", async () => {
    const clock = expiringClock();
    try {
      const opened = await open(
        writeFake("carrier-slow-handoff", writeReceiptBody([MCP_TOOL_NAME])),
        {
          admissionTimeoutMs: 2_000,
          // The budget ends inside the final proof read: the resample after it must refuse.
          admissionProbe: clock.expire,
        },
        factoryContext(),
        launch(),
      );

      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      session = opened.session;
      await expect(session.prompt("ping")).resolves.toMatchObject({ ok: false, code: "CARRIER_UNAVAILABLE" });
      expect(() => readRecord("prompts")).toThrow();
      expect(await awaitDead(session.pgid)).toBe(true);
    } finally {
      clock.restore();
    }
  });

  it("refuses the first prompt when the invalidation is published inside the final proof read", async () => {
    const carrier = launch();
    const opened = await open(
      writeFake("carrier-close-in-handoff", writeReceiptBody([MCP_TOOL_NAME])),
      {
        admissionProbe: () => {
          // Both proofs exist; the loss lands between the accepted read and its resample.
          writeFileSync(
            join(carrier.readyDir, "dsh-closed.json"),
            JSON.stringify({
              factoryId: carrier.expected.factoryId,
              attemptId: carrier.expected.attemptId,
              serverName: carrier.expected.serverName,
              state: "closed",
              reason: "connection-lost",
              closedAt: new Date().toISOString(),
            }),
          );
        },
      },
      factoryContext(),
      carrier,
    );

    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;
    await expect(session.prompt("ping")).resolves.toMatchObject({ ok: false, code: "CARRIER_UNAVAILABLE" });
    expect(() => readRecord("prompts")).toThrow();
    expect(await awaitDead(session.pgid)).toBe(true);
  });

  it("keeps the launch deadline out of later turns", async () => {
    const opened = await open(
      writeFake("carrier-later-turns", writeReceiptBody([MCP_TOOL_NAME])),
      { admissionTimeoutMs: 2_000 },
      factoryContext(),
      launch(),
    );

    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;
    await expect(session.prompt("one")).resolves.toMatchObject({ ok: true });
    // The launch budget is past on the controlled clock; a later turn keeps its own prompt bound.
    const clock = expiringClock();
    try {
      clock.expire();
      await expect(session.prompt("two")).resolves.toMatchObject({ ok: true });
    } finally {
      clock.restore();
    }
    expect(readRecord("prompts")).toHaveLength(2);
  });

  it("refuses a session whose receipt never arrives and kills the tree", async () => {
    const opened = await openSdkSession(
      {
        home,
        node: process.execPath,
        executable: writeFake("carrier-absent"),
        patch: join(home.identity.path, "sdk.yml"),
        context: factoryContext(),
        carrier: launch(),
      },
      { initializeTimeoutMs: 2_000, promptTimeoutMs: 2_000, processLifetimeMs: 10_000, admissionTimeoutMs: 2_000 },
    );

    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    expect(opened.code).toBe("CARRIER_UNAVAILABLE");
    expect(opened.reclaim.treeState).toBe("gone");
    if (opened.reclaim.pgid !== null) expect(await awaitDead(opened.reclaim.pgid)).toBe(true);
    expect(() => readRecord("prompts")).toThrow();
  });

  it("refuses a wrong roster before any prompt", async () => {
    const opened = await open(
      writeFake("carrier-wrong-roster", writeReceiptBody(["other_tool"])),
      { admissionTimeoutMs: 2_000 },
      factoryContext(),
      launch(),
    );

    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    expect(opened.code).toBe("CARRIER_UNAVAILABLE");
    expect(() => readRecord("prompts")).toThrow();
  });

  it("refuses a session whose client acknowledgement never arrives", async () => {
    // The server wrote its health receipt; the client never registered, so no session is promptable.
    const opened = await open(
      writeFake(
        "carrier-server-only",
        `
import { readFileSync } from "node:fs";
on("initialize", (frame) => {
  const dir = process.env.MSTAR_FACTORY_READY_DIR;
  const attemptId = JSON.parse(readFileSync(dir + "/attempt.json", "utf8")).attemptId;
  writeFileSync(dir + "/mcp-ready.json", JSON.stringify({
    factoryId: process.env.MSTAR_FACTORY_ID,
    attemptId,
    serverName: "factory",
    protocolVersion: "2025-11-25",
    tools: ${JSON.stringify(["escalate_to_human"])},
    readyAt: new Date().toISOString(),
  }));
  reply(frame.id, { serverInfo: { name: "fake", version: "0" } });
});
`,
      ),
      { admissionTimeoutMs: 2_000 },
      factoryContext(),
      launch(),
    );

    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    expect(opened.code).toBe("CARRIER_UNAVAILABLE");
    expect(() => readRecord("prompts")).toThrow();
  });

  it("refuses a cached session prompt after the attempt's connection is lost", async () => {
    const carrier = launch();
    const opened = await open(writeFake("carrier-drop", writeReceiptBody([MCP_TOOL_NAME])), {}, factoryContext(), carrier);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;

    await expect(session.prompt("turn one")).resolves.toMatchObject({ ok: true });
    expect(readRecord("prompts")).toHaveLength(1);

    // The plugin's monotonic invalidation: the registered tools stay present, only the proof changes.
    writeFileSync(
      join(carrier.readyDir, "dsh-closed.json"),
      JSON.stringify({
        factoryId: factoryContext().factoryId,
        attemptId: ATTEMPT,
        serverName: MCP_SERVER_NAME,
        state: "closed",
        reason: "connection-lost",
        closedAt: new Date().toISOString(),
      }),
    );

    await expect(session.prompt("turn two")).resolves.toMatchObject({
      ok: false,
      code: "CARRIER_UNAVAILABLE",
      preWriteCarrierRefusal: true,
    });
    // No second frame reached the tree, so no second provider request could happen.
    expect(readRecord("prompts")).toHaveLength(1);
  });

  it("keeps an already-aborted prompt a cancellation when the carrier is also dead", async () => {
    const carrier = launch();
    const opened = await open(
      writeFake("carrier-dead-cancel", writeReceiptBody([MCP_TOOL_NAME])),
      {},
      factoryContext(),
      carrier,
    );
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    session = opened.session;
    // The generation is dead before the prompt, exactly as the cached-session check would see it.
    writeFileSync(
      join(carrier.readyDir, "dsh-closed.json"),
      JSON.stringify({
        factoryId: factoryContext().factoryId,
        attemptId: ATTEMPT,
        serverName: MCP_SERVER_NAME,
        state: "closed",
        reason: "connection-lost",
        closedAt: new Date().toISOString(),
      }),
    );

    const cancel = new AbortController();
    cancel.abort();
    const outcome = await session.prompt("never sent", cancel.signal);

    // Cancellation outranks the carrier readiness refusal: no carrier classification and no frame.
    expect(outcome).toEqual({ ok: false, code: "CANCELLED", partial: null });
    expect(() => readRecord("prompts")).toThrow();
  });

  it("keeps the frame-failure code when initialize is refused on the carrier path", async () => {
    const opened = await openSdkSession(
      {
        home,
        node: process.execPath,
        executable: writeFake(
          "carrier-init-error",
          `on("initialize", (frame) => send({ jsonrpc: "2.0", id: frame.id, error: { code: -1 } }));`,
        ),
        patch: join(home.identity.path, "sdk.yml"),
        context: factoryContext(),
        carrier: launch(),
      },
      { initializeTimeoutMs: 2_000, promptTimeoutMs: 2_000, processLifetimeMs: 10_000, admissionTimeoutMs: 2_000 },
    );

    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    expect(opened.code).toBe("BAD_FRAME");
    expect(opened.reclaim.treeState).toBe("gone");
  });

  it("keeps the initialize timeout on the carrier path", async () => {
    const opened = await openSdkSession(
      {
        home,
        node: process.execPath,
        executable: writeFake("carrier-init-timeout", `on("initialize", () => {});`),
        patch: join(home.identity.path, "sdk.yml"),
        context: factoryContext(),
        carrier: launch(),
      },
      { initializeTimeoutMs: 200, promptTimeoutMs: 2_000, processLifetimeMs: 10_000 },
    );

    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    expect(opened.code).toBe("INIT_TIMEOUT");
    expect(opened.reclaim.treeState).toBe("gone");
  });
});
