import { mkdtemp, rm } from "node:fs/promises";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import {
  appendArchiveEntry,
  cellId,
  claimHumanTurn,
  err,
  factoryId,
  listArchiveEntries,
  openEpisode,
  openLeaseDb,
  recordEpisodeProcess,
  type FactoryId,
  type LeaseDb,
} from "@mstar-factory/node";
import { contractsFor, overlayRows as parseOverlayRows } from "./dsh/contract.ts";
import { validateOverlay } from "./dsh/launch-overlay.ts";
import { CREDENTIAL_SHAPES } from "./dsh/redact.ts";
import type { TreeState } from "./dsh/process.ts";
import type { DshRunner, RunOutcome, RunRequest } from "./dsh/runner.ts";
import { PROFILE_PATCHES } from "./dsh/snapshot.ts";
import { isolatedGeneration } from "./dsh/test-snapshots.ts";
import { FOREMAN_STANDING } from "./dsh/working-set.ts";
import { loadOverlay } from "./dsh/yaml.ts";
import { createChildLease, type ChildLease, type ChildLeaseHold } from "./foreman-child-lease.ts";
import {
  createForemanEpisodeService,
  EPISODE_DEADLINE_MS,
  EVENT_TEXT,
  OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM,
  OUTCOME_REFUSED,
  OUTCOME_ROTATED,
  OUTCOME_SEALED,
  OUTCOME_TURN_ABORTED,
  OUTCOME_UNSUCCESSFUL,
  type ForemanEpisodeEvent,
  type ForemanEpisodeService,
  type WakeInput,
  type WakeResult,
} from "./foreman-episode.ts";
import { createResidentEpisode, EPISODE_BOUNDS, type ResidentEpisode } from "./foreman-resident.ts";
import type { PromptOutcome, SdkSession } from "./dsh/sdk-runner.ts";
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.js";

const FACTORY = factoryId("factory-1");
const NOW = Date.parse("2026-12-05T00:00:00.000Z");
const HEADLESS_ARGS = ["--profile", "headless", "--json", "-"] as const;

const dirs: string[] = [];
const dbs: LeaseDb[] = [];
const children: ChildProcess[] = [];

function newDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "mstar-episode-")).then((dir) => {
    dirs.push(dir);
    return dir;
  });
}

async function open(dir: string): Promise<LeaseDb> {
  const db = await openLeaseDb(dir, openStore);
  dbs.push(db);
  return db;
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.pid === undefined) continue;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  for (const db of dbs.splice(0)) db.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface RunCall {
  readonly request: RunRequest;
  readonly signal: AbortSignal | undefined;
}

type Respond = (request: RunRequest, signal: AbortSignal | undefined, index: number) => Promise<RunOutcome>;

interface Recorder {
  readonly runner: DshRunner;
  readonly calls: RunCall[];
}

/** `Promise.withResolvers` is not in this package's es2023 lib target. */
function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function recorder(respond: Respond = () => Promise.resolve(completed("the answer"))): Recorder {
  const calls: RunCall[] = [];
  return {
    calls,
    runner: {
      run: (request, signal) => {
        calls.push({ request, signal });
        return respond(request, signal, calls.length - 1);
      },
    },
  };
}

function completed(text: string, stderr = ""): RunOutcome {
  return {
    ok: true,
    stdout: `${JSON.stringify({ type: "final", sessionId: "session-1", reason: { kind: "completed" }, text })}\n`,
    stderr,
  };
}

function failed(message: string, descendants: "alive" | "unverified" | undefined): RunOutcome {
  return { ok: false, code: "EXIT_NONZERO", message, stdout: "", stderr: "", descendants };
}

function input(cell = "cell-1", factory: FactoryId = FACTORY): WakeInput {
  return { factoryId: factory, cellId: cellId(cell), event: "cell.ready" };
}

/** A hold is always granted here: the test asks for one while the lease is free. */
async function acquired(lease: ChildLease): Promise<ChildLeaseHold> {
  const hold = await lease.acquire();
  if (hold === null) throw new Error("expected a hold");
  return hold;
}

function service(
  db: LeaseDb,
  runner: DshRunner,
  events: ForemanEpisodeEvent[] = [],
  lease?: ChildLease,
): ForemanEpisodeService {
  return createForemanEpisodeService({
    db,
    runner,
    headlessArgs: HEADLESS_ARGS,
    now: () => NOW,
    emit: (event) => events.push(event),
    ...(lease === undefined ? {} : { lease }),
  });
}

/** A timer seam the test fires by hand; the service arms one deferral timer per factory. */
interface TimerHarness {
  readonly setTimer: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer: (handle: unknown) => void;
  readonly pending: () => { readonly handle: unknown; readonly delayMs: number }[];
  readonly fire: () => Promise<void>;
  /** Fires only the oldest armed timer, leaving every other factory's deadline in place. */
  readonly fireNext: () => Promise<void>;
}

function timerHarness(): TimerHarness {
  const armed = new Map<unknown, { readonly callback: () => void; readonly delayMs: number }>();
  /** The expiry seals, reclaims and drains through promises already resolved. */
  const pump = async (): Promise<void> => {
    for (let step = 0; step < 50; step += 1) await Promise.resolve();
  };
  let next = 0;
  return {
    setTimer: (callback, delayMs) => {
      const handle = ++next;
      armed.set(handle, { callback, delayMs });
      return handle;
    },
    clearTimer: (handle) => {
      armed.delete(handle);
    },
    pending: () => [...armed.entries()].map(([handle, entry]) => ({ handle, delayMs: entry.delayMs })),
    async fire() {
      const entries = [...armed.values()];
      armed.clear();
      for (const entry of entries) entry.callback();
      await pump();
    },
    async fireNext() {
      const nextEntry = [...armed.entries()][0];
      if (nextEntry === undefined) return;
      armed.delete(nextEntry[0]);
      nextEntry[1].callback();
      await pump();
    },
  };
}

function session(prompt: SdkSession["prompt"], pgid = 2_000_501): SdkSession {
  return { pgid, prompt, close: () => Promise.resolve("gone"), kill: () => Promise.resolve("gone") };
}

function answer(text = "ok"): PromptOutcome {
  return { ok: true, result: { endKind: "completed", finalSeen: true, text, usage: [], rpc: "result" } };
}

/** One resident service over a real resident; the headless runner is a recorder and the lease is shared. */
function residentService(
  db: LeaseDb,
  sdk: SdkSession,
  options: {
    readonly respond?: Respond;
    readonly timers?: TimerHarness;
    readonly deferralBoundMs?: number;
  } = {},
): {
  readonly episodes: ForemanEpisodeService;
  readonly calls: RunCall[];
  readonly target: () => ResidentEpisode | undefined;
} {
  const lease = createChildLease();
  const { runner, calls } = recorder(options.respond ?? (() => Promise.resolve(completed("headless"))));
  let target: ResidentEpisode | undefined;
  const episodes = createForemanEpisodeService({
    db,
    runner,
    headlessArgs: HEADLESS_ARGS,
    now: () => NOW,
    lease,
    ...(options.timers === undefined ? {} : { setTimer: options.timers.setTimer, clearTimer: options.timers.clearTimer }),
    ...(options.deferralBoundMs === undefined ? {} : { deferralBoundMs: options.deferralBoundMs }),
    resident: (factory) =>
      (target = createResidentEpisode({
        db,
        factoryId: factory,
        lease,
        now: () => NOW,
        assert: () => true,
        open: (_signal, onLaunched) => {
          onLaunched(sdk.pgid);
          return Promise.resolve({ ok: true, session: sdk });
        },
      })),
  });
  return { episodes, calls, target: () => target };
}

/** A submitted turn settles through promises; the resident's own state says when it is idle again. */
async function idle(episodes: ForemanEpisodeService): Promise<void> {
  for (let step = 0; step < 100 && episodes.conversationState!(FACTORY).inFlight; step += 1) {
    await Promise.resolve();
  }
  expect(episodes.conversationState!(FACTORY).inFlight).toBe(false);
}

function rows(db: LeaseDb) {
  return listArchiveEntries(db, FACTORY);
}

function forWake(db: LeaseDb, cell: string) {
  return rows(db).filter((row) => row.wakeId === `cell.ready:${cell}`);
}

function transitions(db: LeaseDb, cell: string): string[] {
  const result = db.connection
    .prepare(
      "SELECT transition FROM foreman_episode_transitions WHERE factory_id = ? AND wake_id = ? ORDER BY step",
    )
    .all(FACTORY, `cell.ready:${cell}`) as unknown as { readonly transition: string }[];
  return result.map((row) => row.transition);
}

/** Any factory's episode transitions, for the shared-lease recovery cases. */
function factoryTransitions(db: LeaseDb, factory: FactoryId, wakeId: string): string[] {
  const result = db.connection
    .prepare("SELECT transition FROM foreman_episode_transitions WHERE factory_id = ? AND wake_id = ? ORDER BY step")
    .all(factory, wakeId) as unknown as { readonly transition: string }[];
  return result.map((row) => row.transition);
}

function claims(db: LeaseDb): string[] {
  const result = db.connection
    .prepare("SELECT wake_id FROM foreman_wake_claims WHERE factory_id = ? ORDER BY wake_id")
    .all(FACTORY) as unknown as { readonly wake_id: string }[];
  return result.map((row) => row.wake_id);
}

/**
 * The run reads the stored Identity snapshot, which `claimWake` always writes as valid JSON. A
 * tampered row is the only route to the malformed-snapshot and over-bound refusals.
 */
