import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  ALARM_MESSAGES,
  appendArchiveEntry,
  appendEpisodeTransition,
  cellId,
  claimHumanTurn,
  claimWake,
  err,
  factoryId,
  listArchiveEntries,
  ok,
  openEpisode,
  type AlarmProjection,
  type ArchiveKind,
  type Cell,
  type Factory,
  type FactoryId,
  type FactoryNotepadDb,
} from "@mstar-factory/node";
import { acquireLease, listLeases, openLeaseDb, type LeaseDb } from "@mstar-factory/node/src/workspace/lease.js";
import { worktreePathFor } from "@mstar-factory/node/src/workspace/worktree.js";
import { createBus, type Bus, type BusEvent } from "./bus.js";
import type { TreeChild, TreeExit, TreeOptions } from "./dsh/process.js";
import type { RunRequest } from "./dsh/runner.js";
import { CREDENTIAL_SHAPES } from "./dsh/redact.js";
import type { ProbeReport } from "./env-probe.js";
import {
  createForemanEpisodeService,
  EVENT_TEXT,
  OUTCOME_CARRIER_UNAVAILABLE,
  OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM,
  OUTCOME_SEALED,
  type ForemanEpisodeService,
  type WakeInput,
  type WakeResult,
} from "./foreman-episode.js";
import { createChildLease } from "./foreman-child-lease.ts";
import { FOREMAN_STANDING } from "./dsh/working-set.ts";
import { startServer, type AlarmAccess, type HubDeps, type ServerHandle } from "./server.js";
import { factoryAlarms } from "./serve.js";
import { createResidentEpisode, type TurnAdmission } from "./foreman-resident.js";
import { openManagedHome, resolveManagedHome, type ManagedHome } from "./dsh/managed-home.js";
import { openSdkSession, type SdkOpenOutcome } from "./dsh/sdk-runner.js";
import { createSigninService, type SigninAttempt, type SigninRuntime, type SigninService } from "./signin.js";
import { createStore } from "./store.js";

const execFileAsync = promisify(execFile);

/** The bearer every in-process Hub is started with; the refusal cases replace or drop it. */
const TEST_TOKEN = "hub-test-token";

const repos: string[] = [];
const stateDirs: string[] = [];
const dbs: LeaseDb[] = [];
/** The real handles this fixture opened; a fault wrapper is not one of them. */
const openedDbs = new WeakSet<LeaseDb>();
const healers: (() => void)[] = [];
const started: Hub[] = [];
/** Managed homes opened for a wire fixture; closed before their roots are removed. */
const sdkHomes: { readonly home: ManagedHome; readonly root: string }[] = [];
/** Barriers a test holds; released in teardown even when its assertions fail. */
const barriers: (() => void)[] = [];
/** Work the fixture started and must see settle before it closes dependencies. */
const work: Promise<unknown>[] = [];

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);
  return stdout;
}

