/**
 * One bounded resident `sdk` episode: the held child lease, the frozen baseline, the admitted
 * turns, the seal rule and restart accounting. The Hub service wires it; the route never does.
 */
import {
  appendArchiveEntries,
  appendArchiveEntry,
  appendEpisodeTransition,
  appendModelCall,
  claimHumanTurn,
  findHumanTurn,
  listArchiveTail,
  listEpisodeEntries,
  listOpenEpisodes,
  listRecordedFactories,
  openEpisode,
  recordEpisodeProcess,
  type FactoryId,
  type LeaseDb,
} from "@mstar-factory/node";
import { neutralizeMarkers } from "./dsh/framing.ts";
import { composeFirstInput } from "./dsh/layout.ts";
import { treeState, type TreeState } from "./dsh/process.ts";
import { redact } from "./dsh/redact.ts";
import type { PromptOutcome, PromptResult, SdkOpenOutcome, SdkSession } from "./dsh/sdk-runner.ts";
import {
  carrierUnavailable,
  type CarrierHealth,
  type CarrierLaunch,
  type CarrierUnavailableOutcome,
  type FactoryCarrier,
} from "./factory-carrier.ts";
import {
  EPISODE_GROWTH_BOUND_BYTES,
  EPISODE_RESERVED_MARGIN_BYTES,
  FOREMAN_STANDING,
  measureEpisodeWorkingSet,
  type EpisodeWorkingSetMeasure,
} from "./dsh/working-set.ts";
import type { ChildLease, ChildLeaseHold } from "./foreman-child-lease.ts";
import {
  OUTCOME_ROTATED,
  OUTCOME_TURN_ABORTED,
  OUTCOME_UNSUCCESSFUL,
  type SealReason,
} from "./foreman-episode.ts";

/** Seeds, each an inference until the implementing phase's measurement record says otherwise. */
export const EPISODE_BOUNDS = {
  turnDeadlineMs: 300_000,
  idleBoundMs: 600_000,
  deferralBoundMs: 900_000,
  growthBoundBytes: EPISODE_GROWTH_BOUND_BYTES,
  reservedMarginBytes: EPISODE_RESERVED_MARGIN_BYTES,
  tailBudgetBytes: 16_384,
  /** The `launchTree` lifetime guard: an episode-level fuse behind the idle bound; at most `2_147_483_647`. */
  processLifetimeMs: 86_400_000,
  initializeTimeoutMs: 60_000,
} as const;

/** How often an in-flight turn re-checks its carrier while a session exposes one. */
const CARRIER_WATCH_MS = 250;

/** The seal rule's whole input. No usage or cache field, by type: the list below is checked at compile time. */
export interface SealInput {
  readonly now: number;
  readonly lastAdmittedAt: number;
  readonly projectedBytes: number;
  /** A cause that already happened outside the rule; the two bounds are decided here. */
  readonly trigger: Exclude<SealReason, "growth-bound" | "idle-bound"> | null;
}

/** The first cause in a fixed order: the outside trigger, then the growth bound, then the idle bound; `null` keeps the episode open. */
export function sealDecision(input: SealInput): SealReason | null {
  if (input.trigger !== null) return input.trigger;
  if (input.projectedBytes + EPISODE_BOUNDS.reservedMarginBytes >= EPISODE_BOUNDS.growthBoundBytes) {
    return "growth-bound";
  }
  if (input.now - input.lastAdmittedAt >= EPISODE_BOUNDS.idleBoundMs) return "idle-bound";
  return null;
}

export type TurnRefusal =
  | "unmeasurable"
  | "over-bound"
  // Retained for older Hubs: no current producer emits `sdk-unavailable`; carrier gaps refuse
  // `carrier-unavailable` instead.
  | "sdk-unavailable"
  | "carrier-unavailable"
  | "latched"
  | "hub-stopping";

export type TurnAdmission =
  | { readonly status: "admitted"; readonly turnId: string; readonly humanSequence: number }
  | { readonly status: "duplicate"; readonly turnId: string; readonly humanSequence: number }
  | { readonly status: "busy" }
  | { readonly status: "refused"; readonly reason: TurnRefusal };

