import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import {
  appendArchiveEntry,
  claimHumanTurn,
  factoryId,
  findAlarm,
  listArchiveEntries,
  listArchiveTail,
  openEpisode,
  openFactoryNotepad,
  openLeaseDb,
  recordEpisodeProcess,
  resolveFactoryRuntimeContext,
  type LeaseDb,
} from "@mstar-factory/node";
import { contractsFor, overlayRows as parseOverlayRows } from "./dsh/contract.ts";
import { createResidentLaunch, validateOverlay, type ResidentLaunchInput } from "./dsh/launch-overlay.ts";
import type { PromptOutcome, PromptResult, SdkOpenOutcome, SdkSession, SdkUsage } from "./dsh/sdk-runner.ts";
import { PROFILE_PATCHES } from "./dsh/snapshot.ts";
import { isolatedGeneration } from "./dsh/test-snapshots.ts";
import { loadOverlay } from "./dsh/yaml.ts";
import type { TreeState } from "./dsh/process.ts";
import {
  EPISODE_WORKING_SET_LIMIT_BYTES,
  FOREMAN_STANDING,
  composeEpisodeBaseline,
  measureEpisodeWorkingSet,
} from "./dsh/working-set.ts";
import { createChildLease, type ChildLease } from "./foreman-child-lease.ts";
import {
  OUTCOME_CARRIER_UNAVAILABLE,
  OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM,
  OUTCOME_ROTATED,
  OUTCOME_TURN_ABORTED,
  OUTCOME_UNSUCCESSFUL,
} from "./foreman-episode.ts";
import { MCP_PROTOCOL_VERSION, MCP_SERVER_NAME, MCP_TOOL_NAME } from "./factory-mcp/readiness.ts";
import { createFactoryCarrier, type FactoryCarrier } from "./factory-carrier.ts";
import {
  EPISODE_BOUNDS,
  createResidentEpisode,
  createRestartRecovery,
  sealDecision,
  settleOrphanedEpisodes,
  type ResidentEpisode,
  type SealInput,
} from "./foreman-resident.ts";
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.js";

const FACTORY = factoryId("factory-1");
const CLOCK = Date.parse("2026-12-06T00:00:00.000Z");

const dirs: string[] = [];
const dbs: LeaseDb[] = [];
const children: ChildProcess[] = [];

async function newDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mstar-resident-"));
  dirs.push(dir);
  return dir;
}

