import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { Factory } from "@mstar-factory/node";
import { openLeaseDb, type LeaseDb } from "@mstar-factory/node/src/workspace/lease.js";
import { createBus } from "./bus.js";
import { startServer, type HubDeps, type ServerHandle } from "./server.js";
import { createStore } from "./store.js";
import { parseUpgradeTarget } from "./ws.js";
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.js";

const execFileAsync = promisify(execFile);

/** The bearer every in-process Hub is started with; the refusal cases replace or drop it. */
const TEST_TOKEN = "hub-test-token";
const AUTH = { authorization: `Bearer ${TEST_TOKEN}` } as const;

const repos: string[] = [];
const stateDirs: string[] = [];
const dbs: LeaseDb[] = [];
const started: ServerHandle[] = [];

async function git(cwd: string, args: readonly string[]): Promise<void> {
  await execFileAsync("git", ["-C", cwd, ...args]);
}

/** A real repository with one commit that ignores `.mstar/`, as a landing requires. */
async function newRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "mstar-ws-"));
  repos.push(repo);
  await git(repo, ["init", "-q", "-b", "main"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  await git(repo, ["config", "core.excludesFile", join(tmpdir(), "mstar-no-excludes")]);
  await git(repo, ["config", "core.hooksPath", join(repo, ".git", "no-hooks")]);
  await writeFile(join(repo, ".gitignore"), ".mstar/\n");
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

afterEach(async () => {
  const failures: unknown[] = [];
  for (const server of started.splice(0)) {
    try {
      // Force: a failed test may leave a client that never reads its 1001.
      await server.close(true);
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const db of dbs.splice(0)) db.close();
  for (const dir of [...repos.splice(0), ...stateDirs.splice(0)]) {
    await rm(dir, { recursive: true, force: true });
  }
  if (failures.length > 0) throw failures[0];
});

interface Hub {
  readonly base: string;
  readonly server: ServerHandle;
}

async function startHub(extra: Partial<HubDeps> = {}): Promise<Hub> {
  const stateDir = await mkdtemp(join(tmpdir(), "mstar-ws-state-"));
  stateDirs.push(stateDir);
  const db = await openLeaseDb(stateDir, openStore);
  dbs.push(db);
  const deps: HubDeps = {
    store: createStore(),
    bus: createBus(),
    token: TEST_TOKEN,
    db,
    slotCap: 3,
    ttlMs: 60_000,
    portPool: { base: 51_000, sliceSize: 10 },
    ...extra,
  };
  const server = await startServer({ port: 0, deps });
  started.push(server);
  return { base: `http://127.0.0.1:${server.port}`, server };
}

async function post(base: string, path: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { connection: "close", "content-type": "application/json", ...AUTH },
    body: JSON.stringify(body),
  });
  const parsed: unknown = await response.json();
  if (typeof parsed !== "object" || parsed === null) throw new Error("body is not an object");
  return parsed as Record<string, unknown>;
}

function idOf(body: Record<string, unknown>): string {
  const id = body["id"];
  if (typeof id !== "string") throw new Error("body has no id");
  return id;
}

function wsUrl(hub: Hub, path: string): string {
  return `ws://127.0.0.1:${hub.server.port}${path}`;
}

function open(hub: Hub, path: string, headers: Record<string, string> = AUTH): Promise<WebSocket> {
  const socket = new WebSocket(wsUrl(hub, path), { headers });
  return new Promise((settle, fail) => {
    socket.once("open", () => settle(socket));
    socket.once("error", fail);
  });
}

/** An upgrade the server refuses: `ws` reports the unexpected response status in its own message. */
function refused(hub: Hub, path: string, headers: Record<string, string> = AUTH): Promise<string> {
  const socket = new WebSocket(wsUrl(hub, path), { headers });
  return new Promise((settle, fail) => {
    socket.once("error", (cause: Error) => settle(cause.message));
    socket.once("open", () => {
      socket.close();
      fail(new Error("the upgrade was accepted"));
    });
  });
}

interface Frame {
  readonly seq: number;
  readonly event: {
    readonly type: string;
    readonly factory?: { readonly id: string };
    readonly cell?: { readonly factoryId: string; readonly id: string };
    readonly attemptId?: string;
    readonly status?: string;
    readonly authorizeUrl?: string;
  };
}

/** Frames in arrival order; `take(n)` resolves once `n` have arrived. */
function framesOf(socket: WebSocket): { frames: Frame[]; take(n?: number): Promise<Frame[]> } {
  const frames: Frame[] = [];
  const waiting: (() => void)[] = [];
  socket.on("message", (data) => {
    frames.push(JSON.parse(String(data)) as Frame);
    for (const wake of waiting.splice(0)) wake();
  });
  return {
    frames,
    async take(n = 1) {
      while (frames.length < n) await new Promise<void>((settle) => waiting.push(settle));
      return frames;
    },
  };
}

function closed(socket: WebSocket): Promise<number> {
  return new Promise((settle) => socket.once("close", (code) => settle(code)));
}

/** One raw request on a fresh socket: exactly the bytes the peer received, then closed. */
function rawExchange(
  port: number,
  target: string,
  request: "upgrade" | "plain",
  headers: Record<string, string> = {},
): Promise<string> {
  const socket = connect(port, "127.0.0.1");
  const chunks: Buffer[] = [];
  const received = new Promise<string>((settle) => {
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("close", () => settle(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", () => settle(Buffer.concat(chunks).toString("utf8")));
  });
  socket.on("connect", () => {
    const lines = [`GET ${target} HTTP/1.1`, `Host: 127.0.0.1:${port}`];
    if (request === "upgrade") {
      lines.push(
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      );
    } else lines.push("Connection: close");
    for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`);
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
  });
  return received;
}

function statusOf(raw: string): number {
  const match = /^HTTP\/1\.1 (\d{3})/.exec(raw);
  if (match?.[1] === undefined) throw new Error(`no status line in ${raw.slice(0, 80)}`);
  return Number(match[1]);
}

/**
 * A raw peer that completes the upgrade and then stops reading: it never answers a close frame,
 * so only the server's terminate can end it. Resolves once the 101 response arrived.
 */
function pausedUpgrade(port: number): Promise<{ readonly socket: Socket; readonly closed: Promise<void> }> {
  const socket = connect(port, "127.0.0.1");
  const closed = new Promise<void>((settle) => socket.once("close", () => settle()));
  return new Promise((settle, fail) => {
    socket.once("error", fail);
    socket.once("data", () => {
      socket.pause();
      settle({ socket, closed });
    });
    socket.once("connect", () => {
      socket.write(
        [
          "GET /ws/hub/summary HTTP/1.1",
          `Host: 127.0.0.1:${port}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Version: 13",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          `Authorization: Bearer ${TEST_TOKEN}`,
          "",
          "",
        ].join("\r\n"),
      );
    });
  });
}