export interface ResidentDeps {
  readonly db: LeaseDb;
  readonly factoryId: FactoryId;
  readonly lease: ChildLease;
  /** Launches and initializes one session; a refused open carries its reclaim proof and never throws. The holder passes `onLaunched` to record the pgid. */
  readonly open: (
    signal: AbortSignal,
    onLaunched: (pgid: number) => void,
    launch?: CarrierLaunch,
  ) => Promise<SdkOpenOutcome>;
  /** The factory's carrier composition; its attempt receipt gates the first prompt. */
  readonly carrier?: FactoryCarrier;
  /** The `sdk` start assertion, run before an episode is opened. */
  readonly assert: () => boolean;
  /** Timestamp seam; production is `Date.now`. */
  readonly now?: () => number;
  /** Receives each alarm reason once. */
  readonly onAlarm?: (reason: string) => void;
}

export interface ResidentEpisode {
  /** Decides admission up to the claim, then resolves; the prompt runs on. */
  submit(input: { readonly turnId: string; readonly text: string }): Promise<TurnAdmission>;
  /** The conversation snapshot's `turn`. */
  state(): { readonly inFlight: boolean; readonly humanSequence: number | null };
  /** True from `opened` to the `reclaimed` transition. */
  isOpen(): boolean;
  /** Seals at the next turn boundary and reclaims; resolves when the tree is proven gone or the lease latched. */
  seal(reason: SealReason): Promise<void>;
  /** Aborts a turn in flight and seals with `drain`; resolves like `seal`. */
  drain(): Promise<void>;
  /** Registers the observer the service runs after every reclaim completes; the last registration wins. */
  onReclaimed(handler: () => void): void;
}

interface TailRow {
  readonly sequence: number;
  readonly kind: "event" | "reply" | "outcome" | "human";
  readonly text: string;
}

interface ResidentState {
  readonly episodeId: string;
  readonly baseline: string;
  readonly tail: readonly TailRow[];
  readonly admitted: string[];
  readonly hold: ChildLeaseHold;
  session: SdkSession | null;
  lastAdmittedAt: number;
  projectedBytes: number;
  alarmed: boolean;
}

