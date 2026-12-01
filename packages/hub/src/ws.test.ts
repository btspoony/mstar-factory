import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { openLeaseDb, type LeaseDb } from "@mstar-factory/node/src/workspace/lease.js";
import { createBus } from "./bus.js";
import { startServer, type HubDeps, type ServerHandle } from "./server.js";
import { createStore } from "./store.js";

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

async function startHub(): Promise<Hub> {
  const stateDir = await mkdtemp(join(tmpdir(), "mstar-ws-state-"));
  stateDirs.push(stateDir);
  const db = openLeaseDb(stateDir);
  dbs.push(db);
  const deps: HubDeps = {
    store: createStore(),
    bus: createBus(),
    token: TEST_TOKEN,
    db,
    slotCap: 3,
    ttlMs: 60_000,
    portPool: { base: 51_000, sliceSize: 10 },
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

  it("closes a slow client at the backpressure bound", async () => {
    const hub = await startHub();
    const socket = await open(hub, "/ws/hub/summary");
    const code = closed(socket);
    // The peer is not draining: every buffered byte count reads past the 1 MiB bound.
    const stub = vi.spyOn(WebSocket.prototype, "bufferedAmount", "get").mockReturnValue(2 * 1024 * 1024);
    try {
      await post(hub.base, "/factories", { name: "factory-1" });

      expect(await code).toBe(1008);
    } finally {
      stub.mockRestore();
    }
  });
});
