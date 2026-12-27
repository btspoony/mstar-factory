import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  claimHumanTurn,
  factoryId,
  listArchiveEntries,
  listEpisodeEntries,
  listOpenEpisodes,
  openEpisode,
  openLeaseDb,
  recordEpisodeProcess,
  type FactoryId,
  type LeaseDb,
} from "@mstar-factory/node";
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.js";
import type {
  ExternalBrainFrame,
  ExternalBrainModelPreference,
  ExternalBrainOpenRequest,
  ExternalBrainPort,
  ExternalBrainReclaimProof,
  ExternalBrainResult,
  ExternalBrainSession,
  ExternalBrainTarget,
} from "./external-brain-port.ts";
import { OUTCOME_ROTATED, OUTCOME_TURN_ABORTED, OUTCOME_UNSUCCESSFUL } from "./foreman-episode.ts";
import { INTENT_PROTOCOL_INSTRUCTION } from "./foreman-intent.ts";
import {
  EPISODE_BOUNDS,
  TURN_REFUSALS,
  createResidentEpisode,
  createRestartRecovery,
  sealDecision,
  settleOrphanedEpisodes,
  type SealInput,
  type ResidentEpisode,
} from "./foreman-resident.ts";
import {
  composeEpisodeBaseline,
  EPISODE_WORKING_SET_LIMIT_BYTES,
  FOREMAN_STANDING,
} from "./foreman-working-set.ts";

const FACTORY = factoryId("factory-1");
const CLOCK = Date.parse("2026-12-06T00:00:00.000Z");
const TARGET: ExternalBrainTarget = { id: "fixture-brain", executable: "/opt/fixture-brain" };

const dirs: string[] = [];
const dbs: LeaseDb[] = [];

async function newDb(): Promise<LeaseDb> {
  const dir = await mkdtemp(join(tmpdir(), "mstar-resident-"));
  dirs.push(dir);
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
        sessions.push({ prompts: [], signals: [], cancelled: 0, closed: 0 });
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
          return (await options.close?.(index)) ?? { pgid: 40 + index, treeState: "gone" };
        },
      };
      return { ok: true, value: session };
    },
  };
  return { port, sessions, openCalls };
}

function replyWith(frames: readonly ExternalBrainFrame[]): BrainTurn {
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
        () => resolve({ ok: false, code: "CANCELLED", message: "cancelled" }),
        { once: true },
      );
    });
}

interface Rig {
  readonly episode: ResidentEpisode;
  readonly brain: FakeBrain;
  readonly alarms: string[];
  readonly alarmCalls: { readonly reason: string; readonly factoryId?: FactoryId }[];
  readonly settled: ("completed" | "failed" | "cancelled")[];
}

function resident(
  db: LeaseDb,
  options: BrainOptions & {
    readonly assert?: () => boolean;
    readonly onFrame?: (frame: ExternalBrainFrame) => void;
    readonly sessionRequest?: () => {
      readonly cwd?: string;
      readonly model?: ExternalBrainModelPreference;
    };
  } = {},
): Rig {
  const alarms: string[] = [];
  const alarmCalls: { readonly reason: string; readonly factoryId?: FactoryId }[] = [];
  const settled: ("completed" | "failed" | "cancelled")[] = [];
  const brain = fakeBrain(options);
  const episode = createResidentEpisode({
    db,
    factoryId: FACTORY,
    port: brain.port,
    target: TARGET,
    now: () => CLOCK,
    onAlarm: (reason, factoryId) => {
      alarms.push(reason);
      alarmCalls.push({ reason, ...(factoryId === undefined ? {} : { factoryId }) });
    },
    onTurnSettled: (status) => settled.push(status),
    ...(options.assert === undefined ? {} : { assert: options.assert }),
    ...(options.onFrame === undefined ? {} : { onFrame: options.onFrame }),
    ...(options.sessionRequest === undefined ? {} : { sessionRequest: options.sessionRequest }),
  });
  return { episode, brain, alarms, alarmCalls, settled };
}

