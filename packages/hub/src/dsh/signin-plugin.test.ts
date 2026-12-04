// @ts-expect-error -- the console sign-in plug-in is plain JavaScript and ships no declaration file.
import { apply, inject, internals, name } from "./profiles/factory-console-signin/index.js";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";

// The plug-in package.json is read as data; the cast names the one field this test needs.
const pluginPackage = JSON.parse(
  readFileSync(new URL("./profiles/factory-console-signin/package.json", import.meta.url), "utf8"),
) as { version: string };
const packageVersion = pluginPackage.version;
const ATTEMPT = "0f7c2c1e-1d3a-4f5b-8a6d-2c3b4a5d6e7f";
const LINKS = { usageUrl: "https://chat.deepseek.com/usage", topUpUrl: "https://chat.deepseek.com/topup" };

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

function run() {
  const stream = watchStream();
  const startCalls: { client: { version: string; locale: string; timezoneOffsetSeconds: number }; origin: string; source: string }[] = [];
  const cancelCalls: string[] = [];
  const writes: string[] = [];
  const diagnostics: string[] = [];
  const order: string[] = [];
  const exits: number[] = [];
  const stdin = new PassThrough();
  const exit = Promise.withResolvers<number>();
  internals.stdin = stdin;
  internals.stdout = {
    write(text: string, callback: () => void) {
      writes.push(text);
      // Deferred flush proves the plug-in waits for the write callback before exiting.
      queueMicrotask(() => {
        order.push("write");
        callback();
      });
      return true;
    },
  };
  internals.stderr = {
    write(text: string, callback?: () => void) {
      diagnostics.push(text);
      callback?.();
      return true;
    },
  };
  apply({
    deepseekAccount: {
      startSignIn: async (client: (typeof startCalls)[number]["client"], origin: string, source: string) => {
        startCalls.push({ client, origin, source });
        return { status: "signed-out", links: LINKS, attempt: { id: ATTEMPT, phase: "initializing" } };
      },
      cancelSignIn: async (id: string) => {
        cancelCalls.push(id);
        return { status: "signed-out", links: LINKS, attempt: { id, phase: "cancelled" } };
      },
      watch: (signal: AbortSignal) => stream.iterate(signal),
    },
    webServer: { getOrigin: () => "http://127.0.0.1:3080" },
    appExit: (code: number) => {
      order.push("exit");
      exits.push(code);
      exit.resolve(code);
      stdin.end();
    },
  });
  return { stdin, stream, startCalls, cancelCalls, writes, diagnostics, order, exits, exited: exit.promise };
}

describe("factory-console-signin plug-in", () => {
  it("starts once with the pinned client, relays updates verbatim and exits 0 after the last write", async () => {
    const h = run();
    h.stdin.write("start\n");
    await vi.waitFor(() => expect(h.startCalls).toHaveLength(1));
    expect(name).toBe("@mstar-factory/dsh-console-signin");
    expect(inject).toEqual(["deepseekAccount", "webServer"]);
    expect(h.startCalls[0]).toEqual({
      client: { version: packageVersion, locale: "en_US", timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 },
      origin: "http://127.0.0.1:3080",
      source: "desktop",
    });
    const waiting = update("waiting-browser", { authorizeUrl: "https://chat.deepseek.com/authorize?state=s", expiresAt: 1_800_000_000_000 });
    h.stream.push(waiting);
    await vi.waitFor(() => expect(h.writes).toHaveLength(1));
    const succeeded = update("succeeded");
    h.stream.push(succeeded);
    await expect(h.exited).resolves.toBe(0);
    expect(h.writes).toEqual([line(waiting), line(succeeded)]);
    expect(h.order.slice(-2)).toEqual(["write", "exit"]);
    expect(h.diagnostics).toEqual([]);
  });

  it("cancels only the current dsh attempt and exits 2 after the last write", async () => {
    const h = run();
    h.stdin.write(`start\ncancel someone-else\ncancel ${ATTEMPT}\n`);
    await vi.waitFor(() => expect(h.cancelCalls).toEqual([ATTEMPT]));
    h.stream.push(update("waiting-browser"));
    await vi.waitFor(() => expect(h.writes).toHaveLength(1));
    const cancelled = update("cancelled");
    h.stream.push(cancelled);
    await expect(h.exited).resolves.toBe(2);
    expect(h.writes).toEqual([line(update("waiting-browser")), line(cancelled)]);
    expect(h.order.slice(-2)).toEqual(["write", "exit"]);
    expect(h.diagnostics.length).toBeGreaterThan(0);
    expect(h.diagnostics.every((entry) => entry.startsWith("[factory-console-signin] "))).toBe(true);
  });

  it("exits 4 on a failed attempt and keeps errorCode verbatim", async () => {
    const h = run();
    h.stdin.write("start\n");
    await vi.waitFor(() => expect(h.startCalls).toHaveLength(1));
    const failed = update("failed", { errorCode: "network" });
    h.stream.push(failed);
    await expect(h.exited).resolves.toBe(4);
    expect(h.writes).toEqual([line(failed)]);
    expect(h.order.slice(-2)).toEqual(["write", "exit"]);
  });

  it("exits 3 on an expired attempt", async () => {
    const h = run();
    h.stdin.write("start\n");
    await vi.waitFor(() => expect(h.startCalls).toHaveLength(1));
    const expired = update("expired");
    h.stream.push(expired);
    await expect(h.exited).resolves.toBe(3);
    expect(h.writes).toEqual([line(expired)]);
    expect(h.order.slice(-2)).toEqual(["write", "exit"]);
  });

  it("exits 5 when the update stream ends without a terminal phase", async () => {
    const h = run();
    h.stdin.write("start\n");
    await vi.waitFor(() => expect(h.startCalls).toHaveLength(1));
    const waiting = update("waiting-browser");
    h.stream.push(waiting);
    await vi.waitFor(() => expect(h.writes).toHaveLength(1));
    h.stream.end();
    await expect(h.exited).resolves.toBe(5);
    expect(h.writes).toEqual([line(waiting)]);
    expect(h.order.at(-1)).toBe("exit");
  });

  it("treats EOF without a terminal update as a cancel", async () => {
    const h = run();
    h.stdin.write("start\n");
    await vi.waitFor(() => expect(h.startCalls).toHaveLength(1));
    h.stdin.end();
    await vi.waitFor(() => expect(h.cancelCalls).toEqual([ATTEMPT]));
    const cancelled = update("cancelled");
    h.stream.push(cancelled);
    await expect(h.exited).resolves.toBe(2);
    expect(h.writes).toEqual([line(cancelled)]);
  });

  it("exits 5 on an unknown trigger line without starting", async () => {
    const h = run();
    h.stdin.write("bogus\n");
    await expect(h.exited).resolves.toBe(5);
    expect(h.startCalls).toEqual([]);
    expect(h.writes).toEqual([]);
    expect(h.diagnostics).toEqual(["[factory-console-signin] unknown trigger line, exiting 5\n"]);
  });
});