function withIdentityRow(db: LeaseDb, row: unknown): LeaseDb {
  const connection = new Proxy(db.connection, {
    get(target, property) {
      if (property !== "prepare") {
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (sql: string) => {
        const statement = target.prepare(sql);
        if (!sql.includes("FROM foreman_identity_versions WHERE factory_id = ? AND version = ?")) return statement;
        return new Proxy(statement, {
          get(inner, key) {
            if (key === "get") return () => row;
            const value = Reflect.get(inner, key, inner) as unknown;
            return typeof value === "function" ? value.bind(inner) : value;
          },
        });
      };
    },
  }) as LeaseDb["connection"];
  return { path: db.path, connection, close: () => db.close() };
}

function identityRow(snapshot: string): unknown {
  return { version: 1, archive_after: 0, snapshot, created_at: new Date(NOW).toISOString() };
}

describe("foreman episode service", () => {
  it("derives the wake id and claims once", async () => {
    const db = await open(await newDir());
    const { runner } = recorder();
    const result = await service(db, runner).wake(input());

    expect(result).toEqual({ status: "sealed" });
    expect(claims(db)).toEqual(["cell.ready:cell-1"]);
    expect(transitions(db, "cell-1")[0]).toBe("opened");
  });

  it("answers duplicate on a redelivered wake with no second transition or spawn", async () => {
    const db = await open(await newDir());
    const { runner, calls } = recorder();
    const episodes = service(db, runner);

    await episodes.wake(input());
    const before = rows(db).length;
    const result = await episodes.wake(input());

    expect(result).toEqual({ status: "duplicate" });
    expect(calls).toHaveLength(1);
    expect(rows(db)).toHaveLength(before);
    expect(transitions(db, "cell-1")).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
  });

  it("answers duplicate after a restart against the same lease db", async () => {
    const dir = await newDir();
    const first = await open(dir);
    const original = recorder();
    await service(first, original.runner).wake(input());
    first.close();
    dbs.splice(dbs.indexOf(first), 1);

    const reopened = await open(dir);
    const restarted = recorder();
    const result = await service(reopened, restarted.runner).wake(input());

    expect(result).toEqual({ status: "duplicate" });
    expect(restarted.calls).toHaveLength(0);
    expect(transitions(reopened, "cell-1")).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
  });

  it("composes the first input and admits before calling run", async () => {
    const db = await open(await newDir());
    let admittedAtRun: string[] = [];
    const { runner, calls } = recorder(() => {
      const steps = db.connection
        .prepare("SELECT transition FROM foreman_episode_transitions WHERE factory_id = ? ORDER BY step")
        .all(FACTORY) as unknown as { readonly transition: string }[];
      admittedAtRun = steps.map((step) => step.transition);
      return Promise.resolve(completed("ok"));
    });

    await service(db, runner).wake(input());

    expect(calls).toHaveLength(1);
    const request = calls[0]?.request;
    expect(request?.args).toEqual([...HEADLESS_ARGS]);
    expect(request?.deadlineMs).toBe(EPISODE_DEADLINE_MS);
    expect(admittedAtRun).toEqual(["opened", "admitted"]);
    const stdin = request?.stdin ?? "";
    expect(stdin.indexOf("You are the factory foreman.")).toBeGreaterThanOrEqual(0);
    expect(stdin.indexOf("event: cell.ready cell cell-1")).toBeGreaterThan(stdin.indexOf("You are the factory foreman."));
  });

  it("refuses unmeasurable before run is called", async () => {
    const dir = await newDir();
    const db = await open(dir);
    const tampered = withIdentityRow(db, undefined);
    const events: ForemanEpisodeEvent[] = [];
    const { runner, calls } = recorder();
    const episodes = service(tampered, runner, events);

    const result = await episodes.wake(input());

    expect(result).toEqual({ status: "refused", reason: "unmeasurable" });
    expect(calls).toHaveLength(0);
    expect(transitions(db, "cell-1")).toEqual(["opened", "refused"]);
    expect(forWake(db, "cell-1").map((row) => row.kind)).toEqual(["event", "outcome"]);
    expect(forWake(db, "cell-1")[1]?.text).toBe(OUTCOME_REFUSED);
    expect(events).toEqual([{ factoryId: FACTORY, cellId: cellId("cell-1"), status: "refused", reason: "unmeasurable" }]);

    // The same refusal covers every malformed stored snapshot, before any run can start.
    const malformed = ["not json", JSON.stringify({}), JSON.stringify({ standing: "" }), JSON.stringify({ standing: 5 })];
    for (const [index, snapshot] of malformed.entries()) {
      const episodes = service(withIdentityRow(db, identityRow(snapshot)), runner);
      expect(await episodes.wake(input(`cell-malformed-${index}`))).toEqual({
        status: "refused",
        reason: "unmeasurable",
      });
      expect(transitions(db, `cell-malformed-${index}`)).toEqual(["opened", "refused"]);
    }
    expect(calls).toHaveLength(0);
  });

  it("refuses over-bound before run is called", async () => {
    const db = await open(await newDir());
    const tampered = withIdentityRow(db, identityRow(JSON.stringify({ standing: "x".repeat(140 * 1024) })));
    const { runner, calls } = recorder();
    const result = await service(tampered, runner).wake(input());

    expect(result).toEqual({ status: "refused", reason: "over-bound" });
    expect(calls).toHaveLength(0);
    expect(transitions(db, "cell-1")).toEqual(["opened", "refused"]);
    expect(forWake(db, "cell-1")[1]?.text).toBe(OUTCOME_REFUSED);
  });

  it("never passes env to the runner", async () => {
    const db = await open(await newDir());
    const { runner, calls } = recorder();
    await service(db, runner).wake(input());

    expect(calls).toHaveLength(1);
    expect("env" in (calls[0]?.request ?? {})).toBe(false);
  });

  it("seals on a completed final frame and records reply then outcome in that order", async () => {
    const db = await open(await newDir());
    const events: ForemanEpisodeEvent[] = [];
    const { runner } = recorder(() => Promise.resolve(completed("hello foreman")));
    const result = await service(db, runner, events).wake(input());

    expect(result).toEqual({ status: "sealed" });
    expect(rows(db).map((row) => row.kind)).toEqual(["event", "reply", "outcome"]);
    expect(transitions(db, "cell-1")).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
    const [event, reply, outcome] = rows(db);
    expect(event?.text).toBe(EVENT_TEXT);
    expect(reply?.text).toBe("hello foreman");
    expect(outcome?.text).toBe(OUTCOME_SEALED);
    expect(events).toEqual([{ factoryId: FACTORY, cellId: cellId("cell-1"), status: "sealed" }]);
  });

  it("reports no-final when the stdout carries no final frame", async () => {
    const db = await open(await newDir());
    const { runner } = recorder(() =>
      Promise.resolve({ ok: true, stdout: `${JSON.stringify({ type: "status", text: "busy" })}\n`, stderr: "" }),
    );
    const result = await service(db, runner).wake(input());

    expect(result).toEqual({ status: "unsuccessful", reason: "no-final" });
    expect(rows(db).map((row) => row.kind)).toEqual(["event", "outcome"]);
    expect(rows(db)[1]?.text).toBe(OUTCOME_UNSUCCESSFUL);
  });

  it("reports incomplete when the final reason is not completed", async () => {
    const db = await open(await newDir());
    const { runner } = recorder(() =>
      Promise.resolve({ ok: true, stdout: `${JSON.stringify({ type: "final", reason: { kind: "error" }, text: "partial" })}\n`, stderr: "" }),
    );
    const result = await service(db, runner).wake(input());

    expect(result).toEqual({ status: "unsuccessful", reason: "incomplete" });
    expect(rows(db).map((row) => row.kind)).toEqual(["event", "outcome"]);
  });

  it("reports runner-failed on a failed outcome without storing its message", async () => {
    const db = await open(await newDir());
    const events: ForemanEpisodeEvent[] = [];
    const { runner } = recorder(() => Promise.resolve(failed("EXIT_NONZERO: secret detail", undefined)));
    const result = await service(db, runner, events).wake(input());

    expect(result).toEqual({ status: "unsuccessful", reason: "runner-failed" });
    expect(rows(db).map((row) => row.kind)).toEqual(["event", "outcome"]);
    for (const row of rows(db)) expect(row.text).not.toContain("secret detail");
    for (const event of events) expect(JSON.stringify(event)).not.toContain("secret detail");
  });

  it("appends reclaimed only when the tree is gone", async () => {
    for (const descendants of ["alive", "unverified"] as const) {
      const db = await open(await newDir());
      const { runner } = recorder(() => Promise.resolve(failed("EXIT_NONZERO: survivor", descendants)));
      const result = await service(db, runner).wake(input());

      expect(result).toEqual({ status: "unsuccessful", reason: "child-unreclaimed" });
      expect(transitions(db, "cell-1")).toEqual(["opened", "admitted", "sealed"]);
      expect(rows(db).map((row) => row.kind)).toEqual(["event", "outcome"]);
    }
  });

  it("redacts a token-shaped reply before it is stored", async () => {
    const db = await open(await newDir());
    const events: ForemanEpisodeEvent[] = [];
    const token = `sk-${"a".repeat(32)}`;
    expect(CREDENTIAL_SHAPES.some((shape) => new RegExp(shape.source, shape.flags).test(token))).toBe(true);

    const logged: string[] = [];
    const originals = { log: console.log, error: console.error, warn: console.warn, info: console.info };
    const capture = (...args: unknown[]): void => {
      logged.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
    };
    console.log = capture;
    console.error = capture;
    console.warn = capture;
    console.info = capture;
    try {
      const { runner } = recorder(() => Promise.resolve(completed(`here ${token}`, `warning ${token}`)));
      await service(db, runner, events).wake(input());
    } finally {
      console.log = originals.log;
      console.error = originals.error;
      console.warn = originals.warn;
      console.info = originals.info;
    }

    const reply = forWake(db, "cell-1").find((row) => row.kind === "reply");
    expect(reply?.text).toBe("here [redacted]");
    for (const row of rows(db)) expect(row.text).not.toContain(token);
    for (const event of events) expect(JSON.stringify(event)).not.toContain(token);
    for (const line of logged) expect(line).not.toContain(token);
  });

  it("queues a second wake while a child is owned and runs it after", async () => {
    const db = await open(await newDir());
    const { promise: first, resolve: settleFirst } = deferred<RunOutcome>();
    const { runner, calls } = recorder((_request, _signal, index) =>
      index === 0 ? first : Promise.resolve(completed("second")),
    );
    const episodes = service(db, runner);

    const firstWake = episodes.wake(input("cell-1"));
    const secondWake = episodes.wake(input("cell-2"));
    expect(calls).toHaveLength(1);
    expect(claims(db)).toEqual(["cell.ready:cell-1", "cell.ready:cell-2"]);
    await Promise.resolve();
    expect(calls).toHaveLength(1);

    settleFirst(completed("first"));
    expect(await Promise.all([firstWake, secondWake])).toEqual([{ status: "sealed" }, { status: "sealed" }]);
    expect(calls).toHaveLength(2);
    expect(rows(db).map((row) => `${row.wakeId}:${row.kind}`)).toEqual([
      "cell.ready:cell-1:event",
      "cell.ready:cell-2:event",
      "cell.ready:cell-1:reply",
      "cell.ready:cell-1:outcome",
      "cell.ready:cell-2:reply",
      "cell.ready:cell-2:outcome",
    ]);
  });

  it("a later archive append does not change the replay at the recorded cutoff", async () => {
    const db = await open(await newDir());
    const held = deferred<RunOutcome>();
    const { runner, calls } = recorder((_request, _signal, index) =>
      index === 0 ? held.promise : Promise.resolve(completed("second")),
    );
    const episodes = service(db, runner);

    const owned = episodes.wake(input("cell-1"));
    const queued = episodes.wake(input("cell-2"));
    expect(calls).toHaveLength(1);
    // A row appended after the queued wake's own event row must not enter its replayed input.
    appendArchiveEntry(db, {
      factoryId: FACTORY,
      wakeId: "cell.ready:cell-1",
      attempt: 1,
      kind: "event",
      occurredAt: new Date(NOW).toISOString(),
      text: "later append",
    });

    held.resolve(completed("first"));
    expect(await Promise.all([owned, queued])).toEqual([{ status: "sealed" }, { status: "sealed" }]);

    const stdin = calls[1]?.request.stdin ?? "";
    const timeline = stdin
      .split("\n")
      .filter((line) => line.startsWith("timeline "))
      .map((line) => line.split(" ")[1]);
    // Sequence 2 is the queued wake's own event row: the replayed input ends there.
    expect(timeline).toEqual(["2"]);
    expect(stdin).not.toContain("later append");
  });

  it("a queued wake refused by stop still has its opened transition and event row", async () => {
    const db = await open(await newDir());
    const { runner, calls } = recorder((_request, signal) => {
      const { promise, resolve } = deferred<RunOutcome>();
      signal?.addEventListener("abort", () => resolve(failed("CANCELLED: requested", undefined)), { once: true });
      return promise;
    });
    const episodes = service(db, runner);

    const owned = episodes.wake(input("cell-1"));
    const queued = episodes.wake(input("cell-2"));
    expect(calls).toHaveLength(1);
    const stopping = episodes.stop();

    const [ownedResult, queuedResult] = await Promise.all([owned, queued]);
    await stopping;

    expect(ownedResult).toEqual({ status: "unsuccessful", reason: "runner-failed" });
    expect(queuedResult).toEqual({ status: "unsuccessful", reason: "hub-stopping" });
    expect(calls).toHaveLength(1);
    // The claim wrote the opening record before enqueue; the refusal adds only its own rows.
    expect(transitions(db, "cell-2")).toEqual(["opened", "refused"]);
    expect(forWake(db, "cell-2").map((row) => row.kind)).toEqual(["event", "outcome"]);
    expect(forWake(db, "cell-2")[0]?.text).toBe(EVENT_TEXT);
    expect(forWake(db, "cell-2")[1]?.text).toBe(OUTCOME_REFUSED);
  });

  it("stop aborts the owned child and waits for its result", async () => {
    const db = await open(await newDir());
    let aborted = false;
    const { promise: outcome, resolve: release } = deferred<RunOutcome>();
    const { runner } = recorder(() => outcome);
    // The abort marks the child; the outcome arrives only when the test releases it.
    const episodes = service(db, {
      run: (request, signal) => {
        signal?.addEventListener("abort", () => (aborted = true), { once: true });
        return runner.run(request, signal);
      },
    });

    const owned = episodes.wake(input());
    expect(aborted).toBe(false);
    const stopping = episodes.stop();
    let stopped = false;
    void stopping.then(() => (stopped = true));
    await Promise.resolve();
    expect(aborted).toBe(true);
    expect(stopped).toBe(false);

    release(failed("CANCELLED: requested", undefined));
    await Promise.all([owned, stopping]);

    expect(stopped).toBe(true);
    expect(transitions(db, "cell-1")).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
  });

  it("restarts the drain for a wake queued from the settling episode's continuation", async () => {
    const db = await open(await newDir());
    const held = deferred<RunOutcome>();
    const { runner, calls } = recorder((_request, _signal, index) =>
      index === 0 ? held.promise : Promise.resolve(completed(`reply-${index}`)),
    );
    const episodes = service(db, runner);

    const owned = episodes.wake(input("cell-1"));
    let third: Promise<WakeResult> | undefined;
    const queued = episodes.wake(input("cell-2")).then((result) => {
      third = episodes.wake(input("cell-3"));
      return result;
    });
    expect(calls).toHaveLength(1);

    held.resolve(completed("reply-0"));
    expect(await Promise.all([owned, queued])).toEqual([{ status: "sealed" }, { status: "sealed" }]);
    expect(third).toBeDefined();
    expect(await third).toEqual({ status: "sealed" });

    expect(calls).toHaveLength(3);
    const replies = rows(db).filter((row) => row.kind === "reply");
    expect(replies.map((row) => row.wakeId)).toEqual([
      "cell.ready:cell-1",
      "cell.ready:cell-2",
      "cell.ready:cell-3",
    ]);
    expect(replies.map((row) => row.text)).toEqual(["reply-0", "reply-1", "reply-2"]);
  });

  it("a queued wake refused by the unreclaimed latch still has its opened transition and event row", async () => {
    const db = await open(await newDir());
    const held = deferred<RunOutcome>();
    const { runner, calls } = recorder((_request, _signal, index) =>
      index === 0 ? held.promise : Promise.resolve(completed("queued")),
    );
    const episodes = service(db, runner);

    const owned = episodes.wake(input("cell-1"));
    const queued = episodes.wake(input("cell-2"));
    expect(calls).toHaveLength(1);

    held.resolve(failed("EXIT_NONZERO: survivor", "alive"));
    expect(await owned).toEqual({ status: "unsuccessful", reason: "child-unreclaimed" });
    expect(await queued).toEqual({ status: "unsuccessful", reason: "child-unreclaimed" });

    expect(calls).toHaveLength(1);
    expect(transitions(db, "cell-2")).toEqual(["opened", "refused"]);
    expect(forWake(db, "cell-2").map((row) => row.kind)).toEqual(["event", "outcome"]);
    expect(forWake(db, "cell-2")[0]?.text).toBe(EVENT_TEXT);
    expect(forWake(db, "cell-2")[1]?.text).toBe(OUTCOME_REFUSED);
  });

  it("refuses every later wake after an unreclaimed outcome", async () => {
    const db = await open(await newDir());
    const { runner, calls } = recorder(() => Promise.resolve(failed("EXIT_NONZERO: survivor", "unverified")));
    const episodes = service(db, runner);

    expect(await episodes.wake(input("cell-1"))).toEqual({ status: "unsuccessful", reason: "child-unreclaimed" });
    for (const cell of ["cell-2", "cell-3"]) {
      expect(await episodes.wake(input(cell))).toEqual({ status: "unsuccessful", reason: "child-unreclaimed" });
      expect(transitions(db, cell)).toEqual(["opened", "refused"]);
      expect(forWake(db, cell).map((row) => row.kind)).toEqual(["event", "outcome"]);
      expect(forWake(db, cell)[0]?.text).toBe(EVENT_TEXT);
      expect(forWake(db, cell)[1]?.text).toBe(OUTCOME_REFUSED);
    }
    expect(calls).toHaveLength(1);
  });

  it("resolves hub-stopping without a claim or a row when already stopped", async () => {
    const db = await open(await newDir());
    const events: ForemanEpisodeEvent[] = [];
    const { runner, calls } = recorder();
    const episodes = service(db, runner, events);
    await episodes.stop();

    const result = await episodes.wake(input());

    expect(result).toEqual({ status: "unsuccessful", reason: "hub-stopping" });
    // The insert-once claim is not spent: no claim, no transition, no Archive row, no child.
    expect(claims(db)).toEqual([]);
    expect(transitions(db, "cell-1")).toEqual([]);
    expect(rows(db)).toEqual([]);
    expect(calls).toHaveLength(0);
    expect(events).toEqual([
      { factoryId: FACTORY, cellId: cellId("cell-1"), status: "unsuccessful", reason: "hub-stopping" },
    ]);
  });

  it("keeps token-shaped fixtures out of the archive, the bus and logs", async () => {
    const db = await open(await newDir());
    const events: ForemanEpisodeEvent[] = [];
    const token = `sk-${"b".repeat(32)}`;
    expect(CREDENTIAL_SHAPES.some((shape) => new RegExp(shape.source, shape.flags).test(token))).toBe(true);

    // Every Hub log call for the duration of the episode, as its own argument list.
    const calls: unknown[][] = [];
    const capture = (...args: unknown[]): void => {
      calls.push(args);
    };
    const originals = { log: console.log, error: console.error, warn: console.warn, info: console.info };
    console.log = capture;
    console.error = capture;
    console.warn = capture;
    console.info = capture;
    try {
      // The reply and the child's own diagnostics both carry the value; neither may cross the boundary.
      const { runner } = recorder(() => Promise.resolve(completed(`done ${token}`, `stderr ${token}`)));
      expect(await service(db, runner, events).wake(input())).toEqual({ status: "sealed" });
    } finally {
      console.log = originals.log;
      console.error = originals.error;
      console.warn = originals.warn;
      console.info = originals.info;
    }

    // Both channels were live: the reply row exists and the sealed event was published.
    expect(forWake(db, "cell-1").map((row) => row.kind)).toEqual(["event", "reply", "outcome"]);
    expect(events.map((event) => event.status)).toEqual(["sealed"]);
    for (const row of rows(db)) expect(JSON.stringify(row)).not.toContain(token);
    expect(JSON.stringify(events)).not.toContain(token);
    for (const args of calls) for (const arg of args) expect(JSON.stringify(arg) ?? "").not.toContain(token);
  });

  it("redacts a subscriber failure's detail before it reaches the log", async () => {
    const db = await open(await newDir());
    const sentinel = `sk-${"c".repeat(32)}`;
    const calls: unknown[][] = [];
    const capture = (...args: unknown[]): void => {
      calls.push(args);
    };
    const original = console.error;
    console.error = capture;
    try {
      const { runner } = recorder();
      const episodes = createForemanEpisodeService({
        db,
        runner,
        headlessArgs: HEADLESS_ARGS,
        now: () => NOW,
        emit: () => {
          throw new Error(`open /managed/home/${sentinel}/hub.db`);
        },
      });
      expect(await episodes.wake(input())).toEqual({ status: "sealed" });
    } finally {
      console.error = original;
    }

    const lines = calls.map((args) => args.map(String).join(" "));
    expect(lines.some((line) => line.includes("hub: foreman episode subscriber threw:"))).toBe(true);
    expect(lines.join("\n")).not.toContain(sentinel);
  });

  it("the headless path holds the lease only while its child lives", async () => {
    const db = await open(await newDir());
    const lease = createChildLease();
    const { promise: outcome, resolve } = deferred<RunOutcome>();
    const { runner } = recorder(() => outcome);
    const episodes = service(db, runner, [], lease);

    const waking = episodes.wake(input());
    let queued: ChildLeaseHold | null | undefined;
    const waiting = lease.acquire().then((hold) => (queued = hold));
    await Promise.resolve();
    expect(queued).toBeUndefined();

    resolve(completed("the answer"));
    expect(await waking).toEqual({ status: "sealed" });
    await waiting;
    expect(queued).not.toBeNull();
    expect(lease.latched).toBe(false);
    queued?.release("gone");
  });

  it("a survivor reported by the runner latches the lease", async () => {
    const db = await open(await newDir());
    const lease = createChildLease();
    const { runner } = recorder(() => Promise.resolve(failed("EXIT_NONZERO: survivor", "alive")));
    const episodes = service(db, runner, [], lease);

    expect(await episodes.wake(input("cell-1"))).toEqual({ status: "unsuccessful", reason: "child-unreclaimed" });
    expect(lease.latched).toBe(true);
    expect(await lease.acquire()).toBeNull();
    expect(await episodes.wake(input("cell-2"))).toEqual({ status: "unsuccessful", reason: "child-unreclaimed" });
  });

  it("refuses a hold handed off after stop and never starts its child", async () => {
    const db = await open(await newDir());
    const lease = createChildLease();
    // The service's own hold is watched so its release state is observed after the lease stops.
    const released: string[] = [];
    const watch = (hold: ChildLeaseHold | null): ChildLeaseHold | null =>
      hold === null
        ? null
        : {
            release: (state) => {
              released.push(state);
              hold.release(state);
            },
          };
    const watched: ChildLease = {
      acquire: () => lease.acquire().then(watch),
      tryAcquire: () => watch(lease.tryAcquire()),
      get latched() {
        return lease.latched;
      },
      latch: () => lease.latch(),
      stop: () => lease.stop(),
    };
    const { runner, calls } = recorder();
    const episodes = service(db, runner, [], watched);
    const blocker = await acquired(lease);

    const waking = episodes.wake(input("cell-1"));
    // The wake waits at acquire: only its opening record exists yet.
    expect(transitions(db, "cell-1")).toEqual(["opened"]);

    // The handoff resolves the waiting acquire synchronously; stop() wins the race to its continuation.
    blocker.release("gone");
    const stopping = episodes.stop();
    const [result] = await Promise.all([waking, stopping]);

    expect(result).toEqual({ status: "unsuccessful", reason: "hub-stopping" });
    expect(calls).toHaveLength(0);
    expect(transitions(db, "cell-1")).toEqual(["opened", "refused"]);
    expect(forWake(db, "cell-1").map((row) => row.kind)).toEqual(["event", "outcome"]);
    expect(forWake(db, "cell-1")[1]?.text).toBe(OUTCOME_REFUSED);
    // The already-granted hold went back as gone and did not latch the lease.
    expect(released).toEqual(["gone"]);
    expect(lease.latched).toBe(false);
  });

  it("records a pending acquire refused by stop as opened then refused", async () => {
    const db = await open(await newDir());
    const lease = createChildLease();
    const { runner, calls } = recorder();
    const episodes = service(db, runner, [], lease);
    const blocker = await acquired(lease);

    const waking = episodes.wake(input("cell-1"));
    expect(transitions(db, "cell-1")).toEqual(["opened"]);

    const stopping = episodes.stop();
    const [result] = await Promise.all([waking, stopping]);

    expect(result).toEqual({ status: "unsuccessful", reason: "hub-stopping" });
    expect(calls).toHaveLength(0);
    // A refused wake never claims admission: no admitted row, no child.
    expect(transitions(db, "cell-1")).toEqual(["opened", "refused"]);
    blocker.release("gone");
  });

  it("records a pending acquire refused by the latch as opened then refused", async () => {
    const db = await open(await newDir());
    const lease = createChildLease();
    const { runner, calls } = recorder();
    const episodes = service(db, runner, [], lease);
    const blocker = await acquired(lease);

    const waking = episodes.wake(input("cell-1"));
    expect(transitions(db, "cell-1")).toEqual(["opened"]);

    blocker.release("alive");
    expect(await waking).toEqual({ status: "unsuccessful", reason: "child-unreclaimed" });

    expect(lease.latched).toBe(true);
    expect(calls).toHaveLength(0);
    expect(transitions(db, "cell-1")).toEqual(["opened", "refused"]);
  });

  it("settles and latches an orphaned resident tree before a wake can launch", async () => {
    const db = await open(await newDir());
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    children.push(child);
    expect(child.pid).toBeGreaterThan(0);
    const episodeId = "resident:0:1";
    openEpisode(db, {
      factoryId: FACTORY,
      episodeId,
      snapshot: JSON.stringify({ standing: FOREMAN_STANDING }),
    });
    recordEpisodeProcess(db, { factoryId: FACTORY, episodeId, pgid: child.pid! });
    claimHumanTurn(db, {
      factoryId: FACTORY,
      turnId: "turn-1",
      episodeId,
      occurredAt: new Date(NOW).toISOString(),
      text: "unsettled",
    });
    const lease = createChildLease();
    const { runner, calls } = recorder();
    const episodes = service(db, runner, [], lease);

    const result = await episodes.wake(input());

    expect(result).toEqual({ status: "unsuccessful", reason: "child-unreclaimed" });
    expect(calls).toHaveLength(0);
    expect(lease.latched).toBe(true);
    const orphan = db.connection
      .prepare(
        "SELECT transition FROM foreman_episode_transitions WHERE factory_id = ? AND wake_id = ? AND attempt = 0 ORDER BY step",
      )
      .all(FACTORY, episodeId) as unknown as { readonly transition: string }[];
    expect(orphan.map((row) => row.transition)).toEqual(["opened", "sealed"]);
    const outcomes = listArchiveEntries(db, FACTORY)
      .filter((row) => row.wakeId === episodeId && row.kind === "outcome")
      .map((row) => row.text);
    expect(outcomes).toEqual([OUTCOME_TURN_ABORTED, OUTCOME_UNSUCCESSFUL]);
  });

  it("does not settle the resident episode the service holds before a wake", async () => {
    const db = await open(await newDir());
    const lease = createChildLease();
    const session: SdkSession = {
      pgid: 2_000_321,
      prompt: () =>
        Promise.resolve({
          ok: true,
          result: { endKind: "completed", finalSeen: true, text: "ok", usage: [], rpc: "result" },
        }),
      close: () => Promise.resolve("gone"),
      kill: () => Promise.resolve("gone"),
    };
    let target: ResidentEpisode | undefined;
    const { runner, calls } = recorder();
    const episodes = createForemanEpisodeService({
      db,
      runner,
      headlessArgs: HEADLESS_ARGS,
      now: () => NOW,
      lease,
      // The wake defers; a zero bound lets the test's drain release it without waiting.
      deferralBoundMs: 0,
      resident: () =>
        (target = createResidentEpisode({
          db,
          factoryId: FACTORY,
          lease,
          now: () => NOW,
          assert: () => true,
          open: (_signal, onLaunched) => {
            onLaunched(session.pgid);
            return Promise.resolve({ ok: true, session });
          },
        })),
    });

    await episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" });
    for (let step = 0; step < 50 && episodes.conversationState!(FACTORY).inFlight; step += 1) {
      await Promise.resolve();
    }
    expect(episodes.conversationState!(FACTORY).inFlight).toBe(false);
    const live = listArchiveEntries(db, FACTORY).find((row) => row.kind === "human")!.wakeId;

    const waking = episodes.wake(input());
    for (let step = 0; step < 10; step += 1) await Promise.resolve();

    // The wake defers behind the resident; its live episode is not settled behind it.
    expect(transitions(db, "cell-1")).toEqual(["opened"]);
    const liveTransitions = db.connection
      .prepare(
        "SELECT transition FROM foreman_episode_transitions WHERE factory_id = ? AND wake_id = ? ORDER BY step",
      )
      .all(FACTORY, live) as unknown as { readonly transition: string }[];
    expect(liveTransitions.map((row) => row.transition)).toEqual(["opened"]);
    expect(calls).toHaveLength(0);

    await target!.drain();
    expect(await waking).toEqual({ status: "sealed" });
  });

  it("a surviving orphan in another factory latches the shared lease before this wake launches", async () => {
    const db = await open(await newDir());
    const other = factoryId("factory-2");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    children.push(child);
    expect(child.pid).toBeGreaterThan(0);
    const orphanId = "resident:0:1";
    openEpisode(db, {
      factoryId: other,
      episodeId: orphanId,
      snapshot: JSON.stringify({ standing: FOREMAN_STANDING }),
    });
    recordEpisodeProcess(db, { factoryId: other, episodeId: orphanId, pgid: child.pid! });
    claimHumanTurn(db, {
      factoryId: other,
      turnId: "turn-b",
      episodeId: orphanId,
      occurredAt: new Date(NOW).toISOString(),
      text: "unsettled",
    });
    const lease = createChildLease();
    const { runner, calls } = recorder();
    const episodes = service(db, runner, [], lease);

    // The first child path is a wake for another factory: recovery must settle the orphan first.
    expect(await episodes.wake(input())).toEqual({ status: "unsuccessful", reason: "child-unreclaimed" });

    expect(calls).toHaveLength(0);
    expect(lease.latched).toBe(true);
    expect(factoryTransitions(db, other, orphanId)).toEqual(["opened", "sealed"]);
    expect(
      listArchiveEntries(db, other)
        .filter((row) => row.wakeId === orphanId && row.kind === "outcome")
        .map((row) => row.text),
    ).toEqual([OUTCOME_TURN_ABORTED, OUTCOME_UNSUCCESSFUL]);
    expect(transitions(db, "cell-1")).toEqual(["opened", "refused"]);
  });

  it("a surviving orphan in another factory raises the restart alarm before this wake launches", async () => {
    const db = await open(await newDir());
    const other = factoryId("factory-2");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    children.push(child);
    expect(child.pid).toBeGreaterThan(0);
    const orphanId = "resident:0:1";
    openEpisode(db, {
      factoryId: other,
      episodeId: orphanId,
      snapshot: JSON.stringify({ standing: FOREMAN_STANDING }),
    });
    recordEpisodeProcess(db, { factoryId: other, episodeId: orphanId, pgid: child.pid! });
    const lease = createChildLease();
    const { runner, calls } = recorder();
    const alarms: string[] = [];
    const episodes = createForemanEpisodeService({
      db,
      runner,
      headlessArgs: HEADLESS_ARGS,
      now: () => NOW,
      lease,
      onAlarm: (reason) => alarms.push(reason),
    });

    expect(await episodes.wake(input())).toEqual({ status: "unsuccessful", reason: "child-unreclaimed" });

    // The shared recovery runs before any resident exists, so its alarm cannot depend on one.
    expect(calls).toHaveLength(0);
    expect(alarms).toEqual(["restart reclaim unproven: alive"]);
  });

  it("a surviving orphan in another factory blocks this factory's first resident turn", async () => {
    const db = await open(await newDir());
    const other = factoryId("factory-2");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    children.push(child);
    expect(child.pid).toBeGreaterThan(0);
    const orphanId = "resident:0:1";
    openEpisode(db, {
      factoryId: other,
      episodeId: orphanId,
      snapshot: JSON.stringify({ standing: FOREMAN_STANDING }),
    });
    recordEpisodeProcess(db, { factoryId: other, episodeId: orphanId, pgid: child.pid! });
    const lease = createChildLease();
    const { runner } = recorder();
    const session: SdkSession = {
      pgid: 2_000_411,
      prompt: () =>
        Promise.resolve({
          ok: true,
          result: { endKind: "completed", finalSeen: true, text: "ok", usage: [], rpc: "result" },
        }),
      close: () => Promise.resolve("gone"),
      kill: () => Promise.resolve("gone"),
    };
    let opened = 0;
    const episodes = createForemanEpisodeService({
      db,
      runner,
      headlessArgs: HEADLESS_ARGS,
      now: () => NOW,
      lease,
      resident: () =>
        createResidentEpisode({
          db,
          factoryId: FACTORY,
          lease,
          now: () => NOW,
          assert: () => true,
          open: (_signal, onLaunched) => {
            opened += 1;
            onLaunched(session.pgid);
            return Promise.resolve({ ok: true, session });
          },
        }),
    });

    expect(await episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" })).toEqual({
      status: "refused",
      reason: "latched",
    });
    expect(opened).toBe(0);
    expect(rows(db)).toEqual([]);
    expect(lease.latched).toBe(true);
    expect(factoryTransitions(db, other, orphanId)).toEqual(["opened", "sealed"]);
  });

  it("a later factory's resident construction does not settle this process's live episode", async () => {
    const db = await open(await newDir());
    const lease = createChildLease();
    const session: SdkSession = {
      pgid: 2_000_412,
      prompt: () =>
        Promise.resolve({
          ok: true,
          result: { endKind: "completed", finalSeen: true, text: "ok", usage: [], rpc: "result" },
        }),
      close: () => Promise.resolve("gone"),
      kill: () => Promise.resolve("gone"),
    };
    const episodes = createForemanEpisodeService({
      db,
      runner: recorder().runner,
      headlessArgs: HEADLESS_ARGS,
      now: () => NOW,
      lease,
      resident: (factory) =>
        createResidentEpisode({
          db,
          factoryId: factory,
          lease,
          now: () => NOW,
          assert: () => true,
          open: (_signal, onLaunched) => {
            onLaunched(session.pgid);
            return Promise.resolve({ ok: true, session });
          },
        }),
    });

    await episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" });
    for (let step = 0; step < 50 && episodes.conversationState!(FACTORY).inFlight; step += 1) {
      await Promise.resolve();
    }
    expect(episodes.conversationState!(FACTORY).inFlight).toBe(false);
    const live = listArchiveEntries(db, FACTORY).find((row) => row.kind === "human")!.wakeId;

    // Recovery already ran before this process's first launch; building another factory's
    // resident must not settle the live episode behind it.
    episodes.conversationState!(factoryId("factory-2"));

    expect(factoryTransitions(db, FACTORY, live)).toEqual(["opened"]);
  });
});