/** Polls the turn boundary: `submit` resolves at the claim, the prompt runs on. */
async function idle(episode: Rig["episode"]): Promise<void> {
  for (let step = 0; step < 500; step += 1) {
    if (!episode.state().inFlight) return;
    await Promise.resolve();
  }
  throw new Error("the turn did not settle");
}

async function waitForPrompt(brain: FakeBrain): Promise<void> {
  for (let step = 0; step < 500 && brain.sessions[0]?.prompts.length !== 1; step += 1) {
    await Promise.resolve();
  }
  if (brain.sessions[0]?.prompts.length !== 1) throw new Error("the prompt did not start");
}

function rows(db: LeaseDb, kind?: string) {
  const entries = listArchiveEntries(db, FACTORY);
  return kind === undefined ? entries : entries.filter((row) => row.kind === kind);
}

function episodeTransitions(db: LeaseDb): string[] {
  const result = db.connection
    .prepare(
      "SELECT transition FROM foreman_episode_transitions WHERE factory_id = ? AND attempt = 0 ORDER BY wake_id, step",
    )
    .all(FACTORY) as unknown as { readonly transition: string }[];
  return result.map((row) => row.transition);
}

function modelCalls(db: LeaseDb) {
  return db.connection
    .prepare(
      "SELECT call_index, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens FROM foreman_model_calls WHERE factory_id = ? ORDER BY call_index",
    )
    .all(FACTORY) as unknown as readonly Record<string, unknown>[];
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe("sealDecision", () => {
  const base: SealInput = { now: 1_000, lastAdmittedAt: 0, projectedBytes: 0, trigger: null };

  it("the seal rule reads only its four inputs", () => {
    expect(sealDecision(base)).toBeNull();
    expect(sealDecision({ ...base, trigger: "drain" })).toBe("drain");
    expect(
      sealDecision({
        ...base,
        projectedBytes: EPISODE_BOUNDS.growthBoundBytes - EPISODE_BOUNDS.reservedMarginBytes,
      }),
    ).toBe("growth-bound");
    expect(sealDecision({ ...base, now: EPISODE_BOUNDS.idleBoundMs })).toBe("idle-bound");
  });

  it("an outside trigger wins over the growth and idle bounds", () => {
    expect(
      sealDecision({
        now: EPISODE_BOUNDS.idleBoundMs * 2,
        lastAdmittedAt: 0,
        projectedBytes: EPISODE_BOUNDS.growthBoundBytes,
        trigger: "assertion-failed",
      }),
    ).toBe("assertion-failed");
  });

  it("keeps the deferral bound above the idle bound", () => {
    expect(EPISODE_BOUNDS.deferralBoundMs).toBeGreaterThan(EPISODE_BOUNDS.idleBoundMs);
  });
});

describe("resident episode", () => {
  it("sends the baseline ahead of the human text, forwards all five frame kinds, and keeps only text in the reply", async () => {
    const db = await newDb();
    const frames: ExternalBrainFrame[] = [
      { kind: "thought", text: "planning" },
      { kind: "text", text: "hello " },
      { kind: "tool_call", callId: "call-1", name: "read", input: { path: "a" } },
      { kind: "tool_call_update", callId: "call-1", status: "completed", output: "done" },
      { kind: "status", status: "failed" },
      { kind: "text", text: "world" },
    ];
    const forwarded: ExternalBrainFrame[] = [];
    const { episode, brain, alarms } = resident(db, {
      turn: replyWith(frames),
      onFrame: (frame) => forwarded.push(frame),
    });

    expect(await episode.submit({ turnId: "turn-1", text: "hello" })).toEqual({
      status: "admitted",
      turnId: "turn-1",
      humanSequence: 1,
    });
    await idle(episode);

    const baseline = composeEpisodeBaseline({ standing: FOREMAN_STANDING, tail: [] });
    expect(brain.sessions[0]?.prompts[0]).toBe(
      `${INTENT_PROTOCOL_INSTRUCTION}\n\n${baseline}\n[baseline end]\nhello`,
    );
    expect(forwarded).toEqual(frames);
    expect(rows(db, "reply").map((row) => row.text)).toEqual(["hello world"]);
    expect(rows(db, "human").map((row) => row.text)).toEqual(["hello"]);
    // A status failed frame is an activity row only, never an alarm or failed outcome.
    expect(rows(db, "outcome")).toEqual([]);
    expect(alarms).toEqual([]);
    expect(episode.isOpen()).toBe(true);
  });

  it("records usage from the frame stream and leaves an absent count null", async () => {
    const db = await newDb();
    const { episode } = resident(db, {
      turn: replyWith([
        {
          kind: "text",
          text: "one",
          usage: {
            inputTokens: 12,
            cacheReadTokens: null,
            cacheWriteTokens: 3,
            outputTokens: 4,
            reasoningTokens: null,
            costUsd: null,
            contextWindowUsed: null,
            contextWindowSize: null,
          },
        },
        {
          kind: "status",
          status: "done",
          usage: {
            inputTokens: 8,
            cacheReadTokens: 2,
            cacheWriteTokens: null,
            outputTokens: null,
            reasoningTokens: null,
            costUsd: null,
            contextWindowUsed: null,
            contextWindowSize: null,
          },
        },
      ]),
    });

    await episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(episode);

    expect(modelCalls(db)).toEqual([
      { call_index: 1, input_tokens: 12, cache_read_tokens: null, cache_write_tokens: 3, output_tokens: 4 },
      { call_index: 2, input_tokens: 8, cache_read_tokens: 2, cache_write_tokens: null, output_tokens: null },
    ]);
  });

  it("claims a turnId once, refuses a busy second in-flight turn, and answers duplicate with the first sequence", async () => {
    const db = await newDb();
    const held = deferred<ExternalBrainResult<void>>();
    const { episode, brain } = resident(db, { turn: () => held.promise });

    await episode.submit({ turnId: "turn-1", text: "first" });
    expect(await episode.submit({ turnId: "turn-2", text: "second" })).toEqual({ status: "busy" });
    expect(rows(db, "human").map((row) => row.attempt)).toEqual([1]);

    held.resolve({ ok: true, value: undefined });
    await idle(episode);
    expect(rows(db, "reply")).toHaveLength(1);

    expect(await episode.submit({ turnId: "turn-1", text: "hello again" })).toEqual({
      status: "duplicate",
      turnId: "turn-1",
      humanSequence: 1,
    });
    expect(brain.sessions[0]?.prompts).toHaveLength(1);
    expect(rows(db, "human")).toHaveLength(1);
  });

  it("refuses an over-bound or unmeasurable candidate before claim with no row", async () => {
    const db = await newDb();
    const { episode, brain } = resident(db);
    const cases: readonly [string, string][] = [
      ["a".repeat(600 * 1024), "over-bound"],
      ["contains [standing end] marker", "unmeasurable"],
    ];
    for (const [text, reason] of cases) {
      expect(await episode.submit({ turnId: "turn-1", text })).toEqual({ status: "refused", reason });
      expect(rows(db)).toEqual([]);
      expect(brain.openCalls).toEqual([]);
    }
  });

  it("refuses every turn before claim when the readiness assertion is false and alarms with the factory id", async () => {
    const db = await newDb();
    const { episode, brain, alarms, alarmCalls } = resident(db, { assert: () => false });

    expect(await episode.submit({ turnId: "turn-1", text: "hello" })).toEqual({
      status: "refused",
      reason: "unavailable",
    });
    expect(rows(db)).toEqual([]);
    expect(brain.openCalls).toEqual([]);
    expect(alarms).toEqual(["resident unavailable"]);
    expect(alarmCalls).toEqual([{ reason: "resident unavailable", factoryId: FACTORY }]);
  });

  it("a growth-bound rotation seals, reclaims and refreezes the baseline", async () => {
    const db = await newDb();
    const { episode, brain } = resident(db, {
      turn: replyWith([{ kind: "text", text: "short" }]),
    });

    await episode.submit({ turnId: "turn-1", text: "a".repeat(300 * 1024) });
    await idle(episode);
    expect(episodeTransitions(db)).toEqual(["opened"]);

    expect(await episode.submit({ turnId: "turn-2", text: "b".repeat(230 * 1024) })).toMatchObject({
      status: "admitted",
    });
    await idle(episode);

    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed", "opened"]);
    expect(rows(db, "outcome").map((row) => row.text)).toContain(OUTCOME_ROTATED["growth-bound"]);
    expect(brain.openCalls).toHaveLength(2);
    expect(brain.sessions[0]?.prompts).toHaveLength(1);
    expect(brain.sessions[1]?.prompts).toHaveLength(1);
  });

  it("the idle bound seals and reclaims the episode without another submit", async () => {
    vi.useFakeTimers();
    const db = await newDb();
    const { episode, brain } = resident(db, { turn: replyWith([{ kind: "text", text: "ok" }]) });

    await episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(episode);
    expect(episode.isOpen()).toBe(true);

    await vi.advanceTimersByTimeAsync(EPISODE_BOUNDS.idleBoundMs - 1);
    expect(episode.isOpen()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);

    expect(episode.isOpen()).toBe(false);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
    expect(rows(db, "outcome").map((row) => row.text)).toEqual([OUTCOME_ROTATED["idle-bound"]]);
    expect(brain.sessions[0]?.closed).toBe(1);
  });

  it("an error rotation writes the partial reply and aborted outcome, then opens a fresh session", async () => {
    const db = await newDb();
    let calls = 0;
    const { episode, brain } = resident(db, {
      turn: (_prompt, onFrame) => {
        calls += 1;
        if (calls === 1) {
          onFrame({ kind: "text", text: "partial" });
          return { ok: false, code: "PROVIDER_FAILED", message: "boom" };
        }
        onFrame({ kind: "text", text: "fresh" });
        return { ok: true, value: undefined };
      },
    });

    await episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(episode);

    expect(rows(db, "reply").map((row) => row.text)).toEqual(["partial"]);
    expect(rows(db, "outcome").map((row) => row.text)).toEqual([
      OUTCOME_TURN_ABORTED,
      OUTCOME_ROTATED["turn-failed"],
    ]);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
    expect(episode.isOpen()).toBe(false);

    await episode.submit({ turnId: "turn-2", text: "again" });
    await idle(episode);
    expect(brain.openCalls).toHaveLength(2);
    expect(rows(db, "reply").map((row) => row.text)).toEqual(["partial", "fresh"]);
  });

  it("classifies HOST_AUTH_UNAVAILABLE from session open or turn, alarms, and stays recoverable", async () => {
    const openDb = await newDb();
    const openRig = resident(openDb, {
      open: () => ({ ok: false, code: "HOST_AUTH_UNAVAILABLE", message: "host auth is missing" }),
    });
    await openRig.episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(openRig.episode);

    expect(rows(openDb, "outcome").map((row) => row.text)).toEqual([
      OUTCOME_UNSUCCESSFUL,
      OUTCOME_ROTATED["turn-failed"],
    ]);
    expect(openRig.alarms).toHaveLength(1);
    expect(openRig.alarms[0]).toContain("HOST_AUTH_UNAVAILABLE");
    expect(openRig.episode.isOpen()).toBe(false);
    expect(openRig.brain.sessions).toHaveLength(0);

    // The next admission is not latched by an auth refusal: it retries the open.
    await openRig.episode.submit({ turnId: "turn-2", text: "again" });
    await idle(openRig.episode);
    expect(openRig.brain.openCalls).toHaveLength(2);

    const turnDb = await newDb();
    const turnRig = resident(turnDb, {
      turn: (_prompt, onFrame) => {
        onFrame({ kind: "text", text: "partial" });
        return { ok: false, code: "HOST_AUTH_UNAVAILABLE", message: "token expired" };
      },
    });
    await turnRig.episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(turnRig.episode);

    expect(rows(turnDb, "outcome").map((row) => row.text)).toEqual([
      OUTCOME_UNSUCCESSFUL,
      OUTCOME_ROTATED["turn-failed"],
    ]);
    expect(rows(turnDb, "reply").map((row) => row.text)).toEqual(["partial"]);
    expect(turnRig.alarms).toHaveLength(1);
    expect(turnRig.alarms[0]).toContain("HOST_AUTH_UNAVAILABLE");
  });

  it("records the launched session's pgid for restart recovery", async () => {
    const db = await newDb();
    const { episode } = resident(db, { pgid: 4242 });

    await episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(episode);

    expect(listOpenEpisodes(db, FACTORY).map((open) => open.pgid)).toEqual([4242]);
  });

  it("a gone reclaim closes the session, records reclaimed and allows a new episode", async () => {
    const db = await newDb();
    const { episode, brain, alarms } = resident(db, {
      close: () => ({ pgid: 55, treeState: "gone" }),
    });

    await episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(episode);
    await episode.seal("drain");

    expect(episode.isOpen()).toBe(false);
    expect(brain.sessions[0]?.closed).toBe(1);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
    expect(rows(db, "outcome").map((row) => row.text)).toEqual([OUTCOME_ROTATED.drain]);
    expect(alarms).toEqual([]);

    await episode.submit({ turnId: "turn-2", text: "again" });
    await idle(episode);
    expect(brain.openCalls).toHaveLength(2);
  });

  it("an alive reclaim withholds reclaimed, writes the failure copy, alarms once and latches", async () => {
    const db = await newDb();
    const { episode, alarms } = resident(db, {
      close: () => ({ pgid: 99, treeState: "alive" }),
    });

    await episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(episode);
    await episode.seal("drain");

    expect(episodeTransitions(db)).toEqual(["opened", "sealed"]);
    expect(rows(db, "outcome").map((row) => row.text)).toEqual([OUTCOME_UNSUCCESSFUL]);
    expect(alarms).toEqual(["resident reclaim unproven: alive"]);
    expect(await episode.submit({ turnId: "turn-2", text: "again" })).toEqual({
      status: "refused",
      reason: "latched",
    });
  });

  it("drain aborts and cancels the active session and waits for the turn before closing", async () => {
    const db = await newDb();
    const { episode, brain } = resident(db, { turn: abortCancelled() });

    await episode.submit({ turnId: "turn-1", text: "hello" });
    await waitForPrompt(brain);
    await episode.drain();

    expect(brain.sessions[0]?.signals[0]?.aborted).toBe(true);
    expect(brain.sessions[0]?.cancelled).toBeGreaterThanOrEqual(1);
    expect(brain.sessions[0]?.closed).toBe(1);
    expect(episode.isOpen()).toBe(false);
  });

  it("forwards cwd and model to openSession verbatim and fabricates nothing when absent", async () => {
    const db = await newDb();
    const request = { cwd: "/work/factory-1/workspace", model: { provider: "anthropic", modelId: "claude-x" } };
    const { episode, brain } = resident(db, { sessionRequest: () => request });

    await episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(episode);

    expect(brain.openCalls).toEqual([{ target: TARGET, cwd: request.cwd, model: request.model }]);

    const plain = resident(await newDb());
    await plain.episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(plain.episode);
    expect(plain.brain.openCalls).toEqual([{ target: TARGET }]);
    expect("cwd" in (plain.brain.openCalls[0] ?? {})).toBe(false);
    expect("model" in (plain.brain.openCalls[0] ?? {})).toBe(false);
  });

  it("treats a status-only failed frame as an activity row only, never an alarm or failed outcome", async () => {
    const db = await newDb();
    const { episode, alarms } = resident(db, {
      turn: replyWith([{ kind: "status", status: "failed" }]),
    });

    expect(await episode.submit({ turnId: "turn-1", text: "hello" })).toMatchObject({ status: "admitted" });
    await idle(episode);

    expect(rows(db, "outcome")).toEqual([]);
    expect(rows(db, "reply").map((row) => row.text)).toEqual([""]);
    expect(alarms).toEqual([]);
    expect(episode.isOpen()).toBe(true);
  });

  it("cancelTurn aborts the active turn, writes the aborted outcome and reclaims; idle cancel is a no-op", async () => {
    const db = await newDb();
    const { episode, brain } = resident(db, { turn: abortCancelled() });

    await episode.submit({ turnId: "turn-1", text: "hello" });
    await waitForPrompt(brain);
    await episode.cancelTurn();

    expect(brain.sessions[0]?.signals[0]?.aborted).toBe(true);
    expect(brain.sessions[0]?.cancelled).toBeGreaterThanOrEqual(1);
    expect(brain.sessions[0]?.closed).toBe(1);
    expect(rows(db, "outcome").map((row) => row.text)).toEqual([
      OUTCOME_TURN_ABORTED,
      OUTCOME_ROTATED["turn-failed"],
    ]);
    expect(episode.isOpen()).toBe(false);

    await episode.cancelTurn();
    expect(brain.openCalls).toHaveLength(1);
  });

  it("reports each settled human turn once as completed, cancelled or failed", async () => {
    const success = resident(await newDb(), { turn: replyWith([{ kind: "text", text: "ok" }]) });
    await success.episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(success.episode);
    expect(success.settled).toEqual(["completed"]);

    const cancelled = resident(await newDb(), { turn: abortCancelled() });
    await cancelled.episode.submit({ turnId: "turn-1", text: "stop" });
    await waitForPrompt(cancelled.brain);
    await cancelled.episode.cancelTurn();
    expect(cancelled.settled).toEqual(["cancelled"]);

    const failed = resident(await newDb(), {
      turn: () => ({ ok: false, code: "PROVIDER_FAILED", message: "provider error" }),
    });
    await failed.episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(failed.episode);
    expect(failed.settled).toEqual(["failed"]);
  });

  it("exposes advertisedModels and currentModel from the open session and refuses when absent or unsupported", async () => {
    const model = {
      modelId: "claude-x",
      isDefault: true,
      capabilities: ["text"],
      reasoningEfforts: ["high"],
    };
    const session: ExternalBrainSession = {
      turn: async () => ({ ok: true, value: undefined }),
      cancel: () => {},
      close: async () => ({ pgid: 41, treeState: "gone" }),
      advertisedModels: async () => ({ ok: true, value: [model] }),
      currentModel: async () => ({ ok: true, value: model }),
    };
    const { episode } = resident(await newDb(), { open: () => ({ ok: true, value: session }) });

    expect(await episode.advertisedModels!()).toMatchObject({ ok: false, code: "UNSUPPORTED" });
    expect(await episode.currentModel!()).toMatchObject({ ok: false, code: "UNSUPPORTED" });

    await episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(episode);

    expect(await episode.advertisedModels!()).toEqual({ ok: true, value: [model] });
    expect(await episode.currentModel!()).toEqual({ ok: true, value: model });

    const plain = resident(await newDb(), { turn: replyWith([{ kind: "text", text: "ok" }]) });
    await plain.episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(plain.episode);
    expect(plain.episode.isOpen()).toBe(true);
    expect(await plain.episode.advertisedModels!()).toMatchObject({ ok: false, code: "UNSUPPORTED" });
    expect(await plain.episode.currentModel!()).toMatchObject({ ok: false, code: "UNSUPPORTED" });
  });
});

describe("resident restart accounting", () => {
  function seedOrphan(db: LeaseDb, unanswered = 1, pgid?: number): string {
    const episodeId = "resident:old:1";
    openEpisode(db, { factoryId: FACTORY, episodeId, snapshot: JSON.stringify({ standing: FOREMAN_STANDING }) });
    if (pgid !== undefined) recordEpisodeProcess(db, { factoryId: FACTORY, episodeId, pgid });
    for (let index = 1; index <= unanswered; index += 1) {
      claimHumanTurn(db, {
        factoryId: FACTORY,
        turnId: `old-${index}`,
        episodeId,
        occurredAt: new Date(CLOCK).toISOString(),
        text: `old ${index}`,
      });
    }
    return episodeId;
  }

  it("settles an orphan without a pgid as gone, writes one aborted row per unanswered turn and does not latch", async () => {
    const db = await newDb();
    const episodeId = seedOrphan(db, 2);
    const alarms: string[] = [];
    const brain = fakeBrain();

    expect(await settleOrphanedEpisodes(db, FACTORY, brain.port, () => CLOCK, (reason) => alarms.push(reason))).toBe(
      false,
    );

    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
    const entries = listEpisodeEntries(db, FACTORY, episodeId);
    expect(entries.filter((row) => row.kind === "outcome" && row.attempt > 0).map((row) => row.text)).toEqual([
      OUTCOME_TURN_ABORTED,
      OUTCOME_TURN_ABORTED,
    ]);
    expect(entries.find((row) => row.kind === "outcome" && row.attempt === 0)?.text).toBe(OUTCOME_ROTATED.restart);
    expect(alarms).toEqual([]);
  });

  it("repeated settlement writes nothing twice", async () => {
    const db = await newDb();
    const episodeId = seedOrphan(db, 1);
    const brain = fakeBrain();
    await settleOrphanedEpisodes(db, FACTORY, brain.port, () => CLOCK);
    const before = listEpisodeEntries(db, FACTORY, episodeId).length;

    expect(await settleOrphanedEpisodes(db, FACTORY, brain.port, () => CLOCK)).toBe(false);
    expect(listEpisodeEntries(db, FACTORY, episodeId)).toHaveLength(before);
  });

  it.each([
    {
      name: "a recorded pgid the port proves gone self-heals and does not latch",
      reclaim: ((pgid: number) => ({ ok: true, value: { pgid, treeState: "gone" as const } })) as
        | ((pgid: number) => ExternalBrainResult<ExternalBrainReclaimProof>)
        | undefined,
      latched: false,
      transitions: ["opened", "sealed", "reclaimed"],
      outcomes: [OUTCOME_TURN_ABORTED, OUTCOME_ROTATED.restart],
      alarms: [] as string[],
    },
    ...(["alive", "unverified"] as const).flatMap((treeState) => [
      {
        name: `a recorded pgid whose reclaim reports ${treeState} latches and alarms`,
        reclaim: ((pgid: number) => ({ ok: true, value: { pgid, treeState } })) as
          | ((pgid: number) => ExternalBrainResult<ExternalBrainReclaimProof>)
          | undefined,
        latched: true,
        transitions: ["opened", "sealed"],
        outcomes: [OUTCOME_TURN_ABORTED, OUTCOME_UNSUCCESSFUL],
        alarms: [`restart reclaim unproven: ${treeState}`],
      },
    ]),
    {
      name: "a recorded pgid with no reclaim capability latches fail-closed and alarms",
      reclaim: undefined as ((pgid: number) => ExternalBrainResult<ExternalBrainReclaimProof>) | undefined,
      latched: true,
      transitions: ["opened", "sealed"],
      outcomes: [OUTCOME_TURN_ABORTED, OUTCOME_UNSUCCESSFUL],
      alarms: ["restart reclaim unproven: unverified"],
    },
  ])("$name", async ({ reclaim, latched, transitions, outcomes, alarms }) => {
    const db = await newDb();
    seedOrphan(db, 1, 55);
    const brain = fakeBrain(reclaim === undefined ? {} : { reclaim });
    const seenAlarms: string[] = [];

    expect(
      await settleOrphanedEpisodes(db, FACTORY, brain.port, () => CLOCK, (reason) => seenAlarms.push(reason)),
    ).toBe(latched);
    expect(episodeTransitions(db)).toEqual(transitions);
    expect(rows(db, "outcome").map((row) => row.text)).toEqual(outcomes);
    expect(seenAlarms).toEqual(alarms);
  });

  it("a resident over an unproven orphan starts latched and refuses turns, while a proven-gone orphan opens a session", async () => {
    const latchedDb = await newDb();
    seedOrphan(latchedDb, 1, 55);
    const latched = resident(latchedDb, {
      reclaim: (pgid) => ({ ok: true, value: { pgid, treeState: "alive" } }),
    });

    expect(await latched.episode.submit({ turnId: "new-turn", text: "hello" })).toEqual({
      status: "refused",
      reason: "latched",
    });
    expect(latched.brain.openCalls).toEqual([]);
    expect(latched.alarms).toEqual(["restart reclaim unproven: alive"]);

    const goneDb = await newDb();
    seedOrphan(goneDb, 1, 55);
    const gone = resident(goneDb, {
      reclaim: (pgid) => ({ ok: true, value: { pgid, treeState: "gone" } }),
    });

    expect(await gone.episode.submit({ turnId: "new-turn", text: "hello" })).toMatchObject({
      status: "admitted",
    });
    await idle(gone.episode);
    expect(gone.brain.openCalls).toHaveLength(1);
    expect(gone.alarms).toEqual([]);
  });

  it("restart recovery runs once, caches its latched result, and reports no latch on an empty db", async () => {
    const db = await newDb();
    seedOrphan(db, 1, 55);
    const brain = fakeBrain({
      reclaim: (pgid) => ({ ok: true, value: { pgid, treeState: "alive" } }),
    });
    const alarms: string[] = [];
    const recover = createRestartRecovery(db, brain.port, () => CLOCK, (reason) => alarms.push(reason));

    expect(await recover()).toBe(true);
    expect(await recover()).toBe(true);
    expect(alarms).toHaveLength(1);

    const emptyRecover = createRestartRecovery(await newDb(), fakeBrain().port, () => CLOCK);
    expect(await emptyRecover()).toBe(false);
  });

  it("pins the closed turn refusal set", () => {
    expect(TURN_REFUSALS).toEqual([
      "unmeasurable",
      "over-bound",
      "unavailable",
      "latched",
      "hub-stopping",
    ]);
  });

  it("includes handoffHeader bytes in the working-set ceiling check", async () => {
    const db = await newDb();
    const brain = fakeBrain({ turn: replyWith([{ kind: "text", text: "ok" }]) });
    const episode = createResidentEpisode({
      db,
      factoryId: FACTORY,
      port: brain.port,
      target: TARGET,
      now: () => CLOCK,
      handoffHeader: () => "h".repeat(4_096),
    });

    const baselineBytes = Buffer.byteLength(
      JSON.stringify({
        baseline: composeEpisodeBaseline({ standing: FOREMAN_STANDING, tail: [] }),
        admitted: [],
        candidate: "",
      }),
      "utf8",
    );
    // Fits without handoffHeader (leaves ~1,000 bytes headroom) but overflows with the 4 KiB header.
    const candidate = "x".repeat(EPISODE_WORKING_SET_LIMIT_BYTES - baselineBytes - 1_000);
    expect(await episode.submit({ turnId: "turn-overflow", text: candidate })).toEqual({
      status: "refused",
      reason: "over-bound",
    });
    expect(brain.openCalls).toHaveLength(0);
  });
});
