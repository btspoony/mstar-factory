import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  claimHumanTurn,
  factoryId,
  listArchiveEntries,
  openEpisode,
  openLeaseDb,
  recordEpisodeProcess,
  type LeaseDb,
} from "@mstar-factory/node";
import type { PromptOutcome, PromptResult, SdkOpenOutcome, SdkSession, SdkUsage } from "./dsh/sdk-runner.ts";
import type { TreeState } from "./dsh/process.ts";
import { FOREMAN_STANDING, composeEpisodeBaseline } from "./dsh/working-set.ts";
import { createChildLease, type ChildLease } from "./foreman-child-lease.ts";
import { OUTCOME_ROTATED, OUTCOME_TURN_ABORTED, type SealReason } from "./foreman-episode.ts";
import {
  EPISODE_BOUNDS,
  createResidentEpisode,
  sealDecision,
  type ResidentEpisode,
  type SealInput,
} from "./foreman-resident.ts";

const FACTORY = factoryId("factory-1");
const CLOCK = Date.parse("2026-12-06T00:00:00.000Z");

const dirs: string[] = [];
const dbs: LeaseDb[] = [];

async function newDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mstar-resident-"));
  dirs.push(dir);
  return dir;
}

function open(dir: string): LeaseDb {
  const db = openLeaseDb(dir);
  dbs.push(db);
  return db;
}

afterEach(async () => {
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
): FakeSession {
  const session = {
    pgid: 4242,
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
    expect(sealDecision({ ...base, projectedBytes: EPISODE_BOUNDS.growthBoundBytes })).toBe("growth-bound");
    expect(sealDecision({ ...base, projectedBytes: EPISODE_BOUNDS.growthBoundBytes - 1 })).toBeNull();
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
});

describe("resident episode", () => {
  it("the first turn sends the baseline ahead of the human text", async () => {
    const db = open(await newDir());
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
    const db = open(await newDir());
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
    const db = open(await newDir());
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

  it("an over-bound candidate is refused before claim with no row", async () => {
    const db = open(await newDir());
    const { episode, openCalls } = resident(db);

    const result = await episode.submit({ turnId: "turn-1", text: "x".repeat(160 * 1024) });

    expect(result).toEqual({ status: "refused", reason: "over-bound" });
    expect(rows(db)).toEqual([]);
    expect(openCalls).toHaveLength(0);
    expect(episode.isOpen()).toBe(false);
  });

  it("an unmeasurable candidate is refused before claim", async () => {
    const db = open(await newDir());
    const { episode, openCalls } = resident(db);

    const result = await episode.submit({ turnId: "turn-1", text: "say [standing end]" });

    expect(result).toEqual({ status: "refused", reason: "unmeasurable" });
    expect(rows(db)).toEqual([]);
    expect(openCalls).toHaveLength(0);
  });

  it("records the pgid before initialize is written", async () => {
    const db = open(await newDir());
    const session = fakeSession();
    const persisted: number[] = [];
    const { episode } = resident(db, {
      open: (signal, onLaunched) => {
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
    const db = open(await newDir());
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
    const db = open(await newDir());
    const session = fakeSession(undefined, { close: "alive" });
    const { episode, lease, alarms } = resident(db, { session });

    await episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(episode);
    await episode.seal("drain");
    await idle(episode);

    expect(lease.latched).toBe(true);
    expect(alarms).toHaveLength(1);
    expect(episodeTransitions(db)).toEqual(["opened", "sealed"]);
  });

  it("an open whose reclaim is not gone latches the lease and raises one alarm", async () => {
    const db = open(await newDir());
    const { episode, lease, alarms } = resident(db, {
      open: () =>
        Promise.resolve({ ok: false, code: "INIT_TIMEOUT", reclaim: { pgid: 4242, treeState: "unverified" } }),
    });

    const result = await episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(episode);

    expect(result).toEqual({ status: "refused", reason: "sdk-unavailable" });
    expect(lease.latched).toBe(true);
    expect(alarms).toHaveLength(1);
    expect(rows(db, "outcome").map((row) => row.text)).toEqual([
      OUTCOME_TURN_ABORTED,
      OUTCOME_ROTATED["turn-failed"],
    ]);
  });

  it("an open that started no process releases the lease without latching", async () => {
    const db = open(await newDir());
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
    const db = open(await newDir());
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
    const db = open(await newDir());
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
    const db = open(await newDir());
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

    expect(rows(db, "outcome").map((row) => row.text)).toEqual([OUTCOME_TURN_ABORTED]);
    expect(episode.isOpen()).toBe(true);
    const calls = db.connection
      .prepare("SELECT input_tokens, cache_read_tokens, cache_write_tokens, output_tokens FROM foreman_model_calls")
      .all();
    expect(calls).toEqual([{ input_tokens: 7, cache_read_tokens: 1, cache_write_tokens: null, output_tokens: 2 }]);
  });

  it("a refused turn keeps the episode open", async () => {
    const db = open(await newDir());
    const session = fakeSession(() =>
      Promise.resolve({ ok: false, code: "PROMPT_REFUSED", partial: null }),
    );
    const { episode, openCalls } = resident(db, { session });

    await episode.submit({ turnId: "turn-1", text: "hello" });
    await idle(episode);
    expect(await episode.submit({ turnId: "turn-2", text: "again" })).toMatchObject({ status: "admitted" });
    await idle(episode);

    expect(openCalls).toHaveLength(1);
    expect(session.prompts).toHaveLength(2);
    expect(episode.isOpen()).toBe(true);
  });
});

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}