describe("C1 wake deferral", () => {
  it("a wake claimed while a resident episode is open starts no child", async () => {
    const db = await open(await newDir());
    const timers = timerHarness();
    const { episodes, calls } = residentService(db, session(() => Promise.resolve(answer())), { timers });

    await episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" });
    await idle(episodes);
    const live = rows(db).find((row) => row.kind === "human")!.wakeId;

    const waking = episodes.wake(input());
    for (let step = 0; step < 10; step += 1) await Promise.resolve();

    expect(calls).toHaveLength(0);
    expect(transitions(db, "cell-1")).toEqual(["opened"]);
    expect(timers.pending().map((timer) => timer.delayMs)).toEqual([EPISODE_BOUNDS.deferralBoundMs]);
    // Deferring leaves the resident episode open and unsealed.
    expect(factoryTransitions(db, FACTORY, live)).toEqual(["opened"]);

    const stopping = episodes.stop();
    expect(await waking).toEqual({ status: "unsuccessful", reason: "hub-stopping" });
    await stopping;
  });

  it("a deferred wake preempts an idle episode when its bound expires", async () => {
    const db = await open(await newDir());
    const timers = timerHarness();
    const { episodes, calls } = residentService(db, session(() => Promise.resolve(answer())), { timers });

    await episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" });
    await idle(episodes);
    const live = rows(db).find((row) => row.kind === "human")!.wakeId;

    const waking = episodes.wake(input());
    for (let step = 0; step < 10; step += 1) await Promise.resolve();
    expect(calls).toHaveLength(0);

    await timers.fire();

    expect(await waking).toEqual({ status: "sealed" });
    expect(calls).toHaveLength(1);
    expect(factoryTransitions(db, FACTORY, live)).toEqual(["opened", "sealed", "reclaimed"]);
    expect(
      rows(db)
        .filter((row) => row.wakeId === live && row.kind === "outcome")
        .map((row) => row.text),
    ).toEqual([OUTCOME_ROTATED["deferral-expired"]]);
    expect(transitions(db, "cell-1")).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
  });

  it("a deferred wake waits for a turn in flight, then preempts", async () => {
    const db = await open(await newDir());
    const timers = timerHarness();
    const held = deferred<PromptOutcome>();
    const { episodes, calls } = residentService(db, session(() => held.promise), { timers });

    const admitting = episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" });
    for (let step = 0; step < 50 && !episodes.conversationState!(FACTORY).inFlight; step += 1) {
      await Promise.resolve();
    }
    await admitting;
    expect(episodes.conversationState!(FACTORY).inFlight).toBe(true);
    const live = rows(db).find((row) => row.kind === "human")!.wakeId;

    const waking = episodes.wake(input());
    for (let step = 0; step < 10; step += 1) await Promise.resolve();
    expect(calls).toHaveLength(0);

    await timers.fire();
    // The bound expired, but the human turn is still in flight: no seal and no child yet.
    expect(calls).toHaveLength(0);
    expect(factoryTransitions(db, FACTORY, live)).toEqual(["opened"]);

    held.resolve(answer("human first"));
    for (let step = 0; step < 100 && calls.length === 0; step += 1) await Promise.resolve();

    expect(await waking).toEqual({ status: "sealed" });
    expect(calls).toHaveLength(1);
    expect(rows(db).find((row) => row.kind === "reply" && row.wakeId === live)?.text).toBe("human first");
    expect(factoryTransitions(db, FACTORY, live)).toEqual(["opened", "sealed", "reclaimed"]);
    expect(
      rows(db)
        .filter((row) => row.wakeId === live && row.kind === "outcome")
        .map((row) => row.text),
    ).toEqual([OUTCOME_ROTATED["deferral-expired"]]);
  });

  it("a resident sealed by another cause releases its deferred wakes at the reclaim", async () => {
    const db = await open(await newDir());
    const timers = timerHarness();
    const { episodes, calls, target } = residentService(db, session(() => Promise.resolve(answer())), { timers });

    await episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" });
    await idle(episodes);
    const live = rows(db).find((row) => row.kind === "human")!.wakeId;

    const first = episodes.wake(input("cell-1"));
    const second = episodes.wake(input("cell-2"));
    const order: string[] = [];
    void first.then(() => order.push("cell-1"));
    void second.then(() => order.push("cell-2"));
    for (let step = 0; step < 10; step += 1) await Promise.resolve();
    expect(calls).toHaveLength(0);

    // Another cause seals and reclaims first; the bound has not expired and no human turn waits.
    await target()!.seal("idle-bound");

    expect(await Promise.all([first, second])).toEqual([{ status: "sealed" }, { status: "sealed" }]);
    expect(order).toEqual(["cell-1", "cell-2"]);
    expect(calls).toHaveLength(2);
    expect(timers.pending()).toEqual([]);
    expect(factoryTransitions(db, FACTORY, live)).toEqual(["opened", "sealed", "reclaimed"]);
    expect(
      rows(db)
        .filter((row) => row.wakeId === live && row.kind === "outcome")
        .map((row) => row.text),
    ).toEqual([OUTCOME_ROTATED["idle-bound"]]);
  });

  it("a waiting human turn goes first after a reclaim when the wake's bound has not expired", async () => {
    const db = await open(await newDir());
    const timers = timerHarness();
    let prompts = 0;
    const sdk = session(() => {
      prompts += 1;
      return Promise.resolve(answer(prompts === 1 ? "first" : "human second"));
    });
    const { episodes, calls, target } = residentService(db, sdk, { timers });

    await episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "a".repeat(300 * 1024) });
    await idle(episodes);
    const live = rows(db).find((row) => row.kind === "human")!.wakeId;

    const waking = episodes.wake(input());
    for (let step = 0; step < 10; step += 1) await Promise.resolve();
    expect(calls).toHaveLength(0);

    // This admission crosses the growth bound: it seals the episode it waits behind, then opens its own.
    await episodes.turn!({ factoryId: FACTORY, turnId: "turn-2", text: "b".repeat(230 * 1024) });
    await idle(episodes);

    // The human turn's own reclaim released nothing: the human runs first and the wake stays deferred.
    expect(calls).toHaveLength(0);
    expect(timers.pending()).toHaveLength(1);
    expect(factoryTransitions(db, FACTORY, live)).toEqual(["opened", "sealed", "reclaimed"]);

    // The next safe boundary releases it; the deferral bound never fires.
    await target()!.seal("idle-bound");

    expect(await waking).toEqual({ status: "sealed" });
    expect(calls).toHaveLength(1);
    expect(rows(db).filter((row) => row.kind === "reply").map((row) => row.text)).toEqual([
      "first",
      "human second",
      "headless",
    ]);
    expect(timers.pending()).toEqual([]);
  });

  it("a later same-factory wake stays behind the deferred queue while a human admission waits for the lease", async () => {
    const db = await open(await newDir());
    const timers = timerHarness();
    const lease = createChildLease();
    const { runner, calls } = recorder(() => Promise.resolve(completed("headless")));
    let prompts = 0;
    const sdk = session(() => {
      prompts += 1;
      return Promise.resolve(answer(prompts === 1 ? "first" : "human second"));
    });
    let target: ResidentEpisode | undefined;
    const episodes = createForemanEpisodeService({
      db,
      runner,
      headlessArgs: HEADLESS_ARGS,
      now: () => NOW,
      lease,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      resident: (factory) =>
        (target = createResidentEpisode({
          db,
          factoryId: factory,
          lease,
          now: () => NOW,
          assert: () => true,
          open: (_signal, onLaunched) => {
            onLaunched(sdk.pgid);
            return Promise.resolve({ ok: true, session: sdk });
          },
        })),
    });

    await episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "a".repeat(300 * 1024) });
    await idle(episodes);

    const older = episodes.wake(input("cell-1"));
    const order: string[] = [];
    void older.then(() => order.push("cell-1"));
    for (let step = 0; step < 10; step += 1) await Promise.resolve();
    expect(calls).toHaveLength(0);
    expect(timers.pending().map((timer) => timer.delayMs)).toEqual([EPISODE_BOUNDS.deferralBoundMs]);

    // Another factory's request is already next for the one shared child lease.
    const rival = lease.acquire();

    // This admission crosses the growth bound: it rotates the episode the older wake waits behind
    // and then waits itself, with no open episode, for the lease the rival now holds.
    const human = episodes.turn!({ factoryId: FACTORY, turnId: "turn-2", text: "b".repeat(230 * 1024) });
    for (let step = 0; step < 50; step += 1) await Promise.resolve();
    expect(target!.isOpen()).toBe(false);

    // A later wake claimed in that gap joins the older deferred claim instead of the drain.
    const later = episodes.wake(input("cell-2"));
    void later.then(() => order.push("cell-2"));
    for (let step = 0; step < 10; step += 1) await Promise.resolve();
    expect(calls).toHaveLength(0);
    expect(timers.pending()).toHaveLength(1);

    const rivalHold = await rival;
    rivalHold!.release("gone");
    await human;
    await idle(episodes);

    // The human's new episode seals at its own boundary; the deferred claims then run in order.
    await target!.seal("idle-bound");

    expect(await Promise.all([older, later])).toEqual([{ status: "sealed" }, { status: "sealed" }]);
    expect(order).toEqual(["cell-1", "cell-2"]);
    expect(calls).toHaveLength(2);
    expect(transitions(db, "cell-1")).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
    expect(transitions(db, "cell-2")).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
    expect(rows(db).filter((row) => row.kind === "reply").map((row) => row.text)).toEqual([
      "first",
      "human second",
      "headless",
      "headless",
    ]);
    expect(timers.pending()).toEqual([]);
    await episodes.stop();
  });

  it("stop voids every deferred wake with one controlled outcome row each", async () => {
    const db = await open(await newDir());
    const timers = timerHarness();
    const { episodes, calls } = residentService(db, session(() => Promise.resolve(answer())), { timers });

    await episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" });
    await idle(episodes);

    const first = episodes.wake(input("cell-1"));
    const second = episodes.wake(input("cell-2"));
    for (let step = 0; step < 10; step += 1) await Promise.resolve();
    expect(timers.pending()).toHaveLength(1);

    const stopping = episodes.stop();
    expect(await Promise.all([first, second])).toEqual([
      { status: "unsuccessful", reason: "hub-stopping" },
      { status: "unsuccessful", reason: "hub-stopping" },
    ]);
    await stopping;

    expect(calls).toHaveLength(0);
    expect(timers.pending()).toEqual([]);
    for (const cell of ["cell-1", "cell-2"]) {
      expect(transitions(db, cell)).toEqual(["opened", "refused"]);
      expect(forWake(db, cell).map((row) => row.kind)).toEqual(["event", "outcome"]);
      expect(forWake(db, cell)[1]?.text).toBe(OUTCOME_REFUSED);
    }
  });

  it("an expired wake takes the next slot ahead of a growth rotation's human replacement", async () => {
    const db = await open(await newDir());
    const timers = timerHarness();
    const lease = createChildLease();
    let openAtRun: boolean | undefined;
    let target: ResidentEpisode | undefined;
    const { runner, calls } = recorder(() => {
      openAtRun = target!.isOpen();
      return Promise.resolve(completed("headless"));
    });
    let prompts = 0;
    const closing = deferred<TreeState>();
    let closes = 0;
    const sdk = session(() => {
      prompts += 1;
      return Promise.resolve(answer(prompts === 1 ? "first" : "human second"));
    });
    sdk.close = () => {
      closes += 1;
      return closing.promise;
    };
    const episodes = createForemanEpisodeService({
      db,
      runner,
      headlessArgs: HEADLESS_ARGS,
      now: () => NOW,
      lease,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      resident: (factory) =>
        (target = createResidentEpisode({
          db,
          factoryId: factory,
          lease,
          now: () => NOW,
          assert: () => true,
          open: (_signal, onLaunched) => {
            onLaunched(sdk.pgid);
            return Promise.resolve({ ok: true, session: sdk });
          },
        })),
    });

    await episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "a".repeat(300 * 1024) });
    await idle(episodes);
    const firstEpisode = rows(db).find((row) => row.kind === "human")!.wakeId;

    const waking = episodes.wake(input("cell-1"));
    for (let step = 0; step < 10; step += 1) await Promise.resolve();
    expect(calls).toHaveLength(0);
    expect(timers.pending().map((timer) => timer.delayMs)).toEqual([EPISODE_BOUNDS.deferralBoundMs]);

    // The human turn crosses the growth bound and blocks at the episode's gated close.
    const human = episodes.turn!({ factoryId: FACTORY, turnId: "turn-2", text: "b".repeat(230 * 1024) });
    for (let step = 0; step < 50; step += 1) await Promise.resolve();
    expect(closes).toBe(1);
    expect(target!.isOpen()).toBe(true);

    // The bound expires while that rotation still owns the slot: the wake keeps its place.
    await timers.fire();
    closing.resolve("gone");

    const [admission, wakeResult] = await Promise.all([human, waking]);

    expect(admission).toMatchObject({ status: "admitted", turnId: "turn-2" });
    expect(wakeResult).toEqual({ status: "sealed" });
    expect(calls).toHaveLength(1);
    expect(openAtRun).toBe(false);
    expect(timers.pending()).toEqual([]);
    expect(rows(db).filter((row) => row.kind === "reply").map((row) => row.text)).toEqual([
      "first",
      "headless",
      "human second",
    ]);
    expect(factoryTransitions(db, FACTORY, firstEpisode)).toEqual(["opened", "sealed", "reclaimed"]);
    const secondEpisode = rows(db).filter((row) => row.kind === "human")[1]!.wakeId;
    expect(secondEpisode).not.toBe(firstEpisode);
    expect(factoryTransitions(db, FACTORY, secondEpisode)).toEqual(["opened"]);
    expect(transitions(db, "cell-1")).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
    expect(rows(db).map((row) => row.text)).not.toContain(OUTCOME_ROTATED["deferral-expired"]);
    await episodes.stop();
  });

  it("an expired wake is not stranded by a replacement when another factory owns the drain", async () => {
    const db = await open(await newDir());
    const timers = timerHarness();
    const lease = createChildLease();
    const B = factoryId("factory-b");
    const residents = new Map<FactoryId, ResidentEpisode>();
    const runs: { readonly cell: string; readonly residentOpen: boolean }[] = [];
    const { runner, calls } = recorder((request) => {
      runs.push({
        cell: (request.stdin ?? "").includes("cell cell-b") ? "cell-b" : "cell-a",
        residentOpen: residents.get(FACTORY)!.isOpen(),
      });
      return Promise.resolve(completed("headless"));
    });
    let prompts = 0;
    const closing = deferred<TreeState>();
    let closes = 0;
    const sdk = session(() => {
      prompts += 1;
      return Promise.resolve(answer(prompts === 1 ? "first" : "human second"));
    });
    sdk.close = () => {
      closes += 1;
      return closing.promise;
    };
    const episodes = createForemanEpisodeService({
      db,
      runner,
      headlessArgs: HEADLESS_ARGS,
      now: () => NOW,
      lease,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      resident: (factory) => {
        const entry = createResidentEpisode({
          db,
          factoryId: factory,
          lease,
          now: () => NOW,
          assert: () => true,
          open: (_signal, onLaunched) => {
            onLaunched(sdk.pgid);
            return Promise.resolve({ ok: true, session: sdk });
          },
        });
        residents.set(factory, entry);
        return entry;
      },
    });

    await episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "a".repeat(300 * 1024) });
    await idle(episodes);
    const firstEpisode = rows(db).find((row) => row.kind === "human")!.wakeId;

    // This factory's wake defers behind its open resident, with the deadline armed.
    const wakingA = episodes.wake(input("cell-a"));
    for (let step = 0; step < 10; step += 1) await Promise.resolve();
    expect(timers.pending().map((timer) => timer.delayMs)).toEqual([EPISODE_BOUNDS.deferralBoundMs]);

    // Another factory's ordinary wake owns the shared drain and waits for this factory's hold.
    const wakingB = episodes.wake(input("cell-b", B));
    for (let step = 0; step < 50; step += 1) await Promise.resolve();
    expect(calls).toHaveLength(0);
    expect(factoryTransitions(db, B, "cell.ready:cell-b")).toEqual(["opened"]);

    // The growth rotation owns the slot and blocks at the old SDK close.
    const human = episodes.turn!({ factoryId: FACTORY, turnId: "turn-2", text: "b".repeat(230 * 1024) });
    for (let step = 0; step < 50; step += 1) await Promise.resolve();
    expect(closes).toBe(1);
    expect(residents.get(FACTORY)!.isOpen()).toBe(true);

    // The deadline fires while the occupied drain still holds the rotation's close.
    await timers.fire();
    closing.resolve("gone");

    const [admission, wakeB] = await Promise.all([human, wakingB]);
    expect(admission).toMatchObject({ status: "admitted", turnId: "turn-2" });
    expect(wakeB).toEqual({ status: "sealed" });

    // B completes, the replacement takes the slot for its first turn, and the retained preemption
    // seals that replacement at the boundary: the overdue wake runs without a manual seal.
    let settled = false;
    void wakingA.then(() => {
      settled = true;
    });
    for (let step = 0; step < 500 && !settled; step += 1) await Promise.resolve();
    expect(settled).toBe(true);
    expect(await wakingA).toEqual({ status: "sealed" });
    expect(residents.get(FACTORY)!.isOpen()).toBe(false);

    expect(runs).toEqual([
      { cell: "cell-b", residentOpen: false },
      { cell: "cell-a", residentOpen: false },
    ]);
    expect(calls).toHaveLength(2);
    // This factory's replacement runs its first turn, then the overdue wake follows it.
    expect(rows(db).filter((row) => row.kind === "reply").map((row) => row.text)).toEqual([
      "first",
      "human second",
      "headless",
    ]);
    expect(
      listArchiveEntries(db, B)
        .filter((row) => row.kind === "reply")
        .map((row) => row.text),
    ).toEqual(["headless"]);
    expect(factoryTransitions(db, FACTORY, firstEpisode)).toEqual(["opened", "sealed", "reclaimed"]);
    const replacement = rows(db).filter((row) => row.kind === "human")[1]!.wakeId;
    expect(replacement).not.toBe(firstEpisode);
    expect(factoryTransitions(db, FACTORY, replacement)).toEqual(["opened", "sealed", "reclaimed"]);
    expect(
      rows(db)
        .filter((row) => row.wakeId === replacement && row.kind === "outcome")
        .map((row) => row.text),
    ).toEqual([OUTCOME_ROTATED["deferral-expired"]]);
    expect(transitions(db, "cell-a")).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
    expect(factoryTransitions(db, B, "cell.ready:cell-b")).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
    expect(timers.pending()).toEqual([]);
    await episodes.stop();
  });

  it("an expiry in a lease wait keeps its preemption to the replacement's first boundary", async () => {
    const db = await open(await newDir());
    const timers = timerHarness();
    const lease = createChildLease();
    let openAtRun: boolean | undefined;
    let target: ResidentEpisode | undefined;
    const { runner, calls } = recorder(() => {
      openAtRun = target!.isOpen();
      return Promise.resolve(completed("headless"));
    });
    let prompts = 0;
    const sdk = session(() => {
      prompts += 1;
      return Promise.resolve(answer(prompts === 1 ? "first" : "human second"));
    });
    const episodes = createForemanEpisodeService({
      db,
      runner,
      headlessArgs: HEADLESS_ARGS,
      now: () => NOW,
      lease,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      resident: (factory) =>
        (target = createResidentEpisode({
          db,
          factoryId: factory,
          lease,
          now: () => NOW,
          assert: () => true,
          open: (_signal, onLaunched) => {
            onLaunched(sdk.pgid);
            return Promise.resolve({ ok: true, session: sdk });
          },
        })),
    });

    await episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "a".repeat(300 * 1024) });
    await idle(episodes);
    const firstEpisode = rows(db).find((row) => row.kind === "human")!.wakeId;

    const waking = episodes.wake(input("cell-1"));
    for (let step = 0; step < 10; step += 1) await Promise.resolve();
    expect(calls).toHaveLength(0);

    // Another request already owns the next shared lease position.
    const rival = lease.acquire();
    const human = episodes.turn!({ factoryId: FACTORY, turnId: "turn-2", text: "b".repeat(230 * 1024) });
    for (let step = 0; step < 50; step += 1) await Promise.resolve();
    expect(target!.isOpen()).toBe(false);
    expect(timers.pending()).toHaveLength(1);

    // The deadline fires while that admission waits for the lease: it stays deferred, not drained.
    await timers.fire();
    expect(calls).toHaveLength(0);
    expect(timers.pending()).toEqual([]);
    expect(transitions(db, "cell-1")).toEqual(["opened"]);

    const rivalHold = await rival;
    if (rivalHold === null) throw new Error("expected a hold");
    rivalHold.release("gone");

    const [admission, wakeResult] = await Promise.all([human, waking]);

    expect(admission).toMatchObject({ status: "admitted", turnId: "turn-2" });
    expect(wakeResult).toEqual({ status: "sealed" });
    expect(calls).toHaveLength(1);
    expect(openAtRun).toBe(false);
    expect(timers.pending()).toEqual([]);
    expect(rows(db).filter((row) => row.kind === "reply").map((row) => row.text)).toEqual([
      "first",
      "human second",
      "headless",
    ]);
    expect(factoryTransitions(db, FACTORY, firstEpisode)).toEqual(["opened", "sealed", "reclaimed"]);
    const secondEpisode = rows(db).filter((row) => row.kind === "human")[1]!.wakeId;
    expect(factoryTransitions(db, FACTORY, secondEpisode)).toEqual(["opened", "sealed", "reclaimed"]);
    expect(
      rows(db)
        .filter((row) => row.wakeId === secondEpisode && row.kind === "outcome")
        .map((row) => row.text),
    ).toEqual([OUTCOME_ROTATED["deferral-expired"]]);
    expect(transitions(db, "cell-1")).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
    await episodes.stop();
  });

  it("an older same-factory wake does not clear a younger overdue wake's preemption", async () => {
    const db = await open(await newDir());
    const timers = timerHarness();
    const lease = createChildLease();
    const B = factoryId("factory-b");
    const residents = new Map<FactoryId, ResidentEpisode>();
    const runs: { readonly cell: string; readonly residentOpen: boolean }[] = [];
    const bGate = deferred<void>();
    const { runner, calls } = recorder((request) => {
      const stdin = request.stdin ?? "";
      const cell = stdin.includes("cell cell-b1") ? "b1" : stdin.includes("cell cell-a2") ? "a2" : "a1";
      runs.push({ cell, residentOpen: residents.get(FACTORY)?.isOpen() ?? false });
      // The rival wake holds the drain while the third human turn arrives.
      return cell === "b1"
        ? bGate.promise.then(() => completed(`headless ${cell}`))
        : Promise.resolve(completed(`headless ${cell}`));
    });
    let prompts = 0;
    const closing = deferred<TreeState>();
    let closes = 0;
    const sdk = session(() => {
      prompts += 1;
      return Promise.resolve(
        answer(prompts === 1 ? "first" : prompts === 2 ? "human second" : "human third"),
      );
    });
    sdk.close = () => {
      closes += 1;
      return closing.promise;
    };
    const episodes = createForemanEpisodeService({
      db,
      runner,
      headlessArgs: HEADLESS_ARGS,
      now: () => NOW,
      lease,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      resident: (factory) => {
        const entry = createResidentEpisode({
          db,
          factoryId: factory,
          lease,
          now: () => NOW,
          assert: () => true,
          open: (_signal, onLaunched) => {
            onLaunched(sdk.pgid);
            return Promise.resolve({ ok: true, session: sdk });
          },
        });
        residents.set(factory, entry);
        return entry;
      },
    });
    // Another request owns the shared slot, so this factory's first human admission waits for it.
    const rival = lease.acquire();
    const first = episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "a".repeat(300 * 1024) });
    for (let step = 0; step < 50; step += 1) await Promise.resolve();
    expect(residents.get(FACTORY)!.isOpen()).toBe(false);

    // The older wake lands in that admission gap with no open resident and no deferred queue, so it
    // joins the shared drain and waits for the lease behind the admission.
    const older = episodes.wake(input("cell-a1"));
    for (let step = 0; step < 50; step += 1) await Promise.resolve();
    expect(calls).toHaveLength(0);

    // A rival factory's wake queues behind it in the same drain, still waiting for the lease.
    const rivalB = episodes.wake(input("cell-b1", B));
    for (let step = 0; step < 50; step += 1) await Promise.resolve();
    expect(calls).toHaveLength(0);

    const rivalHold = await rival;
    if (rivalHold === null) throw new Error("expected a hold");
    rivalHold.release("gone");
    await first;
    await idle(episodes);
    expect(residents.get(FACTORY)!.isOpen()).toBe(true);

    // A younger wake of the same factory defers behind that resident, in the older wake's drain.
    const younger = episodes.wake(input("cell-a2"));
    for (let step = 0; step < 10; step += 1) await Promise.resolve();
    expect(timers.pending().map((timer) => timer.delayMs)).toEqual([EPISODE_BOUNDS.deferralBoundMs]);

    // The growth rotation blocks at the old SDK close while the older wake still owns the drain.
    const rotating = episodes.turn!({ factoryId: FACTORY, turnId: "turn-2", text: "b".repeat(230 * 1024) });
    for (let step = 0; step < 50; step += 1) await Promise.resolve();
    expect(closes).toBe(1);
    expect(residents.get(FACTORY)!.isOpen()).toBe(true);

    // The younger wake's deadline fires now; the older same-factory wake then takes the freed slot.
    await timers.fire();
    closing.resolve("gone");

    const [admission, olderResult] = await Promise.all([rotating, older]);
    expect(admission).toMatchObject({ status: "admitted", turnId: "turn-2" });
    expect(olderResult).toEqual({ status: "sealed" });

    // That replacement's first-boundary seal hands the lease to the rival wake, so the overdue claim
    // waits behind an occupied drain with no timer left. Its marker must survive the seal request.
    for (let step = 0; step < 500 && calls.length < 2; step += 1) await Promise.resolve();
    expect(calls).toHaveLength(2);
    expect(runs.map((run) => run.cell)).toEqual(["a1", "b1"]);
    expect(prompts).toBe(2);

    // A third human turn of this factory lands while the rival wake owns the drain.
    const third = episodes.turn!({ factoryId: FACTORY, turnId: "turn-3", text: "c" });
    for (let step = 0; step < 50; step += 1) await Promise.resolve();
    expect(calls).toHaveLength(2);
    expect(prompts).toBe(2);

    // The rival releases to that human, which runs its first turn and is preempted at its boundary.
    bGate.resolve();
    expect(await third).toMatchObject({ status: "admitted", turnId: "turn-3" });
    expect(await rivalB).toEqual({ status: "sealed" });
    await idle(episodes);

    // No manual seal: the retained preemption settles the overdue wake behind the third human turn.
    let settled = false;
    void younger.then(() => {
      settled = true;
    });
    for (let step = 0; step < 500 && !settled; step += 1) await Promise.resolve();
    expect(settled).toBe(true);
    expect(await younger).toEqual({ status: "sealed" });
    expect(residents.get(FACTORY)!.isOpen()).toBe(false);

    expect(runs).toEqual([
      { cell: "a1", residentOpen: false },
      { cell: "b1", residentOpen: false },
      { cell: "a2", residentOpen: false },
    ]);
    expect(calls).toHaveLength(3);
    expect(rows(db).filter((row) => row.kind === "reply").map((row) => row.text)).toEqual([
      "first",
      "headless a1",
      "human second",
      "human third",
      "headless a2",
    ]);
    expect(
      listArchiveEntries(db, B)
        .filter((row) => row.kind === "reply")
        .map((row) => row.text),
    ).toEqual(["headless b1"]);
    const replacements = rows(db)
      .filter((row) => row.kind === "human")
      .map((row) => row.wakeId);
    expect(replacements).toHaveLength(3);
    for (const replacement of replacements.slice(1)) {
      expect(
        rows(db)
          .filter((row) => row.wakeId === replacement && row.kind === "outcome")
          .map((row) => row.text),
      ).toEqual([OUTCOME_ROTATED["deferral-expired"]]);
    }
    expect(transitions(db, "cell-a1")).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
    expect(transitions(db, "cell-a2")).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
    expect(factoryTransitions(db, B, "cell.ready:cell-b1")).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
    expect(timers.pending()).toEqual([]);
    await episodes.stop();
  });

  it("stop during a delayed growth rotation refuses the waiting turn and starts no child", async () => {
    const db = await open(await newDir());
    const timers = timerHarness();
    const closing = deferred<TreeState>();
    let closes = 0;
    let prompts = 0;
    const sdk = session(() => {
      prompts += 1;
      return Promise.resolve(answer(`reply ${prompts}`));
    });
    sdk.close = () => {
      closes += 1;
      return closing.promise;
    };
    const { episodes, calls } = residentService(db, sdk, { timers });

    await episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "a".repeat(300 * 1024) });
    await idle(episodes);
    const live = rows(db).find((row) => row.kind === "human")!.wakeId;

    const rotating = episodes.turn!({ factoryId: FACTORY, turnId: "turn-2", text: "b".repeat(230 * 1024) });
    for (let step = 0; step < 50; step += 1) await Promise.resolve();
    expect(closes).toBe(1);
    expect(rows(db).filter((row) => row.kind === "human")).toHaveLength(1);

    let settled = false;
    void rotating.then(() => {
      settled = true;
    });
    const stopping = episodes.stop();
    closing.resolve("gone");
    await stopping;

    // stop waited for the admission's cleanup; it refused before any claim or launch.
    expect(settled).toBe(true);
    expect(await rotating).toEqual({ status: "refused", reason: "hub-stopping" });
    expect(prompts).toBe(1);
    expect(rows(db).filter((row) => row.kind === "human")).toHaveLength(1);
    expect(calls).toHaveLength(0);
    expect(factoryTransitions(db, FACTORY, live)).toEqual(["opened", "sealed", "reclaimed"]);
    expect(rows(db).filter((row) => row.kind === "outcome").map((row) => row.text)).toEqual([
      OUTCOME_ROTATED["growth-bound"],
    ]);
    expect(timers.pending()).toEqual([]);
  });

  it("stop closes lease admission before draining so a waiting resident cannot claim or launch", async () => {
    const db = await open(await newDir());
    const lease = createChildLease();
    const A = factoryId("factory-a");
    const B = factoryId("factory-b");
    const opened: FactoryId[] = [];
    const episodes = createForemanEpisodeService({
      db,
      runner: recorder().runner,
      headlessArgs: HEADLESS_ARGS,
      now: () => NOW,
      lease,
      resident: (factory) =>
        createResidentEpisode({
          db,
          factoryId: factory,
          lease,
          now: () => NOW,
          assert: () => true,
          open: (_signal, onLaunched) => {
            opened.push(factory);
            onLaunched(2_000_000 + opened.length);
            return Promise.resolve({ ok: true, session: session(() => Promise.resolve(answer())) });
          },
        }),
    });

    expect(await episodes.turn!({ factoryId: A, turnId: "turn-a", text: "hello a" })).toMatchObject({
      status: "admitted",
    });
    for (let step = 0; step < 100 && episodes.conversationState!(A).inFlight; step += 1) {
      await Promise.resolve();
    }
    expect(episodes.conversationState!(A).inFlight).toBe(false);

    // B opens its episode and waits for A's hold: no claim, no child.
    const waiting = episodes.turn!({ factoryId: B, turnId: "turn-b", text: "hello b" });
    for (let step = 0; step < 50; step += 1) await Promise.resolve();
    expect(factoryTransitions(db, B, `resident:${NOW}:1`)).toEqual(["opened"]);
    expect(listArchiveEntries(db, B)).toEqual([]);

    const stopping = episodes.stop();
    const [result] = await Promise.all([waiting, stopping]);

    expect(result).toEqual({ status: "refused", reason: "hub-stopping" });
    expect(opened).toEqual([A]);
    expect(listArchiveEntries(db, B).map((row) => row.kind)).toEqual(["outcome"]);
    expect(listArchiveEntries(db, B)[0]?.text).toBe(OUTCOME_ROTATED.drain);
    expect(factoryTransitions(db, B, `resident:${NOW}:1`)).toEqual(["opened", "sealed", "reclaimed"]);
    expect(factoryTransitions(db, A, `resident:${NOW}:1`)).toEqual(["opened", "sealed", "reclaimed"]);
  });

  it("the deferral timer never starts a second child", async () => {
    const db = await open(await newDir());
    const timers = timerHarness();
    const held = deferred<RunOutcome>();
    let openAtRun: boolean | undefined;
    let probe: (() => boolean) | undefined;
    const { episodes, calls, target } = residentService(db, session(() => Promise.resolve(answer())), {
      timers,
      respond: () => {
        openAtRun = probe!();
        return held.promise;
      },
    });
    probe = () => target()!.isOpen();

    await episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" });
    await idle(episodes);

    const waking = episodes.wake(input());
    for (let step = 0; step < 10; step += 1) await Promise.resolve();

    await timers.fire();
    expect(calls).toHaveLength(1);
    // The resident was reclaimed before the wake's child launched.
    expect(openAtRun).toBe(false);

    // A second expiry has nothing armed and cannot launch another child.
    await timers.fire();
    expect(calls).toHaveLength(1);

    held.resolve(completed("headless"));
    expect(await waking).toEqual({ status: "sealed" });
    expect(calls).toHaveLength(1);
  });

  it("one factory's expiry leaves another factory's resident and deadline intact", async () => {
    const db = await open(await newDir());
    const timers = timerHarness();
    const { runner, calls } = recorder(() => Promise.resolve(completed("headless")));
    const OTHER = factoryId("factory-2");
    // Two factories cannot hold the one shared child lease at once, so the deadline bookkeeping is
    // observed through the resident interface: each stub stays open until its own expiry seals it.
    const residentOpen = new Map<FactoryId, boolean>();
    const sealed: { readonly factory: FactoryId; readonly reason: string }[] = [];
    const observers = new Map<FactoryId, () => void>();
    const episodes = createForemanEpisodeService({
      db,
      runner,
      headlessArgs: HEADLESS_ARGS,
      now: () => NOW,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      resident: (factory) => ({
        submit: () => Promise.resolve({ status: "busy" }),
        state: () => ({ inFlight: false, humanSequence: null }),
        isOpen: () => residentOpen.get(factory) !== false,
        seal: (reason) => {
          sealed.push({ factory, reason });
          residentOpen.set(factory, false);
          observers.get(factory)?.();
          return Promise.resolve();
        },
        onReclaimed: (handler) => observers.set(factory, handler),
        drain: () => Promise.resolve(),
      }),
    });

    const wakingA = episodes.wake(input("cell-a", FACTORY));
    const wakingB = episodes.wake(input("cell-b", OTHER));
    for (let step = 0; step < 10; step += 1) await Promise.resolve();
    expect(calls).toHaveLength(0);
    // One deadline per factory, not one shared timer.
    expect(timers.pending().map((timer) => timer.delayMs)).toEqual([
      EPISODE_BOUNDS.deferralBoundMs,
      EPISODE_BOUNDS.deferralBoundMs,
    ]);

    // A's expiry seals only A and releases only A's wake.
    await timers.fireNext();
    expect(await wakingA).toEqual({ status: "sealed" });
    expect(calls).toHaveLength(1);
    expect(sealed).toEqual([{ factory: FACTORY, reason: "deferral-expired" }]);

    // B is still open past A's deadline, with its own deadline still armed.
    expect(residentOpen.get(OTHER)).not.toBe(false);
    expect(timers.pending()).toHaveLength(1);

    // B's own boundary seals it and releases its wake.
    await timers.fireNext();
    expect(await wakingB).toEqual({ status: "sealed" });
    expect(calls).toHaveLength(2);
    expect(sealed).toEqual([
      { factory: FACTORY, reason: "deferral-expired" },
      { factory: OTHER, reason: "deferral-expired" },
    ]);
    expect(timers.pending()).toEqual([]);
    await episodes.stop();
  });

  it("a deferred wake redelivered after a restart answers duplicate", async () => {
    const dir = await newDir();
    const first = await open(dir);
    const timers = timerHarness();
    const before = residentService(first, session(() => Promise.resolve(answer())), { timers });

    await before.episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" });
    await idle(before.episodes);
    const waking = before.episodes.wake(input());
    for (let step = 0; step < 10; step += 1) await Promise.resolve();
    expect(before.calls).toHaveLength(0);

    const stopping = before.episodes.stop();
    expect(await waking).toEqual({ status: "unsuccessful", reason: "hub-stopping" });
    await stopping;
    first.close();
    dbs.splice(dbs.indexOf(first), 1);

    const reopened = await open(dir);
    const restarted = residentService(reopened, session(() => Promise.resolve(answer())), {
      timers: timerHarness(),
    });
    expect(await restarted.episodes.wake(input())).toEqual({ status: "duplicate" });

    expect(restarted.calls).toHaveLength(0);
    // The stop voided the deferred wake; the redelivery writes nothing beyond that opening record.
    expect(transitions(reopened, "cell-1")).toEqual(["opened", "refused"]);
    expect(forWake(reopened, "cell-1").map((row) => row.kind)).toEqual(["event", "outcome"]);
  });
});