describe("parseUpgradeTarget", () => {
  it("parses the two exact endpoints and decodes the stage id once", () => {
    expect(parseUpgradeTarget("/ws/hub/summary")).toEqual({ ok: true, kind: "summary" });
    expect(parseUpgradeTarget("/ws/factories/a%2Fb/stage")).toEqual({
      ok: true,
      kind: "stage",
      factoryId: "a/b",
    });
    // A delimiter inside the segment is decoded, so an encoded id still names its factory.
    expect(parseUpgradeTarget("/ws/factories/a%3Fb/stage")).toEqual({
      ok: true,
      kind: "stage",
      factoryId: "a?b",
    });
  });

  it("answers 404 for every other target", () => {
    for (const target of [
      "/ws/hub/summary/",
      "//ws/hub/summary",
      "/ws//hub/summary",
      "/ws/factories//stage",
      "/ws/factories/a//stage",
      "/ws/factories/a/stage/",
      "/ws/factories/a?x/stage",
      "/ws/factories/a#x/stage",
      "/ws/hub/summary?x",
      "/ws/nope",
    ]) {
      expect([target, parseUpgradeTarget(target)]).toEqual([target, { ok: false, status: 404 }]);
    }
  });

  it("answers 400 for a target it cannot parse", () => {
    expect(parseUpgradeTarget(undefined)).toEqual({ ok: false, status: 400 });
    for (const target of [
      "//",
      "http://[",
      "/%/ws/hub/summary",
      "/ws/factories/%ZZ/stage",
      "/ws/factories/%E0%A4%A/stage",
      "/ws/factories/abc%/stage",
    ]) {
      expect([target, parseUpgradeTarget(target)]).toEqual([target, { ok: false, status: 400 }]);
    }
  });
});

