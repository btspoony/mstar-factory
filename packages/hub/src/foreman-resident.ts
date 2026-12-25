/**
 * One bounded resident episode: the frozen baseline, the admitted turns, the seal rule and
 * restart accounting over an injected `ExternalBrainPort` session. The Hub service wires it;
 * the route never does.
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
import type {
  ExternalBrainFrame,
  ExternalBrainModel,
  ExternalBrainModelPreference,
  ExternalBrainPort,
  ExternalBrainReclaimProof,
  ExternalBrainResult,
  ExternalBrainSession,
  ExternalBrainTarget,
  ExternalBrainUsage,
} from "./external-brain-port.ts";
import { redact } from "./foreman-redact.ts";
import {
  composeFirstInput,
  EPISODE_GROWTH_BOUND_BYTES,
  EPISODE_RESERVED_MARGIN_BYTES,
  EPISODE_WORKING_SET_LIMIT_BYTES,
  FOREMAN_STANDING,
  measureEpisodeWorkingSet,
  neutralizeMarkers,
  type EpisodeWorkingSetMeasure,
} from "./foreman-working-set.ts";
import { utf8ByteLength } from "./mindcore-port.ts";
import {
  OUTCOME_ROTATED,
  OUTCOME_TURN_ABORTED,
  OUTCOME_UNSUCCESSFUL,
  type SealReason,
} from "./foreman-episode.ts";
import {
  HANDOFF_MAX_BYTES,
  shouldTriggerHandoffCompaction,
  truncateUtf8Bytes,
} from "./handoff-header.ts";
import {
  INTENT_PROTOCOL_INSTRUCTION,
  isReclaimedProof,
  reconcileStalePendingIntents,
} from "./foreman-intent.ts";

/** Seeds, each an inference until the implementing phase's measurement record says otherwise. */
export const EPISODE_BOUNDS = {
  turnDeadlineMs: 300_000,
  idleBoundMs: 600_000,
  deferralBoundMs: 900_000,
  growthBoundBytes: EPISODE_GROWTH_BOUND_BYTES,
  reservedMarginBytes: EPISODE_RESERVED_MARGIN_BYTES,
  tailBudgetBytes: 16_384,
} as const;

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

export const TURN_REFUSALS = [
  "unmeasurable",
  "over-bound",
  "unavailable",
  "latched",
  "hub-stopping",
] as const;
type TurnRefusal = (typeof TURN_REFUSALS)[number];

export type TurnAdmission =
  | { readonly status: "admitted"; readonly turnId: string; readonly humanSequence: number }
  | { readonly status: "duplicate"; readonly turnId: string; readonly humanSequence: number }
  | { readonly status: "busy" }
  | { readonly status: "refused"; readonly reason: TurnRefusal };

interface ResidentDeps {
  readonly db: LeaseDb;
  readonly factoryId: FactoryId;
  readonly port: ExternalBrainPort;
  readonly target: ExternalBrainTarget;
  /** The host's readiness assertion, run before an episode opens; defaults to ready. */
  readonly assert?: () => boolean;
  /** Timestamp seam; production is `Date.now`. */
  readonly now?: () => number;
  /** Receives each alarm reason once, with the factory it belongs to. */
  readonly onAlarm?: (reason: string, factoryId?: FactoryId) => void;
  /** Receives every streamed frame of every turn; an observer failure never changes the outcome. */
  readonly onFrame?: (frame: ExternalBrainFrame) => void;
  /** Receives the settled status of each human turn exactly once, after the turn ends. */
  readonly onTurnSettled?: (status: "completed" | "failed" | "cancelled", reply?: string) => void;
  /** The cwd and model each new session opens with; nothing is fabricated when absent. */
  readonly sessionRequest?: () => { readonly cwd?: string; readonly model?: ExternalBrainModelPreference };
  /** Optional compacted handoff header injected into fresh episode baselines (neutralized, capped to `HANDOFF_MAX_BYTES`). */
  readonly handoffHeader?: () => string | null;
  /** Optional observer invoked asynchronously when a turn's projected working set reaches `0.6E`. */
  readonly onSoftWatermark?: (info: {
    readonly factoryId: FactoryId;
    readonly projectedBytes: number;
    readonly transcript: string;
    readonly sourceSequence: number;
  }) => void;
}