interface TurnHandle {
  readonly ordinal: number;
  readonly done: Promise<void>;
  readonly settle: () => void;
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Runs an observer without letting it change the episode's outcome. */
function safeAlarm(onAlarm?: (reason: string) => void): (reason: string) => void {
  return (reason) => {
    try {
      onAlarm?.(reason);
    } catch {
      // An observer never changes the episode's outcome.
    }
  };
}

/**
 * Settles every episode a previous Hub left open: closes it, writes one aborted row for each turn
 * that was never answered, and latches the lease when the tree cannot be proven gone. A settlement
 * already recorded is re-read, never rewritten, so repeated recovery is idempotent.
 */
export function settleOrphanedEpisodes(
  db: LeaseDb,
  factoryId: FactoryId,
  lease: ChildLease,
  now: () => number = Date.now,
  onAlarm?: (reason: string) => void,
): void {
  const at = new Date(now()).toISOString();
  const alarm = safeAlarm(onAlarm);
  for (const orphan of listOpenEpisodes(db, factoryId)) {
    const state: TreeState = orphan.pgid === null ? "gone" : treeState(orphan.pgid);
    const entries = listEpisodeEntries(db, factoryId, orphan.episodeId);
    // Attempt 0's outcome row is the settlement marker: only new proof is written for it.
    if (entries.some((row) => row.kind === "outcome" && row.attempt === 0)) {
      if (state === "gone") {
        appendEpisodeTransition(db, {
          factoryId,
          wakeId: orphan.episodeId,
          attempt: 0,
          transition: "reclaimed",
          at,
        });
      } else {
        lease.latch();
      }
      continue;
    }
    const unsettled: number[] = [];
    let ordinal = 0;
    let open = 0;
    for (const entry of entries) {
      if (entry.kind === "human") {
        ordinal += 1;
        if (open !== 0) unsettled.push(open);
        open = ordinal;
      } else if (entry.kind === "reply" || (entry.kind === "outcome" && entry.text === OUTCOME_TURN_ABORTED)) {
        // A reply settled its turn; so did the aborted row a refused prompt already wrote.
        open = 0;
      }
    }
    if (open !== 0) unsettled.push(open);
    for (const attempt of unsettled) {
      appendArchiveEntry(db, {
        factoryId,
        wakeId: orphan.episodeId,
        attempt,
        kind: "outcome",
        occurredAt: at,
        text: OUTCOME_TURN_ABORTED,
      });
    }
    appendEpisodeTransition(db, {
      factoryId,
      wakeId: orphan.episodeId,
      attempt: 0,
      transition: "sealed",
      at,
    });
    if (state === "gone") {
      appendEpisodeTransition(db, {
        factoryId,
        wakeId: orphan.episodeId,
        attempt: 0,
        transition: "reclaimed",
        at,
      });
    }
    appendArchiveEntry(db, {
      factoryId,
      wakeId: orphan.episodeId,
      attempt: 0,
      kind: "outcome",
      occurredAt: at,
      // The rotation copy claims a reclaimed child; an unproven tree gets the failure copy.
      text: state === "gone" ? OUTCOME_ROTATED.restart : OUTCOME_UNSUCCESSFUL,
    });
    if (state !== "gone") {
      // The tree is still there: no later holder may start a second child, whoever holds the slot.
      lease.latch();
      alarm(`restart reclaim unproven: ${state}`);
    }
  }
}

/**
 * Settles the previous Hub's open episodes for every factory sharing one lease, and only once:
 * the gate runs before the first child launch, while this process owns no episode yet, so a live
 * episode is never settled and a survivor in one factory blocks every factory's first launch.
 */
export function createRestartRecovery(
  db: LeaseDb,
  lease: ChildLease,
  now: () => number = Date.now,
  onAlarm?: (reason: string) => void,
): () => void {
  const alarm = safeAlarm(onAlarm);
  let recovered = false;
  return () => {
    if (recovered) return;
    try {
      for (const factory of listRecordedFactories(db)) settleOrphanedEpisodes(db, factory, lease, now, onAlarm);
      recovered = true;
    } catch (cause) {
      // A settlement that threw leaves factories unsettled: both fail closed, so no later child
      // launch can sit beside an unproven orphan, and no retry runs an unproven recovery twice.
      lease.latch();
      alarm(`restart recovery failed: ${cause instanceof Error ? cause.message : String(cause)}`);
      recovered = true;
    }
  };
}

/** Builds the holder and settles restart accounting once, before the first `submit`. */
export function createResidentEpisode(deps: ResidentDeps): ResidentEpisode {
  const { db, factoryId, lease, open, assert, carrier, now = Date.now, onAlarm } = deps;

  let episode: ResidentState | null = null;
  let inFlight = false;
  let admitting: Promise<TurnAdmission> | null = null;
  // A turnId enters here before its admission awaits the lease or a rotation, so a replay of the same
  // id joins the outstanding operation instead of answering busy while it is still unclaimed.
  const pendingAdmissions = new Map<string, Promise<TurnAdmission>>();
  let stopping = false;
  let pendingSeal: SealReason | null = null;
  let turn: TurnHandle | null = null;
  let turnAbort: AbortController | null = null;
  let humanSequence: number | null = null;
  let reclaiming: Promise<void> | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  let unavailableAlarmed = false;
  let openCount = 0;
  let reclaimed: (() => void) | undefined;

  const timestamp = (): string => new Date(now()).toISOString();

  const alarm = safeAlarm(onAlarm);

  /** A caught failure's message crosses the redaction boundary before it reaches the alarm. */
  const alarmFailure = (label: string, cause: unknown): void => {
    const detail = cause instanceof Error ? cause.message : String(cause);
    alarm(`${label}: ${redact(detail)}`);
  };

  const refuse = (reason: TurnRefusal): TurnAdmission => ({ status: "refused", reason });

  const freshTail = (): readonly TailRow[] =>
    listArchiveTail(db, {
      factoryId,
      beforeSequence: Number.MAX_SAFE_INTEGER,
      byteBudget: EPISODE_BOUNDS.tailBudgetBytes,
    });

  const measure = (
    tail: readonly TailRow[],
    admitted: readonly string[],
    candidate: string,
  ): EpisodeWorkingSetMeasure =>
    measureEpisodeWorkingSet({ standing: FOREMAN_STANDING, tail, admitted, candidate });

  const writeAborted = (state: ResidentState, ordinal: number, at: string): void => {
    appendArchiveEntry(db, {
      factoryId,
      wakeId: state.episodeId,
      attempt: ordinal,
      kind: "outcome",
      occurredAt: at,
      text: OUTCOME_TURN_ABORTED,
    });
  };

  const clearIdle = (): void => {
    if (idleTimer === null) return;
    clearTimeout(idleTimer);
    idleTimer = null;
  };

  const ensureReclaim = (reason: SealReason, proof: TreeState | null = null): Promise<void> => {
    if (reclaiming !== null) return reclaiming;
    const current = episode;
    if (current === null) return Promise.resolve();
    clearIdle();
    // Install the in-progress promise before the work starts: a reclaim with a proof can finish
    // synchronously, and a resolved promise must never stay installed past its own completion.
    let settle!: () => void;
    let fail!: (cause: unknown) => void;
    const gate = new Promise<void>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    reclaiming = gate;
    void (async () => {
      let state: TreeState = proof ?? "gone";
      try {
        if (proof === null && current.session !== null) {
          try {
            state = await current.session.close();
          } catch {
            state = "unverified";
          }
        }
        const at = timestamp();
        appendEpisodeTransition(db, {
          factoryId,
          wakeId: current.episodeId,
          attempt: 0,
          transition: "sealed",
          at,
        });
        if (state === "gone") {
          appendEpisodeTransition(db, {
            factoryId,
            wakeId: current.episodeId,
            attempt: 0,
            transition: "reclaimed",
            at,
          });
        }
        appendArchiveEntry(db, {
          factoryId,
          wakeId: current.episodeId,
          attempt: 0,
          kind: "outcome",
          occurredAt: at,
          // The rotation copy claims a reclaimed child; an unproven tree gets the failure copy.
          text: state === "gone" ? OUTCOME_ROTATED[reason] : OUTCOME_UNSUCCESSFUL,
        });
        if (state !== "gone" && !current.alarmed) {
          current.alarmed = true;
          alarm(`resident reclaim unproven: ${state}`);
        }
      } catch (cause) {
        fail(cause);
      } finally {
        current.hold.release(state);
        episode = null;
        pendingSeal = null;
        reclaiming = null;
        settle();
        // The safe boundary: a wake deferred behind this episode may run now.
        reclaimed?.();
      }
    })();
    return gate;
  };

  const seal = async (reason: SealReason): Promise<void> => {
    if (episode === null) return;
    pendingSeal = reason;
    if (inFlight && turn !== null) await turn.done;
    await ensureReclaim(pendingSeal ?? reason);
  };

  /**
   * The cached generation's carrier proof, or `undefined` when there is no cached session. The
   * pinned client keeps its tools registered after a disconnect, so this pair is the only evidence.
   */
  const cachedHealth = (): CarrierHealth | undefined => episode?.session?.carrier;

  /** One deduplicated alarm for a generation the probe already proved dead. */
  const alarmDead = (attemptId: string): void => {
    try {
      carrier?.recordUnavailableAlarm(attemptId);
    } catch {
      // Unconfirmed alarm persistence still refuses: the turn must not reach a dead carrier.
    }
  };

  const armIdle = (): void => {
    clearIdle();
    if (stopping || episode === null) return;
    const timer = setTimeout(() => {
      idleTimer = null;
      if (stopping || episode === null || admitting !== null || inFlight) return;
      // A dead carrier is not an idle episode: sealing it as idle-bound would discard the evidence
      // and leave a generation whose loss was never recorded. Record the alarm, seal, and reclaim.
      const health = cachedHealth();
      if (health !== undefined && !health.ready()) {
        alarmDead(health.attemptId);
        void seal("turn-failed").catch(() => alarm("resident idle seal failed"));
        return;
      }
      void seal("idle-bound").catch(() => alarm("resident idle seal failed"));
    }, EPISODE_BOUNDS.idleBoundMs);
    timer.unref?.();
    idleTimer = timer;
  };

  const endTurn = (settle: TurnHandle): void => {
    inFlight = false;
    turnAbort = null;
    if (turn === settle) turn = null;
    settle.settle();
  };

  const recordUsage = (turnId: string, episodeId: string, result: PromptResult): void => {
    result.usage.forEach((usage, index) => {
      appendModelCall(db, {
        factoryId,
        episodeId,
        turnId,
        callIndex: index + 1,
        inputTokens: usage.inputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        outputTokens: usage.outputTokens,
      });
    });
  };

  const failTurn = async (
    state: ResidentState,
    handle: TurnHandle,
    session: SdkSession,
    reason: SealReason,
    at: string,
    partial: PromptResult | null = null,
    outcomeText: string = OUTCOME_TURN_ABORTED,
  ): Promise<void> => {
    // A failed turn keeps whatever it had already streamed. The partial reply and its aborted
    // outcome are written in one transaction, so recovery can never see an orphan reply row and
    // read it as a completed answer.
    const observed = partial === null ? "" : neutralizeMarkers(redact(partial.text));
    const base = { factoryId, wakeId: state.episodeId, attempt: handle.ordinal, occurredAt: at };
    appendArchiveEntries(db, [
      ...(observed.length === 0 ? [] : [{ ...base, kind: "reply" as const, text: observed }]),
      { ...base, kind: "outcome" as const, text: outcomeText },
    ]);
    let proof: TreeState = "unverified";
    try {
      proof = await session.kill();
    } catch {
      // A kill that threw proved nothing; the reclaim ladder still reports it.
    }
    endTurn(handle);
    await ensureReclaim(reason, proof);
  };

  const runTurn = async (
    state: ResidentState,
    handle: TurnHandle,
    session: SdkSession,
    text: string,
    turnId: string,
    controller: AbortController,
    first: boolean,
  ): Promise<void> => {
    const timer = setTimeout(() => {
      controller.abort();
      void session.kill();
    }, EPISODE_BOUNDS.turnDeadlineMs);
    // A carrier that dies after provider admission aborts the in-flight turn: the pinned runtime's
    // own shutdown can outlast the disconnect, so the observation has to be made here.
    const health = session.carrier;
    let watcher: NodeJS.Timeout | null = null;
    if (health !== undefined) {
      watcher = setInterval(() => {
        if (health.ready()) return;
        if (watcher !== null) clearInterval(watcher);
        watcher = null;
        // The in-flight loss is the same evidence as the idle and pre-claim paths: record it once,
        // for this generation's attempt, before aborting the turn.
        alarmDead(health.attemptId);
        controller.abort();
        void session.kill();
      }, CARRIER_WATCH_MS);
      watcher.unref?.();
    }
    let outcome: PromptOutcome;
    try {
      outcome = await session.prompt(
        first ? composeFirstInput({ baseline: state.baseline, turn: text }) : text,
        controller.signal,
      );
    } catch {
      outcome = { ok: false, code: "CANCELLED", partial: null };
    } finally {
      clearTimeout(timer);
      if (watcher !== null) clearInterval(watcher);
    }
    const result = outcome.ok ? outcome.result : outcome.partial;
    if (result !== null) recordUsage(turnId, state.episodeId, result);

    if (outcome.ok && outcome.result.endKind === "completed") {
      const reply = neutralizeMarkers(redact(outcome.result.text));
      appendArchiveEntry(db, {
        factoryId,
        wakeId: state.episodeId,
        attempt: handle.ordinal,
        kind: "reply",
        occurredAt: timestamp(),
        text: reply,
      });
      state.admitted.push(text, reply);
      state.lastAdmittedAt = now();
      const after = measure(state.tail, state.admitted, "");
      if (after.ok) state.projectedBytes = after.bytes;
      endTurn(handle);
      armIdle();
      return;
    }

    // Any non-completed turn leaves a session the driver no longer trusts (a refusal reclaims its
    // tree): the proof comes from the reclaim ladder and the episode never reuses the session.
    // A carrier refusal that wrote no frame is pre-provider only while this session has prompted
    // nothing: it takes the shared outcome and alarm, never the generic abort. A session that already
    // prompted stays on the aborted copy and records only the deduplicated alarm.
    if (!outcome.ok && outcome.preWriteCarrierRefusal === true) {
      const attemptId = `${state.episodeId}:${handle.ordinal}`;
      const failure = first ? carrierUnavailable(carrier, attemptId) : undefined;
      // A reused generation keeps the attempt its carrier was launched for: the alarm names that
      // generation, not the current turn's ordinal.
      if (failure === undefined) alarmDead(session.carrier?.attemptId ?? attemptId);
      await failTurn(state, handle, session, pendingSeal ?? "turn-failed", timestamp(), result, failure?.message);
      return;
    }
    await failTurn(state, handle, session, pendingSeal ?? "turn-failed", timestamp(), result);
  };

  // Restart accounting: an episode whose process outlived the Hub is closed, never adopted.
  settleOrphanedEpisodes(db, factoryId, lease, now, alarm);

  const admit = async (input: { readonly turnId: string; readonly text: string }): Promise<TurnAdmission> => {
    // The measure reads the turn as delivered; a marker collision is refused, never rewritten into a pass.
    const candidate = input.text;
    let tail = episode?.tail ?? freshTail();
    let measurement = measure(tail, episode?.admitted ?? [], candidate);
    // An overflow on an open episode's projection is a rotation, not a refusal: only a candidate
    // that also overflows a fresh baseline is over-bound.
    if (!measurement.ok && measurement.refusal === "unmeasurable") return refuse(measurement.refusal);
    if (!measurement.ok && episode === null) return refuse(measurement.refusal);

    const ensureSdk = (): boolean => {
      if (assert()) return true;
      if (!unavailableAlarmed) {
        unavailableAlarmed = true;
        alarm("carrier-unavailable");
      }
      return false;
    };

    // A static profile/context refusal stays pre-claim: no intent, child, prompt, or carrier alarm.
    if (episode === null && !ensureSdk()) return refuse("carrier-unavailable");

    const existing = findHumanTurn(db, { factoryId, turnId: input.turnId });
    if (existing !== undefined) {
      return { status: "duplicate", turnId: input.turnId, humanSequence: existing.humanSequence };
    }

    // A cached generation whose carrier died is refused before any rotation or idle seal: rotating
    // first would spend a fresh claim and a replacement launch over a dead generation. The pinned
    // client keeps its tools registered after a disconnect, so only the receipt pair proves liveness.
    // One deduplicated alarm is recorded and the pre-provider `providerRequested: false` copy is not
    // reused: this episode already performed a provider request.
    const health = cachedHealth();
    if (health !== undefined && !health.ready()) {
      alarmDead(health.attemptId);
      await seal("turn-failed");
      return refuse("carrier-unavailable");
    }

    if (!measurement.ok) {
      await seal("growth-bound");
      // A drain that won during the rotation must not spend a new claim or launch a child.
      if (stopping) return refuse("hub-stopping");
      tail = freshTail();
      measurement = measure(tail, [], candidate);
      if (!measurement.ok) return refuse(measurement.refusal);
      if (!ensureSdk()) return refuse("carrier-unavailable");
    }

    if (episode !== null) {
      const decision = sealDecision({
        now: now(),
        lastAdmittedAt: episode.lastAdmittedAt,
        projectedBytes: measurement.bytes,
        trigger: null,
      });
      if (decision !== null) {
        await seal(decision);
        if (stopping) return refuse("hub-stopping");
        tail = freshTail();
        measurement = measure(tail, [], candidate);
        if (!measurement.ok) return refuse(measurement.refusal);
      }
    }

    // A rotation sealed the old episode: the replacement must prove the carrier prerequisites
    // again before it opens, claims, or launches anything.
    if (episode === null && !ensureSdk()) return refuse("carrier-unavailable");

    const text = neutralizeMarkers(redact(input.text));

    if (episode === null) {
      const episodeId = `resident:${now()}:${++openCount}`;
      openEpisode(db, { factoryId, episodeId, snapshot: JSON.stringify({ standing: FOREMAN_STANDING }) });
      const hold = lease.tryAcquire() ?? (await lease.acquire());
      if (hold === null) {
        // Opened but the slot is latched or stopped: close it without a prompt.
        const reason: SealReason = stopping ? "drain" : "turn-failed";
        const at = timestamp();
        appendEpisodeTransition(db, { factoryId, wakeId: episodeId, attempt: 0, transition: "sealed", at });
        if (!lease.latched) {
          appendEpisodeTransition(db, { factoryId, wakeId: episodeId, attempt: 0, transition: "reclaimed", at });
        }
        appendArchiveEntry(db, {
          factoryId,
          wakeId: episodeId,
          attempt: 0,
          kind: "outcome",
          occurredAt: at,
          // A latched wait means the previous holder's tree is alive or unverified: no reclaim.
          text: lease.latched ? OUTCOME_UNSUCCESSFUL : OUTCOME_ROTATED[reason],
        });
        return refuse(stopping ? "hub-stopping" : "latched");
      }
      episode = {
        episodeId,
        baseline: measurement.baseline,
        tail,
        admitted: [],
        hold,
        session: null,
        lastAdmittedAt: now(),
        projectedBytes: measurement.bytes,
        alarmed: false,
      };
    }

    // The hold may have been granted by a reclaim that ran after drain began: it is unused and the
    // open episode is closed with its own rotation copy before the refusal.
    if (stopping) {
      await ensureReclaim("drain");
      return refuse("hub-stopping");
    }

    const claimed = claimHumanTurn(db, {
      factoryId,
      turnId: input.turnId,
      episodeId: episode.episodeId,
      occurredAt: timestamp(),
      text,
    });
    if (claimed.outcome === "duplicate") {
      return { status: "duplicate", turnId: input.turnId, humanSequence: claimed.claim.humanSequence };
    }

    const current = episode;
    const handle = deferred();
    const turnHandle: TurnHandle = {
      ordinal: claimed.claim.ordinal,
      done: handle.promise,
      settle: handle.resolve,
    };
    clearIdle();
    inFlight = true;
    turn = turnHandle;
    humanSequence = claimed.claim.humanSequence;
    const controller = new AbortController();
    turnAbort = controller;

    // The claim and the in-flight marker are durable: the caller owns the turn now. The SDK open
    // and the prompt settle behind this response, never in front of it.
    void (async () => {
      try {
        let live = current.session;
        const first = live === null;
        if (live === null) {
          // `<episodeId>:<ordinal>` is the claimed attempt; its receipt is the only prompt authority.
          const attemptId = `${current.episodeId}:${turnHandle.ordinal}`;
          let launch: CarrierLaunch | undefined;
          let unready: CarrierUnavailableOutcome | undefined;
          if (carrier !== undefined) {
            try {
              launch = carrier.attempt(attemptId);
            } catch {
              unready = carrierUnavailable(carrier, attemptId);
            }
          }
          const opened =
            unready === undefined
              ? await open(
                  controller.signal,
                  (pgid) => {
                    recordEpisodeProcess(db, { factoryId, episodeId: current.episodeId, pgid });
                  },
                  launch,
                )
              : undefined;
          if (opened === undefined || !opened.ok) {
            const reason: SealReason = pendingSeal ?? "turn-failed";
            // A carrier launch that definitely failed before any prompt is the shared carrier
            // outcome, not an ordinary aborted turn; cancellation and post-request failures stay
            // distinct. A tree this launch could not prove gone is a survivor, never a clean
            // pre-provider failure, so it keeps the abort copy like the headless classifier does.
            // `INIT_TIMEOUT` and `BAD_FRAME` are the runner's own initialize-failure codes: the
            // child never reached the receipt gate, so this turn owns the gate's single alarm.
            const reclaimed = opened?.reclaim.treeState;
            // A carrier launch that definitely failed before any prompt is the shared carrier
            // outcome, not an ordinary aborted turn; cancellation and post-request failures stay
            // distinct. A tree this launch could not prove gone is a survivor, never a clean
            // pre-provider failure, so it keeps the abort copy like the headless classifier does.
            // An `SdkOpenOutcome` failure has no partial reply by type: this branch is reached only
            // before a prompt exists, so nothing was observed and no provider request was made.
            const preProvider =
              opened !== undefined &&
              launch !== undefined &&
              (reclaimed === null || reclaimed === "gone") &&
              (opened.code === "CARRIER_UNAVAILABLE" ||
                opened.code === "INIT_TIMEOUT" ||
                opened.code === "BAD_FRAME" ||
                opened.code === "HOME_CHANGED" ||
                opened.code === "LAUNCH_FAILED" ||
                // #39 keeps the runner's own initialize-failure code on the carrier path. A child
                // that exited before the receipt gate ran is still a pre-provider carrier failure
                // here, and the gate never raised the alarm it owns.
                opened.code === "CHILD_EXITED");
            const failure =
              unready ?? (preProvider ? carrierUnavailable(carrier, attemptId) : undefined);
            if (failure !== undefined) {
              // The carrier outcome is the turn's product-visible failure; the rotation row below is the seal.
              appendArchiveEntry(db, {
                factoryId,
                wakeId: current.episodeId,
                attempt: turnHandle.ordinal,
                kind: "outcome",
                occurredAt: timestamp(),
                text: failure.message,
              });
            } else {
              writeAborted(current, turnHandle.ordinal, timestamp());
            }
            endTurn(turnHandle);
            // The claim is spent: the caller owns an admitted turn whose failure is durable.
            await ensureReclaim(reason, opened?.reclaim.treeState ?? "gone");
            return;
          }
          live = opened.session;
          current.session = live;
        }
        await runTurn(current, turnHandle, live, text, input.turnId, controller, first);
      } catch (cause) {
        // A throw before the turn settled still owes one controlled outcome and a seal; once the
        // turn ended, its own path wrote the outcome and this only joins the reclaim.
        if (turn === turnHandle) {
          writeAborted(current, turnHandle.ordinal, timestamp());
          endTurn(turnHandle);
        }
        alarmFailure("resident turn failed", cause);
        void ensureReclaim(pendingSeal ?? "turn-failed").catch((settlement) =>
          alarmFailure("resident turn settlement failed", settlement),
        );
      }
    })().catch((cause) => alarmFailure("resident turn settlement failed", cause));

    return { status: "admitted", turnId: input.turnId, humanSequence: claimed.claim.humanSequence };
  };

  const submit = async (input: { readonly turnId: string; readonly text: string }): Promise<TurnAdmission> => {
    // A claimed turnId's answer is its original sequence whatever the admission state: the row
    // exists, so busy or a refusal would misdescribe it and invite a second prompt.
    const existing = findHumanTurn(db, { factoryId, turnId: input.turnId });
    if (existing !== undefined) {
      return { status: "duplicate", turnId: input.turnId, humanSequence: existing.humanSequence };
    }
    // Before the claim there is no row to answer duplicate: the outstanding admission owns this id
    // and its outcome is the replay's answer, whatever wait it is still in.
    const pending = pendingAdmissions.get(input.turnId);
    if (pending !== undefined) return pending;
    if (stopping) return refuse("hub-stopping");
    if (lease.latched) return refuse("latched");
    // One admission at a time: a lease wait or a rotation is part of the admission, so a second turn
    // answers busy instead of opening a second episode or spending an extra row. A reclaim already
    // in progress owns the closing session; no turn may claim it.
    if (admitting !== null || inFlight || reclaiming !== null) return { status: "busy" };
    const admission = admit(input);
    admitting = admission;
    pendingAdmissions.set(input.turnId, admission);
    try {
      return await admission;
    } finally {
      pendingAdmissions.delete(input.turnId);
      admitting = null;
    }
  };

  return {
    submit,
    state: () => ({ inFlight, humanSequence }),
    isOpen: () => episode !== null,
    seal,
    onReclaimed(handler: () => void): void {
      reclaimed = handler;
    },
    async drain(): Promise<void> {
      stopping = true;
      turnAbort?.abort();
      // Capture before sealing: an admission waiting through a rotation or a lease grant owns
      // cleanup rows stop must not leave behind.
      const pending = admitting;
      await seal("drain");
      if (pending !== null) await pending.then(() => undefined, () => undefined);
    },
  };
}