describe("hub websocket", () => {
  it("refuses an upgrade without the bearer", async () => {
    const hub = await startHub();

    const message = await refused(hub, "/ws/hub/summary", {});

    expect(message).toBe("Unexpected server response: 401");
    // The refusal text names no secret, so it can be logged.
    expect(message.includes(TEST_TOKEN)).toBe(false);
  });

  it("refuses a foreign origin even with the right bearer", async () => {
    const hub = await startHub();

    const message = await refused(hub, "/ws/hub/summary", {
      ...AUTH,
      origin: "http://evil.example",
    });

    expect(message).toBe("Unexpected server response: 403");
  });

  it("refuses an unknown upgrade path", async () => {
    const hub = await startHub();

    expect(await refused(hub, "/ws/nope")).toBe("Unexpected server response: 404");
  });

  it("refuses a stage for an unknown factory", async () => {
    const hub = await startHub();

    expect(await refused(hub, "/ws/factories/nope/stage")).toBe(
      "Unexpected server response: 404",
    );
  });

  it("refuses every non-exact upgrade path with 404 and no frame", async () => {
    const hub = await startHub();

    for (const target of [
      "/ws/hub/summary/",
      "//ws/hub/summary",
      "/ws//hub/summary",
      "/ws/factories//stage",
      "/ws/factories/a//stage",
      "/ws/factories/a/stage/",
      "/ws/factories/a?x/stage",
      "/ws/factories/a#x/stage",
      "/ws/hub/summary?x",
      "/ws/nope",
    ]) {
      const raw = await rawExchange(hub.server.port, target, "upgrade", AUTH);
      expect([target, statusOf(raw)]).toEqual([target, 404]);
      expect(raw.includes("Sec-WebSocket-Accept")).toBe(false);
    }
  });

  it("refuses a stage path carrying a query or fragment with 404", async () => {
    const hub = await startHub();

    for (const target of ["/ws/factories/a?x/stage", "/ws/factories/a#x/stage"]) {
      // Unauthenticated on purpose: a query makes the path non-exact, so the 404 is not the 401.
      const raw = await rawExchange(hub.server.port, target, "upgrade");
      expect([target, statusOf(raw)]).toEqual([target, 404]);
      expect(raw.includes("Sec-WebSocket-Accept")).toBe(false);
    }
  });

  it("answers a malformed upgrade target with 400 and keeps serving", async () => {
    const hub = await startHub();

    for (const target of [
      "/%/ws/hub/summary",
      "//",
      "/ws/factories/%ZZ/stage",
      "/ws/factories/%E0%A4%A/stage",
      "/ws/factories/abc%/stage",
    ]) {
      // Unauthenticated on purpose: malformedness is answered before the auth gate.
      const raw = await rawExchange(hub.server.port, target, "upgrade");
      expect([target, statusOf(raw)]).toEqual([target, 400]);
      expect(raw.includes("Sec-WebSocket-Accept")).toBe(false);
    }

    expect((await fetch(`${hub.base}/health`)).status).toBe(200);
  });

  it("answers a malformed HTTP target with 400 and keeps serving", async () => {
    const hub = await startHub();

    for (const target of ["/%/ws/hub/summary", "//"]) {
      const raw = await rawExchange(hub.server.port, target, "plain");
      expect([target, statusOf(raw)]).toEqual([target, 400]);
      expect(raw.includes("BAD_REQUEST")).toBe(true);
    }

    expect((await fetch(`${hub.base}/health`)).status).toBe(200);
  });

  it("delivers summary events with one shared seq envelope", async () => {
    const hub = await startHub();
    const repo = await newRepo();
    const socket = await open(hub, "/ws/hub/summary");
    const frames = framesOf(socket);

    const factory = await post(hub.base, "/factories", { name: "factory-1" });
    await post(hub.base, `/factories/${idOf(factory)}/cells`, {
      repo,
      charterText: "# charter\n",
    });

    const seen = await frames.take(2);
    expect(seen.map((frame) => [frame.seq, frame.event.type])).toEqual([
      [1, "factory.created"],
      [2, "cell.created"],
    ]);
    expect(JSON.stringify(seen).includes(TEST_TOKEN)).toBe(false);
    socket.close();
  });

  it("delivers signin.attempt to the summary only, in emit order", async () => {
    const bus = createBus();
    const hub = await startHub({ bus });
    const factory = await post(hub.base, "/factories", { name: "factory-1" });
    const stage = await open(hub, `/ws/factories/${idOf(factory)}/stage`);
    const summary = await open(hub, "/ws/hub/summary");
    const stageFrames = framesOf(stage);
    const summaryFrames = framesOf(summary);

    bus.emit({ type: "signin.attempt", attemptId: "attempt-01", status: "starting" });
    bus.emit({
      type: "signin.attempt",
      attemptId: "attempt-01",
      status: "awaiting_browser",
      authorizeUrl: "https://chat.deepseek.com/authorize",
    });

    const seen = await summaryFrames.take(2);
    expect(seen.map((frame) => frame.event)).toEqual([
      { type: "signin.attempt", attemptId: "attempt-01", status: "starting" },
      {
        type: "signin.attempt",
        attemptId: "attempt-01",
        status: "awaiting_browser",
        authorizeUrl: "https://chat.deepseek.com/authorize",
      },
    ]);

    // The stage's first frame follows them: a delay would have shown the sign-in events first.
    bus.emit({ type: "factory.created", factory: factory as unknown as Factory });
    await stageFrames.take(1);
    expect(stageFrames.frames.map((frame) => frame.event.type)).toEqual(["factory.created"]);
    stage.close();
    summary.close();
  });

  it("delivers a stage only its own factory's events", async () => {
    const hub = await startHub();
    const repo = await newRepo();
    const mine = await post(hub.base, "/factories", { name: "mine" });
    const other = await post(hub.base, "/factories", { name: "other" });
    const socket = await open(hub, `/ws/factories/${idOf(mine)}/stage`);
    const frames = framesOf(socket);

    await post(hub.base, `/factories/${idOf(mine)}/cells`, { repo, charterText: "# charter\n" });
    await post(hub.base, `/factories/${idOf(other)}/cells`, { repo, charterText: "# charter\n" });
    await post(hub.base, `/factories/${idOf(mine)}/cells`, { repo, charterText: "# charter\n" });

    const seen = await frames.take(2);

    // A broken filter would deliver the other factory's cell between these two (mine, other,
    // mine in emit order), so the pair itself is the filter's evidence.
    expect(seen.map((frame) => frame.event.type)).toEqual(["cell.created", "cell.created"]);
    for (const frame of seen) expect(frame.event.cell?.factoryId).toBe(idOf(mine));
    socket.close();
  });

  it("retires the client whose write crosses the backpressure bound, with no later frame", async () => {
    const hub = await startHub();
    const socket = await open(hub, "/ws/hub/summary");
    const code = closed(socket);
    // The check that follows the crossing write reads far past the default 1 MiB bound.
    const buffered = vi
      .spyOn(WebSocket.prototype, "bufferedAmount", "get")
      .mockReturnValue(2 * 1024 * 1024);
    const send = vi.spyOn(WebSocket.prototype, "send");
    try {
      await post(hub.base, "/factories", { name: "factory-1" });
      // A second event while the peer is closing must not reach it.
      await post(hub.base, "/factories", { name: "factory-2" });

      expect(await code).toBe(1008);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      send.mockRestore();
      buffered.mockRestore();
    }
  });

  it("terminates a peer that never answers the close frame within the grace", async () => {
    const hub = await startHub({ closeGraceMs: 200 });
    const peer = await pausedUpgrade(hub.server.port);
    const terminate = vi.spyOn(WebSocket.prototype, "terminate");

    try {
      const startedAt = Date.now();
      await hub.server.close();

      // Well above the 200 ms grace but far below the 5 s default: terminate ran.
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(terminate).toHaveBeenCalled();
    } finally {
      terminate.mockRestore();
    }
    // The paused peer can only observe the terminated connection once it reads again.
    peer.socket.resume();
    await peer.closed;
  });

  it("clears its close timer when the peer answers inside the grace", async () => {
    // Only the grace timer is faked: the close handshake itself still runs on real sockets.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const terminate = vi.spyOn(WebSocket.prototype, "terminate");
    try {
      const hub = await startHub({ closeGraceMs: 1_000 });
      const socket = await open(hub, "/ws/hub/summary");
      const code = closed(socket);

      await hub.server.close();

      expect(await code).toBe(1001);
      expect(terminate).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      terminate.mockRestore();
      vi.useRealTimers();
    }
  });
});
