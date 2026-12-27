import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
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
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.js";
import type {
  ExternalBrainFrame,
  ExternalBrainOpenRequest,
  ExternalBrainPort,
  ExternalBrainReclaimProof,
  ExternalBrainResult,
  ExternalBrainSession,
  ExternalBrainTarget,
} from "./external-brain-port.ts";
import {
  EPISODE_DEADLINE_MS,
  EPISODE_REASONS,
  EVENT_TEXT,
  OUTCOME_REFUSED,
  OUTCOME_ROTATED,
  OUTCOME_SEALED,
  OUTCOME_TURN_ABORTED,
  OUTCOME_UNSUCCESSFUL,
  WAKE_REFUSALS,
  createForemanEpisodeService,
  type ForemanEpisodeDeps,
  type ForemanEpisodeEvent,
  type ForemanFrameEvent,
  type ForemanEpisodeService,
  type WakeInput,
} from "./foreman-episode.ts";
import { EPISODE_BOUNDS } from "./foreman-resident.ts";
import { FOREMAN_STANDING, measureWorkingSet } from "./foreman-working-set.ts";

const FACTORY = factoryId("factory-1");
const NOW = Date.parse("2026-12-05T00:00:00.000Z");
const TARGET: ExternalBrainTarget = { id: "fixture-brain", executable: "/opt/fixture-brain" };
const SEALED_TRANSITIONS = ["opened", "admitted", "sealed", "reclaimed"];

const dirs: string[] = [];
const dbs: LeaseDb[] = [];

async function newDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mstar-episode-"));
  dirs.push(dir);
  return dir;
}

async function open(dir: string): Promise<LeaseDb> {
  const db = await openLeaseDb(dir, openStore);
  dbs.push(db);
  return db;
}

async function freshDb(): Promise<LeaseDb> {
  return open(await newDir());
}