describe("resident facade", () => {
  function stubResident(log: string[]): ResidentEpisode {
    return {
      submit: (input) => {
        log.push(`submit:${input.turnId}`);
        return Promise.resolve({ status: "admitted", turnId: input.turnId, humanSequence: 7 });
      },
      state: () => ({ inFlight: false, humanSequence: 7 }),
      isOpen: () => false,
      seal: () => Promise.resolve(),
      onReclaimed: () => {},
      drain: () => {
        log.push("drain");
        return Promise.resolve();
      },
    };
  }

  function facade(db: LeaseDb, log: string[]): ForemanEpisodeService {
    const { runner } = recorder();
    const target = stubResident(log);
    return createForemanEpisodeService({
      db,
      runner,
      headlessArgs: HEADLESS_ARGS,
      now: () => NOW,
      resident: (factory) => {
        log.push(`resident:${factory}`);
        return target;
      },
    });
  }

  it("counts a wake in flight until its episode settles", async () => {
    const db = await open(await newDir());
    let release!: (outcome: RunOutcome) => void;
    const held = new Promise<RunOutcome>((settle) => {
      release = settle;
    });
    const { runner } = recorder(() => held);
    const episodes = createForemanEpisodeService({
      db,
      runner,
      headlessArgs: HEADLESS_ARGS,
      now: () => NOW,
    });

    expect(episodes.inFlight()).toBe(0);
    const wake = episodes.wake(input());
    expect(episodes.inFlight()).toBeGreaterThan(0);

    release(completed("the answer"));
    await wake;

    expect(episodes.inFlight()).toBe(0);
  });

  it("turn forwards to the resident episode of that factory", async () => {
    const db = await open(await newDir());
    const log: string[] = [];
    const episodes = facade(db, log);

    expect(await episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" })).toEqual({
      status: "admitted",
      turnId: "turn-1",
      humanSequence: 7,
    });
    expect(log).toEqual(["resident:factory-1", "submit:turn-1"]);
  });

  it("conversationState reads the resident turn and the resident is built once", async () => {
    const db = await open(await newDir());
    const log: string[] = [];
    const episodes = facade(db, log);

    expect(episodes.conversationState!(FACTORY)).toEqual({ inFlight: false, humanSequence: 7 });
    await episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" });

    expect(log.filter((line) => line.startsWith("resident:"))).toEqual(["resident:factory-1"]);
  });

  it("a turn after stop is refused hub-stopping without reaching the resident", async () => {
    const db = await open(await newDir());
    const log: string[] = [];
    const episodes = facade(db, log);

    await episodes.stop();

    expect(await episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" })).toEqual({
      status: "refused",
      reason: "hub-stopping",
    });
    expect(log).not.toContain("submit:turn-1");
  });

  it("stop drains every resident episode", async () => {
    const db = await open(await newDir());
    const log: string[] = [];
    const episodes = facade(db, log);

    await episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" });
    await episodes.stop();

    expect(log).toContain("drain");
  });

  it("without a resident target the turn surface is absent", async () => {
    const db = await open(await newDir());
    const { runner } = recorder();
    const episodes = createForemanEpisodeService({ db, runner, headlessArgs: HEADLESS_ARGS, now: () => NOW });

    expect(episodes.turn).toBeUndefined();
    expect(episodes.conversationState).toBeUndefined();
  });
});