export interface ResidentEpisode {
  /** Decides admission up to the claim, then resolves; the prompt runs on. */
  submit(input: { readonly turnId: string; readonly text: string }): Promise<TurnAdmission>;
  /** The conversation snapshot's `turn`. */
  state(): { readonly inFlight: boolean; readonly humanSequence: number | null };
  /** True from `opened` to the `reclaimed` transition. */
  isOpen(): boolean;
  /** Seals at the next turn boundary and reclaims; resolves when the tree is proven gone or the surface latched. */
  seal(reason: SealReason): Promise<void>;
  /** Aborts a turn in flight and seals with `drain`; resolves like `seal`. */
  drain(): Promise<void>;
  /** Cancels the turn in flight and waits for its aborted outcome; a no-op when no turn is in flight. */
  cancelTurn(): Promise<void>;
  /** Models advertised by the open session, for session-scoped catalogs. */
  advertisedModels?(): Promise<ExternalBrainResult<readonly ExternalBrainModel[]>>;
  /** The model the open session currently uses, when the runtime reports one. */
  currentModel?(): Promise<ExternalBrainResult<ExternalBrainModel | null>>;
  /** Registers the observer the service runs after every reclaim completes; the last registration wins. */
  onReclaimed(handler: (gone: boolean) => void): void;
}

interface TailRow {
  readonly sequence: number;
  readonly kind: "event" | "reply" | "outcome" | "human";
  readonly text: string;
}

interface ResidentState {
  readonly episodeId: string;
  readonly baseline: string;
  readonly handoffBlock: string;
  readonly tail: readonly TailRow[];
  readonly admitted: string[];
  session: ExternalBrainSession | null;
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

/** A pending timer never keeps the Hub's process alive on its own. */
function unrefTimer(timer: unknown): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
    timer.unref();
  }
}

/** Runs an observer without letting it change the episode's outcome. */
function safeAlarm(
  onAlarm?: (reason: string, factoryId?: FactoryId) => void,
  factoryId?: FactoryId,
): (reason: string) => void {
  return (reason) => {
    try {
      onAlarm?.(reason, factoryId);
    } catch {
      // An observer never changes the episode's outcome.
    }
  };
}

/** A reclaim proof proves a tree gone only when a close reported `gone`/`zombies_only` or no process started. */
function provesGone(state: ExternalBrainReclaimProof["treeState"]): boolean {
  return state === null || isReclaimedProof({ class: "Reclaimed", treeExit: state });
}

/** What a reclaim proves about an orphan's process group; `null` pgid never started a process. */
async function orphanTreeState(
  port: ExternalBrainPort,
  pgid: number | null,
): Promise<ExternalBrainReclaimProof["treeState"]> {
  if (pgid === null) return "gone";
  if (port.reclaim === undefined) return "unverified";
  try {
    const proof = await port.reclaim(pgid);
    return proof.ok ? (proof.value.treeState ?? "gone") : "unverified";
  } catch {
    return "unverified";
  }
}

/**
 * Settles every episode a previous Hub left open: closes it, writes one aborted row for each turn
 * that was never answered, and reports an unproven tree so the caller latches. An orphan with no
 * recorded pgid or one the port proves gone self-heals; one that cannot be proven gone latches. A
 * settlement already recorded is re-read, never rewritten, so repeated recovery is idempotent.
 */