afterEach(async () => {
  vi.useRealTimers();
  for (const db of dbs.splice(0)) db.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface SessionState {
  readonly prompts: string[];
  readonly signals: (AbortSignal | undefined)[];
  cancelled: number;
  closed: number;
}

type BrainOpen = (
  request: ExternalBrainOpenRequest,
  index: number,
) => ExternalBrainResult<ExternalBrainSession> | Promise<ExternalBrainResult<ExternalBrainSession>>;
type BrainTurn = (
  prompt: string,
  onFrame: (frame: ExternalBrainFrame) => void,
  signal: AbortSignal | undefined,
  index: number,
) => ExternalBrainResult<void> | Promise<ExternalBrainResult<void>>;
type BrainClose = (index: number) => ExternalBrainReclaimProof | Promise<ExternalBrainReclaimProof>;

interface BrainOptions {
  readonly open?: BrainOpen;
  readonly turn?: BrainTurn;
  readonly close?: BrainClose;
  readonly pgid?: number | null;
  readonly reclaim?: (pgid: number) => ExternalBrainResult<ExternalBrainReclaimProof>;
}

interface FakeBrain {
  readonly port: ExternalBrainPort;
  readonly sessions: SessionState[];
  readonly openCalls: ExternalBrainOpenRequest[];
}

function fakeBrain(options: BrainOptions = {}): FakeBrain {
  const sessions: SessionState[] = [];
  const openCalls: ExternalBrainOpenRequest[] = [];
  const port: ExternalBrainPort = {
    discover: async () => ({ ok: true, value: [TARGET] }),
    probe: async () => ({ ok: true, value: undefined }),
    ...(options.reclaim === undefined ? {} : { reclaim: async (pgid: number) => options.reclaim!(pgid) }),
    async openSession(request) {
      openCalls.push(request);
      const index = openCalls.length;
      if (options.open !== undefined) {
        const opened = await options.open(request, index);
        if (!opened.ok) return opened;
        return opened;
      }
      const state: SessionState = { prompts: [], signals: [], cancelled: 0, closed: 0 };
      sessions.push(state);
      const session: ExternalBrainSession = {
        ...(options.pgid === undefined ? {} : { pgid: options.pgid }),
        async turn(prompt, onFrame, signal) {
          state.prompts.push(prompt);
          state.signals.push(signal);
          return await (options.turn?.(prompt, onFrame, signal, index) ?? {
            ok: true,
            value: undefined,
          });
        },
        cancel() {
          state.cancelled += 1;
        },
        async close() {
          state.closed += 1;
          return (await options.close?.(index)) ?? { pgid: 60 + index, treeState: "gone" };
        },
      };
      return { ok: true, value: session };
    },
  };
  return { port, sessions, openCalls };
}

function repliesWith(frames: readonly ExternalBrainFrame[]): BrainTurn {
  return async (_prompt, onFrame) => {
    for (const frame of frames) onFrame(frame);
    return { ok: true, value: undefined };
  };
}

function abortCancelled(): BrainTurn {
  return (_prompt, _onFrame, signal) =>
    new Promise<ExternalBrainResult<void>>((resolve) => {
      signal?.addEventListener(
        "abort",
        () => resolve({ ok: false, code: "CANCELLED", message: "stopped" }),
        { once: true },
      );
    });
}

interface Rig {
  readonly service: ForemanEpisodeService;
  readonly events: ForemanEpisodeEvent[];
  readonly alarms: string[];
  readonly alarmCalls: { readonly reason: string; readonly factoryId?: FactoryId }[];
  readonly frames: ForemanFrameEvent[];
}

function rig(db: LeaseDb, brain: FakeBrain, extra: Partial<ForemanEpisodeDeps> = {}): Rig {
  const events: ForemanEpisodeEvent[] = [];
  const alarms: string[] = [];
  const alarmCalls: { readonly reason: string; readonly factoryId?: FactoryId }[] = [];
  const frames: ForemanFrameEvent[] = [];
  const service = createForemanEpisodeService({
    db,
    port: brain.port,
    target: TARGET,
    now: () => NOW,
    emit: (event) => events.push(event),
    onAlarm: (reason, factoryId) => {
      alarms.push(reason);
      alarmCalls.push({ reason, ...(factoryId === undefined ? {} : { factoryId }) });
    },
    onFrame: (event) => frames.push(event),
    ...extra,
  });
  return { service, events, alarms, alarmCalls, frames };
}

const residentTurn = (turnId = "turn-1", text = "hello") => ({ factoryId: FACTORY, turnId, text });

function input(cell = "cell-1"): WakeInput {
  return { factoryId: FACTORY, cellId: cellId(cell), event: "cell.ready" };
}

function rows(db: LeaseDb) {
  return listArchiveEntries(db, FACTORY);
}

function forWake(db: LeaseDb, cell = "cell-1") {
  return rows(db).filter((row) => row.wakeId === `cell.ready:${cell}`);
}

function transitions(db: LeaseDb, cell = "cell-1"): string[] {
  const result = db.connection
    .prepare(
      "SELECT transition FROM foreman_episode_transitions WHERE factory_id = ? AND wake_id = ? ORDER BY step",
    )
    .all(FACTORY, `cell.ready:${cell}`) as unknown as { readonly transition: string }[];
  return result.map((row) => row.transition);
}

function claims(db: LeaseDb): string[] {
  const result = db.connection
    .prepare("SELECT wake_id FROM foreman_wake_claims WHERE factory_id = ? ORDER BY wake_id")
    .all(FACTORY) as unknown as { readonly wake_id: string }[];
  return result.map((row) => row.wake_id);
}

function modelCalls(db: LeaseDb) {
  return db.connection
    .prepare(
      "SELECT episode_id, turn_id, call_index, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens FROM foreman_model_calls WHERE factory_id = ? ORDER BY call_index",
    )
    .all(FACTORY) as unknown as readonly Record<string, unknown>[];
}

function identityRow(snapshot: string): unknown {
  return { version: 1, archive_after: 0, snapshot, created_at: new Date(NOW).toISOString() };
}

/** Overrides the Identity row the replay reads, the only route to the malformed-snapshot refusals. */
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

/** A timer seam the test fires by hand; the service arms one deferral timer per factory. */
interface TimerHarness {
  readonly setTimer: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer: (handle: unknown) => void;
  readonly pending: () => readonly { readonly handle: unknown; readonly delayMs: number }[];
  readonly fire: () => Promise<void>;
}

function timerHarness(): TimerHarness {
  const armed = new Map<unknown, { readonly callback: () => void; readonly delayMs: number }>();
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
      for (let step = 0; step < 50; step += 1) await Promise.resolve();
    },
  };
}

async function idleResident(service: ForemanEpisodeService, factory = FACTORY): Promise<void> {
  for (let step = 0; step < 500; step += 1) {
    if (!(await service.conversationState!(factory)).inFlight) return;
    await Promise.resolve();
  }
  throw new Error("the resident turn did not settle");
}

function seedOrphan(db: LeaseDb, pgid?: number): string {
  const episodeId = "resident:old:1";
  openEpisode(db, { factoryId: FACTORY, episodeId, snapshot: JSON.stringify({ standing: FOREMAN_STANDING }) });
  if (pgid !== undefined) recordEpisodeProcess(db, { factoryId: FACTORY, episodeId, pgid });
  claimHumanTurn(db, {
    factoryId: FACTORY,
    turnId: "old-turn",
    episodeId,
    occurredAt: new Date(NOW).toISOString(),
    text: "old",
  });
  return episodeId;
}