describe("resident composition retry", () => {
  it("retries a failed composition on a later admission instead of caching the refusal", async () => {
    const db = await open(await newDir());
    const lease = createChildLease();
    const { runner } = recorder();
    let calls = 0;
    const episodes = createForemanEpisodeService({
      db,
      runner,
      headlessArgs: HEADLESS_ARGS,
      now: () => NOW,
      lease,
      resident: (factory) => {
        calls += 1;
        if (calls === 1) return undefined;
        return createResidentEpisode({
          db,
          factoryId: factory,
          lease,
          now: () => NOW,
          assert: () => true,
          open: (_signal, onLaunched) => {
            onLaunched(2_000_777);
            return Promise.resolve({ ok: true, session: session(() => Promise.resolve(answer("ok"))) });
          },
        });
      },
    });

    const first = await episodes.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" });
    expect(first).toEqual({ status: "refused", reason: "carrier-unavailable" });
    const claims = (): number => {
      const row = db.connection
        .prepare("SELECT COUNT(*) AS count FROM foreman_turn_claims WHERE factory_id = ?")
        .get(FACTORY) as unknown as { readonly count: number };
      return row.count;
    };
    expect(claims()).toBe(0);

    const second = await episodes.turn!({ factoryId: FACTORY, turnId: "turn-2", text: "hello" });
    expect(second).toMatchObject({ status: "admitted", turnId: "turn-2" });
    await idle(episodes);
    expect(calls).toBe(2);
    expect(claims()).toBe(1);
  });
});