export async function settleOrphanedEpisodes(
  db: LeaseDb,
  factoryId: FactoryId,
  port: ExternalBrainPort,
  now: () => number = Date.now,
  onAlarm?: (reason: string, factoryId?: FactoryId) => void,
): Promise<boolean> {
  const at = new Date(now()).toISOString();
  const alarm = safeAlarm(onAlarm, factoryId);
  let unproven = false;
  for (const orphan of listOpenEpisodes(db, factoryId)) {
    const entries = listEpisodeEntries(db, factoryId, orphan.episodeId);
    const state = await orphanTreeState(port, orphan.pgid);
    const gone = provesGone(state);
    // Attempt 0's outcome row is the settlement marker: a repeated recovery writes nothing twice.
    if (entries.some((row) => row.kind === "outcome" && row.attempt === 0)) {
      if (gone) {
        appendEpisodeTransition(db, {
          factoryId,
          wakeId: orphan.episodeId,
          attempt: 0,
          transition: "reclaimed",
          at,
        });
      } else {
        unproven = true;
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
    if (gone) {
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
      text: gone ? OUTCOME_ROTATED.restart : OUTCOME_UNSUCCESSFUL,
    });
    if (!gone) {
      unproven = true;
      alarm(`restart reclaim unproven: ${state}`);
    }
  }
  return unproven;
}

/**
 * Settles the previous Hub's open episodes for every factory sharing one db, and only once: the
 * gate runs before the first launch, while this process owns no episode yet, so a live episode
 * is never settled. The result stays cached; `true` means the caller must latch.
 */
export function createRestartRecovery(
  db: LeaseDb,
  port: ExternalBrainPort,
  now: () => number = Date.now,
  onAlarm?: (reason: string, factoryId?: FactoryId) => void,
  intentRecoveryCutoffMs?: number,
): () => Promise<boolean> {
  const alarm = safeAlarm(onAlarm);
  // Capture the cutoff before any in-process intent can be recorded so a lazy first call
  // (or a fresh episode service after `resume()`) never sweeps this process's pending rows.
  const cutoffMs = intentRecoveryCutoffMs ?? now();
  let recovered: Promise<boolean> | null = null;
  return () => {
    if (recovered !== null) return recovered;
    recovered = (async () => {
      try {
        let unproven = false;
        for (const factory of listRecordedFactories(db)) {
          if (await settleOrphanedEpisodes(db, factory, port, now, onAlarm)) unproven = true;
        }
        const hasIntentTable =
          db.connection
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'foreman_intents'")
            .get() !== undefined;
        if (hasIntentTable) {
          reconcileStalePendingIntents(db, {
            maxAgeMs: 0,
            cutoffMs,
            now: now(),
          });
        }
        return unproven;
      } catch (cause) {
        // A settlement that threw leaves factories unsettled: fail closed, so no later launch can
        // sit beside an unproven orphan, and no retry runs an unproven recovery twice.
        alarm(`restart recovery failed: ${cause instanceof Error ? cause.message : String(cause)}`);
        return true;
      }
    })();
    return recovered;
  };
}

/** Builds the holder and settles restart accounting once, before the first `submit`. */
export function createResidentEpisode(deps: ResidentDeps): ResidentEpisode {
  const {
    db,
    factoryId,
    port,
    target,
    assert = () => true,
    now = Date.now,
    onAlarm,
    onFrame,
    onTurnSettled,
    sessionRequest,
    handoffHeader,
    onSoftWatermark,
  } = deps;

  let episode: ResidentState | null = null;
  let latched = false;
  let inFlight = false;
  let admitting: Promise<TurnAdmission> | null = null;
  // A turnId enters here before its admission awaits a rotation, so a replay of the same id joins
  // the outstanding operation instead of answering busy while it is still unclaimed.
  const pendingAdmissions = new Map<string, Promise<TurnAdmission>>();
  let stopping = false;
  let pendingSeal: SealReason | null = null;
  let turn: TurnHandle | null = null;
  let turnAbort: AbortController | null = null;
  let humanSequence: number | null = null;
  let reclaiming: Promise<void> | null = null;
  let idleTimer: number | { unref?(): void } | null = null;
  let unavailableAlarmed = false;
  let openCount = 0;
  let reclaimed: ((gone: boolean) => void) | undefined;

  const timestamp = (): string => new Date(now()).toISOString();

  const alarm = safeAlarm(onAlarm, factoryId);

  /** A caught failure's message crosses the redaction boundary before it reaches the alarm. */
  const alarmFailure = (label: string, cause: unknown): void => {
    const detail = cause instanceof Error ? cause.message : String(cause);
    alarm(`${label}: ${redact(detail)}`);
  };

  // Once a reclaim is unproven no later turn opens a second session behind it.
  const recovery = (async () => {
    try {
      if (await settleOrphanedEpisodes(db, factoryId, port, now, onAlarm)) latched = true;
    } catch (cause) {
      alarmFailure("resident restart recovery failed", cause);
      latched = true;
    }
  })();

  const refuse = (reason: TurnRefusal): TurnAdmission => ({ status: "refused", reason });

  const freshTail = (): readonly TailRow[] =>
    listArchiveTail(db, {
      factoryId,
      beforeSequence: Number.MAX_SAFE_INTEGER,
      byteBudget: EPISODE_BOUNDS.tailBudgetBytes,
    });

  const readHandoffBlock = (): string => {
    if (handoffHeader === undefined) return "";
    try {
      const rawHeader = handoffHeader();
      if (typeof rawHeader === "string" && rawHeader.trim().length > 0) {
        const safeHeader = truncateUtf8Bytes(neutralizeMarkers(rawHeader.trim()), HANDOFF_MAX_BYTES);
        if (safeHeader.length > 0) {
          return `handoff_header: ${safeHeader}`;
        }
      }
    } catch {
      // A handoff header lookup failure never prevents opening an episode.
    }
    return "";
  };

  const measure = (
    tail: readonly TailRow[],
    admitted: readonly string[],
    candidate: string,
    handoffBlock = "",
  ): EpisodeWorkingSetMeasure => {
    const base = measureEpisodeWorkingSet({ standing: FOREMAN_STANDING, tail, admitted, candidate });
    if (!base.ok || handoffBlock.length === 0) return base;
    const baseline = `${base.baseline}${base.baseline.endsWith("\n") ? "" : "\n"}${handoffBlock}`;
    const bytes = utf8ByteLength(JSON.stringify({ baseline, admitted, candidate }));
    if (bytes > EPISODE_WORKING_SET_LIMIT_BYTES) {
      return { ok: false, refusal: "over-bound", bytes, limit: EPISODE_WORKING_SET_LIMIT_BYTES };
    }
    return { ok: true, baseline, bytes };
  };

  const clearIdle = (): void => {
    if (idleTimer === null) return;
    clearTimeout(idleTimer as number);
    idleTimer = null;
  };

  const ensureReclaim = (reason: SealReason, proof?: ExternalBrainReclaimProof["treeState"]): Promise<void> => {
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
      let state: ExternalBrainReclaimProof["treeState"] = proof ?? null;
      try {
        if (proof === undefined && current.session !== null) {
          try {
            state = (await current.session.close()).treeState;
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
        if (provesGone(state)) {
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
          text: provesGone(state) ? OUTCOME_ROTATED[reason] : OUTCOME_UNSUCCESSFUL,
        });
        if (!provesGone(state)) {
          latched = true;
          if (!current.alarmed) {
            current.alarmed = true;
            alarm(`resident reclaim unproven: ${state}`);
          }
        }
      } catch (cause) {
        fail(cause);
      } finally {
        episode = null;
        pendingSeal = null;
        reclaiming = null;
        settle();
        // The safe boundary: a wake deferred behind this episode may run now.
        reclaimed?.(provesGone(state));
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

  const armIdle = (): void => {
    clearIdle();
    if (stopping || episode === null) return;
    const timer = setTimeout(() => {
      idleTimer = null;
      if (stopping || episode === null || admitting !== null || inFlight) return;
      void seal("idle-bound").catch(() => alarm("resident idle seal failed"));
    }, EPISODE_BOUNDS.idleBoundMs);
    unrefTimer(timer);
    idleTimer = timer;
  };

  const endTurn = (
    settle: TurnHandle,
    status: "completed" | "failed" | "cancelled",
    reply?: string,
  ): void => {
    inFlight = false;
    turnAbort = null;
    if (turn === settle) turn = null;
    settle.settle();
    try {
      onTurnSettled?.(status, reply);
    } catch {
      // An observer never changes the episode's outcome.
    }
  };

  const recordUsage = (turnId: string, episodeId: string, usages: readonly ExternalBrainUsage[]): void => {
    usages.forEach((usage, index) => {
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
    session: ExternalBrainSession,
    reason: SealReason,
    at: string,
    partialText: string,
    outcomeText: string = OUTCOME_TURN_ABORTED,
    status: "failed" | "cancelled" = "failed",
  ): Promise<void> => {
    // A failed turn keeps whatever it had already streamed. The partial reply and its aborted
    // outcome are written in one transaction, so recovery can never see an orphan reply row and
    // read it as a completed answer.
    const observed = partialText.length === 0 ? "" : neutralizeMarkers(redact(partialText));
    const base = { factoryId, wakeId: state.episodeId, attempt: handle.ordinal, occurredAt: at };
    appendArchiveEntries(db, [
      ...(observed.length === 0 ? [] : [{ ...base, kind: "reply" as const, text: observed }]),
      { ...base, kind: "outcome" as const, text: outcomeText },
    ]);
    let proof: ExternalBrainReclaimProof["treeState"] = "unverified";
    try {
      session.cancel();
      proof = (await session.close()).treeState;
    } catch {
      // A close that threw proved nothing; the reclaim ladder still reports it.
      proof = "unverified";
    }
    endTurn(handle, status);
    await ensureReclaim(reason, proof);
  };

  const runTurn = async (
    state: ResidentState,
    handle: TurnHandle,
    session: ExternalBrainSession,
    text: string,
    turnId: string,
    controller: AbortController,
    first: boolean,
  ): Promise<void> => {
    const timer = setTimeout(() => {
      controller.abort();
      session.cancel();
    }, EPISODE_BOUNDS.turnDeadlineMs);
    const texts: string[] = [];
    const usages: ExternalBrainUsage[] = [];
    let outcome: ExternalBrainResult<void>;
    try {
      const prompt = first ? composeFirstInput({ baseline: state.baseline, turn: text }) : text;
      outcome = await session.turn(
        `${INTENT_PROTOCOL_INSTRUCTION}\n\n${prompt}`,
        (frame) => {
          try {
            onFrame?.(frame);
          } catch {
            // An observer never changes the episode's outcome.
          }
          // All five frame kinds are forwarded; only assistant text becomes the stored reply.
          if (frame.kind === "text") texts.push(frame.text);
          if (frame.usage !== undefined) usages.push(frame.usage);
        },
        controller.signal,
      );
    } catch {
      outcome = { ok: false, code: "CANCELLED", message: "turn aborted" };
    } finally {
      clearTimeout(timer);
    }
    recordUsage(turnId, state.episodeId, usages);

    if (outcome.ok) {
      const reply = neutralizeMarkers(redact(texts.join("")));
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
      const after = measure(state.tail, state.admitted, "", state.handoffBlock);
      if (after.ok) state.projectedBytes = after.bytes;
      endTurn(handle, "completed", reply.length > 0 ? reply : undefined);
      armIdle();
      return;
    }

    // Any non-completed turn leaves a session the driver no longer trusts: cancel, close for its
    // reclaim proof, and seal the episode so the next turn opens a fresh session.
    const hostAuth = outcome.code === "HOST_AUTH_UNAVAILABLE";
    if (hostAuth) {
      alarm(`resident turn failed: HOST_AUTH_UNAVAILABLE: ${redact(outcome.message)}`);
    }
    await failTurn(
      state,
      handle,
      session,
      pendingSeal ?? "turn-failed",
      timestamp(),
      texts.join(""),
      hostAuth ? OUTCOME_UNSUCCESSFUL : OUTCOME_TURN_ABORTED,
      outcome.code === "CANCELLED" ? "cancelled" : "failed",
    );
  };

  const admit = async (input: { readonly turnId: string; readonly text: string }): Promise<TurnAdmission> => {
    await recovery;
    // The measure reads the turn as delivered; a marker collision is refused, never rewritten into a pass.
    const candidate = input.text;
    let tail = episode?.tail ?? freshTail();
    let handoffBlock = episode !== null ? episode.handoffBlock : readHandoffBlock();
    let measurement = measure(tail, episode?.admitted ?? [], candidate, handoffBlock);
    // An overflow on an open episode's projection is a rotation, not a refusal: only a candidate
    // that also overflows a fresh baseline is over-bound.
    if (!measurement.ok && measurement.refusal === "unmeasurable") return refuse(measurement.refusal);
    if (!measurement.ok && episode === null) return refuse(measurement.refusal);

    const ensureReady = (): boolean => {
      if (assert()) return true;
      if (!unavailableAlarmed) {
        unavailableAlarmed = true;
        alarm("resident unavailable");
      }
      return false;
    };

    if (latched) return refuse("latched");

    const existing = findHumanTurn(db, { factoryId, turnId: input.turnId });
    if (existing !== undefined) {
      return { status: "duplicate", turnId: input.turnId, humanSequence: existing.humanSequence };
    }

    // A static readiness refusal stays pre-claim: no intent, session, prompt, or alarm beyond one.
    if (episode === null && !ensureReady()) return refuse("unavailable");

    if (!measurement.ok) {
      await seal("growth-bound");
      // A drain that won during the rotation must not spend a new claim or launch a session.
      if (stopping) return refuse("hub-stopping");
      if (latched) return refuse("latched");
      tail = freshTail();
      handoffBlock = readHandoffBlock();
      measurement = measure(tail, [], candidate, handoffBlock);
      if (!measurement.ok) return refuse(measurement.refusal);
      if (!ensureReady()) return refuse("unavailable");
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
        if (latched) return refuse("latched");
        tail = freshTail();
        handoffBlock = readHandoffBlock();
        measurement = measure(tail, [], candidate, handoffBlock);
        if (!measurement.ok) return refuse(measurement.refusal);
      }
    }

    // A rotation sealed the old episode: the replacement must prove the readiness assertion
    // again before it opens or sends anything.
    if (episode === null && !ensureReady()) return refuse("unavailable");

    const text = neutralizeMarkers(redact(input.text));

    if (episode === null) {
      const episodeId = `resident:${now()}:${++openCount}`;
      openEpisode(db, { factoryId, episodeId, snapshot: JSON.stringify({ standing: FOREMAN_STANDING }) });
      episode = {
        episodeId,
        baseline: measurement.baseline,
        handoffBlock,
        tail,
        admitted: [],
        session: null,
        lastAdmittedAt: now(),
        projectedBytes: measurement.bytes,
        alarmed: false,
      };
    }

    if (stopping) {
      await ensureReclaim("drain");
      return refuse("hub-stopping");
    }

    const current = episode;
    const claimed = claimHumanTurn(db, {
      factoryId,
      turnId: input.turnId,
      episodeId: current.episodeId,
      occurredAt: timestamp(),
      text,
    });
    if (claimed.outcome === "duplicate") {
      return { status: "duplicate", turnId: input.turnId, humanSequence: claimed.claim.humanSequence };
    }

    if (onSoftWatermark !== undefined && shouldTriggerHandoffCompaction(measurement.bytes)) {
      const tailTranscript = current.tail.map((row) => `timeline ${row.sequence} ${row.kind}: ${row.text}`);
      const info = {
        factoryId,
        projectedBytes: measurement.bytes,
        transcript: [...tailTranscript, ...current.admitted, text].join("\n"),
        sourceSequence: claimed.claim.humanSequence,
      };
      Promise.resolve().then(() => {
        try {
          onSoftWatermark(info);
        } catch {
          // A watermark observer never affects turn admission or outcomes.
        }
      });
    }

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

    // The claim and the in-flight marker are durable: the caller owns the turn now. The session
    // open and the prompt settle behind this response, never in front of it.
    void (async () => {
      try {
        let live = current.session;
        const first = live === null;
        if (live === null) {
          let opened: ExternalBrainResult<ExternalBrainSession>;
          try {
            opened = await port.openSession({ target, ...(sessionRequest?.() ?? {}) });
          } catch (cause) {
            opened = {
              ok: false,
              code: "PROVIDER_FAILED",
              message: cause instanceof Error ? cause.message : String(cause),
            };
          }
          if (!opened.ok) {
            const at = timestamp();
            const hostAuth = opened.code === "HOST_AUTH_UNAVAILABLE";
            alarm(
              `resident open failed: ${opened.code}: ${redact(opened.message)}`,
            );
            if (hostAuth) {
              // Host auth is classified, never an uncaught throw; the failure copy records it.
              appendArchiveEntry(db, {
                factoryId,
                wakeId: current.episodeId,
                attempt: turnHandle.ordinal,
                kind: "outcome",
                occurredAt: at,
                text: OUTCOME_UNSUCCESSFUL,
              });
            } else {
              appendArchiveEntry(db, {
                factoryId,
                wakeId: current.episodeId,
                attempt: turnHandle.ordinal,
                kind: "outcome",
                occurredAt: at,
                text: OUTCOME_TURN_ABORTED,
              });
            }
            endTurn(turnHandle, "failed");
            // No process started: the reclaim proof is the absent tree itself.
            await ensureReclaim(pendingSeal ?? "turn-failed", null);
            return;
          }
          live = opened.value;
          current.session = live;
          if (typeof live.pgid === "number") {
            recordEpisodeProcess(db, { factoryId, episodeId: current.episodeId, pgid: live.pgid });
          }
        }
        await runTurn(current, turnHandle, live, text, input.turnId, controller, first);
      } catch (cause) {
        // A throw before the turn settled still owes one controlled outcome and a seal; once the
        // turn ended, its own path wrote the outcome and this only joins the reclaim.
        if (turn === turnHandle) {
          appendArchiveEntry(db, {
            factoryId,
            wakeId: current.episodeId,
            attempt: turnHandle.ordinal,
            kind: "outcome",
            occurredAt: timestamp(),
            text: OUTCOME_TURN_ABORTED,
          });
          endTurn(turnHandle, "failed");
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
    if (latched) return refuse("latched");
    // One admission at a time: a rotation is part of the admission, so a second turn answers busy
    // instead of opening a second episode or spending an extra row. A reclaim already in progress
    // owns the closing session; no turn may claim it.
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
    onReclaimed(handler: (gone: boolean) => void): void {
      reclaimed = handler;
    },
    async cancelTurn(): Promise<void> {
      const active = turn;
      if (!inFlight || active === null) return;
      turnAbort?.abort();
      episode?.session?.cancel();
      await active.done;
    },
    async advertisedModels(): Promise<ExternalBrainResult<readonly ExternalBrainModel[]>> {
      const session = episode?.session ?? null;
      if (session?.advertisedModels === undefined) {
        return { ok: false, code: "UNSUPPORTED", message: "the open session does not advertise models" };
      }
      return session.advertisedModels();
    },
    async currentModel(): Promise<ExternalBrainResult<ExternalBrainModel | null>> {
      const session = episode?.session ?? null;
      if (session?.currentModel === undefined) {
        return { ok: false, code: "UNSUPPORTED", message: "the open session does not report its current model" };
      }
      return session.currentModel();
    },
    async drain(): Promise<void> {
      stopping = true;
      turnAbort?.abort();
      episode?.session?.cancel();
      // Capture before sealing: an admission waiting through a rotation owns cleanup rows stop
      // must not leave behind.
      const pending = admitting;
      await seal("drain");
      if (pending !== null) await pending.then(() => undefined, () => undefined);
    },
  };
}