describe("foreman episode service", () => {
  it("claims once, streams all five frame kinds, stores the reply and records usage", async () => {
    const db = await freshDb();
    const usage = {
      inputTokens: 9,
      cacheReadTokens: null,
      cacheWriteTokens: 2,
      outputTokens: 5,
      reasoningTokens: null,
      costUsd: null,
      contextWindowUsed: null,
      contextWindowSize: null,
    };
    const frames: ExternalBrainFrame[] = [
      { kind: "thought", text: "thinking" },
      { kind: "text", text: "hello ", usage },
      { kind: "tool_call", callId: "call-1", name: "read", input: { path: "a" } },
      { kind: "tool_call_update", callId: "call-1", status: "completed", output: "done" },
      { kind: "text", text: "world" },
      { kind: "status", status: "done" },
    ];
    const brain = fakeBrain({ turn: repliesWith(frames) });
    const { service, events } = rig(db, brain);

    expect(await service.wake(input())).toEqual({ status: "sealed" });
    expect(claims(db)).toEqual(["cell.ready:cell-1"]);
    expect(transitions(db)).toEqual(SEALED_TRANSITIONS);
    expect(rows(db).map((row) => row.kind)).toEqual(["event", "reply", "outcome"]);
    expect(rows(db)[0]?.text).toBe(EVENT_TEXT);
    expect(rows(db)[1]?.text).toBe("hello world");
    expect(rows(db)[2]?.text).toBe(OUTCOME_SEALED);
    const expectedPrompt = measureWorkingSet({
      standing: FOREMAN_STANDING,
      timeline: [{ sequence: 1, kind: "event", text: EVENT_TEXT }],
      event: "cell.ready",
      cellId: "cell-1",
    });
    expect(expectedPrompt.ok).toBe(true);
    if (expectedPrompt.ok) expect(brain.sessions[0]?.prompts[0]).toBe(expectedPrompt.firstInput);
    expect(EPISODE_DEADLINE_MS).toBeGreaterThan(0);
    expect(modelCalls(db)).toEqual([
      {
        episode_id: "cell.ready:cell-1",
        turn_id: "cell.ready:cell-1",
        call_index: 1,
        input_tokens: 9,
        cache_read_tokens: null,
        cache_write_tokens: 2,
        output_tokens: 5,
      },
    ]);
    expect(events).toEqual([{ factoryId: FACTORY, cellId: cellId("cell-1"), status: "sealed" }]);
  });

  it("answers duplicate on a redelivered wake and after a restart against the same db", async () => {
    const dir = await newDir();
    const db = await open(dir);
    const brain = fakeBrain({ turn: repliesWith([{ kind: "text", text: "ok" }]) });
    const { service } = rig(db, brain);

    await service.wake(input());
    const before = rows(db).length;
    expect(await service.wake(input())).toEqual({ status: "duplicate" });
    expect(brain.openCalls).toHaveLength(1);
    expect(rows(db)).toHaveLength(before);

    db.close();
    dbs.splice(dbs.indexOf(db), 1);
    const reopened = await open(dir);
    const restarted = fakeBrain();
    const { service: afterRestart } = rig(reopened, restarted);
    expect(await afterRestart.wake(input())).toEqual({ status: "duplicate" });
    expect(restarted.openCalls).toHaveLength(0);
    expect(transitions(reopened)).toEqual(SEALED_TRANSITIONS);
  });

  it("refuses unmeasurable and over-bound snapshots before opening a session", async () => {
    const db = await freshDb();
    const brain = fakeBrain();
    const tampered = withIdentityRow(db, identityRow(JSON.stringify({ standing: "bad [standing end] marker" })));
    const { service } = rig(tampered, brain);

    expect(await service.wake(input())).toEqual({ status: "refused", reason: "unmeasurable" });
    expect(brain.openCalls).toHaveLength(0);
    expect(transitions(db)).toEqual(["opened", "refused"]);
    expect(forWake(db).map((row) => row.kind)).toEqual(["event", "outcome"]);
    expect(forWake(db)[1]?.text).toBe(OUTCOME_REFUSED);

    for (const [index, snapshot] of [
      "not json",
      JSON.stringify({}),
      JSON.stringify({ standing: "" }),
      JSON.stringify({ standing: "x".repeat(140 * 1024) }),
    ].entries()) {
      const cell = `cell-bad-${index}`;
      const refused = await rig(withIdentityRow(db, identityRow(snapshot)), fakeBrain()).service.wake(input(cell));
      expect(refused).toEqual({ status: "refused", reason: index === 3 ? "over-bound" : "unmeasurable" });
      expect(transitions(db, cell)).toEqual(["opened", "refused"]);
    }
    expect(brain.openCalls).toHaveLength(0);
  });

  it("refuses an unresolvable context before the claim, the session, or a prompt", async () => {
    const db = await freshDb();
    const brain = fakeBrain();
    const { service, events } = rig(db, brain, {
      contextFor: () => err("FACTORY_ROOT_UNSAFE", "unsafe factory root"),
    });

    expect(await service.wake(input())).toEqual({ status: "refused", reason: "unavailable" });
    expect(events).toEqual([
      { factoryId: FACTORY, cellId: cellId("cell-1"), status: "refused", reason: "unavailable" },
    ]);
    expect(brain.openCalls).toHaveLength(0);
    expect(listArchiveEntries(db, FACTORY)).toEqual([]);
    expect(claims(db)).toEqual([]);
  });

  it("queues a second wake behind the active turn and runs it after", async () => {
    const db = await freshDb();
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const brain = fakeBrain({
      turn: async (_prompt, onFrame, _signal, index) => {
        if (index === 1) await firstGate;
        onFrame({ kind: "text", text: `reply-${index}` });
        return { ok: true, value: undefined };
      },
    });
    const { service } = rig(db, brain);

    const first = service.wake(input("cell-1"));
    const second = service.wake(input("cell-2"));
    for (let step = 0; step < 50; step += 1) await Promise.resolve();
    expect(brain.openCalls).toHaveLength(1);

    releaseFirst?.();
    expect(await first).toEqual({ status: "sealed" });
    expect(await second).toEqual({ status: "sealed" });
    expect(brain.openCalls).toHaveLength(2);
    expect(forWake(db, "cell-1").find((row) => row.kind === "reply")?.text).toBe("reply-1");
    expect(forWake(db, "cell-2").find((row) => row.kind === "reply")?.text).toBe("reply-2");
  });

  it("classifies HOST_AUTH_UNAVAILABLE from the session open or turn and alarms", async () => {
    const openDb = await freshDb();
    const openRig = rig(
      openDb,
      fakeBrain({
        open: () => ({ ok: false, code: "HOST_AUTH_UNAVAILABLE", message: "host auth unavailable" }),
      }),
    );

    expect(await openRig.service.wake(input())).toEqual({
      status: "refused",
      reason: "HOST_AUTH_UNAVAILABLE",
    });
    expect(transitions(openDb)).toEqual(["opened", "admitted", "refused"]);
    expect(forWake(openDb).map((row) => row.kind)).toEqual(["event", "outcome"]);
    expect(forWake(openDb)[1]?.text).toBe(OUTCOME_REFUSED);
    expect(openRig.alarms).toHaveLength(1);
    expect(openRig.alarms[0]).toContain("HOST_AUTH_UNAVAILABLE");
    expect(openRig.events).toEqual([
      { factoryId: FACTORY, cellId: cellId("cell-1"), status: "refused", reason: "HOST_AUTH_UNAVAILABLE" },
    ]);

    const turnDb = await freshDb();
    const turnRig = rig(
      turnDb,
      fakeBrain({
        turn: () => ({ ok: false, code: "HOST_AUTH_UNAVAILABLE", message: "token expired" }),
      }),
    );

    expect(await turnRig.service.wake(input())).toEqual({
      status: "aborted",
      reason: "HOST_AUTH_UNAVAILABLE",
    });
    expect(transitions(turnDb)).toEqual(SEALED_TRANSITIONS);
    expect(rows(turnDb).map((row) => row.kind)).toEqual(["event", "outcome"]);
    expect(rows(turnDb)[1]?.text).toBe(OUTCOME_UNSUCCESSFUL);
    expect(turnRig.alarms).toHaveLength(1);
    expect(turnRig.alarms[0]).toContain("HOST_AUTH_UNAVAILABLE");
    expect(turnRig.events).toEqual([
      { factoryId: FACTORY, cellId: cellId("cell-1"), status: "aborted", reason: "HOST_AUTH_UNAVAILABLE" },
    ]);
  });

  it("a gone close reclaims the tree and leaves the service usable; an alive close latches and alarms", async () => {
    const goneDb = await freshDb();
    const goneBrain = fakeBrain({
      turn: repliesWith([{ kind: "text", text: "ok" }]),
      close: () => ({ pgid: 77, treeState: "gone" }),
    });
    const goneRig = rig(goneDb, goneBrain);

    expect(await goneRig.service.wake(input("cell-1"))).toEqual({ status: "sealed" });
    expect(transitions(goneDb, "cell-1")).toEqual(SEALED_TRANSITIONS);
    expect(goneRig.alarms).toEqual([]);

    expect(await goneRig.service.wake(input("cell-2"))).toEqual({ status: "sealed" });
    expect(goneBrain.openCalls).toHaveLength(2);

    const aliveDb = await freshDb();
    const aliveBrain = fakeBrain({
      turn: repliesWith([{ kind: "text", text: "ok" }]),
      close: () => ({ pgid: 88, treeState: "alive" }),
    });
    const { service, events, alarms } = rig(aliveDb, aliveBrain);

    expect(await service.wake(input("cell-1"))).toEqual({ status: "unsuccessful", reason: "unreclaimed" });
    expect(transitions(aliveDb, "cell-1")).toEqual(["opened", "admitted", "sealed"]);
    expect(forWake(aliveDb, "cell-1").find((row) => row.kind === "outcome")?.text).toBe(OUTCOME_UNSUCCESSFUL);
    expect(alarms.some((reason) => reason.includes("wake reclaim unproven: alive"))).toBe(true);
    expect(events.at(-1)).toEqual({
      factoryId: FACTORY,
      cellId: cellId("cell-1"),
      status: "unsuccessful",
      reason: "unreclaimed",
    });

    const before = aliveBrain.openCalls.length;
    expect(await service.wake(input("cell-2"))).toEqual({ status: "unsuccessful", reason: "unreclaimed" });
    expect(aliveBrain.openCalls).toHaveLength(before);
    expect(transitions(aliveDb, "cell-2")).toEqual(["opened", "refused"]);
  });

  it("a non-auth turn failure records the failure copy without a reply, alarms with the factory id and keeps going", async () => {
    const db = await freshDb();
    const brain = fakeBrain({
      turn: (_prompt, onFrame) => {
        onFrame({ kind: "text", text: "partial" });
        return { ok: false, code: "PROVIDER_FAILED", message: "provider error" };
      },
    });
    const { service, events, alarms, alarmCalls } = rig(db, brain);

    expect(await service.wake(input())).toEqual({ status: "unsuccessful", reason: "turn-failed" });
    expect(rows(db).map((row) => row.kind)).toEqual(["event", "outcome"]);
    expect(rows(db)[1]?.text).toBe(OUTCOME_UNSUCCESSFUL);
    expect(alarms.some((reason) => reason.includes("PROVIDER_FAILED"))).toBe(true);
    expect(alarmCalls).toHaveLength(1);
    expect(alarmCalls[0]?.factoryId).toBe(FACTORY);
    expect(alarmCalls[0]?.reason).toContain("PROVIDER_FAILED");
    expect(events).toEqual([
      { factoryId: FACTORY, cellId: cellId("cell-1"), status: "unsuccessful", reason: "turn-failed" },
    ]);
  });

  it("stop refuses queued wakes, cancels the active turn and refuses later wakes without a claim", async () => {
    const db = await freshDb();
    const brain = fakeBrain({ turn: abortCancelled() });
    const { service } = rig(db, brain);

    const first = service.wake(input("cell-1"));
    for (let step = 0; step < 100 && brain.sessions[0]?.prompts.length !== 1; step += 1) await Promise.resolve();
    const second = service.wake(input("cell-2"));
    const stopping = service.stop();

    expect(await first).toEqual({ status: "unsuccessful", reason: "turn-failed" });
    expect(await second).toEqual({ status: "unsuccessful", reason: "hub-stopping" });
    await stopping;
    expect(transitions(db, "cell-2")).toEqual(["opened", "refused"]);

    const before = claims(db).length;
    expect(await service.wake(input("cell-3"))).toEqual({ status: "unsuccessful", reason: "hub-stopping" });
    expect(claims(db)).toHaveLength(before);
  });

  it.each([
    {
      name: "self-heals an orphan with no recorded pgid instead of latching",
      pgid: undefined,
      reclaim: undefined,
      expectedWake: { status: "sealed" },
      openCalls: 1,
      alarms: [] as string[],
      transitions: SEALED_TRANSITIONS,
    },
    {
      name: "self-heals an orphan whose reclaim the port proves gone",
      pgid: 55,
      reclaim: (pgid: number): ExternalBrainResult<ExternalBrainReclaimProof> => ({
        ok: true,
        value: { pgid, treeState: "gone" },
      }),
      expectedWake: { status: "sealed" },
      openCalls: 1,
      alarms: [] as string[],
      transitions: undefined,
    },
    {
      name: "latches before a wake launches when a restart leaves an orphan whose reclaim cannot be proven",
      pgid: 55,
      reclaim: undefined,
      expectedWake: { status: "unsuccessful", reason: "unreclaimed" },
      openCalls: 0,
      alarms: ["restart reclaim unproven: unverified"],
      transitions: ["opened", "refused"],
    },
    {
      name: "latches when the port's reclaim reports the orphan tree alive",
      pgid: 55,
      reclaim: (pgid: number): ExternalBrainResult<ExternalBrainReclaimProof> => ({
        ok: true,
        value: { pgid, treeState: "alive" },
      }),
      expectedWake: { status: "unsuccessful", reason: "unreclaimed" },
      openCalls: 0,
      alarms: ["restart reclaim unproven: alive"],
      transitions: undefined,
    },
  ])("$name", async ({ pgid, reclaim, expectedWake, openCalls, alarms, transitions: expectedTransitions }) => {
    const db = await freshDb();
    seedOrphan(db, pgid);
    const brain = fakeBrain(reclaim === undefined ? {} : { reclaim });
    const { service, alarms: seenAlarms } = rig(db, brain);

    expect(await service.wake(input())).toEqual(expectedWake);
    expect(brain.openCalls).toHaveLength(openCalls);
    expect(seenAlarms).toEqual(alarms);
    if (expectedTransitions !== undefined) expect(transitions(db)).toEqual(expectedTransitions);
  });

  it("records the headless session's pgid when the port reports one", async () => {
    const db = await freshDb();
    const brain = fakeBrain({ pgid: 61 });
    const { service } = rig(db, brain);

    expect(await service.wake(input("cell-1"))).toEqual({ status: "sealed" });
    const row = db.connection
      .prepare("SELECT pgid FROM foreman_episode_processes WHERE factory_id = ? AND episode_id = ?")
      .get(FACTORY, "cell.ready:cell-1") as unknown as { readonly pgid: number } | undefined;
    expect(row?.pgid).toBe(61);

    const plain = fakeBrain();
    const { service: plainService } = rig(db, plain);
    expect(await plainService.wake(input("cell-2"))).toEqual({ status: "sealed" });
    const missing = db.connection
      .prepare("SELECT pgid FROM foreman_episode_processes WHERE factory_id = ? AND episode_id = ?")
      .get(FACTORY, "cell.ready:cell-2");
    expect(missing).toBeUndefined();
  });

  it("restart recovery reclaims a recorded headless pgid, self-healing when gone and latching when alive", async () => {
    async function headlessCrash(): Promise<LeaseDb> {
      const db = await freshDb();
      const headless = fakeBrain({
        pgid: 61,
        turn: () => ({ ok: false, code: "PROVIDER_FAILED", message: "interrupted" }),
        close: () => ({ pgid: 61, treeState: "alive" }),
      });
      const { service } = rig(db, headless);
      expect(await service.wake(input("cell-1"))).toEqual({ status: "unsuccessful", reason: "unreclaimed" });
      // The interrupted episode is still open in the archive and holds the headless session's pgid.
      openEpisode(db, {
        factoryId: FACTORY,
        episodeId: "cell.ready:cell-1",
        snapshot: JSON.stringify({ standing: FOREMAN_STANDING }),
      });
      return db;
    }

    const goneReclaimed: number[] = [];
    const gone = fakeBrain({
      reclaim: (pgid) => {
        goneReclaimed.push(pgid);
        return { ok: true, value: { pgid, treeState: "gone" } };
      },
    });
    const { service: healed, alarms: healedAlarms } = rig(await headlessCrash(), gone);
    expect(await healed.wake(input("cell-2"))).toEqual({ status: "sealed" });
    expect(goneReclaimed).toEqual([61]);
    expect(healedAlarms).toEqual([]);

    const aliveReclaimed: number[] = [];
    const alive = fakeBrain({
      reclaim: (pgid) => {
        aliveReclaimed.push(pgid);
        return { ok: true, value: { pgid, treeState: "alive" } };
      },
    });
    const { service: latched, alarms: latchedAlarms } = rig(await headlessCrash(), alive);
    expect(await latched.wake(input("cell-2"))).toEqual({ status: "unsuccessful", reason: "unreclaimed" });
    expect(aliveReclaimed).toEqual([61]);
    expect(latchedAlarms).toEqual(["restart reclaim unproven: alive"]);
  });

  it.each(["wake", "turn"] as const)(
    "refuses a %s when stop arrives while restart recovery is pending",
    async (kind) => {
      const db = await freshDb();
      seedOrphan(db, 55);
      const brain = fakeBrain();
      let reclaimStarted = false;
      let releaseReclaim: (() => void) | undefined;
      brain.port.reclaim = (pgid) => {
        reclaimStarted = true;
        return new Promise<ExternalBrainResult<ExternalBrainReclaimProof>>((resolve) => {
          releaseReclaim = () => resolve({ ok: true, value: { pgid, treeState: "gone" } });
        });
      };
      const { service } = rig(db, brain);

      const pending = kind === "wake" ? service.wake(input("cell-2")) : service.turn!(residentTurn());
      for (let step = 0; step < 100 && !reclaimStarted; step += 1) await Promise.resolve();
      expect(reclaimStarted).toBe(true);
      expect(releaseReclaim).toBeDefined();
      const stopping = service.stop();
      releaseReclaim?.();

      expect(await pending).toEqual(
        kind === "wake" ? { status: "unsuccessful", reason: "hub-stopping" } : { status: "refused", reason: "hub-stopping" },
      );
      await stopping;
      expect(brain.openCalls).toHaveLength(0);
      if (kind === "wake") expect(transitions(db, "cell-2")).toEqual(["opened", "refused"]);
    },
  );

  it("forwards cwd/model and all five frame kinds for wake and resident turns, fabricating nothing when absent", async () => {
    const db = await freshDb();
    const request = { cwd: "/work/factory-1/workspace", model: { provider: "anthropic", modelId: "claude-x" } };
    const frames: ExternalBrainFrame[] = [
      { kind: "thought", text: "plan" },
      { kind: "text", text: "hi" },
      { kind: "tool_call", callId: "call-1", name: "read", input: { path: "a" } },
      { kind: "tool_call_update", callId: "call-1", status: "completed", output: "done" },
      { kind: "status", status: "failed" },
    ];
    const brain = fakeBrain({ turn: repliesWith(frames) });
    const { service, frames: seen, alarms } = rig(db, brain, { sessionRequest: () => request });

    expect(await service.wake(input("cell-1"))).toEqual({ status: "sealed" });
    expect(await service.turn!(residentTurn())).toMatchObject({ status: "admitted" });
    await idleResident(service);

    expect(brain.openCalls).toEqual([
      { target: TARGET, cwd: request.cwd, model: request.model },
      { target: TARGET, cwd: request.cwd, model: request.model },
    ]);
    const expected = frames.map((frame) => ({ factoryId: FACTORY, frame }));
    expect(seen).toEqual([...expected, ...expected]);
    expect(forWake(db, "cell-1").find((row) => row.kind === "reply")?.text).toBe("hi");
    // A status failed frame is an activity row only, never an alarm or failed outcome.
    expect(forWake(db, "cell-1").find((row) => row.kind === "outcome")?.text).toBe(OUTCOME_SEALED);
    expect(alarms).toEqual([]);

    const plainBrain = fakeBrain({ turn: repliesWith([{ kind: "text", text: "ok" }]) });
    const { service: plain } = rig(await freshDb(), plainBrain);
    expect(await plain.wake(input("cell-1"))).toEqual({ status: "sealed" });
    expect(plainBrain.openCalls).toEqual([{ target: TARGET }]);
    expect("cwd" in (plainBrain.openCalls[0] ?? {})).toBe(false);
    expect("model" in (plainBrain.openCalls[0] ?? {})).toBe(false);
  });

  it("cancelTurn cancels that factory's in-flight resident turn and is a no-op without a resident", async () => {
    const db = await freshDb();
    const brain = fakeBrain({ turn: abortCancelled() });
    const { service, alarms } = rig(db, brain);

    await service.cancelTurn!(factoryId("no-such-factory"));
    expect(await service.turn!(residentTurn())).toMatchObject({ status: "admitted" });
    while (brain.sessions[0]?.prompts.length !== 1) await Promise.resolve();
    await service.cancelTurn!(FACTORY);

    expect(brain.sessions[0]?.signals[0]?.aborted).toBe(true);
    expect(brain.sessions[0]?.cancelled).toBeGreaterThanOrEqual(1);
    expect(brain.sessions[0]?.closed).toBe(1);
    expect(rows(db).filter((row) => row.kind === "outcome").map((row) => row.text)).toEqual([
      OUTCOME_TURN_ABORTED,
      OUTCOME_ROTATED["turn-failed"],
    ]);
    expect(await service.conversationState!(FACTORY)).toEqual({ inFlight: false, humanSequence: 1 });
    expect(alarms).toEqual([]);
  });

});