async function open(dir: string): Promise<LeaseDb> {
  const db = await openLeaseDb(dir, openStore);
  dbs.push(db);
  return db;
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  for (const db of dbs.splice(0)) db.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function promptResult(text: string, usage: readonly SdkUsage[] = []): PromptResult {
  return { endKind: "completed", finalSeen: true, text, usage, rpc: "result" };
}

function turned(text: string, usage: readonly SdkUsage[] = []): PromptOutcome {
  return { ok: true, result: promptResult(text, usage) };
}

type FakeSession = SdkSession & { prompts: string[]; closeCalls: number; killCalls: number };

function fakeSession(
  respond: (text: string, signal?: AbortSignal) => Promise<PromptOutcome> = (text) =>
    Promise.resolve(turned(`reply to ${text}`)),
  proofs: { readonly close?: TreeState; readonly kill?: TreeState } = {},
  pgid = 4242,
): FakeSession {
  const session = {
    pgid,
    prompts: [] as string[],
    closeCalls: 0,
    killCalls: 0,
    prompt: (text: string, signal?: AbortSignal) => {
      session.prompts.push(text);
      return respond(text, signal);
    },
    close: () => {
      session.closeCalls += 1;
      return Promise.resolve(proofs.close ?? "gone");
    },
    kill: () => {
      session.killCalls += 1;
      return Promise.resolve(proofs.kill ?? "gone");
    },
  };
  return session as FakeSession;
}

/** A session whose carrier health the test drives, for the carrier-loss cases. */
function carrierSession(
  healthy: () => boolean,
  attemptId = "resident:1:1",
  respond?: (text: string, signal?: AbortSignal) => Promise<PromptOutcome>,
): FakeSession & { readonly carrier: { readonly attemptId: string; ready: () => boolean } } {
  const session = (respond === undefined ? fakeSession() : fakeSession(respond)) as FakeSession & {
    carrier: { attemptId: string; ready: () => boolean };
  };
  session.carrier = { attemptId, ready: healthy };
  return session;
}

interface Opener {
  readonly calls: AbortSignal[];
  readonly open: (signal: AbortSignal, onLaunched: (pgid: number) => void) => Promise<SdkOpenOutcome>;
}

function opener(session: SdkSession): Opener {
  const calls: AbortSignal[] = [];
  return {
    calls,
    open: (signal, onLaunched) => {
      calls.push(signal);
      onLaunched(session.pgid);
      return Promise.resolve({ ok: true, session });
    },
  };
}

interface Rig {
  readonly episode: ResidentEpisode;
  readonly lease: ChildLease;
  readonly openCalls: AbortSignal[];
  readonly alarms: string[];
}

function resident(
  db: LeaseDb,
  options: {
    readonly open?: Opener["open"];
    readonly assert?: () => boolean;
    readonly lease?: ChildLease;
    readonly now?: () => number;
    readonly session?: FakeSession;
    readonly carrier?: FactoryCarrier;
  } = {},
): Rig {
  const lease = options.lease ?? createChildLease();
  const session = options.session ?? fakeSession();
  const opening = options.open === undefined ? opener(session) : undefined;
  const openCalls: AbortSignal[] = [];
  const alarms: string[] = [];
  const open =
    options.open ??
    ((signal: AbortSignal, onLaunched: (pgid: number) => void) => {
      openCalls.push(signal);
      return opening!.open(signal, onLaunched);
    });
  const episode = createResidentEpisode({
    db,
    factoryId: FACTORY,
    lease,
    open,
    assert: options.assert ?? (() => true),
    now: options.now ?? (() => CLOCK),
    onAlarm: (reason) => alarms.push(reason),
    ...(options.carrier === undefined ? {} : { carrier: options.carrier }),
  });
  return { episode, lease, openCalls, alarms };
}

/** Polls the turn boundary: `submit` resolves at the claim, the prompt runs on. */
async function idle(episode: ResidentEpisode): Promise<void> {
  for (let step = 0; step < 2_000; step += 1) {
    if (!episode.state().inFlight) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("the turn did not settle");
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

describe("sealDecision", () => {
  const base: SealInput = { now: 1_000, lastAdmittedAt: 0, projectedBytes: 0, trigger: null };

  it("the seal rule reads only its four inputs", () => {
    const idleAt = base.lastAdmittedAt + EPISODE_BOUNDS.idleBoundMs;
    // Only the elapsed time matters, never the absolute clock.
    expect(sealDecision({ ...base, now: idleAt })).toBe("idle-bound");
    expect(sealDecision({ ...base, now: idleAt - 1 })).toBeNull();
    expect(sealDecision({ ...base, now: 9_999_999, lastAdmittedAt: 9_999_999 })).toBeNull();
    const growthAt = EPISODE_BOUNDS.growthBoundBytes - EPISODE_BOUNDS.reservedMarginBytes;
    expect(sealDecision({ ...base, projectedBytes: growthAt })).toBe("growth-bound");
    expect(sealDecision({ ...base, projectedBytes: growthAt - 1 })).toBeNull();
    expect(sealDecision({ ...base, trigger: "drain" })).toBe("drain");
    // The outside trigger wins over a bound that also holds.
    expect(
      sealDecision({
        ...base,
        now: idleAt,
        projectedBytes: EPISODE_BOUNDS.growthBoundBytes,
        trigger: "assertion-failed",
      }),
    ).toBe("assertion-failed");
  });

  it("no cache count reaches the seal rule", () => {
    // @ts-expect-error a cache count is not part of the seal rule's input
    const withCache: SealInput = { now: 1_000, lastAdmittedAt: 0, projectedBytes: 1, trigger: null, cacheReadTokens: 99 };
    expect(sealDecision(withCache)).toBeNull();
  });

  it("the process lifetime is within the timer bound", () => {
    expect(EPISODE_BOUNDS.processLifetimeMs).toBeLessThanOrEqual(2_147_483_647);
  });

  it("the admission ceiling is the seal threshold's own arithmetic", () => {
    expect(EPISODE_WORKING_SET_LIMIT_BYTES).toBe(
      EPISODE_BOUNDS.growthBoundBytes + EPISODE_BOUNDS.reservedMarginBytes,
    );
  });
});

describe("resident episode", () => {
  it("the first turn sends the baseline ahead of the human text", async () => {
    const db = await open(await newDir());
    const session = fakeSession();
    const { episode } = resident(db, { session });

    await episode.submit({ turnId: "turn-1", text: "hello foreman" });
    await idle(episode);

    const baseline = composeEpisodeBaseline({ standing: FOREMAN_STANDING, tail: [] });
    expect(session.prompts).toHaveLength(1);
    expect(session.prompts[0]).toBe(`${baseline}\n[baseline end]\nhello foreman`);
    expect(session.prompts[0]?.indexOf(FOREMAN_STANDING)).toBe(0);
  });

  it("claims a turnId once and answers duplicate with the first sequence", async () => {
    const db = await open(await newDir());
    const session = fakeSession();
    const { episode } = resident(db, { session });

    expect(await episode.submit({ turnId: "turn-1", text: "first" })).toMatchObject({
      status: "admitted",
      turnId: "turn-1",
    });
    await idle(episode);
    expect(await episode.submit({ turnId: "turn-1", text: "first" })).toEqual({
      status: "duplicate",
      turnId: "turn-1",
      humanSequence: rows(db, "human")[0]?.sequence,
    });
    expect(rows(db, "human")).toHaveLength(1);
    expect(session.prompts).toHaveLength(1);
  });

  it("busy refuses a second in-flight turn with no claim", async () => {
    const db = await open(await newDir());
    const held = deferred<PromptOutcome>();
    const session = fakeSession(() => held.promise);
    const { episode } = resident(db, { session });

    await episode.submit({ turnId: "turn-1", text: "first" });
    expect(await episode.submit({ turnId: "turn-2", text: "second" })).toEqual({ status: "busy" });
    expect(rows(db, "human")).toHaveLength(1);
    expect(session.prompts).toHaveLength(1);

    held.resolve(turned("done"));
    await idle(episode);
  });

  it("answers duplicate for a claimed turnId while that turn is still in flight", async () => {
    const db = await open(await newDir());
    const held = deferred<PromptOutcome>();
    const session = fakeSession(() => held.promise);
    const { episode } = resident(db, { session });

    expect(await episode.submit({ turnId: "turn-1", text: "first" })).toMatchObject({ status: "admitted" });
    // The prompt is held: the replay finds the claim, never the busy marker.
    expect(await episode.submit({ turnId: "turn-1", text: "first" })).toEqual({
      status: "duplicate",
      turnId: "turn-1",
      humanSequence: rows(db, "human")[0]?.sequence,
    });
    expect(rows(db, "human")).toHaveLength(1);
    expect(session.prompts).toHaveLength(1);

    held.resolve(turned("done"));
    await idle(episode);
    expect(session.prompts).toHaveLength(1);
  });

  it("an over-bound candidate is refused before claim with no row", async () => {
    const db = await open(await newDir());
    const { episode, openCalls } = resident(db);

    const result = await episode.submit({ turnId: "turn-1", text: "x".repeat(EPISODE_WORKING_SET_LIMIT_BYTES) });

    expect(result).toEqual({ status: "refused", reason: "over-bound" });
    expect(rows(db)).toEqual([]);
    expect(openCalls).toHaveLength(0);
    expect(episode.isOpen()).toBe(false);
  });

  it("an unmeasurable candidate is refused before claim", async () => {
    const db = await open(await newDir());
    const { episode, openCalls } = resident(db);

    const result = await episode.submit({ turnId: "turn-1", text: "say [standing end]" });

    expect(result).toEqual({ status: "refused", reason: "unmeasurable" });
    expect(rows(db)).toEqual([]);
    expect(openCalls).toHaveLength(0);
  });

  it("records the pgid before initialize is written", async () => {
    const db = await open(await newDir());
    const session = fakeSession();
    const persisted: number[] = [];
    const { episode } = resident(db, {
      open: (_signal, onLaunched) => {
        onLaunched(session.pgid);
        const rowsRead = db.connection
          .prepare("SELECT pgid FROM foreman_episode_processes WHERE factory_id = ?")
          .all(FACTORY) as unknown as { readonly pgid: number }[];
        persisted.push(...rowsRead.map((row) => row.pgid));
        return Promise.resolve({ ok: true, session });
      },
    });

    await episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(episode);

    expect(persisted).toEqual([4242]);
    expect(episode.isOpen()).toBe(true);
  });

  it("a failure after the claim writes one aborted row and seals", async () => {
    const db = await open(await newDir());
    const session = fakeSession(() => Promise.resolve({ ok: false, code: "CHILD_EXITED", partial: null }));
    const { episode } = resident(db, { session });

    expect(await episode.submit({ turnId: "turn-1", text: "hello" })).toMatchObject({ status: "admitted" });
    await idle(episode);

    expect(rows(db, "human")).toHaveLength(1);
    expect(rows(db, "outcome").map((row) => row.text)).toEqual([
      OUTCOME_TURN_ABORTED,
      OUTCOME_ROTATED["turn-failed"],
    ]);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
    expect(episode.isOpen()).toBe(false);
  });

  it("an unprovable reclaim latches the lease and raises one alarm", async () => {
    const db = await open(await newDir());
    const session = fakeSession(undefined, { close: "alive" });
    const { episode, lease, alarms } = resident(db, { session });

    await episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(episode);
    await episode.seal("drain");
    await idle(episode);

    expect(lease.latched).toBe(true);
    expect(alarms).toHaveLength(1);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed"]);
    // An unproven tree never carries the "child reclaimed" copy.
    expect(rows(db, "outcome").map((row) => row.text)).toEqual([OUTCOME_UNSUCCESSFUL]);
  });

  it("an open whose reclaim is not gone latches the lease and raises one alarm", async () => {
    const db = await open(await newDir());
    const { episode, lease, alarms } = resident(db, {
      open: () =>
        Promise.resolve({ ok: false, code: "INIT_TIMEOUT", reclaim: { pgid: 4242, treeState: "unverified" } }),
    });

    const result = await episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(episode);

    // The claim is admission: the failure is durable, not a pre-admission refusal.
    expect(result).toEqual({ status: "admitted", turnId: "turn-1", humanSequence: 1 });
    expect(lease.latched).toBe(true);
    expect(alarms).toHaveLength(1);
    expect(rows(db, "outcome").map((row) => row.text)).toEqual([
      OUTCOME_TURN_ABORTED,
      OUTCOME_UNSUCCESSFUL,
    ]);
  });

  it("an open that started no process releases the lease without latching", async () => {
    const db = await open(await newDir());
    let attempts = 0;
    const session = fakeSession();
    const { episode, lease } = resident(db, {
      open: (_signal, onLaunched) => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.resolve({ ok: false, code: "LAUNCH_FAILED", reclaim: { pgid: null, treeState: null } });
        }
        onLaunched(session.pgid);
        return Promise.resolve({ ok: true, session });
      },
    });

    await episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(episode);
    expect(lease.latched).toBe(false);

    expect(await episode.submit({ turnId: "turn-2", text: "again" })).toMatchObject({ status: "admitted" });
    await idle(episode);
    expect(attempts).toBe(2);
    expect(session.prompts).toHaveLength(1);
  });

  it("no child remains after a reclaim", async () => {
    const db = await open(await newDir());
    const session = fakeSession();
    const { episode } = resident(db, { session });

    await episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(episode);
    expect(episode.isOpen()).toBe(true);

    await episode.seal("drain");

    expect(session.closeCalls).toBe(1);
    expect(episode.isOpen()).toBe(false);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
  });

  it("records usage as reported and leaves an absent count null", async () => {
    const db = await open(await newDir());
    const usage: SdkUsage = { inputTokens: 12, cacheReadTokens: null, cacheWriteTokens: 3, outputTokens: 4 };
    const session = fakeSession((text) => Promise.resolve(turned(`reply to ${text}`, [usage])));
    const { episode } = resident(db, { session });

    await episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(episode);

    const calls = db.connection
      .prepare(
        "SELECT input_tokens, cache_read_tokens, cache_write_tokens, output_tokens FROM foreman_model_calls WHERE factory_id = ?",
      )
      .all(FACTORY);
    expect(calls).toEqual([
      { input_tokens: 12, cache_read_tokens: null, cache_write_tokens: 3, output_tokens: 4 },
    ]);
  });

  it("a refused prompt fails the turn promptly and records the usage folded so far", async () => {
    const db = await open(await newDir());
    const usage: SdkUsage = { inputTokens: 7, cacheReadTokens: 1, cacheWriteTokens: null, outputTokens: 2 };
    const session = fakeSession(() =>
      Promise.resolve({
        ok: false,
        code: "PROMPT_REFUSED",
        partial: { endKind: null, finalSeen: false, text: "", usage: [usage], rpc: { refused: -32602 } },
      }),
    );
    const { episode } = resident(db, { session });

    expect(await episode.submit({ turnId: "turn-1", text: "hello" })).toMatchObject({ status: "admitted" });
    await idle(episode);

    // The driver reclaimed the refused session's tree: the episode never reuses it.
    expect(rows(db, "outcome").map((row) => row.text)).toEqual([
      OUTCOME_TURN_ABORTED,
      OUTCOME_ROTATED["turn-failed"],
    ]);
    expect(episode.isOpen()).toBe(false);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
    const calls = db.connection
      .prepare("SELECT input_tokens, cache_read_tokens, cache_write_tokens, output_tokens FROM foreman_model_calls")
      .all();
    expect(calls).toEqual([{ input_tokens: 7, cache_read_tokens: 1, cache_write_tokens: null, output_tokens: 2 }]);
  });

  it("a deferred turn throw alarms its redacted cause and still settles the turn", async () => {
    const db = await open(await newDir());
    const sentinel = `sk-${"c".repeat(32)}`;
    const { episode, alarms } = resident(db, {
      open: () => Promise.reject(new Error(`launch failed under /managed/home/${sentinel}/hub.db`)),
    });

    expect(await episode.submit({ turnId: "turn-1", text: "hello" })).toMatchObject({ status: "admitted" });
    await idle(episode);

    // The throw reaches the alarm redacted, never as the raw credential-shaped path segment.
    expect(alarms).toHaveLength(1);
    expect(alarms[0]).toContain("resident turn failed");
    expect(alarms[0]).toContain("[redacted]");
    expect(alarms.join("\n")).not.toContain(sentinel);
    // The deferred failure still wrote its controlled outcome and reclaimed the episode.
    expect(rows(db, "outcome").map((row) => row.text)).toEqual([
      OUTCOME_TURN_ABORTED,
      OUTCOME_ROTATED["turn-failed"],
    ]);
    expect(episode.isOpen()).toBe(false);
  });

  it("a refused session is reclaimed and the next turn reaches a live session", async () => {
    const db = await open(await newDir());
    const refused = fakeSession(() =>
      Promise.resolve({ ok: false, code: "PROMPT_REFUSED", partial: null }),
    );
    const live = fakeSession();
    let attempts = 0;
    const { episode, lease } = resident(db, {
      open: (_signal, onLaunched) => {
        const session = attempts === 0 ? refused : live;
        attempts += 1;
        onLaunched(session.pgid);
        return Promise.resolve({ ok: true, session });
      },
    });

    expect(await episode.submit({ turnId: "turn-1", text: "hello" })).toMatchObject({ status: "admitted" });
    await idle(episode);
    expect(episode.isOpen()).toBe(false);
    expect(lease.latched).toBe(false);
    expect(refused.prompts).toHaveLength(1);

    expect(await episode.submit({ turnId: "turn-2", text: "again" })).toMatchObject({ status: "admitted" });
    await idle(episode);

    expect(attempts).toBe(2);
    expect(live.prompts).toHaveLength(1);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed", "opened"]);
  });

  it("a refused session whose tree is alive keeps its proof and latches", async () => {
    const db = await open(await newDir());
    const session = fakeSession(
      () => Promise.resolve({ ok: false, code: "PROMPT_REFUSED", partial: null }),
      { kill: "alive" },
    );
    const { episode, lease, alarms } = resident(db, { session });

    await episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(episode);

    expect(lease.latched).toBe(true);
    expect(alarms).toHaveLength(1);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed"]);
    expect(rows(db, "outcome").map((row) => row.text)).toEqual([
      OUTCOME_TURN_ABORTED,
      OUTCOME_UNSUCCESSFUL,
    ]);
  });

  it("a reclaim that completed synchronously does not mask the next seal", async () => {
    const db = await open(await newDir());
    const session = fakeSession();
    let attempts = 0;
    const { episode, lease } = resident(db, {
      open: (_signal, onLaunched) => {
        attempts += 1;
        if (attempts === 1) {
          // No process started: this reclaim finishes before its promise is installed.
          return Promise.resolve({ ok: false, code: "LAUNCH_FAILED", reclaim: { pgid: null, treeState: null } });
        }
        onLaunched(session.pgid);
        return Promise.resolve({ ok: true, session });
      },
    });

    expect(await episode.submit({ turnId: "turn-1", text: "hello" })).toMatchObject({ status: "admitted" });
    expect(await episode.submit({ turnId: "turn-2", text: "again" })).toMatchObject({ status: "admitted" });
    await idle(episode);
    expect(session.prompts).toHaveLength(1);

    await episode.seal("drain");

    expect(session.closeCalls).toBe(1);
    expect(episode.isOpen()).toBe(false);
    expect(episodeTransitions(db)).toEqual([
      "opened",
      "sealed",
      "reclaimed",
      "opened",
      "sealed",
      "reclaimed",
    ]);
    expect(lease.latched).toBe(false);
    expect(lease.tryAcquire()).not.toBeNull();
  });

  it("a second submission during the lease wait answers busy with no extra episode or claim", async () => {
    const db = await open(await newDir());
    const lease = createChildLease();
    const blocker = await lease.acquire();
    if (blocker === null) throw new Error("expected a hold");
    const { episode } = resident(db, { lease });

    const first = episode.submit({ turnId: "turn-1", text: "first" });
    expect(rows(db, "human")).toHaveLength(0);
    expect(episodeTransitions(db)).toEqual(["opened"]);

    expect(await episode.submit({ turnId: "turn-2", text: "second" })).toEqual({ status: "busy" });
    expect(rows(db, "human")).toHaveLength(0);
    expect(episodeTransitions(db)).toEqual(["opened"]);

    blocker.release("gone");
    expect(await first).toMatchObject({ status: "admitted" });
    await idle(episode);
    expect(rows(db, "human")).toHaveLength(1);
  });

  it("joins a same turnId replay while its admission waits for the lease", async () => {
    const db = await open(await newDir());
    const lease = createChildLease();
    const blocker = await lease.acquire();
    if (blocker === null) throw new Error("expected a hold");
    const session = fakeSession();
    const { episode } = resident(db, { lease, session });

    const first = episode.submit({ turnId: "turn-1", text: "hello" });
    // The episode is open and the lease is held elsewhere: the admission has claimed nothing yet.
    expect(rows(db, "human")).toHaveLength(0);
    // The reconnected owner resends the same draft and id: it joins the outstanding admission.
    const replay = episode.submit({ turnId: "turn-1", text: "hello" });
    expect(await Promise.race([replay, Promise.resolve("pending")])).toBe("pending");

    blocker.release("gone");
    const admitted = await first;
    expect(admitted).toEqual({ status: "admitted", turnId: "turn-1", humanSequence: 1 });
    expect(await replay).toEqual(admitted);
    await idle(episode);

    expect(rows(db, "human")).toHaveLength(1);
    expect(session.prompts).toHaveLength(1);
    // The pending entry is gone: the stored claim answers the replay and a new id is admitted.
    expect(await episode.submit({ turnId: "turn-1", text: "hello" })).toEqual({
      status: "duplicate",
      turnId: "turn-1",
      humanSequence: rows(db, "human")[0]?.sequence,
    });
    expect(await episode.submit({ turnId: "turn-2", text: "next" })).toMatchObject({ status: "admitted" });
    await idle(episode);
    expect(session.prompts).toHaveLength(2);
  });

  it("a lease wait that ends latched reports an unproven outcome, never a reclaim", async () => {
    const db = await open(await newDir());
    const lease = createChildLease();
    const blocker = await lease.acquire();
    if (blocker === null) throw new Error("expected a hold");
    const { episode } = resident(db, { lease });

    const waiting = episode.submit({ turnId: "turn-1", text: "hello" });
    expect(episodeTransitions(db)).toEqual(["opened"]);

    // The previous holder's tree is alive: the waiting acquire resolves null and the lease latches.
    blocker.release("alive");

    expect(await waiting).toEqual({ status: "refused", reason: "latched" });
    expect(lease.latched).toBe(true);
    expect(episode.isOpen()).toBe(false);
    expect(rows(db, "human")).toHaveLength(0);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed"]);
    expect(rows(db, "outcome").map((row) => row.text)).toEqual([OUTCOME_UNSUCCESSFUL]);
  });

  it("answers admitted while the first open is still pending, with the claim durable", async () => {
    const db = await open(await newDir());
    const opened = deferred<SdkOpenOutcome>();
    const { episode } = resident(db, { open: () => opened.promise });

    expect(await episode.submit({ turnId: "turn-1", text: "hello" })).toMatchObject({
      status: "admitted",
      turnId: "turn-1",
      humanSequence: 1,
    });
    // The open has not settled: the response carries the durable claim and the in-flight marker.
    expect(episode.state()).toEqual({ inFlight: true, humanSequence: 1 });
    expect(rows(db, "human")).toHaveLength(1);
    expect(rows(db, "reply")).toHaveLength(0);
    expect(episodeTransitions(db)).toEqual(["opened"]);

    opened.resolve({ ok: false, code: "LAUNCH_FAILED", reclaim: { pgid: null, treeState: null } });
    for (let step = 0; step < 200 && episode.isOpen(); step += 1) await Promise.resolve();

    // The post-claim failure still owes one controlled outcome and its seal.
    expect(episode.state()).toEqual({ inFlight: false, humanSequence: 1 });
    expect(rows(db, "outcome").map((row) => row.text)).toEqual([
      OUTCOME_TURN_ABORTED,
      OUTCOME_ROTATED["turn-failed"],
    ]);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
  });

  it("an open that failed after the claim settles the turn and its drain", async () => {
    const db = await open(await newDir());
    const { episode, lease } = resident(db, {
      open: () =>
        Promise.resolve({ ok: false, code: "LAUNCH_FAILED", reclaim: { pgid: 4242, treeState: "gone" } }),
    });

    expect(await episode.submit({ turnId: "turn-1", text: "hello" })).toMatchObject({
      status: "admitted",
      turnId: "turn-1",
    });
    await idle(episode);

    expect(rows(db, "human")).toHaveLength(1);
    expect(rows(db, "outcome").map((row) => row.text)).toEqual([
      OUTCOME_TURN_ABORTED,
      OUTCOME_ROTATED["turn-failed"],
    ]);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
    expect(lease.latched).toBe(false);
    // The failed open settled the turn gate: stop's drain resolves instead of waiting on it.
    await expect(episode.drain()).resolves.toBeUndefined();
    expect(episode.isOpen()).toBe(false);
  });

  it("a hold granted just before drain is released unused with no claim or launch", async () => {
    const db = await open(await newDir());
    const lease = createChildLease();
    const blocker = await lease.acquire();
    if (blocker === null) throw new Error("expected a hold");
    const { episode, openCalls } = resident(db, { lease });

    const waiting = episode.submit({ turnId: "turn-1", text: "hello" });
    expect(episodeTransitions(db)).toEqual(["opened"]);

    // The release publishes the hold; the drain runs before the admission resumes to claim.
    blocker.release("gone");
    const draining = episode.drain();

    expect(await waiting).toEqual({ status: "refused", reason: "hub-stopping" });
    await draining;

    expect(openCalls).toHaveLength(0);
    expect(rows(db, "human")).toHaveLength(0);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
    expect(rows(db, "outcome").map((row) => row.text)).toEqual([OUTCOME_ROTATED.drain]);
    expect(episode.isOpen()).toBe(false);
    // The unused hold went back `gone`; the lease is not latched.
    const probe = lease.tryAcquire();
    expect(probe).not.toBeNull();
    probe?.release("gone");
  });

  it("a second submission during a delayed rotation close answers busy", async () => {
    const db = await open(await newDir());
    const session = fakeSession((text) => Promise.resolve(turned(`ok-${text.length}`)));
    const closing = deferred<TreeState>();
    session.close = () => {
      session.closeCalls += 1;
      return closing.promise;
    };
    const { episode } = resident(db, { session });

    await episode.submit({ turnId: "turn-1", text: "a".repeat(300 * 1024) });
    await idle(episode);

    const rotating = episode.submit({ turnId: "turn-2", text: "b".repeat(230 * 1024) });
    // Let the rotation reach the close it awaits before any row is written.
    for (let step = 0; step < 10; step += 1) await Promise.resolve();
    expect(await episode.submit({ turnId: "turn-3", text: "third" })).toEqual({ status: "busy" });
    expect(rows(db, "human")).toHaveLength(1);
    expect(episodeTransitions(db)).toEqual(["opened"]);

    closing.resolve("gone");
    expect(await rotating).toMatchObject({ status: "admitted" });
    await idle(episode);

    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed", "opened"]);
    expect(rows(db, "human")).toHaveLength(2);
  });
});


describe("resident follower turns and bounds", () => {
  it("N turns in one episode open one session", async () => {
    const db = await open(await newDir());
    const session = fakeSession();
    const { episode, openCalls } = resident(db, { session });

    for (const turnId of ["turn-1", "turn-2", "turn-3"]) {
      expect(await episode.submit({ turnId, text: `text ${turnId}` })).toMatchObject({ status: "admitted" });
      await idle(episode);
    }

    expect(openCalls).toHaveLength(1);
    expect(session.prompts).toHaveLength(3);
    expect(rows(db, "human")).toHaveLength(3);
    expect(rows(db, "human").map((row) => row.attempt)).toEqual([1, 2, 3]);
    expect(rows(db, "reply").map((row) => row.attempt)).toEqual([1, 2, 3]);
    expect(episodeTransitions(db)).toEqual(["opened"]);
  });

  it("a follow-up sends only its own text", async () => {
    const db = await open(await newDir());
    const session = fakeSession();
    const { episode } = resident(db, { session });

    await episode.submit({ turnId: "turn-1", text: "first" });
    await idle(episode);
    await episode.submit({ turnId: "turn-2", text: "second" });
    await idle(episode);

    expect(session.prompts[1]).toBe("second");
    expect(session.prompts[1]).not.toContain("[standing end]");
  });

  it("every turn of one episode shares the prefix bytes", async () => {
    const db = await open(await newDir());
    const session = fakeSession();
    const { episode } = resident(db, { session });

    for (const turnId of ["turn-1", "turn-2", "turn-3"]) {
      await episode.submit({ turnId, text: `text ${turnId}` });
      await idle(episode);
    }

    const baseline = composeEpisodeBaseline({ standing: FOREMAN_STANDING, tail: [] });
    expect(session.prompts[0]).toBe(`${baseline}\n[baseline end]\ntext turn-1`);
    expect(session.prompts.slice(1).every((prompt) => !prompt.includes(FOREMAN_STANDING))).toBe(true);
  });

  it("a turn that would cross the growth bound seals first and refreezes the baseline", async () => {
    const db = await open(await newDir());
    const session = fakeSession((text) => Promise.resolve(turned(`ok-${text.length}`)));
    const { episode } = resident(db, { session });

    await episode.submit({ turnId: "turn-1", text: "a".repeat(300 * 1024) });
    await idle(episode);
    expect(episodeTransitions(db)).toEqual(["opened"]);

    expect(await episode.submit({ turnId: "turn-2", text: "b".repeat(230 * 1024) })).toMatchObject({
      status: "admitted",
    });
    await idle(episode);

    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed", "opened"]);
    const rotation = rows(db, "outcome").find((row) => row.text === OUTCOME_ROTATED["growth-bound"]);
    expect(rotation).toBeDefined();
    const freshTail = listArchiveTail(db, {
      factoryId: FACTORY,
      beforeSequence: rotation!.sequence + 1,
      byteBudget: EPISODE_BOUNDS.tailBudgetBytes,
    });
    const freshBaseline = composeEpisodeBaseline({ standing: FOREMAN_STANDING, tail: freshTail });
    expect(session.prompts[1]?.startsWith(freshBaseline)).toBe(true);
    expect(session.prompts[1]).toContain(OUTCOME_ROTATED["growth-bound"]);
  });

  it("a candidate past the old projection's ceiling but within a fresh baseline rotates and is admitted", async () => {
    const db = await open(await newDir());
    const session = fakeSession((text) => Promise.resolve(turned(`ok-${text.length}`)));
    const { episode, openCalls } = resident(db, { session });

    await episode.submit({ turnId: "turn-1", text: "a".repeat(450 * 1024) });
    await idle(episode);
    expect(episodeTransitions(db)).toEqual(["opened"]);

    // 450 KiB + 150 KiB overflows the episode's hard ceiling; the candidate alone fits a fresh one.
    const result = await episode.submit({ turnId: "turn-2", text: "b".repeat(150 * 1024) });
    await idle(episode);

    expect(result).toMatchObject({ status: "admitted" });
    expect(openCalls).toHaveLength(2);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed", "opened"]);
    expect(rows(db, "outcome").map((row) => row.text)).toContain(OUTCOME_ROTATED["growth-bound"]);
    expect(session.prompts).toHaveLength(2);
  });

  it("the idle bound seals at the next turn boundary", async () => {
    const db = await open(await newDir());
    let clock = CLOCK;
    const session = fakeSession();
    const { episode } = resident(db, { session, now: () => clock });

    await episode.submit({ turnId: "turn-1", text: "first" });
    await idle(episode);
    expect(episodeTransitions(db)).toEqual(["opened"]);

    clock += EPISODE_BOUNDS.idleBoundMs;
    await episode.submit({ turnId: "turn-2", text: "second" });
    await idle(episode);

    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed", "opened"]);
    expect(rows(db, "outcome").map((row) => row.text)).toContain(OUTCOME_ROTATED["idle-bound"]);
    expect(session.prompts).toHaveLength(2);
  });

  it("the idle bound seals and reclaims without another submit", async () => {
    const db = await open(await newDir());
    const session = fakeSession();
    let episode!: ResidentEpisode;
    vi.useFakeTimers();
    try {
      episode = resident(db, { session }).episode;
      await episode.submit({ turnId: "turn-1", text: "hello" });
      await vi.advanceTimersByTimeAsync(0);
      expect(episode.state().inFlight).toBe(false);
      expect(episodeTransitions(db)).toEqual(["opened"]);

      await vi.advanceTimersByTimeAsync(EPISODE_BOUNDS.idleBoundMs - 1);
      expect(session.closeCalls).toBe(0);
      expect(episode.isOpen()).toBe(true);

      await vi.advanceTimersByTimeAsync(1);
      expect(session.closeCalls).toBe(1);
      expect(episode.isOpen()).toBe(false);
      expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
      expect(rows(db, "outcome").map((row) => row.text)).toEqual([OUTCOME_ROTATED["idle-bound"]]);

      // A completed episode arms no further timer.
      await vi.advanceTimersByTimeAsync(EPISODE_BOUNDS.idleBoundMs);
      expect(session.closeCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a follow-up turn cancels and re-arms the idle timer", async () => {
    const db = await open(await newDir());
    const session = fakeSession();
    let episode!: ResidentEpisode;
    vi.useFakeTimers();
    try {
      episode = resident(db, { session }).episode;
      await episode.submit({ turnId: "turn-1", text: "first" });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(EPISODE_BOUNDS.idleBoundMs - 1);
      expect(session.closeCalls).toBe(0);

      await episode.submit({ turnId: "turn-2", text: "second" });
      await vi.advanceTimersByTimeAsync(0);
      expect(episode.isOpen()).toBe(true);
      expect(session.closeCalls).toBe(0);

      await vi.advanceTimersByTimeAsync(EPISODE_BOUNDS.idleBoundMs - 1);
      expect(session.closeCalls).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(session.closeCalls).toBe(1);
      expect(session.prompts).toHaveLength(2);
      expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a turn past the deadline kills the tree, writes the aborted row and seals", async () => {
    const db = await open(await newDir());
    const session = fakeSession(
      (_text, signal) =>
        new Promise((resolve) => {
          signal?.addEventListener("abort", () => resolve({ ok: false, code: "CANCELLED", partial: null }), {
            once: true,
          });
        }),
    );
    let episode: ResidentEpisode | undefined;
    vi.useFakeTimers();
    try {
      episode = resident(db, { session }).episode;
      expect(await episode.submit({ turnId: "turn-1", text: "hello" })).toMatchObject({ status: "admitted" });

      await vi.advanceTimersByTimeAsync(EPISODE_BOUNDS.turnDeadlineMs);
      for (let step = 0; step < 50; step += 1) await Promise.resolve();
    } finally {
      vi.useRealTimers();
    }

    expect(session.killCalls).toBeGreaterThanOrEqual(1);
    expect(episode?.isOpen()).toBe(false);
    expect(rows(db, "outcome").map((row) => row.text)).toEqual([
      OUTCOME_TURN_ABORTED,
      OUTCOME_ROTATED["turn-failed"],
    ]);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
  });

  it("the deferral bound exceeds the idle bound", () => {
    expect(EPISODE_BOUNDS.deferralBoundMs).toBeGreaterThan(EPISODE_BOUNDS.idleBoundMs);
  });
});

describe("resident restart accounting", () => {
  const AT = new Date(CLOCK).toISOString();

  function seed(db: LeaseDb, options: { readonly pgid?: number } = {}): string {
    const episodeId = "resident:0:1";
    openEpisode(db, {
      factoryId: FACTORY,
      episodeId,
      snapshot: JSON.stringify({ standing: FOREMAN_STANDING }),
    });
    if (options.pgid !== undefined) {
      recordEpisodeProcess(db, { factoryId: FACTORY, episodeId, pgid: options.pgid });
    }
    return episodeId;
  }

  it("restart closes an orphaned episode, writes an aborted row for each unsettled turn and adopts nothing", async () => {
    const db = await open(await newDir());
    const episodeId = seed(db, { pgid: 2_000_000 });
    claimHumanTurn(db, { factoryId: FACTORY, turnId: "turn-1", episodeId, occurredAt: AT, text: "unsettled" });
    claimHumanTurn(db, { factoryId: FACTORY, turnId: "turn-2", episodeId, occurredAt: AT, text: "settled" });
    appendArchiveEntry(db, {
      factoryId: FACTORY,
      wakeId: episodeId,
      attempt: 2,
      kind: "reply",
      occurredAt: AT,
      text: "answer",
    });

    const { episode, openCalls } = resident(db);

    expect(openCalls).toHaveLength(0);
    expect(episode.isOpen()).toBe(false);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
    const aborted = rows(db, "outcome").filter((row) => row.text === OUTCOME_TURN_ABORTED);
    expect(aborted.map((row) => row.attempt)).toEqual([1]);
    expect(rows(db, "outcome").some((row) => row.text === OUTCOME_ROTATED.restart)).toBe(true);
  });

  it("settles each open episode from its own rows", async () => {
    const db = await open(await newDir());
    for (const episodeId of ["resident:0:1", "resident:0:2"]) {
      openEpisode(db, {
        factoryId: FACTORY,
        episodeId,
        snapshot: JSON.stringify({ standing: FOREMAN_STANDING }),
      });
    }
    claimHumanTurn(db, {
      factoryId: FACTORY,
      turnId: "turn-1",
      episodeId: "resident:0:1",
      occurredAt: AT,
      text: "one",
    });
    claimHumanTurn(db, {
      factoryId: FACTORY,
      turnId: "turn-2",
      episodeId: "resident:0:2",
      occurredAt: AT,
      text: "two",
    });

    resident(db);

    expect(
      rows(db, "outcome")
        .filter((row) => row.text === OUTCOME_TURN_ABORTED)
        .map((row) => [row.wakeId, row.attempt]),
    ).toEqual([
      ["resident:0:1", 1],
      ["resident:0:2", 1],
    ]);
  });

  it("a restart with no recorded pgid closes the episode without latching", async () => {
    const db = await open(await newDir());
    seed(db);
    const { lease, alarms } = resident(db);

    expect(lease.latched).toBe(false);
    expect(alarms).toEqual([]);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
  });

  it("a tree still alive at restart latches the lease and raises one alarm", async () => {
    const db = await open(await newDir());
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    children.push(child);
    expect(child.pid).toBeGreaterThan(0);
    seed(db, { pgid: child.pid! });

    const { lease, alarms } = resident(db);

    expect(lease.latched).toBe(true);
    expect(alarms).toHaveLength(1);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed"]);
    // A surviving tree is reported with the failure copy, never as a reclaimed child.
    expect(rows(db, "outcome").map((row) => row.text)).toEqual([OUTCOME_UNSUCCESSFUL]);
  });

  it("restart does not write a second aborted row for a turn that already has one", async () => {
    const db = await open(await newDir());
    const episodeId = seed(db);
    claimHumanTurn(db, { factoryId: FACTORY, turnId: "turn-1", episodeId, occurredAt: AT, text: "refused" });
    appendArchiveEntry(db, {
      factoryId: FACTORY,
      wakeId: episodeId,
      attempt: 1,
      kind: "outcome",
      occurredAt: AT,
      text: OUTCOME_TURN_ABORTED,
    });

    resident(db);

    const aborted = rows(db, "outcome").filter((row) => row.text === OUTCOME_TURN_ABORTED);
    expect(aborted).toHaveLength(1);
    expect(rows(db, "outcome").some((row) => row.text === OUTCOME_ROTATED.restart)).toBe(true);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
  });

  it("repeated settlement writes nothing twice and latches an unproven tree regardless", async () => {
    const db = await open(await newDir());
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    children.push(child);
    expect(child.pid).toBeGreaterThan(0);
    seed(db, { pgid: child.pid! });

    const first = resident(db);
    const settledTransitions = episodeTransitions(db);
    const settledRows = rows(db).length;

    const second = resident(db);

    expect(episodeTransitions(db)).toEqual(settledTransitions);
    expect(rows(db)).toHaveLength(settledRows);
    expect(first.alarms).toHaveLength(1);
    expect(second.alarms).toEqual([]);
    expect(second.lease.latched).toBe(true);
  });

  it("restart latches an alive orphan while another holder occupies the lease", async () => {
    const db = await open(await newDir());
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    children.push(child);
    expect(child.pid).toBeGreaterThan(0);
    seed(db, { pgid: child.pid! });
    const lease = createChildLease();
    const blocker = await lease.acquire();
    if (blocker === null) throw new Error("expected a hold");

    const { alarms } = resident(db, { lease });

    expect(lease.latched).toBe(true);
    expect(alarms).toHaveLength(1);
  });

  it("a recovery that throws latches the lease and alarms once instead of marking itself complete", () => {
    const lease = createChildLease();
    const alarms: string[] = [];
    const broken = {
      path: ":memory:",
      connection: {
        prepare: () => {
          throw new Error("disk I/O error");
        },
      },
      close: () => undefined,
    } as unknown as LeaseDb;
    const recover = createRestartRecovery(broken, lease, () => CLOCK, (reason) => alarms.push(reason));

    // Recovery reports through its fail-closed latch, not by throwing into the launch path.
    expect(() => recover()).not.toThrow();
    expect(lease.latched).toBe(true);
    expect(lease.tryAcquire()).toBeNull();
    expect(alarms).toHaveLength(1);
    expect(alarms[0]).toContain("restart recovery failed");

    // The unproven recovery is not retried, so one failure cannot turn into a launch.
    recover();
    expect(alarms).toHaveLength(1);
  });

  it("restart settles an episode left open by an unproven reclaim without rewriting its rows", async () => {
    const db = await open(await newDir());
    const session = fakeSession(undefined, { close: "alive" }, 2_000_123);
    const first = resident(db, { session });

    await first.episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(first.episode);
    await first.episode.seal("drain");
    expect(first.lease.latched).toBe(true);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed"]);
    const settledRows = rows(db, "outcome").map((row) => row.text);
    expect(settledRows).toEqual([OUTCOME_UNSUCCESSFUL]);

    resident(db);

    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
    expect(rows(db, "outcome").map((row) => row.text)).toEqual(settledRows);
  });
});

describe("resident working set measurement", () => {
  it("measures a synthetic archive of 40 rows and eight follow-up turns", async () => {
    const db = await open(await newDir());
    const text = "x".repeat(1024);
    for (let index = 0; index < 40; index += 1) {
      appendArchiveEntry(db, {
        factoryId: FACTORY,
        wakeId: "resident:seed",
        attempt: 1,
        kind: index % 2 === 0 ? "human" : "reply",
        occurredAt: new Date(CLOCK + index).toISOString(),
        text,
      });
    }

    const tail = listArchiveTail(db, {
      factoryId: FACTORY,
      beforeSequence: Number.MAX_SAFE_INTEGER,
      byteBudget: EPISODE_BOUNDS.tailBudgetBytes,
    });
    const tailBytes = tail.reduce((sum, row) => sum + Buffer.byteLength(row.text, "utf8"), 0);
    const lines = [`measure: tail rows=${tail.length} bytes=${tailBytes}`];

    const standing = FOREMAN_STANDING;
    const tailRows = tail.map((row) => ({ sequence: row.sequence, kind: row.kind, text: row.text }));
    const admitted: string[] = [];
    let lastAdmittedAt = CLOCK;
    for (let turn = 1; turn <= 8; turn += 1) {
      const candidate = `question ${turn}: ` + "y".repeat(200);
      const projection = measureEpisodeWorkingSet({ standing, tail: tailRows, admitted, candidate });
      if (!projection.ok) throw new Error(`unexpected refusal at turn ${turn}: ${JSON.stringify(projection)}`);
      lines.push(`measure: turn ${turn} projected bytes=${projection.bytes}`);
      admitted.push(candidate, `answer ${turn}: ` + "z".repeat(400));
    }

    const idleAt = lastAdmittedAt + EPISODE_BOUNDS.idleBoundMs;
    expect(sealDecision({ now: idleAt - 1, lastAdmittedAt, projectedBytes: 0, trigger: null })).toBeNull();
    expect(sealDecision({ now: idleAt, lastAdmittedAt, projectedBytes: 0, trigger: null })).toBe("idle-bound");
    lines.push(`measure: idle-bound seals at fake-clock ${idleAt} (${new Date(idleAt).toISOString()})`);

    for (const line of lines) console.log(line);
    expect(tail.length).toBeGreaterThan(0);
    expect(tailBytes).toBeLessThanOrEqual(EPISODE_BOUNDS.tailBudgetBytes);
    lastAdmittedAt = 0;
  });
});

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe("carrier readiness", () => {
  function fakeCarrier(recorded: string[], attemptFails = false): FactoryCarrier {
    return {
      attempt: (attemptId) => {
        if (attemptFails) throw new Error("attempt directory unavailable");
        return {
          attemptId,
          mcpEntry: "/hub/factory-mcp/server.ts",
          pluginEntry: "/hub/dsh/profiles/factory-carrier-plugin.ts",
          mcpClientEntry: "/managed/runtime/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js",
          readyDir: `/ready/${attemptId}`,
          expected: {
            factoryId: FACTORY,
            attemptId,
            serverName: MCP_SERVER_NAME,
            protocolVersion: MCP_PROTOCOL_VERSION,
            tools: [MCP_TOOL_NAME],
          },
        };
      },
      unavailable: (attemptId) => {
        recorded.push(attemptId);
        return {
          outcome: "aborted",
          reason: "carrier-unavailable",
          actionTaken: false,
          providerRequested: false,
          alarm: null,
          message: OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM,
        };
      },
      recordUnavailableAlarm: (attemptId) => {
        recorded.push(attemptId);
        return null;
      },
      health: (attemptId) => ({ attemptId, ready: () => true }),
    };
  }

  it("refuses a static profile failure before the claim with carrier-unavailable", async () => {
    const db = await open(await newDir());
    const rig = resident(db, { assert: () => false });

    const result = await rig.episode.submit({ turnId: "turn-1", text: "hello" });

    expect(result).toEqual({ status: "refused", reason: "carrier-unavailable" });
    expect(db.connection.prepare("SELECT COUNT(*) AS count FROM foreman_turn_claims").get()).toEqual({ count: 0 });
    expect(rows(db)).toEqual([]);
  });

  it("writes one carrier outcome after an unproven open and never prompts", async () => {
    const db = await open(await newDir());
    const recorded: string[] = [];
    const session = fakeSession();
    const rig = resident(db, {
      carrier: fakeCarrier(recorded),
      open: (_signal, onLaunched) => {
        onLaunched(4242);
        return Promise.resolve({ ok: false, code: "CARRIER_UNAVAILABLE", reclaim: { pgid: 4242, treeState: "gone" } });
      },
    });

    const result = await rig.episode.submit({ turnId: "turn-1", text: "hello" });

    expect(result).toMatchObject({ status: "admitted", humanSequence: 1 });
    await idle(rig.episode);
    expect(session.prompts).toEqual([]);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatch(/:1$/);
    const outcome = rows(db, "outcome");
    expect(outcome.map((row) => row.text)).toContain(OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM);
    expect(rig.episode.isOpen()).toBe(false);
  });

  for (const code of ["INIT_TIMEOUT", "BAD_FRAME", "CHILD_EXITED", "OUTPUT_BOUND"] as const) {
    it(`writes one carrier outcome and one alarm when the launch fails with ${code}`, async () => {
      const db = await open(await newDir());
      const recorded: string[] = [];
      const session = fakeSession();
      let launches = 0;
      const rig = resident(db, {
        carrier: fakeCarrier(recorded),
        session,
        open: (_signal, onLaunched) => {
          launches += 1;
          onLaunched(4242);
          return Promise.resolve({ ok: false, code, reclaim: { pgid: 4242, treeState: "gone" } });
        },
      });

      const result = await rig.episode.submit({ turnId: "turn-1", text: "hello" });

      expect(result).toMatchObject({ status: "admitted", humanSequence: 1 });
      await idle(rig.episode);
      // The initialize failure keeps its own code, yet the turn still owns exactly one carrier
      // outcome: one launch, no prompt, and one dedicated alarm for the attempt.
      expect(launches).toBe(1);
      expect(session.prompts).toEqual([]);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatch(/:1$/);
      expect(rows(db, "outcome").map((row) => row.text)).toContain(OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM);
      expect(rig.episode.isOpen()).toBe(false);
    });
  }

  it("keeps the abort copy when a failed initialize leaves an unproven tree", async () => {
    const db = await open(await newDir());
    const recorded: string[] = [];
    const rig = resident(db, {
      carrier: fakeCarrier(recorded),
      open: (_signal, onLaunched) => {
        onLaunched(4242);
        return Promise.resolve({
          ok: false,
          code: "INIT_TIMEOUT",
          reclaim: { pgid: 4242, treeState: "unverified" },
        });
      },
    });

    const result = await rig.episode.submit({ turnId: "turn-1", text: "hello" });

    expect(result).toMatchObject({ status: "admitted", humanSequence: 1 });
    await idle(rig.episode);
    // A survivor is not a clean pre-provider failure: no carrier outcome and no alarm, and the
    // ordinary abort copy is what the turn owns.
    expect(recorded).toEqual([]);
    const outcomes = rows(db, "outcome").map((row) => row.text);
    expect(outcomes).toContain(OUTCOME_TURN_ABORTED);
    expect(outcomes).not.toContain(OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM);
  });

  it("re-runs carrier prerequisites after a rotation seals the open episode", async () => {
    const db = await open(await newDir());
    const entry = join(await newDir(), "factory-mcp-server.ts");
    writeFileSync(entry, "");
    const recorded: string[] = [];
    const session = fakeSession((text) => Promise.resolve(turned(`ok-${text.length}`)));
    const rig = resident(db, {
      carrier: fakeCarrier(recorded),
      assert: () => existsSync(entry),
      session,
    });

    await rig.episode.submit({ turnId: "turn-1", text: "a".repeat(300 * 1024) });
    await idle(rig.episode);
    expect(episodeTransitions(db)).toEqual(["opened"]);

    // The entrypoint disappears while the resident is open: the next turn rotates first.
    unlinkSync(entry);
    const result = await rig.episode.submit({ turnId: "turn-2", text: "b".repeat(230 * 1024) });

    expect(result).toEqual({ status: "refused", reason: "carrier-unavailable" });
    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
    expect(rows(db, "human")).toHaveLength(1);
    const claims = db.connection
      .prepare("SELECT COUNT(*) AS count FROM foreman_turn_claims WHERE factory_id = ?")
      .get(FACTORY) as unknown as { readonly count: number };
    expect(claims.count).toBe(1);
    expect(rig.openCalls).toHaveLength(1);
    expect(recorded).toEqual([]);
  });

  it("writes a non-empty partial reply and its aborted outcome in one atomic pair", async () => {
    const db = await open(await newDir());
    const recorded: string[] = [];
    const session = fakeSession((text) =>
      Promise.resolve({
        ok: false,
        code: "CARRIER_UNAVAILABLE",
        // Observed before the abort: redacted at the archive boundary, never as a completed answer.
        // A credential-shaped secret: redaction runs at the archive boundary.
        partial: {
          endKind: null,
          finalSeen: false,
          text: `half of ${text} sk-0123456789abcdefXYZ`,
          usage: [],
          rpc: "unanswered",
        },
      }),
    );
    const rig = resident(db, { carrier: fakeCarrier(recorded), session });

    await rig.episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(rig.episode);

    const written = rows(db);
    const reply = written.find((row) => row.kind === "reply");
    const outcome = written.find((row) => row.kind === "outcome");
    // The first turn carries the composed standing prefix, so only the partial's own tail is asserted.
    expect(reply?.text.startsWith("half of ")).toBe(true);
    // Redaction runs at the archive boundary: the raw secret never reaches a row.
    expect(reply?.text).not.toContain("sk-0123456789abcdefXYZ");
    expect(reply?.text).toContain("[redacted]");
    // The outcome follows the reply and says the turn did not complete.
    expect(outcome?.text).toBe(OUTCOME_TURN_ABORTED);
    expect((reply?.sequence ?? 0) < (outcome?.sequence ?? 0)).toBe(true);
    expect(rig.episode.isOpen()).toBe(false);
  });

  it("records the shared outcome and durable alarm for a first prompt refused before its frame", async () => {
    const db = await open(await newDir());
    const resolved = resolveFactoryRuntimeContext({ stateDir: await newDir(), factoryId: "factory-1" });
    if (!resolved.ok) throw new Error(resolved.error.message);
    const notepad = openFactoryNotepad(resolved.value, openStore);
    try {
      const carrier = createFactoryCarrier({
        context: resolved.value,
        db: notepad.db,
        mcpEntry: "/hub/factory-mcp/server.ts",
        pluginEntry: "/hub/dsh/profiles/factory-carrier-plugin.ts",
        mcpClientEntry: "/managed/runtime/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js",
      });
      const session = fakeSession(() =>
        Promise.resolve({
          ok: false,
          code: "CARRIER_UNAVAILABLE",
          partial: null,
          preWriteCarrierRefusal: true,
        }),
      );
      const rig = resident(db, { carrier, session });

      await rig.episode.submit({ turnId: "turn-1", text: "hello" });
      await idle(rig.episode);

      expect(session.prompts).toHaveLength(1);
      const outcome = rows(db, "outcome").filter((entry) => entry.attempt === 1);
      // The pre-provider copy reaches the Archive row; the generic aborted copy does not.
      expect(outcome.map((entry) => entry.text)).toEqual([OUTCOME_CARRIER_UNAVAILABLE]);
      const attemptId = `${outcome[0]!.wakeId}:1`;
      const alarm = findAlarm(notepad.db, FACTORY, "CARRIER_UNAVAILABLE", attemptId);
      expect(alarm?.occurrenceId).toBe(attemptId);
      expect(rig.episode.isOpen()).toBe(false);
      expect(session.killCalls).toBe(1);
    } finally {
      notepad.close();
    }
  });

  it("keeps the aborted copy and one alarm when a reused session refuses before its frame", async () => {
    const db = await open(await newDir());
    const resolved = resolveFactoryRuntimeContext({ stateDir: await newDir(), factoryId: "factory-1" });
    if (!resolved.ok) throw new Error(resolved.error.message);
    const notepad = openFactoryNotepad(resolved.value, openStore);
    try {
      const carrier = createFactoryCarrier({
        context: resolved.value,
        db: notepad.db,
        mcpEntry: "/hub/factory-mcp/server.ts",
        pluginEntry: "/hub/dsh/profiles/factory-carrier-plugin.ts",
        mcpClientEntry: "/managed/runtime/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js",
      });
      let calls = 0;
      // The generation's carrier keeps the attempt id it was launched for across every turn.
      const session = carrierSession(
        () => true,
        `resident:${CLOCK}:1:1`,
        () => {
          calls += 1;
          return calls === 1
            ? Promise.resolve(turned("first reply"))
            : Promise.resolve({
                ok: false,
                code: "CARRIER_UNAVAILABLE",
                partial: null,
                preWriteCarrierRefusal: true,
              });
        },
      );
      const rig = resident(db, { carrier, session });

      await rig.episode.submit({ turnId: "turn-1", text: "hello" });
      await idle(rig.episode);
      // This session already performed a provider request, so the refusal must not claim none was sent.
      await rig.episode.submit({ turnId: "turn-2", text: "again" });
      await idle(rig.episode);

      expect(session.prompts).toHaveLength(2);
      const second = rows(db, "outcome").filter((entry) => entry.attempt === 2);
      expect(second.map((entry) => entry.text)).toEqual([OUTCOME_TURN_ABORTED]);
      expect(rows(db, "outcome").map((entry) => entry.text)).not.toContain(OUTCOME_CARRIER_UNAVAILABLE);
      const attemptId = `${second[0]!.wakeId}:1`;
      expect(findAlarm(notepad.db, FACTORY, "CARRIER_UNAVAILABLE", attemptId)).not.toBeNull();
      // The deduplicated alarm never names this turn's ordinal: one alarm, on the generation.
      expect(findAlarm(notepad.db, FACTORY, "CARRIER_UNAVAILABLE", `${second[0]!.wakeId}:2`)).toBeNull();
      expect(rig.episode.isOpen()).toBe(false);
    } finally {
      notepad.close();
    }
  });

  it("keeps a cancelled prompt out of the carrier outcome while the carrier is dead", async () => {
    const db = await open(await newDir());
    const recorded: string[] = [];
    let healthy = true;
    const session = carrierSession(
      () => healthy,
      "resident:1:1",
      () => {
        // The SDK checks the aborted signal first, so this is its result for an aborted signal plus
        // a dead carrier: cancellation, never a pre-write carrier refusal.
        healthy = false;
        return Promise.resolve({ ok: false, code: "CANCELLED", partial: null });
      },
    );
    const rig = resident(db, { carrier: fakeCarrier(recorded), session });

    await rig.episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(rig.episode);

    // No carrier alarm and no carrier outcome copy: the turn stays an ordinary aborted turn.
    expect(recorded).toEqual([]);
    const outcome = rows(db, "outcome").filter((entry) => entry.attempt === 1);
    expect(outcome.map((entry) => entry.text)).toEqual([OUTCOME_TURN_ABORTED]);
    expect(rows(db, "outcome").map((entry) => entry.text)).not.toContain(OUTCOME_CARRIER_UNAVAILABLE);
    expect(rig.episode.isOpen()).toBe(false);
  });

  it("refuses the next turn before the claim when the carrier died between turns", async () => {
    const db = await open(await newDir());
    const recorded: string[] = [];
    let healthy = true;
    const session = carrierSession(() => healthy, "resident:1:1");
    const rig = resident(db, { carrier: fakeCarrier(recorded), session });

    const first = await rig.episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(rig.episode);
    expect(first).toMatchObject({ status: "admitted", humanSequence: 1 });
    expect(session.prompts).toHaveLength(1);

    // The connection is lost between turns: only the receipt pair knows, so the cached resident must check.
    healthy = false;
    recorded.length = 0;
    const second = await rig.episode.submit({ turnId: "turn-2", text: "again" });
    await idle(rig.episode);

    expect(second).toEqual({ status: "refused", reason: "carrier-unavailable" });
    // One deduplicated alarm for the failed generation, and no second prompt.
    expect(recorded).toEqual(["resident:1:1"]);
    expect(session.prompts).toHaveLength(1);
    expect(rig.episode.isOpen()).toBe(false);
    const claims = db.connection
      .prepare("SELECT COUNT(*) AS count FROM foreman_turn_claims WHERE factory_id = ?")
      .get(FACTORY) as unknown as { readonly count: number };
    expect(claims.count).toBe(1);
    // The pre-provider no-request copy is not emitted for a post-provider episode.
    expect(rows(db, "outcome").map((row) => row.text)).not.toContain(OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM);
  });

  it("refuses a dead generation before a growth rotation spends a replacement claim", async () => {
    const db = await open(await newDir());
    const recorded: string[] = [];
    let healthy = true;
    const session = carrierSession(() => healthy, "resident:1:1");
    const rig = resident(db, { carrier: fakeCarrier(recorded), session });

    await rig.episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(rig.episode);
    // A huge second turn would rotate on the growth bound; the dead carrier refuses first.
    healthy = false;
    recorded.length = 0;
    const result = await rig.episode.submit({ turnId: "turn-2", text: "b".repeat(300 * 1024) });
    await idle(rig.episode);

    expect(result).toEqual({ status: "refused", reason: "carrier-unavailable" });
    expect(recorded).toEqual(["resident:1:1"]);
    expect(session.prompts).toHaveLength(1);
    expect(rig.openCalls).toHaveLength(1);
    expect(rig.episode.isOpen()).toBe(false);
    const claims = db.connection
      .prepare("SELECT COUNT(*) AS count FROM foreman_turn_claims WHERE factory_id = ?")
      .get(FACTORY) as unknown as { readonly count: number };
    expect(claims.count).toBe(1);
  });

  it("refuses a dead generation instead of idle-sealing and reopening it", async () => {
    let clock = CLOCK;
    const db = await open(await newDir());
    const recorded: string[] = [];
    let healthy = true;
    const session = carrierSession(() => healthy, "resident:1:1");
    const rig = resident(db, { carrier: fakeCarrier(recorded), session, now: () => clock });

    await rig.episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(rig.episode);
    // Past the idle bound the seal rule would rotate; the dead carrier must refuse before it.
    healthy = false;
    recorded.length = 0;
    clock = CLOCK + 900_000;
    const result = await rig.episode.submit({ turnId: "turn-2", text: "again" });
    await idle(rig.episode);

    expect(result).toEqual({ status: "refused", reason: "carrier-unavailable" });
    expect(recorded).toEqual(["resident:1:1"]);
    expect(rig.episode.isOpen()).toBe(false);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
  });

  it("recovers an orphaned episode with an unanswered turn as an aborted outcome", async () => {
    const db = await open(await newDir());
    // A previous Hub left this episode open with one unanswered human row and no outcome.
    openEpisode(db, { factoryId: FACTORY, episodeId: "resident:old:1", snapshot: JSON.stringify({ standing: "x" }) });
    appendArchiveEntry(db, {
      factoryId: FACTORY,
      wakeId: "resident:old:1",
      attempt: 1,
      kind: "human",
      occurredAt: new Date(CLOCK).toISOString(),
      text: "hello",
    });

    settleOrphanedEpisodes(db, FACTORY, createChildLease());

    expect(rows(db, "outcome").map((row) => row.text)).toContain(OUTCOME_TURN_ABORTED);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
    // A replay of recovery writes nothing new: the settlement marker is the attempt-0 outcome.
    const before = rows(db).length;
    settleOrphanedEpisodes(db, FACTORY, createChildLease());
    expect(rows(db)).toHaveLength(before);
  });

  it("records the loss and reclaims instead of idle-sealing when the carrier died", async () => {
    const db = await open(await newDir());
    const recorded: string[] = [];
    let healthy = true;
    const session = carrierSession(() => healthy, "resident:1:1");
    let episode!: ResidentEpisode;
    vi.useFakeTimers();
    try {
      episode = resident(db, { carrier: fakeCarrier(recorded), session }).episode;
      await episode.submit({ turnId: "turn-1", text: "hello" });
      await vi.advanceTimersByTimeAsync(0);
      expect(episode.state().inFlight).toBe(false);

      // The connection dies with no submit in flight: the real idle callback must not discard it.
      healthy = false;
      await vi.advanceTimersByTimeAsync(EPISODE_BOUNDS.idleBoundMs);

      expect(recorded).toEqual(["resident:1:1"]);
      expect(session.closeCalls).toBe(1);
      expect(episode.isOpen()).toBe(false);
      expect(episodeTransitions(db)).toEqual(["opened", "sealed", "reclaimed"]);
      // A dead carrier is a recorded failure, never an idle rotation.
      expect(rows(db, "outcome").map((row) => row.text)).toEqual([OUTCOME_ROTATED["turn-failed"]]);
      expect(rows(db, "outcome").map((row) => row.text)).not.toContain(OUTCOME_ROTATED["idle-bound"]);
    } finally {
      vi.useRealTimers();
    }
    // A replay of recovery writes nothing new: the settlement marker is the attempt-0 outcome.
    const before = rows(db).length;
    settleOrphanedEpisodes(db, FACTORY, createChildLease());
    expect(rows(db)).toHaveLength(before);
  });

  it("stops watching the carrier when the turn succeeds", async () => {
    const db = await open(await newDir());
    let healthy = true;
    const session = carrierSession(() => healthy);
    const rig = resident(db, { carrier: fakeCarrier([]), session });
    vi.useFakeTimers();
    try {
      const outcome = await rig.episode.submit({ turnId: "turn-1", text: "hello" });
      expect(outcome).toMatchObject({ status: "admitted" });
      expect(session.prompts).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.episode.state().inFlight).toBe(false);
      // A leaked watch would read the carrier again after the turn: flipping health and advancing
      // past its interval would then kill the tree. Nothing may happen.
      healthy = false;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(session.killCalls).toBe(0);
      expect(session.prompts).toHaveLength(1);
      expect(rig.episode.isOpen()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts the turn when the carrier is lost in flight, and never replays it", async () => {
    const db = await open(await newDir());
    const recorded: string[] = [];
    let healthy = true;
    // The turn stays open until its own abort settles the promise, as a stalled provider would.
    let settle!: (outcome: PromptOutcome) => void;
    const pending = new Promise<PromptOutcome>((resolve) => {
      settle = resolve;
    });
    const session = carrierSession(() => healthy);
    session.prompt = (text: string) => {
      session.prompts.push(text);
      return pending;
    };
    const rig = resident(db, { carrier: fakeCarrier(recorded), session });
    vi.useFakeTimers();
    try {
      const outcome = await rig.episode.submit({ turnId: "turn-1", text: "hello" });
      expect(outcome).toMatchObject({ status: "admitted" });
      expect(session.prompts).toHaveLength(1);

      // The connection dies while the turn is genuinely in flight.
      healthy = false;
      await vi.advanceTimersByTimeAsync(300);

      // The loss is recorded once, for this generation, before the turn is aborted.
      expect(recorded).toEqual(["resident:1:1"]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(recorded).toEqual(["resident:1:1"]);
      expect(session.killCalls).toBe(1);
      settle({ ok: false, code: "CANCELLED", partial: null });
      await vi.advanceTimersByTimeAsync(0);
      await idle(rig.episode);
      expect(rig.episode.isOpen()).toBe(false);
      // One prompt wrote one provider request; the loss never replays it.
      expect(session.prompts).toHaveLength(1);
      expect(rows(db, "outcome").map((row) => row.text)).toContain(OUTCOME_TURN_ABORTED);
      const claims = db.connection
        .prepare("SELECT COUNT(*) AS count FROM foreman_turn_claims WHERE factory_id = ?")
        .get(FACTORY) as unknown as { readonly count: number };
      expect(claims.count).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("records the alarm without opening when the attempt directory fails", async () => {
    const db = await open(await newDir());
    const recorded: string[] = [];
    let opened = 0;
    const rig = resident(db, {
      carrier: fakeCarrier(recorded, true),
      open: () => {
        opened += 1;
        return Promise.resolve({ ok: false, code: "LAUNCH_FAILED", reclaim: { pgid: null, treeState: null } });
      },
    });

    await rig.episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(rig.episode);

    expect(opened).toBe(0);
    expect(recorded).toHaveLength(1);
    expect(rows(db, "outcome").map((row) => row.text)).toContain(OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM);
  });

  it.each(["HOME_CHANGED", "LAUNCH_FAILED"] as const)(
    "routes a post-claim %s open refusal through the carrier outcome",
    async (code) => {
      const db = await open(await newDir());
      const recorded: string[] = [];
      const rig = resident(db, {
        carrier: fakeCarrier(recorded),
        open: () => Promise.resolve({ ok: false, code, reclaim: { pgid: null, treeState: null } }),
      });

      const result = await rig.episode.submit({ turnId: "turn-1", text: "hello" });
      await idle(rig.episode);

      expect(result).toMatchObject({ status: "admitted", humanSequence: 1 });
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatch(/:1$/);
      expect(rows(db, "outcome").map((row) => row.text)).toContain(OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM);
      expect(rig.episode.isOpen()).toBe(false);
    },
  );

  it("keeps a cancelled open out of the carrier outcome", async () => {
    const db = await open(await newDir());
    const recorded: string[] = [];
    const rig = resident(db, {
      carrier: fakeCarrier(recorded),
      open: () => Promise.resolve({ ok: false, code: "CANCELLED", reclaim: { pgid: null, treeState: null } }),
    });

    await rig.episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(rig.episode);

    expect(recorded).toEqual([]);
    expect(rows(db, "outcome").map((row) => row.text)).toContain(OUTCOME_TURN_ABORTED);
    expect(rows(db, "outcome").map((row) => row.text)).not.toContain(OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM);
  });

  it("reports a gone child-exit on a carrier launch as the pre-provider carrier failure", async () => {
    // #39 keeps `CHILD_EXITED` on the runner; a tree proven gone before any prompt is still the
    // carrier failure, so the operator gets the one deduplicated alarm and the carrier copy.
    const db = await open(await newDir());
    const recorded: string[] = [];
    const rig = resident(db, {
      carrier: fakeCarrier(recorded),
      open: () => Promise.resolve({ ok: false, code: "CHILD_EXITED", reclaim: { pgid: 4242, treeState: "gone" } }),
    });

    await rig.episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(rig.episode);

    expect(recorded).toHaveLength(1);
    const outcomes = rows(db, "outcome").map((row) => row.text);
    // The fake carrier records its one deduplicated alarm and returns the no-alarm copy.
    expect(outcomes).toContain(OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM);
    expect(outcomes).not.toContain(OUTCOME_TURN_ABORTED);
  });

  it.each(["alive", "unverified"] as const)(
    "keeps a %s child-exit tree out of the carrier outcome",
    async (treeState) => {
      const db = await open(await newDir());
      const recorded: string[] = [];
      const rig = resident(db, {
        carrier: fakeCarrier(recorded),
        open: () =>
          Promise.resolve({ ok: false, code: "CHILD_EXITED", reclaim: { pgid: 4242, treeState } }),
      });

      await rig.episode.submit({ turnId: "turn-1", text: "hello" });
      await idle(rig.episode);

      expect(recorded).toEqual([]);
      const outcomes = rows(db, "outcome").map((row) => row.text);
      expect(outcomes).toContain(OUTCOME_TURN_ABORTED);
      expect(outcomes).not.toContain(OUTCOME_CARRIER_UNAVAILABLE);
    },
  );

  it.each(["alive", "unverified"] as const)(
    "keeps a %s tree out of the carrier outcome",
    async (treeState) => {
      // A recorder failure after spawn returns LAUNCH_FAILED with a real reclaim proof; a tree the
      // reclaim could not prove gone is a survivor, never a clean pre-provider carrier failure.
      const db = await open(await newDir());
      const recorded: string[] = [];
      const rig = resident(db, {
        carrier: fakeCarrier(recorded),
        open: () => Promise.resolve({ ok: false, code: "LAUNCH_FAILED", reclaim: { pgid: 4242, treeState } }),
      });

      await rig.episode.submit({ turnId: "turn-1", text: "hello" });
      await idle(rig.episode);

      expect(recorded).toEqual([]);
      const outcomes = rows(db, "outcome").map((row) => row.text);
      expect(outcomes).toContain(OUTCOME_TURN_ABORTED);
      expect(outcomes).not.toContain(OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM);
    },
  );
});

describe("resident launch handoff", () => {
  function carrierFixture(readyDir: string): FactoryCarrier {
    return {
      attempt: (attemptId: string) => ({
        attemptId,
        mcpEntry: "/hub/factory-mcp/server.ts",
        pluginEntry: "/hub/dsh/profiles/factory-carrier-plugin.ts",
        mcpClientEntry: "/managed/runtime/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js",
        readyDir,
        expected: {
          factoryId: FACTORY,
          attemptId,
          serverName: MCP_SERVER_NAME,
          protocolVersion: MCP_PROTOCOL_VERSION,
          tools: [MCP_TOOL_NAME],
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
    };
  }

  it("launches the composition captured before the lease wait, with its model", async () => {
    const db = await open(await newDir());
    const dir = await newDir();
    const tracked = PROFILE_PATCHES.sdk;
    if (tracked === null) throw new Error("the tracked sdk profile is missing");
    const base = readFileSync(tracked, "utf8");
    const captured = `${base.endsWith("\n") ? base : `${base}\n`}- id: agent-default-model
  config:
    provider: mock
    model: capture-model
`;
    const overlay = join(dir, "foreman-sdk.yml");
    writeFileSync(overlay, captured);

    const generation = await isolatedGeneration(dir);
    const contracts = contractsFor(generation);
    const normative = parseOverlayRows(loadOverlay(base));
    const plugin = fileURLToPath(new URL("./dsh/profiles/factory-carrier-plugin.ts", import.meta.url));
    const composition = () => validateOverlay(overlay, generation.snapshots.sdk, contracts.sdk, normative, plugin);
    expect(composition()?.model).toEqual({ provider: "mock", model: "capture-model" });

    const readyDir = join(dir, "ready");
    mkdirSync(readyDir, { recursive: true, mode: 0o700 });
    const launched: ResidentLaunchInput[] = [];
    const handoff = createResidentLaunch({
      validate: composition,
      open: (input) => {
        launched.push(input);
        return Promise.resolve({ ok: false, code: "LAUNCH_FAILED", reclaim: { pgid: null, treeState: null } });
      },
    });

    const lease = createChildLease();
    const hold = await lease.acquire();
    if (hold === null) throw new Error("expected a hold");
    const { episode } = resident(db, {
      lease,
      assert: handoff.assert,
      open: handoff.open,
      carrier: carrierFixture(readyDir),
    });

    const pending = episode.submit({ turnId: "turn-1", text: "hello foreman" });
    // The capture ran before the lease; the replacement model lands while the admission waits.
    writeFileSync(overlay, captured.replace("capture-model", "replacement-model"));
    expect(composition()?.model).toEqual({ provider: "mock", model: "replacement-model" });
    hold.release("gone");

    await expect(pending).resolves.toMatchObject({ status: "admitted" });
    await idle(episode);

    expect(launched).toHaveLength(1);
    // The launch loads the captured bytes and names the captured provider/model.
    expect(launched[0]?.model).toEqual({ provider: "mock", model: "capture-model" });
    expect(readFileSync(launched[0]?.patch as string, "utf8")).toBe(captured);
    expect(existsSync(join(readyDir, "factory-carrier-plugin.ts"))).toBe(true);
  });
});
