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
          const result = await (options.turn?.(prompt, onFrame, signal, index) ?? {
            ok: true,
            value: undefined,
          });
          return result;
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
    const db = await open(await newDir());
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

    const result = await service.wake(input());

    expect(result).toEqual({ status: "sealed" });
    expect(claims(db)).toEqual(["cell.ready:cell-1"]);
    expect(transitions(db)).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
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
    expect(transitions(reopened)).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
  });

  it("refuses unmeasurable and over-bound snapshots before opening a session", async () => {
    const db = await open(await newDir());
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
    const db = await open(await newDir());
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
    const db = await open(await newDir());
    let release: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      release = resolve;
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

    release?.();
    expect(await first).toEqual({ status: "sealed" });
    expect(await second).toEqual({ status: "sealed" });
    expect(brain.openCalls).toHaveLength(2);
    expect(forWake(db, "cell-1").find((row) => row.kind === "reply")?.text).toBe("reply-1");
    expect(forWake(db, "cell-2").find((row) => row.kind === "reply")?.text).toBe("reply-2");
  });

  it("classifies HOST_AUTH_UNAVAILABLE from the session open as a refusal and alarms", async () => {
    const db = await open(await newDir());
    const brain = fakeBrain({
      open: () => ({ ok: false, code: "HOST_AUTH_UNAVAILABLE", message: "host auth unavailable" }),
    });
    const { service, events, alarms } = rig(db, brain);

    expect(await service.wake(input())).toEqual({ status: "refused", reason: "HOST_AUTH_UNAVAILABLE" });
    expect(transitions(db)).toEqual(["opened", "admitted", "refused"]);
    expect(forWake(db).map((row) => row.kind)).toEqual(["event", "outcome"]);
    expect(forWake(db)[1]?.text).toBe(OUTCOME_REFUSED);
    expect(alarms).toHaveLength(1);
    expect(alarms[0]).toContain("HOST_AUTH_UNAVAILABLE");
    expect(events).toEqual([
      { factoryId: FACTORY, cellId: cellId("cell-1"), status: "refused", reason: "HOST_AUTH_UNAVAILABLE" },
    ]);
  });

  it("classifies HOST_AUTH_UNAVAILABLE from the turn as aborted and alarms", async () => {
    const db = await open(await newDir());
    const brain = fakeBrain({
      turn: () => ({ ok: false, code: "HOST_AUTH_UNAVAILABLE", message: "token expired" }),
    });
    const { service, events, alarms } = rig(db, brain);

    expect(await service.wake(input())).toEqual({ status: "aborted", reason: "HOST_AUTH_UNAVAILABLE" });
    expect(transitions(db)).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
    expect(rows(db).map((row) => row.kind)).toEqual(["event", "outcome"]);
    expect(rows(db)[1]?.text).toBe(OUTCOME_UNSUCCESSFUL);
    expect(alarms).toHaveLength(1);
    expect(alarms[0]).toContain("HOST_AUTH_UNAVAILABLE");
    expect(events).toEqual([
      { factoryId: FACTORY, cellId: cellId("cell-1"), status: "aborted", reason: "HOST_AUTH_UNAVAILABLE" },
    ]);
  });

  it("a gone close reclaims the tree and leaves the service usable", async () => {
    const db = await open(await newDir());
    const brain = fakeBrain({
      turn: repliesWith([{ kind: "text", text: "ok" }]),
      close: () => ({ pgid: 77, treeState: "gone" }),
    });
    const { service, alarms } = rig(db, brain);

    expect(await service.wake(input("cell-1"))).toEqual({ status: "sealed" });
    expect(transitions(db, "cell-1")).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
    expect(alarms).toEqual([]);

    expect(await service.wake(input("cell-2"))).toEqual({ status: "sealed" });
    expect(brain.openCalls).toHaveLength(2);
  });

  it("an alive close withholds reclaimed, writes the failure copy, alarms and latches the service", async () => {
    const db = await open(await newDir());
    const brain = fakeBrain({
      turn: repliesWith([{ kind: "text", text: "ok" }]),
      close: () => ({ pgid: 88, treeState: "alive" }),
    });
    const { service, events, alarms } = rig(db, brain);

    expect(await service.wake(input("cell-1"))).toEqual({ status: "unsuccessful", reason: "unreclaimed" });
    expect(transitions(db, "cell-1")).toEqual(["opened", "admitted", "sealed"]);
    expect(forWake(db, "cell-1").find((row) => row.kind === "outcome")?.text).toBe(OUTCOME_UNSUCCESSFUL);
    expect(alarms.some((reason) => reason.includes("wake reclaim unproven: alive"))).toBe(true);
    expect(events.at(-1)).toEqual({
      factoryId: FACTORY,
      cellId: cellId("cell-1"),
      status: "unsuccessful",
      reason: "unreclaimed",
    });

    const before = brain.openCalls.length;
    expect(await service.wake(input("cell-2"))).toEqual({ status: "unsuccessful", reason: "unreclaimed" });
    expect(brain.openCalls).toHaveLength(before);
    expect(transitions(db, "cell-2")).toEqual(["opened", "refused"]);
  });

  it("a non-auth turn failure records the failure copy without a reply and keeps going", async () => {
    const db = await open(await newDir());
    const brain = fakeBrain({
      turn: (_prompt, onFrame) => {
        onFrame({ kind: "text", text: "partial" });
        return { ok: false, code: "PROVIDER_FAILED", message: "provider error" };
      },
    });
    const { service, events, alarms } = rig(db, brain);

    expect(await service.wake(input())).toEqual({ status: "unsuccessful", reason: "turn-failed" });
    expect(rows(db).map((row) => row.kind)).toEqual(["event", "outcome"]);
    expect(rows(db)[1]?.text).toBe(OUTCOME_UNSUCCESSFUL);
    expect(alarms.some((reason) => reason.includes("PROVIDER_FAILED"))).toBe(true);
    expect(events).toEqual([
      { factoryId: FACTORY, cellId: cellId("cell-1"), status: "unsuccessful", reason: "turn-failed" },
    ]);
  });

  it("stop refuses queued wakes, cancels the active turn and refuses later wakes without a claim", async () => {
    const db = await open(await newDir());
    const brain = fakeBrain({
      turn: (_prompt, onFrame, signal) =>
        new Promise<ExternalBrainResult<void>>((resolve) => {
          signal?.addEventListener(
            "abort",
            () => resolve({ ok: false, code: "CANCELLED", message: "stopped" }),
            { once: true },
          );
        }),
    });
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

  it("latches before a wake launches when a restart leaves an orphan whose reclaim cannot be proven", async () => {
    const db = await open(await newDir());
    seedOrphan(db, 55);
    const brain = fakeBrain();
    const { service, alarms } = rig(db, brain);

    expect(await service.wake(input())).toEqual({ status: "unsuccessful", reason: "unreclaimed" });
    expect(brain.openCalls).toHaveLength(0);
    expect(alarms).toContain("restart reclaim unproven: unverified");
    expect(transitions(db)).toEqual(["opened", "refused"]);
  });

  it("self-heals an orphan with no recorded pgid instead of latching", async () => {
    const db = await open(await newDir());
    seedOrphan(db);
    const brain = fakeBrain();
    const { service, alarms } = rig(db, brain);

    expect(await service.wake(input())).toEqual({ status: "sealed" });
    expect(brain.openCalls).toHaveLength(1);
    expect(alarms).toEqual([]);
    expect(transitions(db)).toEqual(["opened", "admitted", "sealed", "reclaimed"]);
  });

  it("self-heals an orphan whose reclaim the port proves gone", async () => {
    const db = await open(await newDir());
    seedOrphan(db, 55);
    const brain = fakeBrain({ reclaim: (pgid) => ({ ok: true, value: { pgid, treeState: "gone" } }) });
    const { service, alarms } = rig(db, brain);

    expect(await service.wake(input())).toEqual({ status: "sealed" });
    expect(alarms).toEqual([]);
  });

  it("latches when the port's reclaim reports the orphan tree alive", async () => {
    const db = await open(await newDir());
    seedOrphan(db, 55);
    const brain = fakeBrain({ reclaim: (pgid) => ({ ok: true, value: { pgid, treeState: "alive" } }) });
    const { service, alarms } = rig(db, brain);

    expect(await service.wake(input())).toEqual({ status: "unsuccessful", reason: "unreclaimed" });
    expect(brain.openCalls).toHaveLength(0);
    expect(alarms).toContain("restart reclaim unproven: alive");
  });

  it("records the headless session's pgid when the port reports one", async () => {
    const db = await open(await newDir());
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
      const db = await open(await newDir());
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

  it("refuses a queued wake when stop arrives while restart recovery is pending", async () => {
    const db = await open(await newDir());
    seedOrphan(db, 55);
    const brain = fakeBrain();
    let releaseReclaim!: () => void;
    brain.port.reclaim = (pgid) =>
      new Promise<ExternalBrainResult<ExternalBrainReclaimProof>>((resolve) => {
        releaseReclaim = () => resolve({ ok: true, value: { pgid, treeState: "gone" } });
      });
    const { service } = rig(db, brain);

    const wake = service.wake(input("cell-2"));
    for (let step = 0; step < 100 && releaseReclaim === undefined; step += 1) await Promise.resolve();
    expect(releaseReclaim).toBeDefined();
    const stopping = service.stop();
    releaseReclaim();

    expect(await wake).toEqual({ status: "unsuccessful", reason: "hub-stopping" });
    await stopping;
    expect(brain.openCalls).toHaveLength(0);
    expect(transitions(db, "cell-2")).toEqual(["opened", "refused"]);
  });

  it("refuses a human turn when stop arrives while restart recovery is pending", async () => {
    const db = await open(await newDir());
    seedOrphan(db, 55);
    const brain = fakeBrain();
    let releaseReclaim!: () => void;
    brain.port.reclaim = (pgid) =>
      new Promise<ExternalBrainResult<ExternalBrainReclaimProof>>((resolve) => {
        releaseReclaim = () => resolve({ ok: true, value: { pgid, treeState: "gone" } });
      });
    const { service } = rig(db, brain);

    const turn = service.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" });
    for (let step = 0; step < 100 && releaseReclaim === undefined; step += 1) await Promise.resolve();
    expect(releaseReclaim).toBeDefined();
    const stopping = service.stop();
    releaseReclaim();

    expect(await turn).toEqual({ status: "refused", reason: "hub-stopping" });
    await stopping;
    expect(brain.openCalls).toHaveLength(0);
  });

  it("forwards cwd and model to openSession for wake and resident turns, fabricating nothing when absent", async () => {
    const db = await open(await newDir());
    const request = { cwd: "/work/factory-1/workspace", model: { provider: "anthropic", modelId: "claude-x" } };
    const brain = fakeBrain({ turn: repliesWith([{ kind: "text", text: "ok" }]) });
    const { service } = rig(db, brain, { sessionRequest: () => request });

    expect(await service.wake(input("cell-1"))).toEqual({ status: "sealed" });
    expect(await service.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" })).toMatchObject({
      status: "admitted",
    });
    await idleResident(service);

    expect(brain.openCalls).toEqual([
      { target: TARGET, cwd: request.cwd, model: request.model },
      { target: TARGET, cwd: request.cwd, model: request.model },
    ]);

    const plainBrain = fakeBrain({ turn: repliesWith([{ kind: "text", text: "ok" }]) });
    const { service: plain } = rig(await open(await newDir()), plainBrain);
    expect(await plain.wake(input("cell-1"))).toEqual({ status: "sealed" });
    expect(plainBrain.openCalls).toEqual([{ target: TARGET }]);
    expect("cwd" in (plainBrain.openCalls[0] ?? {})).toBe(false);
    expect("model" in (plainBrain.openCalls[0] ?? {})).toBe(false);
  });

  it("forwards all five frame kinds from wake and resident turns with the factory id", async () => {
    const db = await open(await newDir());
    const frames: ExternalBrainFrame[] = [
      { kind: "thought", text: "plan" },
      { kind: "text", text: "hi" },
      { kind: "tool_call", callId: "call-1", name: "read", input: { path: "a" } },
      { kind: "tool_call_update", callId: "call-1", status: "completed", output: "done" },
      { kind: "status", status: "failed" },
    ];
    const brain = fakeBrain({ turn: repliesWith(frames) });
    const { service, frames: seen, alarms } = rig(db, brain);

    expect(await service.wake(input("cell-1"))).toEqual({ status: "sealed" });
    expect(await service.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" })).toMatchObject({
      status: "admitted",
    });
    await idleResident(service);

    const expected = frames.map((frame) => ({ factoryId: FACTORY, frame }));
    expect(seen).toEqual([...expected, ...expected]);
    expect(forWake(db, "cell-1").find((row) => row.kind === "reply")?.text).toBe("hi");
    expect(alarms).toEqual([]);
  });

  it("treats a status failed frame as an activity row only, never an alarm or failed outcome", async () => {
    const db = await open(await newDir());
    const brain = fakeBrain({ turn: repliesWith([{ kind: "status", status: "failed" }]) });
    const { service, alarms } = rig(db, brain);

    expect(await service.wake(input("cell-1"))).toEqual({ status: "sealed" });
    expect(forWake(db, "cell-1").find((row) => row.kind === "outcome")?.text).toBe(OUTCOME_SEALED);
    expect(alarms).toEqual([]);
  });

  it("cancelTurn cancels that factory's in-flight resident turn and is a no-op without a resident", async () => {
    const db = await open(await newDir());
    const brain = fakeBrain({
      turn: (_prompt, _onFrame, signal) =>
        new Promise<ExternalBrainResult<void>>((resolve) => {
          signal?.addEventListener(
            "abort",
            () => resolve({ ok: false, code: "CANCELLED", message: "cancelled" }),
            { once: true },
          );
        }),
    });
    const { service, alarms } = rig(db, brain);

    await service.cancelTurn!(factoryId("no-such-factory"));
    expect(await service.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" })).toMatchObject({
      status: "admitted",
    });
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

  it("reports alarms with the factory id when a wake turn fails", async () => {
    const db = await open(await newDir());
    const brain = fakeBrain({ turn: () => ({ ok: false, code: "PROVIDER_FAILED", message: "provider error" }) });
    const { service, alarmCalls } = rig(db, brain);

    expect(await service.wake(input())).toEqual({ status: "unsuccessful", reason: "turn-failed" });

    expect(alarmCalls).toHaveLength(1);
    expect(alarmCalls[0]?.factoryId).toBe(FACTORY);
    expect(alarmCalls[0]?.reason).toContain("PROVIDER_FAILED");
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
    const db = await open(await newDir());
    const brain = fakeBrain({ turn: repliesWith([{ kind: "text", text: "hi back" }]) });
    const { service } = rig(db, brain);

    expect(await service.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" })).toEqual({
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
    const db = await open(await newDir());
    const brain = fakeBrain({
      turn: repliesWith([{ kind: "text", text: "ok" }]),
      close: () => ({ pgid: 88, treeState: "alive" }),
    });
    const { service, alarms } = rig(db, brain);

    await service.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" });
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
    const db = await open(await newDir());
    const timers = timerHarness();
    const brain = fakeBrain({ turn: repliesWith([{ kind: "text", text: "ok" }]) });
    const { service } = rig(db, brain, {
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      deferralBoundMs: 100,
    });

    await service.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" });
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
    const db = await open(await newDir());
    let finish!: () => void;
    const brain = fakeBrain({
      turn: () =>
        new Promise<ExternalBrainResult<void>>((resolve) => {
          finish = () => resolve({ ok: true, value: undefined });
        }),
    });
    const settled: { readonly factoryId: FactoryId; readonly status: string }[] = [];
    const { service } = rig(db, brain, { onTurnSettled: (event) => settled.push(event) });

    expect(service.turnActive()).toBe(false);
    expect(await service.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" })).toMatchObject({
      status: "admitted",
    });
    while (brain.sessions[0]?.prompts.length !== 1) await Promise.resolve();
    expect(service.turnActive()).toBe(true);
    finish();
    await idleResident(service);

    expect(service.turnActive()).toBe(false);
    expect(settled).toEqual([{ factoryId: FACTORY, status: "completed" }]);

    const failedBrain = fakeBrain({
      turn: () => ({ ok: false, code: "PROVIDER_FAILED", message: "provider error" }),
    });
    const failedSettled: { readonly factoryId: FactoryId; readonly status: string }[] = [];
    const { service: failed } = rig(await open(await newDir()), failedBrain, {
      onTurnSettled: (event) => failedSettled.push(event),
    });
    await failed.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" });
    await idleResident(failed);

    expect(failed.turnActive()).toBe(false);
    expect(failedSettled).toEqual([{ factoryId: FACTORY, status: "failed" }]);
  });

  it("advertisedModels and currentModel delegate to the open resident and refuse without one", async () => {
    const db = await open(await newDir());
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
    const brain = fakeBrain({ open: () => ({ ok: true, value: session }) });
    const { service } = rig(db, brain);

    expect(await service.advertisedModels!(FACTORY)).toMatchObject({ ok: false, code: "UNSUPPORTED" });
    expect(await service.currentModel!(FACTORY)).toMatchObject({ ok: false, code: "UNSUPPORTED" });
    expect(await service.advertisedModels!(factoryId("no-such-factory"))).toMatchObject({
      ok: false,
      code: "UNSUPPORTED",
    });

    await service.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" });
    await idleResident(service);

    expect(await service.advertisedModels!(FACTORY)).toEqual({ ok: true, value: [model] });
    expect(await service.currentModel!(FACTORY)).toEqual({ ok: true, value: model });
  });

  it("advertisedModels and currentModel refuse when the open session lacks the methods", async () => {
    const db = await open(await newDir());
    const brain = fakeBrain({ turn: repliesWith([{ kind: "text", text: "ok" }]) });
    const { service } = rig(db, brain);

    await service.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" });
    await idleResident(service);

    expect(await service.advertisedModels!(FACTORY)).toMatchObject({ ok: false, code: "UNSUPPORTED" });
    expect(await service.currentModel!(FACTORY)).toMatchObject({ ok: false, code: "UNSUPPORTED" });
  });
});
