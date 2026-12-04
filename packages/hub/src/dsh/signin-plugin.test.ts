// @ts-expect-error -- the console sign-in plug-in is plain JavaScript and ships no declaration file.
import { apply, internals } from "./profiles/factory-console-signin/index.js";
import { PassThrough } from "node:stream";
import { setImmediate as tick } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";

const ATTEMPT = "0f7c2c1e-1d3a-4f5b-8a6d-2c3b4a5d6e7f";
const LINKS = { usageUrl: "https://chat.deepseek.com/usage", topUpUrl: "https://chat.deepseek.com/topup" };
// The deliberate plug-in release version that the platform sees as the account client version.
const CLIENT_VERSION = "0.1.0";

type Phase = "initializing" | "waiting-browser" | "exchanging" | "committing" | "succeeded" | "cancelled" | "expired" | "failed";

function update(phase: Phase, attempt: Record<string, unknown> = {}) {
  return {
    type: "snapshot",
    state: { status: "signed-out", links: LINKS, attempt: { id: ATTEMPT, phase, ...attempt } },
  };
}

const line = (value: unknown) => `${JSON.stringify(value)}\n`;

function watchStream() {
  const pending: unknown[] = [];
  let ended = false;
  let wake: (() => void) | undefined;
  const notify = () => {
    const resume = wake;
    wake = undefined;
    resume?.();
  };
  return {
    push(value: unknown) {
      pending.push(value);
      notify();
    },
    end() {
      ended = true;
      notify();
    },
    async *iterate(signal?: AbortSignal) {
      signal?.addEventListener("abort", () => {
        ended = true;
        notify();
      });
      while (true) {
        const next = pending.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        if (ended) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
  };
}

interface RunOptions {
  readonly failStart?: boolean;
  readonly failCancel?: boolean;
  readonly failWatch?: boolean;
}

function run(options: RunOptions = {}) {
  const stream = watchStream();
  const startCalls: { client: { version: string; locale: string; timezoneOffsetSeconds: number }; origin: string; source: string }[] = [];
  const cancelCalls: string[] = [];
  const writes: string[] = [];
  const diagnostics: string[] = [];
  const order: string[] = [];
  const exits: number[] = [];
  const stdin = new PassThrough();
  let pendingStdout: (() => void) | undefined;
  let pendingStderr: (() => void) | undefined;
  const stdout = {
    hold: false,
    release() {
      const callback = pendingStdout;
      pendingStdout = undefined;
      callback?.();
    },
  };
  const stderr = {
    hold: false,
    release() {
      const callback = pendingStderr;
      pendingStderr = undefined;
      callback?.();
    },
  };
  internals.stdin = stdin;
  internals.stdout = {
    write(text: string, callback: () => void) {
      writes.push(text);
      const flush = () => {
        order.push("write");
        callback();
      };
      // Deferred flush proves the plug-in waits for the write callback before exiting.
      if (stdout.hold) pendingStdout = flush;
      else queueMicrotask(flush);
      return true;
    },
  };
  internals.stderr = {
    write(text: string, callback?: () => void) {
      diagnostics.push(text);
      if (stderr.hold) pendingStderr = callback;
      else queueMicrotask(() => callback?.());
      return true;
    },
  };
  apply({
    deepseekAccount: {
      startSignIn: async (client: (typeof startCalls)[number]["client"], origin: string, source: string) => {
        startCalls.push({ client, origin, source });
        if (options.failStart) throw new Error("start failed");
        return { status: "signed-out", links: LINKS, attempt: { id: ATTEMPT, phase: "initializing" } };
      },
      cancelSignIn: async (id: string) => {
        cancelCalls.push(id);
        if (options.failCancel) throw new Error("cancel failed");
        return { status: "signed-out", links: LINKS, attempt: { id, phase: "cancelled" } };
      },
      watch: (signal: AbortSignal) =>
        options.failWatch
          ? (async function* () {
              throw new Error("watch failed");
            })()
          : stream.iterate(signal),
    },
    webServer: { getOrigin: () => "http://127.0.0.1:3080" },
    appExit: (code: number) => {
      order.push("exit");
      exits.push(code);
      stdin.end();
    },
  });
  return { stdin, stream, stdout, stderr, startCalls, cancelCalls, writes, diagnostics, order, exits };
}

describe("factory-console-signin plug-in", () => {
  it("starts once with the pinned client, relays updates verbatim and exits 0 after the last write", async () => {
    const h = run();
    h.stdin.write("start\n");
    await vi.waitFor(() => expect(h.startCalls).toHaveLength(1));
    expect(h.startCalls[0]).toEqual({
      client: { version: CLIENT_VERSION, locale: "en_US", timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 },
      origin: "http://127.0.0.1:3080",
      source: "desktop",
    });
    const waiting = update("waiting-browser", { authorizeUrl: "https://chat.deepseek.com/authorize?state=s", expiresAt: 1_800_000_000_000 });
    h.stream.push(waiting);
    await vi.waitFor(() => expect(h.writes).toHaveLength(1));
    const succeeded = update("succeeded");
    h.stream.push(succeeded);
    await vi.waitFor(() => expect(h.exits).toEqual([0]));
    expect(h.writes).toEqual([line(waiting), line(succeeded)]);
    expect(h.order.slice(-2)).toEqual(["write", "exit"]);
    expect(h.diagnostics).toEqual([]);
  });

  it("starts one attempt only when a second start arrives while the attempt is live", async () => {
    const h = run();
    h.stdin.write("start\nstart\n");
    await vi.waitFor(() => expect(h.startCalls).toHaveLength(1));
    h.stream.push(update("succeeded"));
    await vi.waitFor(() => expect(h.exits).toEqual([0]));
    expect(h.startCalls).toHaveLength(1);
  });

  it("cancels only the current dsh attempt and exits 2 after the last write", async () => {
    const h = run();
    h.stdin.write(`start\ncancel someone-else\ncancel ${ATTEMPT}\n`);
    await vi.waitFor(() => expect(h.cancelCalls).toEqual([ATTEMPT]));
    h.stream.push(update("waiting-browser"));
    await vi.waitFor(() => expect(h.writes).toHaveLength(1));
    const cancelled = update("cancelled");
    h.stream.push(cancelled);
    await vi.waitFor(() => expect(h.exits).toEqual([2]));
    expect(h.writes).toEqual([line(update("waiting-browser")), line(cancelled)]);
    expect(h.order.slice(-2)).toEqual(["write", "exit"]);
    expect(h.diagnostics.length).toBeGreaterThan(0);
    expect(h.diagnostics.every((entry) => entry.startsWith("[factory-console-signin] "))).toBe(true);
  });

  it("ignores a cancel that arrives before any attempt exists", async () => {
    const h = run();
    h.stdin.write(`cancel ${ATTEMPT}\n`);
    await vi.waitFor(() => expect(h.diagnostics).toEqual(["[factory-console-signin] ignored cancel for another attempt\n"]));
    expect(h.cancelCalls).toEqual([]);
    expect(h.exits).toEqual([]);
    h.stdin.write("start\n");
    await vi.waitFor(() => expect(h.startCalls).toHaveLength(1));
    h.stream.push(update("succeeded"));
    await vi.waitFor(() => expect(h.exits).toEqual([0]));
    expect(h.cancelCalls).toEqual([]);
  });

  it("exits 4 on a failed attempt and keeps errorCode verbatim", async () => {
    const h = run();
    h.stdin.write("start\n");
    await vi.waitFor(() => expect(h.startCalls).toHaveLength(1));
    const failed = update("failed", { errorCode: "network" });
    h.stream.push(failed);
    await vi.waitFor(() => expect(h.exits).toEqual([4]));
    expect(h.writes).toEqual([line(failed)]);
    expect(h.order.slice(-2)).toEqual(["write", "exit"]);
  });

  it("exits 3 on an expired attempt", async () => {
    const h = run();
    h.stdin.write("start\n");
    await vi.waitFor(() => expect(h.startCalls).toHaveLength(1));
    const expired = update("expired");
    h.stream.push(expired);
    await vi.waitFor(() => expect(h.exits).toEqual([3]));
    expect(h.writes).toEqual([line(expired)]);
    expect(h.order.slice(-2)).toEqual(["write", "exit"]);
  });

  it("exits 5 after the last write when the update stream ends without a terminal phase", async () => {
    const h = run();
    h.stdin.write("start\n");
    await vi.waitFor(() => expect(h.startCalls).toHaveLength(1));
    const waiting = update("waiting-browser");
    h.stream.push(waiting);
    h.stream.end();
    await vi.waitFor(() => expect(h.exits).toEqual([5]));
    expect(h.writes).toEqual([line(waiting)]);
    expect(h.order.slice(-2)).toEqual(["write", "exit"]);
  });

  it("treats EOF without a terminal update as a cancel and exits 2 after the last write", async () => {
    const h = run();
    h.stdin.write("start\n");
    await vi.waitFor(() => expect(h.startCalls).toHaveLength(1));
    h.stdin.end();
    await vi.waitFor(() => expect(h.cancelCalls).toEqual([ATTEMPT]));
    const cancelled = update("cancelled");
    h.stream.push(cancelled);
    await vi.waitFor(() => expect(h.exits).toEqual([2]));
    expect(h.writes).toEqual([line(cancelled)]);
    expect(h.order.slice(-2)).toEqual(["write", "exit"]);
  });

  it("ignores a cancel that arrives while the terminal update is still being written", async () => {
    const h = run({ failCancel: true });
    h.stdout.hold = true;
    h.stdin.write("start\n");
    await vi.waitFor(() => expect(h.startCalls).toHaveLength(1));
    h.stream.push(update("succeeded"));
    await vi.waitFor(() => expect(h.writes).toHaveLength(1));
    // The terminal update is already received; its write is held so the cancel lands mid-flight.
    h.stdin.write(`cancel ${ATTEMPT}\n`);
    await tick();
    h.stdout.release();
    await vi.waitFor(() => expect(h.exits).toEqual([0]));
    // No service call, and no exit 1 from a rejected late cancel overriding the terminal outcome.
    expect(h.cancelCalls).toEqual([]);
    expect(h.diagnostics).toEqual([]);
  });

  it("ignores EOF that arrives while the terminal update is still being written", async () => {
    const h = run();
    h.stdout.hold = true;
    h.stdin.write("start\n");
    await vi.waitFor(() => expect(h.startCalls).toHaveLength(1));
    h.stream.push(update("succeeded"));
    await vi.waitFor(() => expect(h.writes).toHaveLength(1));
    h.stdin.end();
    await tick();
    h.stdout.release();
    await vi.waitFor(() => expect(h.exits).toEqual([0]));
    expect(h.cancelCalls).toEqual([]);
  });

  it("exits 5 when stdin ends before start and no attempt exists", async () => {
    const h = run();
    h.stdin.end();
    await vi.waitFor(() => expect(h.exits).toEqual([5]));
    expect(h.startCalls).toEqual([]);
    expect(h.diagnostics).toEqual(["[factory-console-signin] stdin ended before start\n"]);
  });

  it("does not dispatch a final frame that never ended with LF", async () => {
    const h = run();
    h.stdin.write("start");
    h.stdin.end();
    await vi.waitFor(() => expect(h.exits).toEqual([5]));
    expect(h.startCalls).toEqual([]);
    expect(h.diagnostics).toEqual(["[factory-console-signin] stdin ended before start\n"]);
  });

  it("exits 5 on an unknown trigger line without starting", async () => {
    const h = run();
    h.stdin.write("bogus\n");
    await vi.waitFor(() => expect(h.exits).toEqual([5]));
    expect(h.startCalls).toEqual([]);
    expect(h.writes).toEqual([]);
    expect(h.diagnostics).toEqual(["[factory-console-signin] unknown trigger line, exiting 5\n"]);
  });

  it("keeps exit 5 for an unknown line while stderr is slow and a succeeded update arrives", async () => {
    const h = run();
    h.stderr.hold = true;
    h.stdin.write("start\n");
    await vi.waitFor(() => expect(h.startCalls).toHaveLength(1));
    h.stdin.write("bogus\n");
    await vi.waitFor(() => expect(h.diagnostics).toEqual(["[factory-console-signin] unknown trigger line, exiting 5\n"]));
    h.stream.push(update("succeeded"));
    // One event-loop turn lets a pre-fix watcher flush the update and claim exit 0.
    await tick();
    h.stderr.release();
    await vi.waitFor(() => expect(h.exits).toEqual([5]));
  });

  it("waits for an already-enqueued stdout write before the exit 5 of an unknown line", async () => {
    const h = run();
    h.stdout.hold = true;
    h.stdin.write("start\n");
    await vi.waitFor(() => expect(h.startCalls).toHaveLength(1));
    const waiting = update("waiting-browser");
    h.stream.push(waiting);
    await vi.waitFor(() => expect(h.writes).toEqual([line(waiting)]));
    h.stdin.write("bogus\n");
    await vi.waitFor(() => expect(h.diagnostics).toEqual(["[factory-console-signin] unknown trigger line, exiting 5\n"]));
    h.stdout.release();
    await vi.waitFor(() => expect(h.exits).toEqual([5]));
    expect(h.writes).toEqual([line(waiting)]);
    expect(h.order.slice(-2)).toEqual(["write", "exit"]);
  });

  it("exits 1 with a prefixed diagnostic when startSignIn rejects", async () => {
    const h = run({ failStart: true });
    h.stdin.write("start\n");
    await vi.waitFor(() => expect(h.exits).toEqual([1]));
    expect(h.diagnostics).toEqual(["[factory-console-signin] service call failed\n"]);
    expect(h.writes).toEqual([]);
  });

  it("exits 1 with a prefixed diagnostic when cancelSignIn rejects", async () => {
    const h = run({ failCancel: true });
    h.stdin.write(`start\ncancel ${ATTEMPT}\n`);
    await vi.waitFor(() => expect(h.exits).toEqual([1]));
    expect(h.diagnostics).toEqual(["[factory-console-signin] service call failed\n"]);
  });

  it("exits 1 with a prefixed diagnostic when watch rejects", async () => {
    const h = run({ failWatch: true });
    h.stdin.write("start\n");
    await vi.waitFor(() => expect(h.exits).toEqual([1]));
    expect(h.diagnostics).toEqual(["[factory-console-signin] watch failed\n"]);
  });
});