/** A real repository with one commit; `ignore` is the `.gitignore` body. */
async function newRepo(ignore = ".mstar/\n"): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "mstar-hub-"));
  repos.push(repo);
  await git(repo, ["init", "-q", "-b", "main"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  await git(repo, ["config", "core.excludesFile", join(tmpdir(), "mstar-no-excludes")]);
  await git(repo, ["config", "core.hooksPath", join(repo, ".git", "no-hooks")]);
  await writeFile(join(repo, ".gitignore"), ignore);
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

async function newDb(): Promise<LeaseDb> {
  const stateDir = await mkdtemp(join(tmpdir(), "mstar-hub-state-"));
  stateDirs.push(stateDir);
  const db = openLeaseDb(stateDir);
  openedDbs.add(db);
  dbs.push(db);
  return db;
}

afterEach(async () => {
  // Every fixture is disposed independently of the route under test: heal injected faults, then
  // force-close each server (which skips the pending-landing refusal and resets sockets), then
  // close its DB and remove its directories. One failure never skips the rest.
  for (const heal of healers.splice(0).reverse()) heal();
  // Release test-owned barriers first: a parked landing must never leave the fixture wedged.
  for (const release of barriers.splice(0)) release();
  const failures: unknown[] = [];
  for (const hub of started.splice(0)) {
    try {
      await hub.server.close(true);
    } catch (cause) {
      failures.push(cause);
    }
  }
  // Forced close resets sockets but does not join a running landing; wait for it before the DB.
  const startedWork = await Promise.allSettled(work.splice(0));
  for (const outcome of startedWork) if (outcome.status === "rejected") failures.push(outcome.reason);
  for (const db of dbs.splice(0)) {
    // Identity check: teardown only ever closes a handle this fixture opened, never a wrapper.
    if (!openedDbs.has(db) || !db.connection.isOpen) continue;
    try {
      db.close();
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const { home, root } of sdkHomes.splice(0)) {
    home.close();
    stateDirs.push(root);
  }
  const settled = await Promise.allSettled([
    ...stateDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    ...repos.splice(0).flatMap((repo) => [
      rm(repo, { recursive: true, force: true }),
      rm(`${repo}.worktrees`, { recursive: true, force: true }),
    ]),
  ]);
  for (const outcome of settled) if (outcome.status === "rejected") failures.push(outcome.reason);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "teardown failed");
});

/**
 * A landing held on a promise the test owns: `beforeLand` parks after admission, so `close()` is
 * provably waiting on an in-flight landing rather than racing the request.
 */
function barrier(): { beforeLand: () => Promise<void>; release: () => void; entered: Promise<void> } {
  // `Promise.withResolvers` is es2024; the workspace targets es2023.
  let release!: () => void;
  let enter!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  barriers.push(release);
  return {
    beforeLand: () => {
      enter();
      return held;
    },
    release: () => {
      release();
      barriers.splice(barriers.indexOf(release), 1);
    },
    entered,
  };
}

/** A promise the test settles by hand: one held SDK open or one controlled answer. */
function pending<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

interface Hub {
  readonly server: ServerHandle;
  readonly base: string;
  readonly deps: HubDeps;
}

async function startHub(port = 0, db?: LeaseDb, extra: Partial<HubDeps> = {}): Promise<Hub> {
  const deps: HubDeps = {
    store: createStore(),
    bus: createBus(),
    token: TEST_TOKEN,
    db: db ?? (await newDb()),
    slotCap: 3,
    ttlMs: 60_000,
    portPool: { base: 51_000, sliceSize: 10 },
    ...extra,
  };
  const server = await startServer({ port, deps });
  const hub: Hub = { server, base: `http://127.0.0.1:${server.port}`, deps };
  started.push(hub);
  return hub;
}

/** An episode service stub: `wake` records the input, and `run` supplies a result a test can hold open. */
function recordingEpisodes(
  wakes: WakeInput[],
  run: () => Promise<WakeResult> = () => Promise.resolve({ status: "duplicate" }),
): ForemanEpisodeService {
  return {
    wake: (input) => {
      wakes.push(input);
      return run();
    },
    stop: () => Promise.resolve(),
  };
}

async function send(
  base: string,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  auth: { readonly token?: string | null; readonly origin?: string } = {},
): Promise<{ status: number; body: unknown }> {
  const token = auth.token === undefined ? TEST_TOKEN : auth.token;
  const response = await fetch(`${base}${path}`, {
    method,
    // One connection per request: a pooled keep-alive socket can outlive the server that issued
    // it, and undici would then reuse it against a later test that reused the port number.
    headers: {
      connection: "close",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...(auth.origin === undefined ? {} : { origin: auth.origin }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

function wsUrl(server: ServerHandle, path: string): string {
  return `ws://127.0.0.1:${server.port}${path}`;
}

/** An authenticated `ws` client, resolved once the upgrade is accepted. */
function openSocket(server: ServerHandle, path: string): Promise<WebSocket> {
  const socket = new WebSocket(wsUrl(server, path), {
    headers: { authorization: `Bearer ${TEST_TOKEN}` },
  });
  return new Promise((settle, fail) => {
    socket.once("open", () => settle(socket));
    socket.once("error", fail);
  });
}

/** An upgrade the server refuses: `ws` reports the unexpected response status in its own message. */
function refusedUpgrade(server: ServerHandle, path: string): Promise<string> {
  const socket = new WebSocket(wsUrl(server, path), {
    headers: { authorization: `Bearer ${TEST_TOKEN}` },
  });
  return new Promise((settle, fail) => {
    socket.once("error", (cause: Error) => settle(cause.message));
    socket.once("open", () => {
      socket.close();
      fail(new Error("the upgrade was accepted"));
    });
  });
}

function closeCode(socket: WebSocket): Promise<number> {
  return new Promise((settle) => socket.once("close", (code) => settle(code)));
}

/**
 * A raw peer that completes the upgrade and then stops reading: it never answers a close frame,
 * so only the server's terminate can end it. Resolves once the 101 response arrived.
 */
function pausedUpgrade(server: ServerHandle): Promise<{ readonly socket: Socket; readonly closed: Promise<void> }> {
  const socket = new Socket();
  const closed = new Promise<void>((settle) => socket.once("close", () => settle()));
  return new Promise((settle, fail) => {
    socket.once("error", fail);
    socket.once("data", () => {
      socket.pause();
      settle({ socket, closed });
    });
    socket.connect(server.port, "127.0.0.1", () => {
      socket.write(
        [
          "GET /ws/hub/summary HTTP/1.1",
          `Host: 127.0.0.1:${server.port}`,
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

/** A bus whose `onAny` records subscriptions, so a test can see the transport's listener go. */
function observedBus(): { bus: Bus; live: () => number } {
  const base = createBus();
  const subscribed = new Set<(event: BusEvent) => void>();
  return {
    live: () => subscribed.size,
    bus: {
      emit: (event) => base.emit(event),
      on: (type, handler) => base.on(type, handler),
      onAny: (handler) => {
        subscribed.add(handler);
        const off = base.onAny(handler);
        return () => {
          if (subscribed.delete(handler)) off();
        };
      },
    },
  };
}

// The bodies come from our own server; each reader checks the fields it then reads.
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) throw new Error("body is not an object");
  return value as Record<string, unknown>;
}

/** A factory body. The cast is unchecked on purpose: the wire shape is the domain shape. */
function aFactoryBody(value: unknown): Factory {
  const body = record(value);
  if (typeof body["id"] !== "string" || typeof body["name"] !== "string") {
    throw new Error("body is not a factory");
  }
  return body as unknown as Factory;
}

/** A cell body; same unchecked cast as `aFactoryBody`. */
function aCellBody(value: unknown): Cell {
  const body = record(value);
  if (typeof body["id"] !== "string" || typeof body["state"] !== "string") {
    throw new Error("body is not a cell");
  }
  return body as unknown as Cell;
}

function anErrorBody(value: unknown): { code: string; details: Record<string, unknown> } {
  const error = record(record(value)["error"]);
  if (typeof error["code"] !== "string") throw new Error("body is not a domain error");
  return { code: error["code"], details: record(error["details"]) };
}

async function createFactory(base: string): Promise<Factory> {
  const created = await send(base, "POST", "/factories", { name: "factory-1" });
  expect(created.status).toBe(201);
  return aFactoryBody(created.body);
}

async function createCell(
  base: string,
  factoryId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  return send(base, "POST", `/factories/${factoryId}/cells`, body);
}

/**
 * The same connection, with `prepare` throwing for a matching statement: a real sqlite fault,
 * injected. `times` bounds the fault, so one landing's rollback fails and the next one works.
 */
function dbFailingOn(
  db: LeaseDb,
  match: string,
  times = Number.POSITIVE_INFINITY,
): { db: LeaseDb; heal: () => void } {
  let remaining = times;
  const heal = (): void => {
    remaining = 0;
  };
  const failing: LeaseDb = {
    path: db.path,
    // Closing the fixture releases the underlying handle it wraps, not a second connection.
    close: () => db.close(),
    connection: new Proxy(db.connection, {
      get(target, property) {
        if (property === "prepare") {
          return (sql: string) => {
            if (remaining > 0 && sql.includes(match)) {
              remaining -= 1;
              throw new Error(`injected failure on ${match}`);
            }
            return target.prepare(sql);
          };
        }
        // Accessors such as `isTransaction` reject a proxy receiver, so read them on the target.
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  };
  healers.push(heal);
  return { db: failing, heal };
}

/**
 * The same connection whose `nth` `BEGIN IMMEDIATE` raises SQLITE_BUSY, the way a held write lock
 * reaches `acquireLease`. The counter is the evidence: one call per lease attempt.
 */
function dbBusyOnBegin(db: LeaseDb, nth: number): { db: LeaseDb; begins: () => number } {
  let seen = 0;
  const connection = new Proxy(db.connection, {
    get(target, property) {
      if (property === "exec") {
        return (sql: string) => {
          if (sql === "BEGIN IMMEDIATE" && ++seen === nth) {
            throw Object.assign(new Error("database is locked"), { errcode: 5 });
          }
          return target.exec(sql);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: { path: db.path, close: () => db.close(), connection }, begins: () => seen };
}

/**
 * The same connection, `prepare` throwing while `match` is set: a fixture can move the fault from
 * one rollback step to the next, which is how a retry advances to a different blocker.
 */
function dbFailingWhile(db: LeaseDb): { db: LeaseDb; failOn: (match: string | undefined) => void } {
  let match: string | undefined;
  return {
    failOn: (next) => {
      match = next;
    },
    db: {
      path: db.path,
      close: () => db.close(),
      connection: new Proxy(db.connection, {
        get(target, property) {
          if (property === "prepare") {
            return (sql: string) => {
              if (match !== undefined && sql.includes(match)) {
                throw new Error(`injected failure on ${match}`);
              }
              return target.prepare(sql);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    },
  };
}

/** The base port of a cell's live port slice, or `undefined` when it has none. */
function sliceOf(db: LeaseDb, cell: Cell): number | undefined {
  return listLeases(db, cell.id).find((lease) => lease.kind === "port_slice")?.basePort ?? undefined;
}

describe("hub server", () => {
  it("creates a factory and lists it in /status", async () => {
    const { base } = await startHub();

    const factory = await createFactory(base);
    expect(factory.name).toBe("factory-1");
    expect(factory.runState).toBe("running");

    const status = await send(base, "GET", "/status");
    expect(status.status).toBe(200);
    expect(status.body).toEqual({ factories: [factory], cells: [], pending: [] });
  });

  it("redacts a credential-shaped factory name in /status and keeps its other fields", async () => {
    const { base } = await startHub();
    const sentinel = `sk-${"E".repeat(24)}`;
    expect(CREDENTIAL_SHAPES.some((shape) => shape.test(sentinel))).toBe(true);
    const created = await send(base, "POST", "/factories", { name: `factory ${sentinel}` });
    expect(created.status).toBe(201);
    const factory = aFactoryBody(created.body);

    const status = await send(base, "GET", "/status");

    expect(status.status).toBe(200);
    expect(status.body).toEqual({
      factories: [{ ...factory, name: "factory [redacted]" }],
      cells: [],
      pending: [],
    });
    expect(JSON.stringify(status.body)).not.toContain(sentinel);
  });

  it("refuses a present-but-non-string charterPath with 400 CHARTER_INVALID", async () => {
    const { base } = await startHub();

    const refused = await send(base, "POST", "/factories", { name: "factory-1", charterPath: 42 });

    expect(refused.status).toBe(400);
    expect(anErrorBody(refused.body).code).toBe("CHARTER_INVALID");
    const status = await send(base, "GET", "/status");
    expect(record(status.body)["factories"]).toEqual([]);
  });

  it("lands a cell on a real worktree and lists it in /status", async () => {
    const { base } = await startHub();
    const repo = await newRepo();
    const factory = await createFactory(base);

    const created = await createCell(base, factory.id, { repo, charterText: "# charter\n" });

    expect(created.status).toBe(201);
    const cell = aCellBody(created.body);
    expect(cell.factoryId).toBe(factory.id);
    expect(cell.state).toBe("READY");
    expect(existsSync(worktreePathFor(repo, factory.id, cell.id))).toBe(true);

    const status = await send(base, "GET", "/status");
    expect(status.body).toEqual({ factories: [factory], cells: [cell], pending: [] });
  });

  it("wakes one cell.ready episode after a landing succeeds and leaves the 201 body unchanged", async () => {
    const wakes: WakeInput[] = [];
    // Held open: the landing must answer 201 without waiting for the episode to settle.
    const held = new Promise<WakeResult>(() => undefined);
    const { base } = await startHub(0, undefined, { episodes: recordingEpisodes(wakes, () => held) });
    const repo = await newRepo();
    const factory = await createFactory(base);

    const created = await createCell(base, factory.id, { repo, charterText: "# charter\n" });

    expect(created.status).toBe(201);
    const cell = aCellBody(created.body);
    expect(cell.state).toBe("READY");
    expect(wakes).toEqual([{ factoryId: factory.id, cellId: cell.id, event: "cell.ready" }]);
  });

  it("does not wake when the landing fails", async () => {
    const db = await newDb();
    const wakes: WakeInput[] = [];
    // The mount hold write fails, so no cell lands and the refusal answers instead of a 201.
    const { base } = await startHub(0, dbFailingOn(db, "INSERT INTO mount_holds").db, {
      episodes: recordingEpisodes(wakes),
    });
    const repo = await newRepo();
    const factory = await createFactory(base);

    const refused = await createCell(base, factory.id, { repo, charterText: "# charter\n" });

    expect(refused.status).toBe(409);
    expect(anErrorBody(refused.body).code).toBe("LANDING_FAILED");
    expect(wakes).toEqual([]);
  });

  it("does not wake when no episode service is configured", async () => {
    const { base, deps } = await startHub();
    const repo = await newRepo();
    const factory = await createFactory(base);

    const created = await createCell(base, factory.id, { repo, charterText: "# charter\n" });

    expect(deps.episodes).toBeUndefined();
    expect(created.status).toBe(201);
    expect(aCellBody(created.body).state).toBe("READY");
  });

  it("a synchronous throw from wake does not fail the landing", async () => {
    let attempted = false;
    const { base } = await startHub(0, undefined, {
      episodes: {
        wake: () => {
          attempted = true;
          throw new Error("WAKE_THREW");
        },
        stop: () => Promise.resolve(),
      },
    });
    const repo = await newRepo();
    const factory = await createFactory(base);

    const created = await createCell(base, factory.id, { repo, charterText: "# charter\n" });

    expect(attempted).toBe(true);
    expect(created.status).toBe(201);
    expect(aCellBody(created.body).state).toBe("READY");
  });

  it("an asynchronous rejection from wake is handled and leaves no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (cause: unknown): void => {
      unhandled.push(cause);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const { base } = await startHub(0, undefined, {
        episodes: {
          wake: () => Promise.reject(new Error("WAKE_REJECTED")),
          stop: () => Promise.resolve(),
        },
      });
      const repo = await newRepo();
      const factory = await createFactory(base);

      const created = await createCell(base, factory.id, { repo, charterText: "# charter\n" });

      expect(created.status).toBe(201);
      expect(aCellBody(created.body).state).toBe("READY");
      // An unhandled rejection is reported once the microtask queue drains; a macrotask turn sees it.
      await new Promise((settle) => setImmediate(settle));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("a landing that finishes after the episode service stopped still answers 201 and starts no episode", async () => {
    const db = await newDb();
    const runs: RunRequest[] = [];
    const episodes = createForemanEpisodeService({
      db,
      runner: {
        run: (request) => {
          runs.push(request);
          return Promise.resolve({ ok: true, stdout: "", stderr: "" });
        },
      },
      headlessArgs: ["--profile", "headless", "--json", "-"],
    });
    await episodes.stop();
    const { base } = await startHub(0, db, { episodes });
    const repo = await newRepo();
    const factory = await createFactory(base);

    const created = await createCell(base, factory.id, { repo, charterText: "# charter\n" });

    expect(created.status).toBe(201);
    expect(aCellBody(created.body).state).toBe("READY");
    // No child, and no Archive row: the stopped service refuses before it spends the wake claim.
    expect(runs).toEqual([]);
    expect(listArchiveEntries(db, factoryId(factory.id))).toEqual([]);
  });

  it("takes the first free pool slice and skips one already leased", async () => {
    const { base, deps } = await startHub();
    const repo = await newRepo();
    const factory = await createFactory(base);

    const first = await createCell(base, factory.id, { repo, charterText: "# charter\n" });
    const second = await createCell(base, factory.id, { repo, charterText: "# charter\n" });

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(sliceOf(deps.db, aCellBody(first.body))).toBe(51_000);
    expect(sliceOf(deps.db, aCellBody(second.body))).toBe(51_010);
  });

  it("refuses a cell for an unknown factory with 404 NOT_FOUND", async () => {
    const { base } = await startHub();

    const refused = await createCell(base, "missing", {
      repo: await newRepo(),
      charterText: "# charter\n",
    });

    expect(refused.status).toBe(404);
    expect(anErrorBody(refused.body).code).toBe("NOT_FOUND");
  });

  it("decodes each route segment once before naming a factory", async () => {
    const { base, deps } = await startHub();
    // The landing fails by design; what the response names is the factory the route matched.
    const repo = await newRepo("node_modules/\n");
    for (const id of ["space id", "a%20b"]) {
      deps.store.putFactory({ id: factoryId(id), name: id, charterPath: null, runState: "running" });
      const created = await send(base, "POST", `/factories/${encodeURIComponent(id)}/cells`, {
        repo,
        charterText: "# charter\n",
      });
      expect(created.status).toBe(409);
      expect(aCellBody(anErrorBody(created.body).details["cell"]).factoryId).toBe(id);
    }

    // A literal `%20` in the id is reachable only through `%2520`, never through `%20`.
    const single = await send(base, "POST", "/factories/a%20b/cells", { repo, charterText: "# charter\n" });
    expect(single.status).toBe(404);
    const malformed = await send(base, "POST", "/factories/%zz/cells", { repo, charterText: "# charter\n" });
    expect(malformed.status).toBe(400);
  });

  it("finds a pending landing by its decoded factory segment", async () => {
    const db = await newDb();
    const { base, deps } = await startHub(0, dbFailingOn(db, "UPDATE leases SET expires_at", 1).db);
    const repo = await newRepo("node_modules/\n");
    const id = factoryId("space id");
    deps.store.putFactory({ id, name: "space", charterPath: null, runState: "running" });

    const refused = await send(base, "POST", `/factories/${encodeURIComponent(id)}/cells`, {
      repo,
      charterText: "# charter\n",
    });
    expect(refused.status).toBe(409);
    const cell = aCellBody(anErrorBody(refused.body).details["cell"]);

    const retried = await send(base, "POST", `/factories/${encodeURIComponent(id)}/cells/${cell.id}/retry`);
    expect(retried.status).toBe(200);
    expect(retried.body).toEqual({ resolved: true });
  });

  it("answers an unknown route with 404", async () => {
    const { base } = await startHub();

    const missing = await send(base, "GET", "/nowhere");

    expect(missing.status).toBe(404);
    expect(anErrorBody(missing.body).code).toBe("NOT_FOUND");
  });

  it("reports a repository that does not ignore .mstar/ as 409 LANDING_FAILED", async () => {
    const { base } = await startHub();
    const repo = await newRepo("node_modules/\n");
    const factory = await createFactory(base);

    const refused = await createCell(base, factory.id, { repo, charterText: "# charter\n" });

    expect(refused.status).toBe(409);
    const error = anErrorBody(refused.body);
    expect(error.code).toBe("LANDING_FAILED");
    expect(aCellBody(error.details["cell"]).state).toBe("CELL_SETUP_FAILED");
    // Rollback finished, so nothing is left to retry.
    expect(record(refused.body)["landing"]).toBeUndefined();
  });

  it("reports a taken port slice as 409 LEASE_REFUSED with the queued cell", async () => {
    const { base } = await startHub();
    const repo = await newRepo();
    const factory = await createFactory(base);
    const first = await createCell(base, factory.id, { repo, charterText: "# charter\n" });
    expect(first.status).toBe(201);

    const refused = await createCell(base, factory.id, {
      repo,
      charterText: "# charter\n",
      basePort: 51_000,
      portCount: 10,
    });

    expect(refused.status).toBe(409);
    const error = anErrorBody(refused.body);
    expect(error.code).toBe("LEASE_REFUSED");
    expect(aCellBody(error.details["cell"]).state).toBe("QUEUED");
  });

  it("reports an incomplete rollback as a pending landing in /status, then retries it", async () => {
    // One failing release: the unwind stops with both reservations still live, and the retry that
    // follows finds a healed store, so the retained handle really finishes the cleanup.
    const db = await newDb();
    const { base, deps } = await startHub(0, dbFailingOn(db, "UPDATE leases SET expires_at", 1).db);
    const repo = await newRepo("node_modules/\n");
    const factory = await createFactory(base);

    const refused = await createCell(base, factory.id, { repo, charterText: "# charter\n" });

    expect(refused.status).toBe(409);
    const body = record(refused.body);
    const error = anErrorBody(refused.body);
    expect(error.code).toBe("LANDING_FAILED");
    // The domain's own cleanup hint names an in-process handle, not a wire operation.
    expect(error.details["cleanup"]).toBeUndefined();
    expect(record(body["landing"])["retryable"]).toBe(true);
    const cell = aCellBody(error.details["cell"]);
    expect(listLeases(deps.db, cell.id).map((lease) => lease.kind)).toEqual(["slot", "port_slice"]);

    // The pending list is the recovery path the response points at.
    const status = await send(base, "GET", "/status");
    const pending = record(status.body)["pending"];
    expect(pending).toEqual([{ factoryId: factory.id, cellId: cell.id, residue: expect.stringContaining("release") }]);

    const retried = await send(base, "POST", `/factories/${factory.id}/cells/${cell.id}/retry`);
    expect(retried.status).toBe(200);
    expect(retried.body).toEqual({ resolved: true });
    // The reservations the handle existed to release are actually gone, and the entry is consumed.
    expect(listLeases(deps.db, cell.id)).toEqual([]);
    expect(record((await send(base, "GET", "/status")).body)["pending"]).toEqual([]);
  });

  it("keeps the pending entry when a retry still cannot finish, and the retry answers truthfully", async () => {
    const db = await newDb();
    const { base, deps } = await startHub(0, dbFailingOn(db, "UPDATE leases SET expires_at").db);
    const repo = await newRepo("node_modules/\n");
    const factory = await createFactory(base);

    const refused = await createCell(base, factory.id, { repo, charterText: "# charter\n" });
    const cell = aCellBody(anErrorBody(refused.body).details["cell"]);

    const retried = await send(base, "POST", `/factories/${factory.id}/cells/${cell.id}/retry`);

    expect(retried.status).toBe(409);
    const body = record(retried.body);
    expect(body["resolved"]).toBe(false);
    expect(anErrorBody(retried.body).code).toBe("LANDING_FAILED");
    expect(record(body["landing"])["retryable"]).toBe(true);
    // Still stranded, still reachable: the entry did not disappear on a failed retry.
    expect(listLeases(deps.db, cell.id).map((lease) => lease.kind)).toEqual(["slot", "port_slice"]);
    expect(record((await send(base, "GET", "/status")).body)["pending"]).toHaveLength(1);
  });

  it("answers 404 when a retry names no pending landing", async () => {
    const { base, deps } = await startHub();

    const retried = await send(base, "POST", "/factories/f1/cells/c1/retry");

    expect(retried.status).toBe(404);
    expect(anErrorBody(retried.body).code).toBe("NOT_FOUND");
    expect(record((await send(base, "GET", "/status")).body)["pending"]).toEqual([]);
    expect(deps.store.listCells()).toEqual([]);
  });

  it("reports the failing CELL_SETUP_FAILED cell when a setup failure cannot roll back", async () => {
    // The setup fails after the worktree exists; its unwind then fails one release, leaving the
    // handle's pre-transition LANDING snapshot as the wrong cell to report.
    const failing = dbFailingOn(await newDb(), "UPDATE leases SET expires_at", 1);
    const { base } = await startHub(0, failing.db);
    const repo = await newRepo("node_modules/\n");
    const factory = await createFactory(base);

    const refused = await createCell(base, factory.id, { repo, charterText: "# charter\n" });

    expect(refused.status).toBe(409);
    const error = anErrorBody(refused.body);
    expect(error.code).toBe("LANDING_FAILED");
    const cell = aCellBody(error.details["cell"]);
    expect(cell.state).toBe("CELL_SETUP_FAILED");
    expect(cell.failureReason).toContain("gitignore_missing_mstar");
    // The recovery handle names the same cell, so both facts agree.
    expect(record((await send(base, "GET", "/status")).body)["pending"]).toEqual([
      { factoryId: factory.id, cellId: cell.id, residue: expect.any(String) },
    ]);
  });

  it("refuses to close when a landing fails during the drain and leaves a pending entry", async () => {
    const failing = dbFailingOn(await newDb(), "UPDATE leases SET expires_at", 1);
    const gate = barrier();
    const { server, base } = await startHub(0, failing.db, { beforeLand: gate.beforeLand });
    const repo = await newRepo("node_modules/\n");
    const factory = await createFactory(base);

    // No await: the landing is parked at the barrier when close() starts, so it cannot finish first.
    const request = createCell(base, factory.id, { repo, charterText: "# charter\n" });
    work.push(request);
    await gate.entered;
    const closing = server.close();
    gate.release();
    await expect(closing).rejects.toThrow(/HUB_PENDING_LANDINGS/);

    // The refusal came after the drain saw the new entry, and the hub still serves recovery.
    const refused = await request;
    const cell = aCellBody(anErrorBody(refused.body).details["cell"]);
    expect((await send(base, "GET", "/health")).status).toBe(200);
    expect(record((await send(base, "GET", "/status")).body)["pending"]).toEqual([
      { factoryId: factory.id, cellId: cell.id, residue: expect.any(String) },
    ]);
  });

  it("refuses to close while a pending landing would be stranded", async () => {
    const db = await newDb();
    const { server, base } = await startHub(0, dbFailingOn(db, "UPDATE leases SET expires_at").db);
    const repo = await newRepo("node_modules/\n");
    const factory = await createFactory(base);

    const refused = await createCell(base, factory.id, { repo, charterText: "# charter\n" });
    const cell = aCellBody(anErrorBody(refused.body).details["cell"]);

    await expect(server.close()).rejects.toThrow(`HUB_PENDING_LANDINGS: ${factory.id}/${cell.id}`);

    // The refusal keeps the hub serving, so the recovery route is still reachable.
    expect((await send(base, "GET", "/health")).status).toBe(200);
    expect(record((await send(base, "GET", "/status")).body)["pending"]).toHaveLength(1);
  });

  it("never advances to the next pool slice when a rollback was incomplete", async () => {
    const db = await newDb();
    // The pool's first slice is already taken, so this landing is refused at the slice, and its
    // slot release fails once: the rollback strands the slot instead of finishing.
    const held = acquireLease(db, {
      kind: "port_slice",
      factoryId: factoryId("holder"),
      cellId: cellId("holder-cell"),
      pid: process.pid,
      basePort: 51_000,
      portCount: 10,
      ttlMs: 60_000,
    });
    expect(held.ok).toBe(true);

    const { base, deps } = await startHub(0, dbFailingOn(db, "UPDATE leases SET expires_at", 1).db);
    const repo = await newRepo();
    const factory = await createFactory(base);

    const refused = await createCell(base, factory.id, { repo, charterText: "# charter\n" });

    // Advancing would have landed the cell on 51_010 and answered 201.
    expect(refused.status).toBe(409);
    expect(anErrorBody(refused.body).code).toBe("LEASE_REFUSED");
    expect(record(record(refused.body)["landing"])["retryable"]).toBe(true);
    const cell = aCellBody(anErrorBody(refused.body).details["cell"]);
    expect(cell.state).toBe("QUEUED");
    // The stuck rollback is registered, so a caller can finish it instead of waiting for expiry.
    expect(record((await send(base, "GET", "/status")).body)["pending"]).toHaveLength(1);
    // No later slice was taken for a cell whose first attempt could not unwind.
    expect(sliceOf(deps.db, cell)).toBeUndefined();
    expect(existsSync(worktreePathFor(repo, factory.id, cell.id))).toBe(false);
  });

  it("answers a busy lease store immediately instead of walking the pool", async () => {
    const real = await newDb();
    // 1 is the slot lease, 2 the port slice: the busy answer must come from the slice.
    const busy = dbBusyOnBegin(real, 2);
    const { base } = await startHub(0, busy.db);
    const repo = await newRepo();
    const factory = await createFactory(base);

    const refused = await createCell(base, factory.id, { repo, charterText: "# charter\n" });

    // Nothing was taken, so the next slice would be refused the same way: this is the answer.
    expect(refused.status).toBe(409);
    const error = anErrorBody(refused.body);
    expect(error.code).toBe("LEASE_REFUSED");
    expect(error.details["reason"]).toBe("waiting_port_slice");
    expect(error.details["busy"]).toBe(true);
    expect(record(refused.body)["landing"]).toBeUndefined();
    // One slot attempt plus one slice attempt; walking the pool would have begun again.
    expect(busy.begins()).toBe(2);
    expect(aCellBody(error.details["cell"]).state).toBe("QUEUED");
    expect(existsSync(worktreePathFor(repo, factory.id, aCellBody(error.details["cell"]).id))).toBe(false);
  });

  it("rejects a present but invalid port slice with 400 CHARTER_INVALID", async () => {
    const { base, deps } = await startHub();
    const repo = await newRepo();
    const factory = await createFactory(base);

    const cases: readonly Record<string, unknown>[] = [
      { repo, charterText: "# charter\n", basePort: "5100", portCount: 10 },
      { repo, charterText: "# charter\n", basePort: 51_000, portCount: 10.5 },
      { repo, charterText: "# charter\n", portCount: 10 },
      { repo, charterText: "# charter\n", basePort: 51_000 },
      { repo, charterText: "# charter\n", basePort: null, portCount: null },
    ];

    for (const body of cases) {
      const refused = await createCell(base, factory.id, body);
      expect(refused.status).toBe(400);
      const error = anErrorBody(refused.body);
      expect(error.code).toBe("CHARTER_INVALID");
      // The malformed value is never echoed back.
      expect(JSON.stringify(error)).not.toContain("5100");
    }

    // Nothing was leased or stored for any of them.
    expect(deps.store.listCells()).toEqual([]);
  });

  it("answers /health", async () => {
    const { base } = await startHub();

    const health = await send(base, "GET", "/health");

    expect(health.status).toBe(200);
    expect(health.body).toEqual({ ok: true });
  });

  it("answers /env with the injected probe report", async () => {
    // Injected, so the report is fixed and no test touches the shared `process.env.PATH`.
    const report: ProbeReport = {
      ok: false,
      probes: [
        { id: "node", status: "pass", version: "24.22.3", found: true, required: "24.22.3" },
        {
          id: "pnpm",
          status: "fail",
          version: null,
          found: false,
          required: "12.21.0",
          reason: { code: "NOT_FOUND", message: "pnpm not found on PATH; >= 12.21.0 required" },
        },
        { id: "hc", status: "pass", version: "0.1.22", found: true, required: "0.1.22" },
        { id: "dsh", status: "reported", version: "0.2.2-rc.5", found: true, required: null },
      ],
    };
    const { base } = await startHub(0, undefined, { probeEnv: async () => report });

    const env = await send(base, "GET", "/env");

    expect(env.status).toBe(200);
    expect(env.body).toEqual(report);
  });

  it("answers /env with a synchronous probe report injected through the seam", async () => {
    // The brief's seam shape: `typeof probeEnvironment`, no promise. The route must still serve it.
    const report: ProbeReport = {
      ok: true,
      probes: [
        { id: "node", status: "pass", version: "24.22.3", found: true, required: "24.22.3" },
        { id: "pnpm", status: "pass", version: "12.21.0", found: true, required: "12.21.0" },
        { id: "hc", status: "pass", version: "0.1.22", found: true, required: "0.1.22" },
        { id: "dsh", status: "reported", version: "0.2.2", found: true, required: null },
      ],
    };
    const { base } = await startHub(0, undefined, { probeEnv: () => report });

    const env = await send(base, "GET", "/env");

    expect(env.status).toBe(200);
    expect(env.body).toEqual(report);
  });

  it("answers /health while a slow probe is still running", async () => {
    const report: ProbeReport = {
      ok: true,
      probes: [
        { id: "node", status: "pass", version: "24.22.3", found: true, required: "24.22.3" },
        { id: "pnpm", status: "pass", version: "12.21.0", found: true, required: "12.21.0" },
        { id: "hc", status: "pass", version: "0.1.22", found: true, required: "0.1.22" },
        { id: "dsh", status: "reported", version: "0.2.2", found: true, required: null },
      ],
    };
    // A probe that only settles when the test says so: the route must not hold the loop for it.
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    barriers.push(release);
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const { base } = await startHub(0, undefined, {
      probeEnv: async () => {
        entered();
        await stalled;
        return report;
      },
    });
    // Launched before the health step so `finally` can always join it: teardown force-closes
    // sockets, and an abandoned `fetch` would reject unhandled.
    const env = send(base, "GET", "/env");
    // Observed from launch and before any wait: a `/env` that settles before the probe is entered
    // (a route error, a reset socket, a teardown) fails here instead of parking the entry wait
    // until the test's own timeout. A settled request is never a successful entry.
    const entryFailure = env.then(() => {
      throw new Error("GET /env settled before the probe was entered");
    });
    try {
      // Wait for the probe to actually start: ordering the two requests proves nothing on its own.
      await Promise.race([started, entryFailure]);
      expect((await send(base, "GET", "/health")).status).toBe(200);
    } finally {
      release();
      // Joined here too; the rejection this carries in the passing case is already reported above.
      await entryFailure.catch(() => undefined);
    }
    expect((await env).body).toEqual(report);
  });

  it("shares one probe batch between concurrent /env requests", async () => {
    const report: ProbeReport = {
      ok: true,
      probes: [
        { id: "node", status: "pass", version: "24.22.3", found: true, required: "24.22.3" },
        { id: "pnpm", status: "pass", version: "12.21.0", found: true, required: "12.21.0" },
        { id: "hc", status: "pass", version: "0.1.22", found: true, required: "0.1.22" },
        { id: "dsh", status: "reported", version: "0.2.2", found: true, required: null },
      ],
    };
    let calls = 0;
    // The batch cannot settle until every request is provably admitted, so no wall-clock wait
    // and no earlier response decides whether the requests overlapped.
    let releaseBatch!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseBatch = resolve;
    });
    barriers.push(releaseBatch);
    const { base, server } = await startHub(0, undefined, {
      probeEnv: async () => {
        calls += 1;
        await held;
        return report;
      },
    });

    /**
     * One connection carrying one `/env`. `expect: 100-continue` is the per-request admission
     * signal: Node writes that interim response in the same step that emits `request`, so
     * receiving it proves this request's handler already ran and joined the batch. A final
     * response cannot stand in for that — one connection serialises its responses, so a second
     * request's reply only appears after the first has settled.
     */
    const sockets: Socket[] = [];
    const open = async (): Promise<{
      admitted: Promise<void>;
      response: Promise<{ status: number; body: unknown }>;
    }> => {
      const socket = new Socket();
      sockets.push(socket);
      const chunks: Buffer[] = [];
      let ended = false;
      let connected = false;
      // A reset emits `error` on the socket itself; with no listener it fails the worker instead
      // of this case. Registered from creation and never removed: `destroy()` does not cancel an
      // already-queued error, so the listener must outlive it for the socket's whole life.
      let failure: Error | undefined;
      // Two readers share a socket here (admission, then the body), so every waiter must be
      // woken: a single slot would let the later wait strand the earlier one until the timeout.
      const waiters = new Set<() => void>();
      const signal = (): void => {
        for (const wake of waiters) wake();
        waiters.clear();
      };
      const onError = (cause: Error): void => {
        failure ??= cause;
        signal();
      };
      socket.on("error", onError);
      socket.on("connect", () => {
        connected = true;
        signal();
      });
      socket.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        signal();
      });
      socket.on("end", () => {
        ended = true;
        signal();
      });
      socket.on("close", () => {
        ended = true;
        signal();
      });
      const text = (): string => Buffer.concat(chunks).toString();
      const until = async (check: (received: string) => boolean, what: string): Promise<void> => {
        while (!check(text())) {
          if (failure) throw new Error(`the connection failed before ${what}`, { cause: failure });
          // A peer that closed first would otherwise park this wait for the whole test timeout.
          if (ended) throw new Error(`the connection ended before ${what}`);
          await new Promise<void>((resolve) => {
            waiters.add(resolve);
          });
        }
      };
      socket.connect(server.port, "127.0.0.1");
      // A refused or reset connect would otherwise park this wait for the whole test timeout.
      await until(() => connected, "the connection");
      // `connection: close` frames the body with EOF, so the reader owns every byte it parses.
      socket.write(
        "GET /env HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: close\r\nexpect: 100-continue\r\n\r\n",
      );
      const response = (async () => {
        await until(() => ended, "the /env response");
        const raw = text();
        // The interim `100 Continue` is not the answer; the last status line before the body is.
        const head = raw.slice(raw.lastIndexOf("HTTP/1.1 ") + 9, raw.lastIndexOf("\r\n\r\n"));
        return { status: Number(head.slice(0, 3)), body: JSON.parse(raw.slice(raw.lastIndexOf("\r\n\r\n") + 4)) };
      })();
      // Awaited below on the passing path; handled here so an earlier failure cannot leave it
      // unhandled.
      void response.catch(() => undefined);
      const admitted = until((received) => received.includes("HTTP/1.1 100 Continue\r\n\r\n"), "/env admission");
      // Same reason as `response`: a reset can reject this before the test starts opening the rest.
      void admitted.catch(() => undefined);
      return { admitted, response };
    };

    try {
      const requests = await Promise.all(Array.from({ length: 5 }, open));
      // Every request admitted, each with its own proof: any one of them could have started a
      // second batch, so the shared count is only read once all five are in.
      await Promise.all(requests.map((request) => request.admitted));
      expect(calls).toBe(1);

      releaseBatch();
      // Each request's own body, parsed from its own connection: no body is left unread.
      for (const request of requests) {
        expect(await request.response).toEqual({ status: 200, body: report });
      }
    } finally {
      // Teardown also releases the batch; releasing here keeps this test's own sockets free.
      releaseBatch();
      // The sockets keep their `error` listeners: `destroy()` leaves an already-queued error to be
      // emitted on a later tick, and detaching here would let it escape the case.
      for (const socket of sockets) socket.destroy();
    }

    expect(calls).toBe(1);

    // A settled batch is cleared: the next request probes again rather than reusing it.
    expect((await send(base, "GET", "/env")).body).toEqual(report);
    expect(calls).toBe(2);
  });

  it("answers /env with the real probe when no seam is injected", async () => {
    const { base } = await startHub();

    const env = await send(base, "GET", "/env");

    expect(env.status).toBe(200);
    const body = record(env.body);
    expect(typeof body["ok"]).toBe("boolean");
    expect((body["probes"] as { id: string }[]).map((entry) => entry.id)).toEqual([
      "node",
      "pnpm",
      "hc",
      "dsh",
    ]);
  });

  it("binds 127.0.0.1 only", async () => {
    const { server } = await startHub();

    // The bound address, not a probe of an endpoint this process does not own: an IPv6 probe can
    // fail for host reasons and cannot show which address the listener actually took.
    expect(server.address).toBe("127.0.0.1");
  });

  it("rejects a second server on the same port with HUB_PORT_OCCUPIED", async () => {
    const { server, base } = await startHub();

    await expect(
      startServer({
        port: server.port,
        deps: {
          store: createStore(),
          bus: createBus(),
          token: TEST_TOKEN,
          db: await newDb(),
          slotCap: 3,
          ttlMs: 60_000,
        },
      }),
    ).rejects.toThrow("HUB_PORT_OCCUPIED");

    // The refused start never displaced the running server.
    expect((await send(base, "GET", "/health")).status).toBe(200);
  });

  it("waits for an in-flight landing and refuses a second request while closing", async () => {
    const gate = barrier();
    const { server, base, deps } = await startHub(0, undefined, { beforeLand: gate.beforeLand });
    const repo = await newRepo();
    const factory = await createFactory(base);

    const pending = createCell(base, factory.id, { repo, charterText: "# charter\n" });
    work.push(pending);
    // The landing is parked at the barrier, so nothing about it can finish behind our back.
    await gate.entered;

    let closed = false;
    const closing = server.close().then(() => {
      closed = true;
    });

    // Admission is fenced inside close(): a later request is refused, and close() has not resolved
    // while the landing is still exactly where the test parked it.
    expect(anErrorBody((await send(base, "GET", "/health")).body).code).toBe("SHUTTING_DOWN");
    expect(closed).toBe(false);
    expect(deps.store.listCells()).toEqual([]);

    gate.release();
    await closing;
    const created = await pending;
    expect(created.status).toBe(201);
    const cell = aCellBody(created.body);
    expect(cell.state).toBe("READY");
    expect(deps.store.listCells()).toEqual([cell]);
  });

  it("settles every overlapping close() call with the same outcome", async () => {
    const gate = barrier();
    const { server, base } = await startHub(0, undefined, { beforeLand: gate.beforeLand });
    const repo = await newRepo();
    const factory = await createFactory(base);

    const pending = createCell(base, factory.id, { repo, charterText: "# charter\n" });
    await gate.entered;

    // Two callers join the same shutdown before the last response finishes: neither may be
    // stranded by the other's arrival.
    const first = server.close();
    const second = server.close();
    gate.release();

    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
    expect((await pending).status).toBe(201);
  });

  it("upgrades a blocked graceful close when a caller forces it", async () => {
    const gate = barrier();
    const { server, base, deps } = await startHub(0, undefined, { beforeLand: gate.beforeLand });
    const repo = await newRepo();
    const factory = await createFactory(base);

    // A forced stop resets this request's socket, so its response may never arrive; teardown only
    // needs it to finish, not to succeed.
    const request = createCell(base, factory.id, { repo, charterText: "# charter\n" }).catch(
      () => undefined,
    );
    work.push(request);
    await gate.entered;

    // A starts a graceful close that is provably blocked on the parked landing.
    let gracefulSettled = false;
    const graceful = server.close().then(() => {
      gracefulSettled = true;
    });
    await Promise.resolve();
    expect(gracefulSettled).toBe(false);

    // B forces. It must not join the blocked attempt passively: the drain is abandoned and the
    // stop completes while the landing is still exactly where the test parked it.
    await server.close(true);
    expect(gracefulSettled).toBe(true);
    await graceful;

    // The parked landing was not silently dropped: releasing it lets the work finish, and its
    // outcome is still applied to the store (a destroyed socket does not cancel the mutation).
    gate.release();
    await request;
    // The parked landing was not cancelled: it ran to completion and its result is in the store.
    await vi.waitFor(() => expect(deps.store.listCells()).toHaveLength(1));
  });

  it("settles a forced close that arrives while the listener is closing", async () => {
    // A stalled request keeps its socket active until the request timeout settles it, so the
    // listener stage can genuinely be in progress when force arrives.
    const { server } = await startHub(0, undefined, { closeDrainTimeoutMs: 2_000 });
    const socket = new Socket();
    socket.on("data", () => undefined);

    try {
      await new Promise<void>((settle) => socket.connect(server.port, "127.0.0.1", settle));
      socket.write(
        "POST /factories HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: keep-alive\r\n" +
          `authorization: Bearer ${TEST_TOKEN}\r\n` +
          "content-type: application/json\r\ncontent-length: 100\r\n\r\n{",
      );
      await new Promise((settle) => setTimeout(settle, 20));

      const graceful = server.close().catch(() => undefined);
      await new Promise((settle) => setTimeout(settle, 20));
      // Force settles regardless of which stage the graceful attempt had reached.
      await expect(server.close(true)).resolves.toBeUndefined();
      await graceful;
    } finally {
      socket.destroy();
    }
  });

  it("bounds the wait for a peer that stops reading", async () => {
    // A tiny drain bound keeps the test fast; the shipped default is 5 s.
    const { server, deps } = await startHub(0, undefined, { closeDrainTimeoutMs: 50 });
    for (let index = 0; index < 20_000; index += 1) {
      deps.store.putFactory({ id: factoryId(`b-${index}`), name: `f-${index}`, charterPath: null, runState: "running" });
    }

    const socket = new Socket();
    socket.on("data", () => undefined);
    await new Promise<void>((settle) => socket.connect(server.port, "127.0.0.1", settle));
    socket.write("GET /status HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n");
    await once(socket, "data");
    // Never resumed: the body cannot finish, so only the bound can release close().
    socket.pause();

    try {
      await expect(server.close()).resolves.toBeUndefined();
    } finally {
      socket.destroy();
    }
  });

  it("delivers a complete response that was still buffered when close() began", async () => {
    const { server, deps } = await startHub();
    // Far larger than any socket buffer: the response cannot finish until the peer reads it.
    const FACTORIES = 200_000;
    for (let index = 0; index < FACTORIES; index += 1) {
      deps.store.putFactory({ id: factoryId(`f-${index}`), name: `factory-${index}`, charterPath: null, runState: "running" });
    }

    const socket = new Socket();
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    try {
      await new Promise<void>((settle) => socket.connect(server.port, "127.0.0.1", settle));
      socket.write("GET /status HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n");
      // Arm the terminal signal before reading anything, so a fast peer cannot fire it early.
      const ended = once(socket, "end");
      // Read the first bytes, then stop: backpressure holds the rest in the server's send buffer.
      await once(socket, "data");
      socket.pause();

      let closed = false;
      const closing = server.close().then(() => {
        closed = true;
      });
      // The buffered response has not finished, so close() is provably still waiting.
      expect(closed).toBe(false);

      socket.resume();
      await closing;
      await ended;

      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw.slice(raw.indexOf("\r\n\r\n") + 4);
      // The full body arrived, not a truncated prefix: it parses, and the count is the whole store.
      const parsed = JSON.parse(body) as { factories: unknown[] };
      expect(parsed.factories).toHaveLength(FACTORIES);
    } finally {
      socket.destroy();
    }
  });

  it("reports the residue of the step a retry actually stopped on", async () => {
    // The first attempt cannot undo the worktree; heal that, and the lease release fails instead.
    // The pending entry must follow the retry rather than repeat its first failure forever.
    const switching = dbFailingWhile(await newDb());
    const { base } = await startHub(0, switching.db);
    const repo = await newRepo("node_modules/\n");
    const factory = await createFactory(base);

    // The mount release fails first; the next attempt gets past it and the worktree removal fails.
    switching.failOn("DELETE FROM mounts");
    const refused = await createCell(base, factory.id, { repo, charterText: "# charter\n" });
    const cell = aCellBody(anErrorBody(refused.body).details["cell"]);
    const first = record(record(refused.body)["landing"])["residue"];
    expect(String(first)).toContain("release mount");

    // A different outstanding step now: the status must name the current one, not the first.
    switching.failOn("UPDATE leases SET expires_at");
    const retried = await send(base, "POST", `/factories/${factory.id}/cells/${cell.id}/retry`);
    expect(retried.status).toBe(409);
    const second = record(record(retried.body)["landing"])["residue"];
    expect(second).not.toBe(first);
    expect(String(second)).toContain("release");

    const status = await send(base, "GET", "/status");
    const pending = record(status.body)["pending"];
    expect(record((pending as unknown[])[0])["residue"]).toBe(second);

    // Heal the remaining blocker so the teardown's recovery route can finish this landing.
    switching.failOn(undefined);
    const healed = await send(base, "POST", `/factories/${factory.id}/cells/${cell.id}/retry`);
    expect(healed.status).toBe(200);
  });

  it("rejects a relative repo path with 400 CHARTER_INVALID", async () => {
    const { base } = await startHub();
    const factory = await createFactory(base);

    const refused = await createCell(base, factory.id, { repo: "relative/path", charterText: "# c\n" });

    expect(refused.status).toBe(400);
    expect(anErrorBody(refused.body).code).toBe("CHARTER_INVALID");
  });

  it("rejects an out-of-range port slice with 400 before leasing anything", async () => {
    const { base, deps } = await startHub();
    const repo = await newRepo();
    const factory = await createFactory(base);

    for (const body of [
      { repo, charterText: "# c\n", basePort: 0, portCount: 10 },
      { repo, charterText: "# c\n", basePort: 70_000, portCount: 10 },
      { repo, charterText: "# c\n", basePort: 51_000, portCount: 0 },
      { repo, charterText: "# c\n", basePort: 65_530, portCount: 10 },
    ]) {
      const refused = await createCell(base, factory.id, body);
      expect(refused.status).toBe(400);
      expect(anErrorBody(refused.body).code).toBe("CHARTER_INVALID");
    }

    // No lease was taken by any refused request.
    const rows = deps.db.connection.prepare("SELECT lease_id FROM leases").all();
    expect(rows).toEqual([]);
  });

  it("refuses an oversized body with 400 instead of buffering it", async () => {
    const { server, base } = await startHub();
    const factory = await createFactory(base);
    // Just past the Hub's 1 MiB cap: the client stops writing there, so the refusal is readable.
    const payload = JSON.stringify({ repo: "/tmp", charterText: "x".repeat(1024 * 1024 + 64 * 1024) });

    const socket = new Socket();
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    await new Promise<void>((settle) => socket.connect(server.port, "127.0.0.1", settle));
    socket.write(
      `POST /factories/${factory.id}/cells HTTP/1.1\r\nhost: 127.0.0.1\r\n` +
        `authorization: Bearer ${TEST_TOKEN}\r\n` +
        `content-type: application/json\r\nconnection: close\r\n` +
        `content-length: ${Buffer.byteLength(payload)}\r\n\r\n`,
    );
    socket.write(payload);
    await once(socket, "end").catch(() => undefined);

    const raw = Buffer.concat(chunks).toString("utf8");
    expect(raw).toContain("400");
    expect(raw).toContain("CHARTER_INVALID");
    socket.destroy();
  });

  it("answers an array body as not-an-object", async () => {
    const { base } = await startHub();

    const refused = await send(base, "POST", "/factories", []);

    expect(refused.status).toBe(400);
    expect(anErrorBody(refused.body).code).toBe("CHARTER_INVALID");
    expect(String(record(record(refused.body)["error"])["message"])).toContain("must be an object");
  });

  it("keeps the worktree on disk when the server closes", async () => {
    const { server, base } = await startHub();
    const repo = await newRepo();
    const factory = await createFactory(base);
    const created = await createCell(base, factory.id, { repo, charterText: "# charter\n" });
    const cell = aCellBody(created.body);

    await server.close();

    expect(existsSync(worktreePathFor(repo, factory.id, cell.id))).toBe(true);
  });
});

describe("hub http auth", () => {
  it("gates all three mutating routes on the bearer", async () => {
    const { base } = await startHub();
    const factory = await createFactory(base);

    for (const path of [
      "/factories",
      `/factories/${factory.id}/cells`,
      `/factories/${factory.id}/cells/c1/retry`,
    ]) {
      const refused = await send(base, "POST", path, { name: "factory-1" }, { token: null });

      expect(refused.status).toBe(401);
      expect(anErrorBody(refused.body)).toEqual({ code: "UNAUTHORIZED", details: {} });
    }
  });

  it("answers a wrong token with the identical body a missing one gets", async () => {
    const { base } = await startHub();

    const missing = await send(base, "POST", "/factories", { name: "factory-1" }, { token: null });
    const wrong = await send(
      base,
      "POST",
      "/factories",
      { name: "factory-1" },
      { token: "not-the-token" },
    );

    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual(missing.body);
  });

  it("refuses a foreign origin even with the right bearer", async () => {
    const { base } = await startHub();

    for (const origin of ["http://evil.example", "null"]) {
      const refused = await send(base, "POST", "/factories", { name: "factory-1" }, { origin });

      expect(refused.status).toBe(403);
      expect(anErrorBody(refused.body)).toEqual({ code: "ORIGIN_REFUSED", details: {} });
    }
  });

  it("accepts an allowlisted origin with the bearer", async () => {
    const { base } = await startHub();

    const created = await send(base, "POST", "/factories", { name: "factory-1" }, {
      origin: "http://localhost:4270",
    });

    expect(created.status).toBe(201);
    expect(aFactoryBody(created.body).name).toBe("factory-1");
  });

  it("leaves the read routes open", async () => {
    const { base } = await startHub();

    for (const path of ["/health", "/status", "/env"]) {
      expect((await send(base, "GET", path, undefined, { token: null })).status).toBe(200);
    }
  });

  it("refuses an unauthenticated POST before it reads the body or touches the store", async () => {
    const { base, deps } = await startHub();

    // An array body is refused as not-an-object once read; 401 proves the gate ran first.
    const refused = await send(base, "POST", "/factories", [], { token: null });

    expect(anErrorBody(refused.body).code).toBe("UNAUTHORIZED");
    expect(deps.store.listFactories()).toEqual([]);
  });
});

describe("hub websocket shutdown", () => {
  it("closes websocket clients with 1001 and resolves after they are gone", async () => {
    const { server } = await startHub();
    const socket = await openSocket(server, "/ws/hub/summary");
    const code = closeCode(socket);

    await server.close();

    expect(await code).toBe(1001);
    expect(socket.readyState).toBe(WebSocket.CLOSED);
  });

  it("terminates websocket clients immediately when forced", async () => {
    const { server } = await startHub();
    const socket = await openSocket(server, "/ws/hub/summary");
    const code = closeCode(socket);

    await server.close(true);

    expect(await code).toBe(1006);
  });

  it("retires a paused subscriber when its write crosses the fan-out bound", async () => {
    const observed = observedBus();
    const { server, deps } = await startHub(0, undefined, {
      bus: observed.bus,
      maxBufferedBytes: 64 * 1024,
      closeGraceMs: 200,
    });
    const peer = await pausedUpgrade(server);
    const send = vi.spyOn(WebSocket.prototype, "send");
    const close = vi.spyOn(WebSocket.prototype, "close");
    const event: BusEvent = {
      type: "factory.created",
      factory: {
        id: factoryId("f-1"),
        name: "x".repeat(4 * 1024 * 1024),
        charterPath: null,
        runState: "running",
      },
    };

    try {
      deps.bus.emit(event);
      // The crossing write is the peer's last: the second event is never sent.
      deps.bus.emit(event);

      await vi.waitFor(() => expect(close).toHaveBeenCalledWith(1008));
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      send.mockRestore();
      close.mockRestore();
    }

    const startedAt = Date.now();
    await expect(server.close()).resolves.toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(observed.live()).toBe(0);
    peer.socket.destroy();
  });

  it("bounds a graceful close behind a peer that never answers the close frame", async () => {
    const observed = observedBus();
    const { server } = await startHub(0, undefined, { bus: observed.bus, closeGraceMs: 200 });
    const peer = await pausedUpgrade(server);

    const startedAt = Date.now();
    await expect(server.close()).resolves.toBeUndefined();

    // The HTTP drain bound (5 s) plus the WebSocket grace plus a second of slack.
    expect(Date.now() - startedAt).toBeLessThan(5_000 + 200 + 1_000);
    expect(observed.live()).toBe(0);
    peer.socket.destroy();
  });

  it("refuses an upgrade while closing and leaves no socket behind", async () => {
    const hold = barrier();
    const { base, server } = await startHub(0, undefined, { beforeLand: hold.beforeLand });
    const factory = await createFactory(base);
    const landing = createCell(base, factory.id, {
      repo: await newRepo(),
      charterText: "# charter\n",
    });
    await hold.entered;

    const closing = server.close();
    const refused = await refusedUpgrade(server, "/ws/hub/summary");

    hold.release();
    await landing;
    await closing;

    expect(refused).toBe("Unexpected server response: 503");
    // The listener is gone, so the refused upgrade left no socket or watcher behind.
    const after = await refusedUpgrade(server, "/ws/hub/summary");
    expect(after.includes("ECONNREFUSED")).toBe(true);
  });
});

describe("hub websocket subscription lifecycle", () => {
  it("subscribes once the listener owns the port and disposes when close resolves", async () => {
    const observed = observedBus();
    const { server } = await startHub(0, undefined, { bus: observed.bus });
    expect(observed.live()).toBe(1);

    let liveAtResolve: number | undefined;
    await server.close().then(() => {
      liveAtResolve = observed.live();
    });

    expect(liveAtResolve).toBe(0);
  });

  it("disposes the subscription on a forced close", async () => {
    const observed = observedBus();
    const { server } = await startHub(0, undefined, { bus: observed.bus });

    let liveAtResolve: number | undefined;
    await server.close(true).then(() => {
      liveAtResolve = observed.live();
    });

    expect(liveAtResolve).toBe(0);
  });

  it("subscribes nothing when the port is already bound", async () => {
    const first = await startHub();
    const observed = observedBus();

    await expect(
      startServer({
        port: first.server.port,
        deps: {
          store: createStore(),
          bus: observed.bus,
          token: TEST_TOKEN,
          db: await newDb(),
          slotCap: 3,
          ttlMs: 60_000,
        },
      }),
    ).rejects.toThrow("HUB_PORT_OCCUPIED");

    expect(observed.live()).toBe(0);
  });

  it("keeps the subscription and its clients when a graceful close is refused", async () => {
    const observed = observedBus();
    const db = await newDb();
    const { base, server, deps } = await startHub(
      0,
      dbFailingOn(db, "UPDATE leases SET expires_at").db,
      { bus: observed.bus },
    );
    const factory = await createFactory(base);
    const socket = await openSocket(server, "/ws/hub/summary");
    const frame = new Promise<Record<string, unknown>>((settle) =>
      socket.once("message", (data) => settle(JSON.parse(String(data)) as Record<string, unknown>)),
    );

    const refused = await createCell(base, factory.id, {
      repo: await newRepo("node_modules/\n"),
      charterText: "# charter\n",
    });
    expect(refused.status).toBe(409);

    await expect(server.close()).rejects.toThrow("HUB_PENDING_LANDINGS");
    expect(observed.live()).toBe(1);

    // The still-connected client receives an event emitted after the refusal.
    deps.bus.emit({ type: "factory.created", factory });
    expect(record((await frame)["event"])).toMatchObject({ type: "factory.created" });
  });
});

describe("hub sign-in routes", () => {
  const ATTEMPT = "attempt-01";
  const URL = "https://chat.deepseek.com/authorize";
  const DSH_ID = "0f7c2c1e-1d3a-4f5b-8a6d-2c3b4a5d6e7f";

  /** A managed home whose executable canonicalizes inside it, as the service verifies pre-spawn. */
  function managedSigninHome(): SigninRuntime {
    const path = realpathSync(mkdtempSync(join(tmpdir(), "mstar-signin-")));
    stateDirs.push(path);
    mkdirSync(join(path, "runtime"));
    const executable = join(path, "runtime", "bin.js");
    writeFileSync(executable, "");
    const stats = statSync(path);
    return { executable, node: process.execPath, dshHome: { path, dev: stats.dev, ino: stats.ino } };
  }

  interface SigninChild {
    readonly child: TreeChild;
    readonly frames: string[];
    readonly push: (line: string) => void;
    readonly end: (code: number | null) => void;
  }

  /** A supervised child stand-in: each protocol line reaches the real collector synchronously. */
  function signinChild(options: TreeOptions): SigninChild {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const frames: string[] = [];
    let reaped = false;
    let settle: (exit: TreeExit) => void = () => undefined;
    const exited = new Promise<TreeExit>((resolve) => {
      settle = resolve;
    });
    const end = (code: number | null): void => {
      if (reaped) return;
      reaped = true;
      settle({ code, signal: null });
    };
    const child: TreeChild = {
      pid: 0,
      stdout,
      stderr,
      stdin: {
        write(text: string, callback?: (error?: Error | null) => void): boolean {
          frames.push(...text.split("\n").filter((line) => line.length > 0));
          callback?.();
          return true;
        },
      } as unknown as TreeChild["stdin"],
      exited,
      deadline: { expired: false },
      spawnError: undefined,
      descendantsAtLeaderExit: "gone",
      outputForced: false,
      get exitedObserved() {
        return reaped;
      },
      get aborted() {
        return options.signal?.aborted === true;
      },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      terminate: () => end(null),
      forceClose: () => end(null),
    };
    options.signal?.addEventListener("abort", () => end(null));
    return { child, frames, push: (line) => stdout.emit("data", Buffer.from(`${line}\n`)), end };
  }

  interface SigninHub {
    readonly hub: Hub;
    readonly service: SigninService;
    readonly children: SigninChild[];
    readonly attempts: Extract<BusEvent, { type: "signin.attempt" }>[];
  }

  /** The real service over the real routes and bus, with the spawn boundary faked. */
  async function signinHub(): Promise<SigninHub> {
    const bus = createBus();
    const attempts: SigninHub["attempts"] = [];
    bus.on("signin.attempt", (event) => attempts.push(event));
    const children: SigninChild[] = [];
    const service = createSigninService({
      ...managedSigninHome(),
      assert: async () => ({ ok: true, version: "0.2.3-alpha.3", profiles: [{ id: "console", ok: true }], violations: [] }),
      launch: (_command, _args, options) => {
        const made = signinChild(options);
        children.push(made);
        return made.child;
      },
      emit: (attempt) => bus.emit({ type: "signin.attempt", ...attempt }),
    });
    return { hub: await startHub(0, undefined, { bus, signin: service }), service, children, attempts };
  }

  const snapshot = (phase: string, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ type: "snapshot", state: { attempt: { id: DSH_ID, phase, ...extra } } });

  /**
   * The routes own the status mapping, so each test states what the service answered.
   */
  function aSignin(overrides: Partial<SigninService> = {}): SigninService {
    return {
      start: (attemptId) => ({ ok: true, attempt: { attemptId, status: "starting" } }),
      cancel: (attemptId) => ({ ok: true, attempt: { attemptId, status: "cancelling" } }),
      current: () => null,
      isStopped: () => false,
      stop: async () => undefined,
      ...overrides,
    };
  }

  it("answers 202 with the starting attempt and passes the caller's id through", async () => {
    const starts: string[] = [];
    const { base } = await startHub(0, undefined, {
      signin: aSignin({
        start: (attemptId) => {
          starts.push(attemptId);
          return { ok: true, attempt: { attemptId, status: "starting" } };
        },
      }),
    });

    const started = await send(base, "POST", "/signin", { attemptId: ATTEMPT });

    expect(started.status).toBe(202);
    expect(started.body).toEqual({ attempt: { attemptId: ATTEMPT, status: "starting" } });
    expect(starts).toEqual([ATTEMPT]);
  });

  it("refuses a malformed attempt id with 400 BAD_REQUEST and never reaches the service", async () => {
    const starts: string[] = [];
    const { base } = await startHub(0, undefined, {
      signin: aSignin({
        start: (attemptId) => {
          starts.push(attemptId);
          return { ok: false, code: "BAD_REQUEST" };
        },
      }),
    });

    for (const attemptId of ["short", "has space", 42, undefined]) {
      const refused = await send(base, "POST", "/signin", { attemptId });

      expect([attemptId, refused.status, anErrorBody(refused.body).code]).toEqual([attemptId, 400, "BAD_REQUEST"]);
    }
    expect(starts).toEqual([]);
  });

  it("answers 409 SIGNIN_BUSY with the attempt already active", async () => {
    const active: SigninAttempt = { attemptId: "attempt-00", status: "awaiting_browser", authorizeUrl: URL };
    const { base } = await startHub(0, undefined, {
      signin: aSignin({ start: () => ({ ok: false, code: "SIGNIN_BUSY", attempt: active }) }),
    });

    const refused = await send(base, "POST", "/signin", { attemptId: ATTEMPT });

    expect(refused.status).toBe(409);
    expect(anErrorBody(refused.body)).toEqual({ code: "SIGNIN_BUSY", details: { attempt: active } });
  });

  it("answers 503 SIGNIN_UNAVAILABLE when no managed runtime is handed over", async () => {
    const { base } = await startHub();

    const refused = await send(base, "POST", "/signin", { attemptId: ATTEMPT });

    expect(refused.status).toBe(503);
    expect(anErrorBody(refused.body).code).toBe("SIGNIN_UNAVAILABLE");
  });

  it("answers 503 SHUTTING_DOWN while the service is stopping", async () => {
    const { base } = await startHub(0, undefined, {
      signin: aSignin({
        start: () => ({ ok: false, code: "SHUTTING_DOWN" }),
        cancel: () => ({ ok: false, code: "SHUTTING_DOWN" }),
      }),
    });

    for (const path of ["/signin", "/signin/cancel"]) {
      const refused = await send(base, "POST", path, { attemptId: ATTEMPT });
      expect([path, refused.status, anErrorBody(refused.body).code]).toEqual([path, 503, "SHUTTING_DOWN"]);
    }
  });

  it("answers 202 cancelling and refuses a stale id with 409 SIGNIN_NOT_ACTIVE", async () => {
    const { base } = await startHub(0, undefined, {
      signin: aSignin({
        cancel: (attemptId) =>
          attemptId === ATTEMPT
            ? { ok: true, attempt: { attemptId, status: "cancelling" } }
            : { ok: false, code: "SIGNIN_NOT_ACTIVE" },
      }),
    });

    const cancelled = await send(base, "POST", "/signin/cancel", { attemptId: ATTEMPT });
    expect(cancelled.status).toBe(202);
    expect(cancelled.body).toEqual({ attempt: { attemptId: ATTEMPT, status: "cancelling" } });

    const stale = await send(base, "POST", "/signin/cancel", { attemptId: "attempt-02" });
    expect(stale.status).toBe(409);
    expect(anErrorBody(stale.body)).toEqual({ code: "SIGNIN_NOT_ACTIVE", details: { attemptId: "attempt-02" } });
  });

  it("reports the current attempt and why sign-in is unavailable", async () => {
    const active: SigninAttempt = { attemptId: ATTEMPT, status: "awaiting_browser", authorizeUrl: URL };
    const withRuntime = await startHub(0, undefined, { signin: aSignin({ current: () => active }) });

    const read = await send(withRuntime.base, "GET", "/signin");
    expect(read.status).toBe(200);
    expect(read.body).toEqual({ available: true, attempt: active });

    const without = await startHub();
    const unavailable = await send(without.base, "GET", "/signin");
    expect(unavailable.status).toBe(200);
    expect(unavailable.body).toEqual({ available: false, reason: "RUNTIME_UNAVAILABLE", attempt: null });

    expect((await send(without.base, "GET", "/signin", undefined, { token: null })).status).toBe(401);
  });

  it("reports SHUTTING_DOWN on the read path while the service is stopped but the hub serves", async () => {
    const last: SigninAttempt = { attemptId: ATTEMPT, status: "cancelled" };
    // While the listener is closing every request answers 503; this is the
    // state a refused close leaves behind, where the Hub serves again.
    const { base } = await startHub(0, undefined, {
      signin: aSignin({ current: () => last, isStopped: () => true }),
    });
    const read = await send(base, "GET", "/signin");
    expect(read.status).toBe(200);
    expect(read.body).toEqual({ available: false, reason: "SHUTTING_DOWN", attempt: last });
  });

  it("keeps the read surface and the commands consistent after a failed reclaim", async () => {
    const last: SigninAttempt = { attemptId: ATTEMPT, status: "cancelled" };
    let stops = 0;
    let stopped = false;
    const { base, server } = await startHub(0, undefined, {
      signin: aSignin({
        current: () => last,
        isStopped: () => stopped,
        start: () => ({ ok: false, code: stopped ? "SHUTTING_DOWN" : "SIGNIN_BUSY" }),
        stop: async () => {
          stops += 1;
          // Production marks the service stopped before the join; only the first close cannot join,
          // so the teardown's forced close still releases the fixture.
          stopped = true;
          if (stops === 1) {
            throw new Error(`SIGNIN_TREE_UNRECLAIMED: attempt ${ATTEMPT} left a alive tree after reclaim`);
          }
        },
      }),
    });

    await expect(server.close()).rejects.toThrow(/^SIGNIN_TREE_UNRECLAIMED/);
    // The hub keeps serving after the refused close: both surfaces must agree that it stopped.
    const read = await send(base, "GET", "/signin");
    expect(read.body).toEqual({ available: false, reason: "SHUTTING_DOWN", attempt: last });
    const start = await send(base, "POST", "/signin", { attemptId: ATTEMPT });
    expect([start.status, anErrorBody(start.body).code]).toEqual([503, "SHUTTING_DOWN"]);
  });

  it("gates both commands on the origin and the bearer before the body or the service", async () => {
    const calls: string[] = [];
    const { base } = await startHub(0, undefined, {
      signin: aSignin({
        start: (attemptId) => {
          calls.push(`start:${attemptId}`);
          return { ok: true, attempt: { attemptId, status: "starting" } };
        },
        cancel: (attemptId) => {
          calls.push(`cancel:${attemptId}`);
          return { ok: true, attempt: { attemptId, status: "cancelling" } };
        },
      }),
    });

    for (const path of ["/signin", "/signin/cancel"]) {
      // An array body is refused as not-an-object once read; the auth refusal proves it was not.
      const unauthorized = await send(base, "POST", path, [ATTEMPT], { token: null });
      expect([path, unauthorized.status, anErrorBody(unauthorized.body).code]).toEqual([path, 401, "UNAUTHORIZED"]);

      const foreign = await send(base, "POST", path, [ATTEMPT], { origin: "http://evil.example" });
      expect([path, foreign.status, anErrorBody(foreign.body).code]).toEqual([path, 403, "ORIGIN_REFUSED"]);
    }
    expect(calls).toEqual([]);
  });

  it("stops sign-in after in-flight requests settle and before the summary client closes", async () => {
    const order: string[] = [];
    let release!: () => void;
    let admitted!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      admitted = resolve;
    });
    const { base, server } = await startHub(0, undefined, {
      signin: aSignin({
        stop: async (force?: boolean) => {
          order.push(`stop:${force === true}`);
        },
      }),
      beforeLand: async () => {
        admitted();
        order.push("landing");
        await held;
      },
    });
    const repo = await newRepo();
    const factory = await createFactory(base);
    const socket = await openSocket(server, "/ws/hub/summary");
    const closed = closeCode(socket).then((code) => {
      order.push(`ws:${code}`);
      return code;
    });

    const landing = send(base, "POST", `/factories/${factory.id}/cells`, { repo, charterText: "# charter\n" });
    await entered;
    const closing = server.close();
    // The admission gate and the in-flight set are both live; the sign-in service is not touched.
    expect(order).toEqual(["landing"]);

    release();
    expect((await landing).status).toBe(201);
    await closing;
    expect(await closed).toBe(1001);
    expect(order).toEqual(["landing", "stop:false", "ws:1001"]);
  });

  it("forces sign-in stop when the close is forced", async () => {
    const stops: (boolean | undefined)[] = [];
    const { server } = await startHub(0, undefined, {
      signin: aSignin({
        stop: async (force?: boolean) => {
          stops.push(force);
        },
      }),
    });

    await server.close(true);

    expect(stops).toEqual([true]);
  });

  it("fails the close when sign-in cannot prove a verified reclaim", async () => {
    let stops = 0;
    const { server } = await startHub(0, undefined, {
      signin: aSignin({
        stop: async () => {
          stops += 1;
          // Only the first close sees the unreclaimed tree; the teardown's forced close joins.
          if (stops === 1) {
            throw new Error("SIGNIN_TREE_UNRECLAIMED: attempt attempt-01 left a live tree after reclaim");
          }
        },
      }),
    });

    await expect(server.close()).rejects.toThrow(/^SIGNIN_TREE_UNRECLAIMED/);
    expect(stops).toBe(1);
  });

  it("keeps a token-shaped protocol value off every sign-in body, bus frame and summary frame", async () => {
    const grant = "grant-fixture-4d7a91c2";
    const apiKey = "sk-fixture-8e2b6f30";
    const { hub, children, attempts } = await signinHub();
    // The summary socket sees the transport frame: the bus payload plus its `seq` envelope.
    const summary = await openSocket(hub.server, "/ws/hub/summary");
    const frames: string[] = [];
    summary.on("message", (data) => frames.push(String(data)));

    const started = await send(hub.base, "POST", "/signin", { attemptId: ATTEMPT });
    expect(started.status).toBe(202);
    await vi.waitFor(() => expect(children).toHaveLength(1));
    const child = children[0]!;
    // The child's protocol and envelope carry token-shaped fields the Hub must drop.
    child.push(
      JSON.stringify({
        type: "snapshot",
        state: { attempt: { id: DSH_ID, phase: "waiting-browser", authorizeUrl: URL, accessToken: grant, apiKey } },
        secrets: { grant, apiKey },
      }),
    );
    await vi.waitFor(() => expect(attempts).toHaveLength(2));

    const read = await send(hub.base, "GET", "/signin");
    const cancelled = await send(hub.base, "POST", "/signin/cancel", { attemptId: ATTEMPT });
    child.push(snapshot("cancelled"));
    child.end(2);
    await vi.waitFor(() => expect(attempts.at(-1)?.status).toBe("cancelled"));
    await vi.waitFor(() => expect(frames.at(-1)).toContain('"status":"cancelled"'));

    const surfaces = JSON.stringify([started.body, read.body, cancelled.body, attempts, frames]);
    for (const needle of [grant, apiKey, DSH_ID, ".credentials"]) expect(surfaces).not.toContain(needle);
    // The card's only URL surface is the authorize URL dsh published; the dsh attempt id travels
    // on the child's own stdin, written by the cancel, and nowhere else.
    expect(JSON.stringify(read.body)).toContain(URL);
    expect(frames.some((frame) => frame.includes(URL))).toBe(true);
    expect(child.frames).toEqual(["start", `cancel ${DSH_ID}`]);
    summary.close();
  });

  it("joins the sign-in tree on both close modes", async () => {
    const waiting = snapshot("waiting-browser", { authorizeUrl: URL });

    const graceful = await signinHub();
    await send(graceful.hub.base, "POST", "/signin", { attemptId: ATTEMPT });
    await vi.waitFor(() => expect(graceful.children).toHaveLength(1));
    graceful.children[0]!.push(waiting);
    await vi.waitFor(() => expect(graceful.attempts.at(-1)?.status).toBe("awaiting_browser"));
    const closing = graceful.hub.server.close();
    await vi.waitFor(() => expect(graceful.children[0]!.frames).toContain(`cancel ${DSH_ID}`));
    graceful.children[0]!.push(snapshot("cancelled"));
    graceful.children[0]!.end(2);
    await closing;
    expect(graceful.children[0]!.child.exitedObserved).toBe(true);
    expect(graceful.attempts.at(-1)).toEqual({ type: "signin.attempt", attemptId: ATTEMPT, status: "cancelled" });
    expect(graceful.service.start("attempt-02")).toEqual({ ok: false, code: "SHUTTING_DOWN" });

    const forced = await signinHub();
    await send(forced.hub.base, "POST", "/signin", { attemptId: ATTEMPT });
    await vi.waitFor(() => expect(forced.children).toHaveLength(1));
    forced.children[0]!.push(waiting);
    await vi.waitFor(() => expect(forced.attempts.at(-1)?.status).toBe("awaiting_browser"));
    await forced.hub.server.close(true);
    expect(forced.children[0]!.child.exitedObserved).toBe(true);
    expect(forced.attempts.at(-1)).toEqual({ type: "signin.attempt", attemptId: ATTEMPT, status: "cancelled" });
    expect(forced.service.current()).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
  });

  it("fails the close when sign-in cannot verify its tree", async () => {
    let calls = 0;
    const hub = await startHub(0, undefined, {
      signin: aSignin({
        stop: async () => {
          calls += 1;
          // The first join cannot prove the tree is gone; the retry after a forced escalation can.
          if (calls === 1) {
            throw new Error(`SIGNIN_TREE_UNRECLAIMED: attempt ${ATTEMPT} left a alive tree after reclaim`);
          }
        },
      }),
    });
    // The close is not "joined" while the tree may still run: the failure reaches the caller.
    await expect(hub.server.close()).rejects.toThrow(/^SIGNIN_TREE_UNRECLAIMED: attempt attempt-01 left a alive tree/);
    expect(calls).toBe(1);
  });
});

describe("hub foreman timeline route", () => {
  const AT = "2026-12-05T09:00:00.000Z";

  function append(db: LeaseDb, factory: Factory, kind: ArchiveKind, text: string): void {
    appendArchiveEntry(db, {
      factoryId: factory.id,
      wakeId: "wake-1",
      attempt: 1,
      kind,
      occurredAt: AT,
      text,
    });
  }

  it("refuses GET /foreman/timeline without the bearer", async () => {
    const { base } = await startHub();

    const refused = await send(base, "GET", "/foreman/timeline", undefined, { token: null });

    expect(refused.status).toBe(401);
    expect(anErrorBody(refused.body)).toEqual({ code: "UNAUTHORIZED", details: {} });
  });

  it("refuses a foreign origin on GET /foreman/timeline even with the bearer", async () => {
    const { base } = await startHub();

    const refused = await send(base, "GET", "/foreman/timeline", undefined, { origin: "http://evil.example" });

    expect(refused.status).toBe(403);
    expect(anErrorBody(refused.body)).toEqual({ code: "ORIGIN_REFUSED", details: {} });
  });

  it("answers 404 NOT_FOUND for GET /foreman/timeline with no factory", async () => {
    const { base } = await startHub();

    const missing = await send(base, "GET", "/foreman/timeline");

    expect(missing.status).toBe(404);
    expect(anErrorBody(missing.body).code).toBe("NOT_FOUND");
  });

  it("answers the factory name and its records in ascending sequence order", async () => {
    const { base, deps } = await startHub();
    const factory = await createFactory(base);
    append(deps.db, factory, "event", EVENT_TEXT);
    append(deps.db, factory, "reply", "the cell is ready");
    append(deps.db, factory, "outcome", OUTCOME_SEALED);

    const read = await send(base, "GET", "/foreman/timeline");

    expect(read.status).toBe(200);
    expect(record(read.body)).toEqual({
      factoryName: factory.name,
      records: [
        { sequence: 1, occurred_at: AT, kind: "event", summary: EVENT_TEXT },
        { sequence: 2, occurred_at: AT, kind: "reply", summary: 'foreman reply: "the cell is ready"' },
        { sequence: 3, occurred_at: AT, kind: "outcome", summary: OUTCOME_SEALED },
      ],
    });
  });

  it("answers an empty records array for a factory without rows", async () => {
    const { base } = await startHub();
    const factory = await createFactory(base);

    const read = await send(base, "GET", "/foreman/timeline");

    expect(read.status).toBe(200);
    expect(record(read.body)).toEqual({ factoryName: factory.name, records: [] });
  });

  it("carries the closed carrier outcome and its alarm on the authenticated read", async () => {
    const alarm: AlarmProjection = {
      alarmId: "alarm-1",
      factoryId: factoryId("placeholder"),
      type: "ESCALATE_ALARM",
      code: "CARRIER_UNAVAILABLE",
      reasonCode: "CARRIER_UNAVAILABLE",
      message: "The factory action carrier is unavailable.",
      state: "open",
      occurrenceId: "wake-1:1",
      intentId: null,
      createdAt: AT,
      acknowledgedAt: null,
      acknowledgedBy: null,
    };
    const access: AlarmAccess = {
      list: () => ok({ alarms: [], next: null }),
      acknowledge: () => err("NOT_FOUND", "not used", {}),
      findCarrier: (_factoryId, attemptId) =>
        ok(attemptId === "wake-1:1" ? { ...alarm, factoryId: _factoryId } : null),
    };
    const { base, deps } = await startHub(0, undefined, { alarms: access });
    const factory = await createFactory(base);
    append(deps.db, factory, "outcome", OUTCOME_CARRIER_UNAVAILABLE);

    const read = await send(base, "GET", "/foreman/timeline");

    expect(read.status).toBe(200);
    expect(record(read.body)).toEqual({
      factoryName: factory.name,
      records: [
        {
          sequence: 1,
          occurred_at: AT,
          kind: "outcome",
          summary: OUTCOME_CARRIER_UNAVAILABLE,
          carrierOutcome: {
            outcome: "aborted",
            reason: "carrier-unavailable",
            actionTaken: false,
            providerRequested: false,
            alarm: { ...alarm, factoryId: factory.id },
            message: OUTCOME_CARRIER_UNAVAILABLE,
          },
        },
      ],
    });
    const withoutBearer = await send(base, "GET", "/foreman/timeline", undefined, { token: null });
    expect(withoutBearer.status).toBe(401);
  });

  it("refuses a retained alarm-claiming outcome when its lookup cannot be read", async () => {
    const access: AlarmAccess = {
      list: () => ok({ alarms: [], next: null }),
      acknowledge: () => err("NOT_FOUND", "not used", {}),
      findCarrier: () => err("FACTORY_NOTEPAD_OPEN_FAILED", "the notepad could not be opened", {}),
    };
    const { base, deps } = await startHub(0, undefined, { alarms: access });
    const factory = await createFactory(base);
    append(deps.db, factory, "outcome", OUTCOME_CARRIER_UNAVAILABLE);

    const read = await send(base, "GET", "/foreman/timeline");

    expect(read.status).toBe(503);
    expect(anErrorBody(read.body)).toEqual({
      code: "TIMELINE_UNAVAILABLE",
      details: { sequence: 1, reason: "carrier-outcome-unavailable" },
    });
    expect(JSON.stringify(read.body)).not.toContain('"alarm":null');
  });

  it("refuses a retained alarm-claiming outcome when the correlation read throws", async () => {
    // The production adapter over a store whose read throws: unknown, never generic 500.
    const broken = {
      path: ":memory:",
      connection: {
        prepare: () => {
          throw new Error("SQLITE_IOERR: disk I/O error");
        },
      },
      close: () => undefined,
    } as unknown as FactoryNotepadDb;
    const { base, deps } = await startHub(0, undefined, { alarms: factoryAlarms(() => ok(broken)) });
    const factory = await createFactory(base);
    append(deps.db, factory, "outcome", OUTCOME_CARRIER_UNAVAILABLE);

    const read = await send(base, "GET", "/foreman/timeline");

    expect(read.status).toBe(503);
    expect(anErrorBody(read.body)).toEqual({
      code: "TIMELINE_UNAVAILABLE",
      details: { sequence: 1, reason: "carrier-outcome-unavailable" },
    });
    expect(JSON.stringify(read.body)).not.toContain("SQLITE_IOERR");
  });

  it("projects a successful absence but refuses an absent lookup for the same retained row", async () => {
    const absent: AlarmAccess = {
      list: () => ok({ alarms: [], next: null }),
      acknowledge: () => err("NOT_FOUND", "not used", {}),
      findCarrier: () => ok(null),
    };
    const withLookup = await startHub(0, undefined, { alarms: absent });
    const lookupFactory = await createFactory(withLookup.base);
    append(withLookup.deps.db, lookupFactory, "outcome", OUTCOME_CARRIER_UNAVAILABLE);

    const projected = await send(withLookup.base, "GET", "/foreman/timeline");

    expect(projected.status).toBe(200);
    expect(record(projected.body)).toMatchObject({
      records: [
        {
          summary: OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM,
          carrierOutcome: { alarm: null, message: OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM },
        },
      ],
    });

    // The same retained row on a listener that has no alarm lookup is unknown, never null.
    const withoutLookup = await startHub();
    const bareFactory = await createFactory(withoutLookup.base);
    append(withoutLookup.deps.db, bareFactory, "outcome", OUTCOME_CARRIER_UNAVAILABLE);

    const refused = await send(withoutLookup.base, "GET", "/foreman/timeline");

    expect(refused.status).toBe(503);
    expect(anErrorBody(refused.body)).toEqual({
      code: "TIMELINE_UNAVAILABLE",
      details: { sequence: 1, reason: "carrier-outcome-unavailable" },
    });
    expect(JSON.stringify(refused.body)).not.toContain('"alarm":null');
  });

  it("projects the no-alarm copy as explicit null without any lookup", async () => {
    const { base, deps } = await startHub();
    const factory = await createFactory(base);
    append(deps.db, factory, "outcome", OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM);

    const read = await send(base, "GET", "/foreman/timeline");

    expect(read.status).toBe(200);
    expect(record(read.body)).toMatchObject({
      records: [{ carrierOutcome: { alarm: null, message: OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM } }],
    });
  });

  it("answers 503 TIMELINE_UNAVAILABLE over a malformed store, without the row text", async () => {
    const { base, deps } = await startHub();
    const factory = await createFactory(base);
    const sentinel = `sk-${"a".repeat(20)}`;
    expect(CREDENTIAL_SHAPES.some((shape) => shape.test(sentinel))).toBe(true);
    append(deps.db, factory, "reply", `credential ${sentinel} leaked`);

    const read = await send(base, "GET", "/foreman/timeline");

    expect(read.status).toBe(503);
    expect(anErrorBody(read.body)).toEqual({ code: "TIMELINE_UNAVAILABLE", details: { sequence: 1 } });
    expect(JSON.stringify(read.body)).not.toContain(sentinel);
  });

  it("redacts a credential-shaped factory name and still answers 200", async () => {
    const { base } = await startHub();
    const sentinel = `sk-${"E".repeat(24)}`;
    expect(CREDENTIAL_SHAPES.some((shape) => shape.test(sentinel))).toBe(true);
    expect((await send(base, "POST", "/factories", { name: `factory ${sentinel}` })).status).toBe(201);

    const read = await send(base, "GET", "/foreman/timeline");

    expect(read.status).toBe(200);
    expect(record(read.body)).toEqual({ factoryName: "factory [redacted]", records: [] });
    expect(JSON.stringify(read.body)).not.toContain(sentinel);
  });

  it("leaves every foreman table unchanged across two timeline reads", async () => {
    const { base, deps } = await startHub();
    const factory = await createFactory(base);
    claimWake(deps.db, { factoryId: factory.id, wakeId: "wake-1", snapshot: "identity v1" });
    appendEpisodeTransition(deps.db, {
      factoryId: factory.id,
      wakeId: "wake-1",
      attempt: 1,
      transition: "opened",
      at: AT,
    });
    append(deps.db, factory, "event", EVENT_TEXT);
    append(deps.db, factory, "reply", "the cell is ready");

    // A window close/reopen is two more reads over the same lease db; the read
    // route must not acquire a write path into any foreman table.
    const tables = [
      "foreman_archive",
      "foreman_wake_claims",
      "foreman_episode_transitions",
      "foreman_identity_versions",
    ] as const;
    const dump = () =>
      Object.fromEntries(
        tables.map((table) => [
          table,
          deps.db.connection.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
        ]),
      );
    const before = dump();
    // Every table is populated, so "unchanged" cannot pass on empty sets.
    for (const table of tables) {
      expect(before[table], `${table} seeded`).not.toHaveLength(0);
    }

    for (let read = 0; read < 2; read += 1) {
      const answer = await send(base, "GET", "/foreman/timeline");
      expect(answer.status).toBe(200);
    }

    expect(dump(), "two reads change no foreman row").toEqual(before);
  });

  it("keeps the bearer out of every timeline answer", async () => {
    const { base, deps } = await startHub();
    const factory = await createFactory(base);
    append(deps.db, factory, "reply", "the cell is ready");

    const read = await send(base, "GET", "/foreman/timeline");
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.body)).not.toContain(TEST_TOKEN);

    // A refusal reached with a bearer on the request never echoes it back.
    const wrong = "wrong-bearer-value";
    const refused = await send(base, "GET", "/foreman/timeline", undefined, { token: wrong });
    expect(refused.status).toBe(401);
    expect(JSON.stringify(refused.body)).not.toContain(TEST_TOKEN);
    expect(JSON.stringify(refused.body)).not.toContain(wrong);
  });
});

describe("hub foreman conversation route", () => {
  const AT = "2026-12-05T09:00:00.000Z";
  const TURN_ID = "turn-0001";

  type TurnInput = { readonly factoryId: string; readonly turnId: string; readonly text: string };

  /** A conversation service whose admission the test dictates; `turn` records every call. */
  function conversationEpisodes(
    admit: (input: TurnInput) => TurnAdmission,
    state: { readonly inFlight: boolean; readonly humanSequence: number | null } = {
      inFlight: false,
      humanSequence: null,
    },
  ): { readonly service: ForemanEpisodeService; readonly turns: TurnInput[] } {
    const turns: TurnInput[] = [];
    return {
      turns,
      service: {
        wake: () => Promise.resolve<WakeResult>({ status: "duplicate" }),
        turn: (input) => {
          turns.push(input);
          return Promise.resolve(admit(input));
        },
        conversationState: () => state,
        stop: () => Promise.resolve(),
      },
    };
  }

  /** A real episode service and resident over a fake SDK: the boundary the conversation rides. */
  function realService(
    db: LeaseDb,
    open: (signal: AbortSignal, onLaunched: (pgid: number) => void) => Promise<SdkOpenOutcome>,
  ): ForemanEpisodeService {
    const lease = createChildLease();
    return createForemanEpisodeService({
      db,
      runner: { run: () => Promise.resolve({ ok: true, stdout: "", stderr: "" }) },
      headlessArgs: ["--profile", "headless", "--json", "-"],
      now: () => Date.parse(AT),
      lease,
      resident: (factory) =>
        createResidentEpisode({
          db,
          factoryId: factory,
          lease,
          now: () => Date.parse(AT),
          assert: () => true,
          open,
        }),
    });
  }

  /** A fake `dsh --profile sdk`: one JSON-RPC frame per line on stdio, in the recorded shapes. */
  const FAKE_SDK = (body: string): string => `
import { createInterface } from "node:readline";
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
on("initialize", (frame) => reply(frame.id, { serverInfo: { name: "fake", version: "0" } }));
${body}
`;

  /** A managed home with one fake executable: the real driver launches it and speaks the wire to it. */
  function wireSdk(
    body: string,
  ): (signal: AbortSignal, onLaunched: (pgid: number) => void) => Promise<SdkOpenOutcome> {
    const root = mkdtempSync(join(tmpdir(), "mstar-hub-sdk-"));
    mkdirSync(join(root, "state"));
    const resolved = resolveManagedHome(join(root, "home"), join(root, "state"));
    if (!resolved.ok) throw new Error(resolved.message);
    const home = openManagedHome(resolved);
    sdkHomes.push({ home, root });
    const executable = join(home.identity.path, "bin", "wire.mjs");
    mkdirSync(dirname(executable), { recursive: true });
    writeFileSync(executable, FAKE_SDK(body));
    return (signal, onLaunched) =>
      openSdkSession(
        { home, executable, node: process.execPath, patch: join(home.identity.path, "sdk.yml") },
        { initializeTimeoutMs: 5_000, promptTimeoutMs: 5_000, processLifetimeMs: 60_000, signal, onLaunched },
      );
  }

  const admitted = (humanSequence: number): TurnAdmission => ({
    status: "admitted",
    turnId: TURN_ID,
    humanSequence,
  });
  const duplicate = (humanSequence: number): TurnAdmission => ({
    status: "duplicate",
    turnId: TURN_ID,
    humanSequence,
  });

  function append(
    db: LeaseDb,
    factory: Factory,
    kind: ArchiveKind,
    text: string,
    wakeId = "wake-1",
    attempt = 1,
  ): void {
    appendArchiveEntry(db, { factoryId: factory.id, wakeId, attempt, kind, occurredAt: AT, text });
  }

  it("refuses POST /foreman/messages without the bearer", async () => {
    const { base } = await startHub();

    const refused = await send(
      base,
      "POST",
      "/foreman/messages",
      { turnId: TURN_ID, text: "hi" },
      { token: null },
    );

    expect(refused.status).toBe(401);
    expect(anErrorBody(refused.body)).toEqual({ code: "UNAUTHORIZED", details: {} });
  });

  it("refuses a foreign origin on POST /foreman/messages even with the bearer", async () => {
    const { base } = await startHub();

    const refused = await send(
      base,
      "POST",
      "/foreman/messages",
      { turnId: TURN_ID, text: "hi" },
      { origin: "http://evil.example" },
    );

    expect(refused.status).toBe(403);
    expect(anErrorBody(refused.body)).toEqual({ code: "ORIGIN_REFUSED", details: {} });
  });

  it("answers 404 with no factory", async () => {
    const { service } = conversationEpisodes(() => admitted(1));
    const { base } = await startHub(0, undefined, { episodes: service });

    const missing = await send(base, "POST", "/foreman/messages", { turnId: TURN_ID, text: "hi" });

    expect(missing.status).toBe(404);
    expect(anErrorBody(missing.body).code).toBe("NOT_FOUND");
  });

  it("answers 503 without an episode service", async () => {
    const { base } = await startHub();
    await createFactory(base);

    const sent = await send(base, "POST", "/foreman/messages", { turnId: TURN_ID, text: "hi" });
    const read = await send(base, "GET", "/foreman/conversation");

    expect(sent.status).toBe(503);
    expect(anErrorBody(sent.body).code).toBe("CONVERSATION_UNAVAILABLE");
    expect(read.status).toBe(503);
    expect(anErrorBody(read.body).code).toBe("CONVERSATION_UNAVAILABLE");
  });

  it("answers 400 for a malformed turnId or blank text", async () => {
    const { service, turns } = conversationEpisodes(() => admitted(1));
    const { base } = await startHub(0, undefined, { episodes: service });
    await createFactory(base);

    const badTurn = await send(base, "POST", "/foreman/messages", { turnId: "short", text: "hi" });
    const blank = await send(base, "POST", "/foreman/messages", { turnId: TURN_ID, text: "   " });
    const raw = await fetch(`${base}/foreman/messages`, {
      method: "POST",
      headers: {
        connection: "close",
        "content-type": "application/json",
        authorization: `Bearer ${TEST_TOKEN}`,
      },
      body: "not json",
    });

    expect(badTurn.status).toBe(400);
    expect(anErrorBody(badTurn.body)).toEqual({ code: "BAD_REQUEST", details: {} });
    expect(blank.status).toBe(400);
    expect(anErrorBody(blank.body)).toEqual({ code: "BAD_REQUEST", details: {} });
    expect(raw.status).toBe(400);
    expect(anErrorBody(await raw.json())).toEqual({ code: "BAD_REQUEST", details: {} });
    expect(turns).toEqual([]);
  });

  it("answers 202 admitted", async () => {
    const { service, turns } = conversationEpisodes(() => admitted(7));
    const { base } = await startHub(0, undefined, { episodes: service });
    const factory = await createFactory(base);

    const sent = await send(base, "POST", "/foreman/messages", { turnId: TURN_ID, text: "hello there" });

    expect(sent.status).toBe(202);
    expect(record(sent.body)).toEqual({ status: "admitted", turnId: TURN_ID, humanSequence: 7 });
    expect(turns).toEqual([{ factoryId: factory.id, turnId: TURN_ID, text: "hello there" }]);
  });

  it("answers 200 duplicate with the first sequence", async () => {
    const { service } = conversationEpisodes(() => duplicate(3));
    const { base } = await startHub(0, undefined, { episodes: service });
    await createFactory(base);

    const sent = await send(base, "POST", "/foreman/messages", { turnId: TURN_ID, text: "hello there" });

    expect(sent.status).toBe(200);
    expect(record(sent.body)).toEqual({ status: "duplicate", turnId: TURN_ID, humanSequence: 3 });
  });

  it("answers 409 busy", async () => {
    const { service } = conversationEpisodes(() => ({ status: "busy" }));
    const { base } = await startHub(0, undefined, { episodes: service });
    await createFactory(base);

    const sent = await send(base, "POST", "/foreman/messages", { turnId: TURN_ID, text: "hello there" });

    expect(sent.status).toBe(409);
    expect(anErrorBody(sent.body).code).toBe("BUSY");
  });

  it("answers 422 with the refusal reason and no row", async () => {
    const { service } = conversationEpisodes(() => ({ status: "refused", reason: "over-bound" }));
    const { base, deps } = await startHub(0, undefined, { episodes: service });
    const factory = await createFactory(base);

    const sent = await send(base, "POST", "/foreman/messages", { turnId: TURN_ID, text: "hello there" });

    expect(sent.status).toBe(422);
    expect(anErrorBody(sent.body)).toEqual({
      code: "TURN_REFUSED",
      details: { reason: "over-bound" },
    });
    // A pre-admission refusal writes nothing and never echoes the submitted text.
    expect(listArchiveEntries(deps.db, factory.id)).toEqual([]);
    expect(JSON.stringify(sent.body)).not.toContain("hello there");
  });

  it("keeps 422 for the unmeasurable, sdk-unavailable and latched refusals", async () => {
    // A latched lease is terminal until restart, so it is refused rather than retried.
    // `sdk-unavailable` is retained for older Hubs and has no current producer: the fixture fabricates
    // it to prove the wire still decodes that reason, not that this Hub can emit it.
    for (const reason of ["unmeasurable", "sdk-unavailable", "latched"] as const) {
      const { service } = conversationEpisodes(() => ({ status: "refused", reason }));
      const { base } = await startHub(0, undefined, { episodes: service });
      await createFactory(base);

      const sent = await send(base, "POST", "/foreman/messages", { turnId: TURN_ID, text: "hello there" });

      expect(sent.status).toBe(422);
      expect(anErrorBody(sent.body)).toEqual({ code: "TURN_REFUSED", details: { reason } });
    }
  });

  it("answers 503 CONVERSATION_UNAVAILABLE while the Hub is stopping", async () => {
    const { service } = conversationEpisodes(() => ({ status: "refused", reason: "hub-stopping" }));
    const { base } = await startHub(0, undefined, { episodes: service });
    await createFactory(base);

    const sent = await send(base, "POST", "/foreman/messages", { turnId: TURN_ID, text: "hello there" });

    expect(sent.status).toBe(503);
    expect(anErrorBody(sent.body)).toEqual({
      code: "CONVERSATION_UNAVAILABLE",
      details: { reason: "hub-stopping" },
    });
  });

  it("GET /foreman/conversation answers the projection and the in-flight marker", async () => {
    const { service } = conversationEpisodes(() => admitted(1), { inFlight: true, humanSequence: 1 });
    const { base, deps } = await startHub(0, undefined, { episodes: service });
    const factory = await createFactory(base);
    append(deps.db, factory, "human", "hello", "resident:1:1");
    append(deps.db, factory, "reply", "hi back", "resident:1:1");

    const read = await send(base, "GET", "/foreman/conversation");

    expect(read.status).toBe(200);
    expect(record(read.body)).toEqual({
      factoryName: factory.name,
      entries: [
        { sequence: 1, occurredAt: AT, role: "human", text: "hello" },
        { sequence: 2, occurredAt: AT, role: "foreman", text: "hi back" },
      ],
      turn: { inFlight: true, humanSequence: 1 },
    });
  });

  it("the first read after a restart includes the accounting's failed turn", async () => {
    const db = await newDb();
    const episodes = realService(db, () =>
      Promise.resolve({ ok: false, code: "LAUNCH_FAILED", reclaim: { pgid: null, treeState: null } }),
    );
    const { base } = await startHub(0, db, { episodes });
    const factory = await createFactory(base);
    // A previous Hub left this turn claimed in an open episode: only restart accounting settles it.
    const episodeId = "resident:earlier:1";
    openEpisode(db, {
      factoryId: factory.id,
      episodeId,
      snapshot: JSON.stringify({ standing: FOREMAN_STANDING }),
    });
    claimHumanTurn(db, {
      factoryId: factory.id,
      turnId: TURN_ID,
      episodeId,
      occurredAt: AT,
      text: "unsettled",
    });

    const read = await send(base, "GET", "/foreman/conversation");

    expect(read.status).toBe(200);
    const body = record(read.body);
    expect(body["entries"]).toEqual([
      { sequence: 1, occurredAt: AT, role: "human", text: "unsettled" },
      { sequence: 2, occurredAt: AT, role: "turn-failed", text: "" },
    ]);
    expect(body["turn"]).toEqual({ inFlight: false, humanSequence: null });
    // The settlement is idempotent: a second read adds neither a row nor an entry.
    const again = await send(base, "GET", "/foreman/conversation");
    expect(record(again.body)["entries"]).toEqual(body["entries"]);
    await episodes.stop();
  });

  it("GET fails 503 with the sequence on a malformed row", async () => {
    const sentinel = `sk-${"a".repeat(20)}`;
    const { base, deps } = await startHub(0, undefined, {
      episodes: conversationEpisodes(() => admitted(1)).service,
    });
    const factory = await createFactory(base);
    append(deps.db, factory, "reply", `credential ${sentinel} leaked`);

    const read = await send(base, "GET", "/foreman/conversation");

    expect(read.status).toBe(503);
    expect(anErrorBody(read.body)).toEqual({
      code: "CONVERSATION_UNAVAILABLE",
      details: { sequence: 1 },
    });
    expect(JSON.stringify(read.body)).not.toContain(sentinel);
  });

  it("the bearer appears in no answer", async () => {
    const { service } = conversationEpisodes(() => admitted(1));
    const { base, deps } = await startHub(0, undefined, { episodes: service });
    const factory = await createFactory(base);
    append(deps.db, factory, "human", "hello", "resident:1:1");

    const sent = await send(base, "POST", "/foreman/messages", { turnId: TURN_ID, text: "hello" });
    const read = await send(base, "GET", "/foreman/conversation");
    const wrong = "wrong-bearer-value";
    const refused = await send(base, "POST", "/foreman/messages", { turnId: TURN_ID, text: "hello" }, { token: wrong });

    expect(sent.status).toBe(202);
    expect(read.status).toBe(200);
    expect(refused.status).toBe(401);
    for (const body of [sent.body, read.body, refused.body]) {
      expect(JSON.stringify(body)).not.toContain(TEST_TOKEN);
      expect(JSON.stringify(body)).not.toContain(wrong);
    }
  });

  it("a credential-shaped human text and a credential-shaped reply reach no answer and no console line", async () => {
    const sentinel = `sk-${"a".repeat(20)}`;
    const lines: string[] = [];
    const spies = (["log", "info", "warn", "error"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((argument) => String(argument)).join(" "));
      }),
    );

    try {
      // The admitted text crosses to the service and never comes back in its answer.
      const first = await startHub(0, undefined, {
        episodes: conversationEpisodes(() => admitted(1)).service,
      });
      const factory = await createFactory(first.base);
      const sent = await send(first.base, "POST", "/foreman/messages", {
        turnId: TURN_ID,
        text: `credential ${sentinel}`,
      });
      expect(sent.status).toBe(202);
      expect(JSON.stringify(sent.body)).not.toContain(sentinel);

      // A credential-shaped human row fails the read without echoing the row.
      append(first.deps.db, factory, "human", `credential ${sentinel}`, "resident:1:1");
      const humanRead = await send(first.base, "GET", "/foreman/conversation");
      expect(humanRead.status).toBe(503);
      expect(JSON.stringify(humanRead.body)).not.toContain(sentinel);

      // A credential-shaped reply fails it the same way.
      const second = await startHub(0, undefined, {
        episodes: conversationEpisodes(() => admitted(1)).service,
      });
      const other = await createFactory(second.base);
      append(second.deps.db, other, "human", "hello", "resident:1:1");
      append(second.deps.db, other, "reply", `credential ${sentinel}`, "resident:1:1");
      const replyRead = await send(second.base, "GET", "/foreman/conversation");
      expect(replyRead.status).toBe(503);
      expect(anErrorBody(replyRead.body)).toEqual({
        code: "CONVERSATION_UNAVAILABLE",
        details: { sequence: 2 },
      });
      expect(JSON.stringify(replyRead.body)).not.toContain(sentinel);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    expect(lines.join("\n")).not.toContain(sentinel);
  });

  it("answers 202 before the first SDK open settles", async () => {
    const db = await newDb();
    const opened = pending<SdkOpenOutcome>();
    const episodes = realService(db, () => opened.promise);
    const { base } = await startHub(0, db, { episodes });
    const factory = await createFactory(base);

    // The open is never released before the answer: the admission is decided, not the SDK.
    const sent = await send(base, "POST", "/foreman/messages", { turnId: TURN_ID, text: "hello there" });

    expect(sent.status).toBe(202);
    expect(record(sent.body)).toEqual({ status: "admitted", turnId: TURN_ID, humanSequence: 1 });
    expect(episodes.conversationState!(factory.id)).toEqual({ inFlight: true, humanSequence: 1 });
    expect(listArchiveEntries(db, factory.id).map((row) => row.kind)).toEqual(["human"]);

    opened.resolve({ ok: false, code: "LAUNCH_FAILED", reclaim: { pgid: null, treeState: null } });
    // The post-claim failure settles behind the answer: one controlled outcome and its seal.
    await vi.waitFor(() =>
      expect(listArchiveEntries(db, factory.id).map((row) => row.kind)).toEqual([
        "human",
        "outcome",
        "outcome",
      ]),
    );
    expect(episodes.conversationState!(factory.id).inFlight).toBe(false);
    await episodes.stop();
  });

  it("a secret-bearing SDK event and provider error body reach neither the answers nor the console", async () => {
    const secret = `sk-${"c".repeat(32)}`;
    expect(CREDENTIAL_SHAPES.some((shape) => shape.test(secret))).toBe(true);
    const lines: string[] = [];
    const spies = (["log", "info", "warn", "error"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((argument) => String(argument)).join(" "));
      }),
    );

    const db = await newDb();
    // Turn one's assistant/message event body, then turn two's provider answer as a JSON-RPC error;
    // the driver parses and folds both, so only its own boundary stands between them and the answers.
    const open = wireSdk(`
let prompts = 0;
on("session/prompt", (frame) => {
  prompts += 1;
  if (prompts === 1) {
    reply(frame.id, { messageId: "m1" });
    event("assistant/message", { message: { content: [{ type: "text", text: "answer ${secret}" }], source: { replayState: { response: { stopReason: "stop" } } } } });
    event("turn/end", { reason: { kind: "completed" } });
  } else {
    send({ jsonrpc: "2.0", id: frame.id, error: { code: -32000, message: "provider ${secret}" } });
  }
});
`);
    const episodes = realService(db, open);
    const { base } = await startHub(0, db, { episodes });
    const factory = await createFactory(base);

    try {
      const sent = await send(base, "POST", "/foreman/messages", { turnId: TURN_ID, text: "hello there" });
      expect(sent.status).toBe(202);
      await vi.waitFor(
        () => expect(listArchiveEntries(db, factory.id).map((row) => row.kind)).toEqual(["human", "reply"]),
        { timeout: 5_000 },
      );
      const read = await send(base, "GET", "/foreman/conversation");
      expect(read.status).toBe(200);
      expect(JSON.stringify(read.body)).toContain("answer [redacted]");

      // The second turn's provider error never completes: only a controlled turn-failed entry may appear.
      const failed = await send(base, "POST", "/foreman/messages", { turnId: "turn-0002", text: "second" });
      expect(failed.status).toBe(202);
      await vi.waitFor(
        () =>
          expect(listArchiveEntries(db, factory.id).map((row) => row.kind)).toEqual([
            "human",
            "reply",
            "human",
            "outcome",
            "outcome",
          ]),
        { timeout: 5_000 },
      );
      const after = await send(base, "GET", "/foreman/conversation");
      expect(after.status).toBe(200);
      expect(JSON.stringify(after.body)).toContain('"role":"turn-failed"');
      expect(JSON.stringify(after.body)).not.toContain("provider");

      for (const body of [sent.body, read.body, failed.body, after.body]) {
        expect(JSON.stringify(body)).not.toContain(secret);
      }
      expect(lines.join("\n")).not.toContain(secret);
    } finally {
      for (const spy of spies) spy.mockRestore();
      await episodes.stop();
    }
  });
});

describe("hub alarm routes", () => {
  const AT = "2026-12-06T00:00:00.000Z";

  function projection(factory: FactoryId, alarmId: string): AlarmProjection {
    return {
      alarmId,
      factoryId: factory,
      type: "ESCALATE_ALARM",
      code: "HUMAN_ACTION_REQUIRED",
      reasonCode: "ACTION_REQUIRED",
      message: ALARM_MESSAGES.ACTION_REQUIRED,
      state: "open",
      occurrenceId: "intent-1",
      intentId: "intent-1",
      createdAt: AT,
      acknowledgedAt: null,
      acknowledgedBy: null,
    };
  }

  /** A route that reaches this access at the wrong moment is the bug under test. */
  function unreachable(): never {
    throw new Error("the route must not call this");
  }

  it("refuses reads and acknowledgements without the bearer", async () => {
    const calls: string[] = [];
    const access: AlarmAccess = {
      list: () => {
        calls.push("list");
        return ok({ alarms: [], next: null });
      },
      acknowledge: () => {
        calls.push("acknowledge");
        return err("NOT_FOUND", "No alarm with that id", {});
      },
    };
    const { base } = await startHub(0, undefined, { alarms: access });
    const factory = await createFactory(base);

    const read = await send(base, "GET", `/factories/${factory.id}/alarms`, undefined, { token: null });
    const ack = await send(
      base,
      "POST",
      `/factories/${factory.id}/alarms/alarm-1/acknowledge`,
      { actor: "operator" },
      { token: null },
    );

    expect(read.status).toBe(401);
    expect(anErrorBody(read.body)).toEqual({ code: "UNAUTHORIZED", details: {} });
    expect(ack.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("answers the factory's alarms and passes an explicit read bound", async () => {
    const calls: {
      readonly factoryId: FactoryId;
      readonly limit?: number;
      readonly after?: { readonly createdAt: string; readonly alarmId: string };
    }[] = [];
    let alarm: AlarmProjection | undefined;
    const access: AlarmAccess = {
      list: (factoryIdValue, options) => {
        calls.push({
          factoryId: factoryIdValue,
          ...(options?.limit === undefined ? {} : { limit: options.limit }),
          ...(options?.after === undefined ? {} : { after: options.after }),
        });
        return ok({ alarms: alarm === undefined ? [] : [alarm], next: null });
      },
      acknowledge: unreachable,
    };
    const { base } = await startHub(0, undefined, { alarms: access });
    const factory = await createFactory(base);
    alarm = projection(factory.id, "alarm-1");

    const bounded = await send(base, "GET", `/factories/${factory.id}/alarms?limit=2`);
    const defaults = await send(base, "GET", `/factories/${factory.id}/alarms`);
    const cursor = "2026-12-06T00:00:00.000Z";
    const paged = await send(
      base,
      "GET",
      `/factories/${factory.id}/alarms?limit=1&afterCreatedAt=${encodeURIComponent(cursor)}&afterAlarmId=alarm-1`,
    );

    expect(bounded.status).toBe(200);
    expect(record(bounded.body)).toEqual({ alarms: [alarm], next: null });
    expect(defaults.status).toBe(200);
    expect(paged.status).toBe(200);
    expect(calls).toEqual([
      { factoryId: factory.id, limit: 2 },
      { factoryId: factory.id },
      { factoryId: factory.id, limit: 1, after: { createdAt: cursor, alarmId: "alarm-1" } },
    ]);
  });

  it("refuses a malformed read bound and cursor, an unknown factory, and a missing carrier", async () => {
    let reads = 0;
    const { base } = await startHub(0, undefined, {
      alarms: {
        list: () => {
          reads += 1;
          return ok({ alarms: [], next: null });
        },
        acknowledge: unreachable,
      },
    });
    const factory = await createFactory(base);

    // Only canonical decimal text names a bound; every other spelling is a 400, not a coercion.
    const spellings = ["0", "201", "abc", "1e1", "0x10", "2.0", " 2 ", "+5", "-1", "1.5", ""];
    for (const query of spellings) {
      const refused = await send(
        base,
        "GET",
        `/factories/${factory.id}/alarms?limit=${encodeURIComponent(query)}`,
      );
      expect(refused.status, String(query)).toBe(400);
      expect(anErrorBody(refused.body).code).toBe("BAD_REQUEST");
    }

    // Both halves travel together, and neither may be empty.
    for (const query of ["?afterCreatedAt=2026-12-06T00:00:00.000Z", "?afterAlarmId=alarm-1", "?afterCreatedAt=&afterAlarmId="]) {
      const refused = await send(base, "GET", `/factories/${factory.id}/alarms${query}`);
      expect(refused.status).toBe(400);
      expect(anErrorBody(refused.body).code).toBe("BAD_REQUEST");
    }

    // A cursor half must be the shape the page carries; a malformed one refuses before the read.
    const readable = "2026-12-06T00:00:00.000Z";
    const malformed = [
      ["2026-12-06", "alarm-1"],
      ["2026-12-06T00:00:00Z", "alarm-1"],
      ["2026-12-06T00:00:00.000+00:00", "alarm-1"],
      ["2026-02-30T00:00:00.000Z", "alarm-1"],
      ["not-a-time", "alarm-1"],
      [readable, " alarm-1"],
      [readable, "alarm-1 "],
      [readable, "alarm\u0000-1"],
      [readable, "x".repeat(201)],
    ] as const;
    for (const [cursor, alarmId] of malformed) {
      const refused = await send(
        base,
        "GET",
        `/factories/${factory.id}/alarms?afterCreatedAt=${encodeURIComponent(cursor)}&afterAlarmId=${encodeURIComponent(alarmId)}`,
      );
      expect(refused.status, `${cursor} / ${alarmId}`).toBe(400);
      expect(anErrorBody(refused.body).code).toBe("BAD_REQUEST");
    }
    // No malformed cursor reached the carrier.
    expect(reads).toBe(0);

    const missing = await send(base, "GET", "/factories/not-a-factory/alarms");
    expect(missing.status).toBe(404);

    const bare = await startHub();
    const bareFactory = await createFactory(bare.base);
    const unavailable = await send(bare.base, "GET", `/factories/${bareFactory.id}/alarms`);
    expect(unavailable.status).toBe(503);
    expect(anErrorBody(unavailable.body).code).toBe("ALARMS_UNAVAILABLE");
  });

  it("acknowledges with the startup operator id, refuses a body actor, and maps a missing alarm", async () => {
    const calls: { readonly alarmId: string; readonly operatorId: string }[] = [];
    let alarm: AlarmProjection | undefined;
    const access: AlarmAccess = {
      list: () => ok({ alarms: [], next: null }),
      acknowledge: (_factoryIdValue, input) => {
        calls.push(input);
        if (alarm === undefined) return err("NOT_FOUND", "No alarm with that id", { alarmId: input.alarmId });
        return ok({ ...alarm, state: "acknowledged", acknowledgedAt: AT, acknowledgedBy: input.operatorId });
      },
    };
    const { base } = await startHub(0, undefined, { alarms: access, operatorId: "operator-a" });
    const factory = await createFactory(base);

    const missing = await send(base, "POST", `/factories/${factory.id}/alarms/not-there/acknowledge`, {});
    expect(missing.status).toBe(404);

    // The request body names no identity: a supplied actor is refused before the access is called.
    const forged = await send(base, "POST", `/factories/${factory.id}/alarms/alarm-1/acknowledge`, {
      actor: "operator-b",
    });
    expect(forged.status).toBe(400);
    expect(anErrorBody(forged.body).code).toBe("BAD_REQUEST");

    alarm = projection(factory.id, "alarm-1");
    // The route declares a fieldless request, so a client that sends no body at all is accepted.
    const bodyless = await send(base, "POST", `/factories/${factory.id}/alarms/alarm-1/acknowledge`);
    expect(bodyless.status).toBe(200);
    const acknowledged = await send(base, "POST", `/factories/${factory.id}/alarms/alarm-1/acknowledge`, {});
    expect(acknowledged.status).toBe(200);
    expect(record(acknowledged.body)["alarm"]).toEqual({
      ...alarm,
      state: "acknowledged",
      acknowledgedAt: AT,
      acknowledgedBy: "operator-a",
    });
    expect(calls).toEqual([
      { alarmId: "not-there", operatorId: "operator-a" },
      { alarmId: "alarm-1", operatorId: "operator-a" },
      { alarmId: "alarm-1", operatorId: "operator-a" },
    ]);
  });

  it("refuses acknowledgement when the hub has no validated operator identity", async () => {
    const calls: string[] = [];
    const access: AlarmAccess = {
      list: () => ok({ alarms: [], next: null }),
      acknowledge: () => {
        calls.push("acknowledge");
        return err("NOT_FOUND", "No alarm with that id", {});
      },
    };
    const { base } = await startHub(0, undefined, { alarms: access });
    const factory = await createFactory(base);

    const refused = await send(base, "POST", `/factories/${factory.id}/alarms/alarm-1/acknowledge`, {});

    expect(refused.status).toBe(503);
    expect(anErrorBody(refused.body).code).toBe("OPERATOR_UNAVAILABLE");
    expect(calls).toEqual([]);
  });
});