describe("closed reason sets", () => {
  it("pins the wake refusal and episode reason sets", () => {
    expect(WAKE_REFUSALS).toEqual([
      "unmeasurable",
      "over-bound",
      "unavailable",
      "HOST_AUTH_UNAVAILABLE",
    ]);
    expect(EPISODE_REASONS).toEqual(["turn-failed", "unreclaimed", "hub-stopping"]);
  });
});

describe("resident facade", () => {
  it("forwards a human turn to the resident episode and exposes the conversation state", async () => {
    const db = await freshDb();
    const brain = fakeBrain({ turn: repliesWith([{ kind: "text", text: "hi back" }]) });
    const { service } = rig(db, brain);

    expect(await service.turn!(residentTurn())).toEqual({
      status: "admitted",
      turnId: "turn-1",
      humanSequence: 1,
    });
    await idleResident(service);

    expect(await service.conversationState!(FACTORY)).toEqual({ inFlight: false, humanSequence: 1 });
    expect(brain.openCalls).toHaveLength(1);
    const residentRows = rows(db).filter((row) => row.wakeId.startsWith("resident:"));
    expect(residentRows.map((row) => row.kind)).toEqual(["human", "reply"]);
    expect(residentRows[1]?.text).toBe("hi back");
  });

  it("latches the service when a resident reclaim is unproven so a later wake refuses unreclaimed", async () => {
    vi.useFakeTimers();
    const db = await freshDb();
    const brain = fakeBrain({
      turn: repliesWith([{ kind: "text", text: "ok" }]),
      close: () => ({ pgid: 88, treeState: "alive" }),
    });
    const { service, alarms } = rig(db, brain);

    await service.turn!(residentTurn());
    await idleResident(service);
    await vi.advanceTimersByTimeAsync(EPISODE_BOUNDS.idleBoundMs + 1);
    for (let step = 0; step < 100 && !alarms.includes("resident reclaim unproven: alive"); step += 1) {
      await Promise.resolve();
    }
    expect(alarms).toContain("resident reclaim unproven: alive");

    const before = brain.openCalls.length;
    expect(await service.wake(input())).toEqual({ status: "unsuccessful", reason: "unreclaimed" });
    expect(brain.openCalls).toHaveLength(before);
    expect(transitions(db)).toEqual(["opened", "refused"]);
  });

  it("defers a wake behind an open resident and runs it after the deferral seal", async () => {
    const db = await freshDb();
    const timers = timerHarness();
    const brain = fakeBrain({ turn: repliesWith([{ kind: "text", text: "ok" }]) });
    const { service } = rig(db, brain, {
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      deferralBoundMs: 100,
    });

    await service.turn!(residentTurn());
    await idleResident(service);
    expect(brain.openCalls).toHaveLength(1);

    const wakeResult = service.wake(input());
    for (let step = 0; step < 50; step += 1) await Promise.resolve();
    expect(timers.pending()).toHaveLength(1);
    expect(brain.openCalls).toHaveLength(1);

    await timers.fire();
    expect(await wakeResult).toEqual({ status: "sealed" });
    expect(brain.openCalls).toHaveLength(2);
    expect(rows(db).map((row) => row.text)).toContain(OUTCOME_ROTATED["deferral-expired"]);
    expect(forWake(db).find((row) => row.kind === "outcome")?.text).toBe(OUTCOME_SEALED);
  });

  it("forwards settled human turns with the factory id and reports turnActive during a turn", async () => {
    const db = await freshDb();
    let finish: (() => void) | undefined;
    const brain = fakeBrain({
      turn: () =>
        new Promise<ExternalBrainResult<void>>((resolve) => {
          finish = () => resolve({ ok: true, value: undefined });
        }),
    });
    const settled: { readonly factoryId: FactoryId; readonly status: string }[] = [];
    const { service } = rig(db, brain, { onTurnSettled: (event) => settled.push(event) });

    expect(service.turnActive()).toBe(false);
    expect(await service.turn!(residentTurn())).toMatchObject({ status: "admitted" });
    while (brain.sessions[0]?.prompts.length !== 1) await Promise.resolve();
    expect(service.turnActive()).toBe(true);
    finish?.();
    await idleResident(service);

    expect(service.turnActive()).toBe(false);
    expect(settled).toEqual([{ factoryId: FACTORY, status: "completed" }]);

    const failedBrain = fakeBrain({
      turn: () => ({ ok: false, code: "PROVIDER_FAILED", message: "provider error" }),
    });
    const failedSettled: { readonly factoryId: FactoryId; readonly status: string }[] = [];
    const { service: failed } = rig(await freshDb(), failedBrain, {
      onTurnSettled: (event) => failedSettled.push(event),
    });
    await failed.turn!(residentTurn());
    await idleResident(failed);

    expect(failed.turnActive()).toBe(false);
    expect(failedSettled).toEqual([{ factoryId: FACTORY, status: "failed" }]);
  });

  it("advertisedModels and currentModel delegate to the open resident and refuse without one or without methods", async () => {
    const model = {
      modelId: "claude-x",
      isDefault: true,
      capabilities: ["text"],
      reasoningEfforts: ["high"],
    };
    const session: ExternalBrainSession = {
      turn: async () => ({ ok: true, value: undefined }),
      cancel: () => {},
      close: async () => ({ pgid: 61, treeState: "gone" }),
      advertisedModels: async () => ({ ok: true, value: [model] }),
      currentModel: async () => ({ ok: true, value: model }),
    };
    const { service } = rig(await freshDb(), fakeBrain({ open: () => ({ ok: true, value: session }) }));

    expect(await service.advertisedModels!(FACTORY)).toMatchObject({ ok: false, code: "UNSUPPORTED" });
    expect(await service.currentModel!(FACTORY)).toMatchObject({ ok: false, code: "UNSUPPORTED" });
    expect(await service.advertisedModels!(factoryId("no-such-factory"))).toMatchObject({
      ok: false,
      code: "UNSUPPORTED",
    });

    await service.turn!(residentTurn());
    await idleResident(service);

    expect(await service.advertisedModels!(FACTORY)).toEqual({ ok: true, value: [model] });
    expect(await service.currentModel!(FACTORY)).toEqual({ ok: true, value: model });

    const plain = rig(
      await freshDb(),
      fakeBrain({ turn: repliesWith([{ kind: "text", text: "ok" }]) }),
    );
    await plain.service.turn!(residentTurn());
    await idleResident(plain.service);
    expect(await plain.service.advertisedModels!(FACTORY)).toMatchObject({ ok: false, code: "UNSUPPORTED" });
    expect(await plain.service.currentModel!(FACTORY)).toMatchObject({ ok: false, code: "UNSUPPORTED" });
  });
});