describe("trusted factory context", () => {
  it("refuses an unresolvable context before the claim, the child, or a prompt", async () => {
    const db = await open(await newDir());
    const { runner, calls } = recorder();
    const events: ForemanEpisodeEvent[] = [];
    const episodes = createForemanEpisodeService({
      db,
      runner,
      headlessArgs: HEADLESS_ARGS,
      now: () => NOW,
      emit: (event) => events.push(event),
      contextFor: () => err("FACTORY_ROOT_UNSAFE", "unsafe factory root"),
    });

    const result = await episodes.wake(input());

    expect(result).toEqual({ status: "refused", reason: "carrier-unavailable" });
    expect(events).toEqual([
      { factoryId: FACTORY, cellId: cellId("cell-1"), status: "refused", reason: "carrier-unavailable" },
    ]);
    expect(calls).toEqual([]);
    expect(listArchiveEntries(db, FACTORY)).toEqual([]);
    const claims = db.connection
      .prepare("SELECT COUNT(*) AS count FROM foreman_wake_claims WHERE factory_id = ?")
      .get(FACTORY) as unknown as { readonly count: number };
    expect(claims.count).toBe(0);
  });
});

describe("carrier readiness after claim", () => {
  const ATTEMPT = "cell.ready:cell-1:1";

  function carrier(recorded: string[], options: { readonly attemptFails?: boolean } = {}) {
    return {
      attempt: (attemptId: string) => {
        if (options.attemptFails === true) throw new Error("attempt directory unavailable");
        return {
          attemptId,
          mcpEntry: "/hub/factory-mcp/server.ts",
          pluginEntry: "/hub/dsh/profiles/factory-carrier-plugin.ts",
          mcpClientEntry: "/managed/runtime/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js",
          readyDir: `/ready/${attemptId}`,
          expected: {
            factoryId: FACTORY,
            attemptId,
            serverName: "factory",
            protocolVersion: "2025-11-25",
            tools: ["escalate_to_human"],
          },
        };
      },
      unavailable: (attemptId: string) => {
        recorded.push(attemptId);
        return {
          outcome: "aborted" as const,
          reason: "carrier-unavailable" as const,
          actionTaken: false as const,
          providerRequested: false as const,
          alarm: null,
          message: OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM,
        };
      },
      recordUnavailableAlarm: (attemptId: string) => {
        recorded.push(attemptId);
        return null;
      },
      health: (attemptId: string) => ({ attemptId, ready: () => true }),
    };
  }

  it("writes one aborted outcome after an unproven carrier and never a reply", async () => {
    const db = await open(await newDir());
    const { runner, calls } = recorder(() =>
      Promise.resolve({
        ok: false as const,
        code: "CARRIER_UNAVAILABLE" as const,
        message: "CARRIER_UNAVAILABLE: task input withheld",
        stdout: "",
        stderr: "",
        descendants: undefined,
      }),
    );
    const events: ForemanEpisodeEvent[] = [];
    const recorded: string[] = [];
    const episodes = createForemanEpisodeService({
      db,
      runner,
      headlessArgs: HEADLESS_ARGS,
      now: () => NOW,
      emit: (event) => events.push(event),
      carrierFor: () => carrier(recorded),
    });

    const result = await episodes.wake(input());

    expect(result).toEqual({ status: "aborted", reason: "carrier-unavailable" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.request.carrier?.expected.attemptId).toBe(ATTEMPT);
    expect(recorded).toEqual([ATTEMPT]);
    expect(events).toContainEqual({
      factoryId: FACTORY,
      cellId: cellId("cell-1"),
      status: "aborted",
      reason: "carrier-unavailable",
    });
    const archive = forWake(db, "cell-1");
    expect(archive.map((row) => row.kind)).toEqual(["event", "outcome"]);
    expect(archive.map((row) => row.text)).toContain(OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM);
    expect(transitions(db, "cell-1")).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
  });

  it("records the alarm without launching when the attempt directory cannot be created", async () => {
    const db = await open(await newDir());
    const { runner, calls } = recorder();
    const recorded: string[] = [];
    const episodes = createForemanEpisodeService({
      db,
      runner,
      headlessArgs: HEADLESS_ARGS,
      now: () => NOW,
      carrierFor: () => carrier(recorded, { attemptFails: true }),
    });

    const result = await episodes.wake(input());

    expect(result).toEqual({ status: "aborted", reason: "carrier-unavailable" });
    expect(calls).toEqual([]);
    expect(recorded).toEqual([ATTEMPT]);
    expect(forWake(db, "cell-1").map((row) => row.text)).toContain(OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM);
  });

  it.each(["HOME_CHANGED", "LAUNCH_FAILED"] as const)(
    "routes a post-claim %s launch refusal through the carrier outcome",
    async (code) => {
      const db = await open(await newDir());
      const { runner } = recorder(() =>
        Promise.resolve({
          ok: false as const,
          code,
          message: `${code}: the launch was refused`,
          stdout: "",
          stderr: "",
          descendants: undefined,
        }),
      );
      const events: ForemanEpisodeEvent[] = [];
      const recorded: string[] = [];
      const episodes = createForemanEpisodeService({
        db,
        runner,
        headlessArgs: HEADLESS_ARGS,
        now: () => NOW,
        emit: (event) => events.push(event),
        carrierFor: () => carrier(recorded),
      });

      const result = await episodes.wake(input());

      expect(result).toEqual({ status: "aborted", reason: "carrier-unavailable" });
      expect(recorded).toEqual([ATTEMPT]);
      expect(events).toContainEqual({
        factoryId: FACTORY,
        cellId: cellId("cell-1"),
        status: "aborted",
        reason: "carrier-unavailable",
      });
      expect(forWake(db, "cell-1").map((row) => row.text)).toContain(OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM);
    },
  );

  it("keeps a missing interpreter out of the carrier outcome", async () => {
    const db = await open(await newDir());
    const { runner } = recorder(() =>
      Promise.resolve({
        ok: false as const,
        code: "EXECUTABLE_MISSING",
        message: "EXECUTABLE_MISSING: no dsh executable",
        stdout: "",
        stderr: "",
        descendants: undefined,
      }),
    );
    const recorded: string[] = [];
    const episodes = createForemanEpisodeService({
      db,
      runner,
      headlessArgs: HEADLESS_ARGS,
      now: () => NOW,
      carrierFor: () => carrier(recorded),
    });

    const result = await episodes.wake(input());

    // A missing interpreter is a broken installation, not a readiness failure to alarm on.
    expect(result).toEqual({ status: "unsuccessful", reason: "runner-failed" });
    expect(recorded).toEqual([]);
    expect(forWake(db, "cell-1").map((row) => row.text)).not.toContain(OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM);
  });

  it("keeps cancellation and a survivor out of the carrier outcome", async () => {
    for (const [code, descendants] of [
      ["CANCELLED", undefined],
      ["DESCENDANTS_ALIVE", "alive"],
    ] as const) {
      const db = await open(await newDir());
      const { runner } = recorder(() =>
        Promise.resolve({
          ok: false as const,
          code,
          message: `${code}: not a carrier failure`,
          stdout: "",
          stderr: "",
          descendants,
        }),
      );
      const recorded: string[] = [];
      const episodes = createForemanEpisodeService({
        db,
        runner,
        headlessArgs: HEADLESS_ARGS,
        now: () => NOW,
        carrierFor: () => carrier(recorded),
      });

      const result = await episodes.wake(input());

      expect(result.status).toBe("unsuccessful");
      expect(recorded).toEqual([]);
      expect(forWake(db, "cell-1").map((row) => row.text)).not.toContain(OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM);
    }
  });
});

describe("validated launch composition", () => {
  it("launches the overlay admission read, not the replacement written while the lease is held", async () => {
    const db = await open(await newDir());
    const dir = await newDir();
    const tracked = PROFILE_PATCHES.headless;
    if (tracked === null) throw new Error("the tracked headless profile is missing");
    const validated = readFileSync(tracked, "utf8");
    const overlay = join(dir, "foreman-headless.yml");
    writeFileSync(overlay, validated);

    const generation = await isolatedGeneration(dir);
    const contracts = contractsFor(generation);
    const normative = parseOverlayRows(loadOverlay(validated));
    const plugin = fileURLToPath(new URL("./dsh/profiles/factory-carrier-plugin.ts", import.meta.url));
    const composition = () =>
      validateOverlay(overlay, generation.snapshots.headless, contracts.headless, normative, plugin);
    expect(composition()).not.toBeNull();

    // The attempt directory is the composition's owner: admission writes the validated bytes there.
    const readyDir = join(dir, "ready");
    mkdirSync(readyDir, { recursive: true, mode: 0o700 });
    const lease = createChildLease();
    const hold = await acquired(lease);
    const { runner, calls } = recorder();
    const episodes = createForemanEpisodeService({
      db,
      runner,
      headlessArgs: ["--profile", "headless", "--patch", overlay, "--json", "-"],
      now: () => NOW,
      lease,
      headlessLaunch: () => composition() ?? undefined,
      carrierFor: () => ({
        attempt: (attemptId: string) => ({
          attemptId,
          mcpEntry: "/hub/factory-mcp/server.ts",
          pluginEntry: plugin,
          mcpClientEntry: "/managed/runtime/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js",
          readyDir,
          expected: {
            factoryId: FACTORY,
            attemptId,
            serverName: "factory",
            protocolVersion: "2025-11-25",
            tools: ["escalate_to_human"],
          },
        }),
        unavailable: () => ({
          outcome: "aborted" as const,
          reason: "carrier-unavailable" as const,
          actionTaken: false as const,
          providerRequested: false as const,
          alarm: null,
          message: OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM,
        }),
        recordUnavailableAlarm: () => null,
        health: (attemptId: string) => ({ attemptId, ready: () => true }),
      }),
    });

    // The lease is held, so the wake validates the live overlay and then waits for it.
    const pending = episodes.wake(input());
    // The native closure is reopened on disk after admission read the composition.
    writeFileSync(
      overlay,
      validated.replace("- id: tool-bash\n  disabled: true", "- id: tool-bash\n  disabled: false"),
    );
    expect(composition()).toBeNull();

    hold.release("gone");
    await expect(pending).resolves.toEqual({ status: "sealed" });

    const args = calls[0]?.request.args ?? [];
    const index = args.indexOf("--patch");
    const launched = index < 0 ? undefined : args[index + 1];
    // The child loads the attempt's own copy of the bytes admission validated, not the live path.
    expect(launched).toBe(join(readyDir, "overlay.yml"));
    expect(readFileSync(launched as string, "utf8")).toBe(validated);
    expect(readFileSync(overlay, "utf8")).toContain("- id: tool-bash\n  disabled: false");
    // The profile's relative plugin name resolves in that directory.
    expect(existsSync(join(readyDir, "factory-carrier-plugin.ts"))).toBe(true);
  });

  it("routes a materialization failure through the post-claim carrier outcome without a child", async () => {
    const db = await open(await newDir());
    const dir = await newDir();
    const tracked = PROFILE_PATCHES.headless;
    if (tracked === null) throw new Error("the tracked headless profile is missing");
    const validated = readFileSync(tracked, "utf8");
    const overlay = join(dir, "foreman-headless.yml");
    writeFileSync(overlay, validated);
    const generation = await isolatedGeneration(dir);
    const contracts = contractsFor(generation);
    const normative = parseOverlayRows(loadOverlay(validated));
    const plugin = fileURLToPath(new URL("./dsh/profiles/factory-carrier-plugin.ts", import.meta.url));
    // A regular file where the attempt directory must be: the overlay write cannot succeed.
    const readyDir = join(dir, "ready");
    writeFileSync(readyDir, "not a directory");

    const { runner, calls } = recorder();
    const recorded: string[] = [];
    const events: ForemanEpisodeEvent[] = [];
    const episodes = createForemanEpisodeService({
      db,
      runner,
      headlessArgs: ["--profile", "headless", "--patch", overlay, "--json", "-"],
      now: () => NOW,
      emit: (event) => events.push(event),
      headlessLaunch: () =>
        validateOverlay(overlay, generation.snapshots.headless, contracts.headless, normative, plugin) ?? undefined,
      carrierFor: () => ({
        attempt: (attemptId: string) => ({
          attemptId,
          mcpEntry: "/hub/factory-mcp/server.ts",
          pluginEntry: plugin,
          mcpClientEntry: "/managed/runtime/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js",
          readyDir,
          expected: {
            factoryId: FACTORY,
            attemptId,
            serverName: "factory",
            protocolVersion: "2025-11-25",
            tools: ["escalate_to_human"],
          },
        }),
        unavailable: (attemptId: string) => {
          recorded.push(attemptId);
          return {
            outcome: "aborted" as const,
            reason: "carrier-unavailable" as const,
            actionTaken: false as const,
            providerRequested: false as const,
            alarm: null,
            message: OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM,
          };
        },
        recordUnavailableAlarm: (attemptId: string) => {
          recorded.push(attemptId);
          return null;
        },
        health: (attemptId: string) => ({ attemptId, ready: () => true }),
      }),
    });

    const result = await episodes.wake(input());

    expect(result).toEqual({ status: "aborted", reason: "carrier-unavailable" });
    // No child was launched: the failure is post-claim and pre-provider.
    expect(calls).toEqual([]);
    expect(recorded).toEqual(["cell.ready:cell-1:1"]);
    expect(events).toContainEqual({
      factoryId: FACTORY,
      cellId: cellId("cell-1"),
      status: "aborted",
      reason: "carrier-unavailable",
    });
    expect(forWake(db, "cell-1").map((row) => row.kind)).toEqual(["event", "outcome"]);
    expect(forWake(db, "cell-1").map((row) => row.text)).toContain(OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM);
    expect(transitions(db, "cell-1")).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
  });
});
