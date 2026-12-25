/**
 * The headless episode service: one wake claim, one working-set admission, one bounded
 * `ExternalBrainPort` session and one ordered Archive record set per episode
 * (`#headless-episode-runtime-contract`).
 */
import {
  appendArchiveEntry,
  appendEpisodeTransition,
  appendModelCall,
  claimWake,
  recordEpisodeProcess,
  replayProjection,
  type CellId,
  type FactoryId,
  type FactoryRuntimeContext,
  type LeaseDb,
  type Result,
  type WakeClaim,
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
import { normalizeReclaimTreeExit } from "./foreman-intent.ts";
import { redact } from "./foreman-redact.ts";
import { FOREMAN_STANDING, measureWorkingSet, neutralizeMarkers } from "./foreman-working-set.ts";
import {
  createResidentEpisode,
  createRestartRecovery,
  EPISODE_BOUNDS,
  type ResidentEpisode,
  type TurnAdmission,
} from "./foreman-resident.ts";

/** The bound a headless wake turn runs under. */
export const EPISODE_DEADLINE_MS = 120_000;

const EPISODE_ATTEMPT = 1;
/** The presentation contract's controlled copy; the only Archive `text` the factory writes itself. */
export const EVENT_TEXT = "cell.ready → episode opened";
export const OUTCOME_SEALED = "episode sealed (process exit), child reclaimed";
export const OUTCOME_REFUSED = "episode refused before process start";
export const OUTCOME_UNSUCCESSFUL = "episode ended without a clean seal/reclaim outcome";
/** A human turn that was admitted and then ended without a reply. */
export const OUTCOME_TURN_ABORTED = "human turn ended without a reply";
/** Legacy carrier failure copies kept in the closed outcome set so older Archive rows still project. */
export const OUTCOME_CARRIER_UNAVAILABLE =
  "The factory action carrier is unavailable. No action was taken and no model request was sent. An operator alarm has been recorded.";
export const OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM =
  "The factory action carrier is unavailable. No action was taken and no model request was sent. The operator alarm could not be durably recorded.";
/** The closed list of seal causes; each writes one rotation outcome row. */
export const SEAL_REASONS = [
  "growth-bound",
  "idle-bound",
  "drain",
  "assertion-failed",
  "turn-failed",
  "deferral-expired",
  "restart",
] as const;
export type SealReason = (typeof SEAL_REASONS)[number];
/** `episode sealed (<reason>), child reclaimed`, one controlled copy per reason. */
export const OUTCOME_ROTATED: Readonly<Record<SealReason, string>> = {
  "growth-bound": "episode sealed (growth-bound), child reclaimed",
  "idle-bound": "episode sealed (idle-bound), child reclaimed",
  drain: "episode sealed (drain), child reclaimed",
  "assertion-failed": "episode sealed (assertion-failed), child reclaimed",
  "turn-failed": "episode sealed (turn-failed), child reclaimed",
  "deferral-expired": "episode sealed (deferral-expired), child reclaimed",
  restart: "episode sealed (restart), child reclaimed",
};

export const WAKE_REFUSALS = [
  "unmeasurable",
  "over-bound",
  "unavailable",
  "HOST_AUTH_UNAVAILABLE",
] as const;
type WakeRefusal = (typeof WAKE_REFUSALS)[number];
export const EPISODE_REASONS = ["turn-failed", "unreclaimed", "hub-stopping"] as const;
type EpisodeReason = (typeof EPISODE_REASONS)[number];
export interface WakeInput {
  readonly factoryId: FactoryId;
  readonly cellId: CellId;
  readonly event: "cell.ready";
}
type WakeResult =
  | { readonly status: "duplicate" }
  | { readonly status: "refused"; readonly reason: WakeRefusal }
  | { readonly status: "aborted"; readonly reason: "HOST_AUTH_UNAVAILABLE" }
  | { readonly status: "sealed" }
  | { readonly status: "unsuccessful"; readonly reason: EpisodeReason };

export interface ForemanEpisodeEvent {
  readonly factoryId: FactoryId;
  readonly cellId: CellId;
  readonly status: WakeResult["status"];
  readonly reason?: WakeRefusal | EpisodeReason;
}

export interface ForemanFrameEvent {
  readonly factoryId: FactoryId;
  readonly frame: ExternalBrainFrame;
}

export interface ForemanEpisodeDeps {
  /** The Hub's lease db: every P18 operation takes it first and opens nothing. */
  readonly db: LeaseDb;
  /** The external brain adapter the episodes and residents run over. */
  readonly port: ExternalBrainPort;
  /** The one brain target this service launches for every factory. */
  readonly target: ExternalBrainTarget;
  /** Timestamp seam; production is `Date.now`. */
  readonly now?: () => number;
  readonly emit?: (event: ForemanEpisodeEvent) => void;
  /** The alarm observer the residents and restart recovery report through. */
  readonly onAlarm?: (reason: string, factoryId?: FactoryId) => void;
  /** Receives every streamed frame of every wake turn and resident turn. */
  readonly onFrame?: (event: ForemanFrameEvent) => void;
  /** Receives each settled human turn with its factory, status and final reply text. */
  readonly onTurnSettled?: (event: {
    readonly factoryId: FactoryId;
    readonly status: "completed" | "failed" | "cancelled";
    readonly reply?: string;
  }) => void;
  /** The cwd and model each new session opens with; nothing is fabricated when absent. */
  readonly sessionRequest?: (factoryId: FactoryId) => {
    readonly cwd?: string;
    readonly model?: ExternalBrainModelPreference;
  };
  /**
   * Resolves the trusted factory context before any claim. A refusal is pre-admission: no claim,
   * transition, Archive row, session open, or prompt follows.
   */
  readonly contextFor?: (factoryId: FactoryId) => Result<FactoryRuntimeContext>;
  /** How long a wake defers behind an open resident episode; defaults to the measured seed. */
  readonly deferralBoundMs?: number;
  /** Optional compacted handoff header injected into fresh resident episode baselines. */
  readonly handoffHeader?: (factoryId: FactoryId) => string | null;
  /** Optional process-start cutoff (ms) bounding startup `foreman_intents` recovery. */
  readonly intentRecoveryCutoffMs?: number;
  /** Optional observer invoked asynchronously when a turn's projected working set reaches `0.6E`. */
  readonly onSoftWatermark?: (info: {
    readonly factoryId: FactoryId;
    readonly projectedBytes: number;
    readonly transcript: string;
    readonly sourceSequence: number;
  }) => void;
  /** Timer seams; production leaves both unset and uses `setTimeout`/`clearTimeout`. */
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

export interface ForemanEpisodeService {
  wake(input: WakeInput): Promise<WakeResult>;
  /**
   * What still needs the Hub, by count: wakes queued, running or deferred, human admissions in
   * progress, and resident episodes still open. A client that must not interrupt the Hub (the
   * desktop updater) reads one number instead of reconstructing it from cell state.
   */
  inFlight(): number;
  /** True while any factory's resident has a human turn in flight. */
  turnActive(): boolean;
  /** The human turn entry. */
  turn?(input: { readonly factoryId: FactoryId; readonly turnId: string; readonly text: string }): Promise<TurnAdmission>;
  /** The resident conversation's turn; waits for restart recovery on first use. */
  conversationState?(
    factoryId: FactoryId,
  ):
    | { readonly inFlight: boolean; readonly humanSequence: number | null }
    | Promise<{ readonly inFlight: boolean; readonly humanSequence: number | null }>;
  /** Refuses every queued wake before process start, drains every resident and aborts the active wake turn. */
  stop(): Promise<void>;
  /** Cancels that factory's in-flight resident turn; a no-op when the factory has no resident. */
  cancelTurn?(factoryId: FactoryId): Promise<void>;
  /** Models advertised by that factory's open resident session, when it has one. */
  advertisedModels?(factoryId: FactoryId): Promise<ExternalBrainResult<readonly ExternalBrainModel[]>>;
  /** The model that factory's open resident session currently uses, when it has one. */
  currentModel?(factoryId: FactoryId): Promise<ExternalBrainResult<ExternalBrainModel | null>>;
}

/** A pending timer never keeps the Hub's process alive on its own. */
function unrefTimer(timer: unknown): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
    timer.unref();
  }
}

/** The stored Identity snapshot is the only standing source; any other shape has no fallback. */
function standingOf(snapshot: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(snapshot);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || !("standing" in parsed)) return undefined;
  const standing = parsed.standing;
  return typeof standing === "string" && standing.length > 0 ? standing : undefined;
}

type RefusalReason = WakeRefusal | "hub-stopping" | "unreclaimed";

const isWakeRefusal = (reason: RefusalReason): reason is WakeRefusal =>
  (WAKE_REFUSALS as readonly string[]).includes(reason);

interface QueuedWake {
  readonly input: WakeInput;
  readonly claim: WakeClaim;
  /** The opening event's sequence: the replay cutoff for this episode's input. */
  readonly openingSequence: number;
  readonly settle: (result: WakeResult) => void;
  readonly reject: (cause: unknown) => void;
}

interface DeferredWake extends QueuedWake {
  /** Claimed at; the wake's deferral bound is measured from here. */
  readonly queuedAt: number;
}

export function createForemanEpisodeService(deps: ForemanEpisodeDeps): ForemanEpisodeService {
  const {
    db,
    port,
    target,
    now = Date.now,
    emit,
    onAlarm,
    onFrame,
    onTurnSettled,
    sessionRequest,
    contextFor,
    handoffHeader,
    onSoftWatermark,
  } = deps;
  const deferralBoundMs = deps.deferralBoundMs ?? EPISODE_BOUNDS.deferralBoundMs;
  const setTimer =
    deps.setTimer ??
    ((callback: () => void, delayMs: number): unknown => {
      const timer = setTimeout(callback, delayMs);
      unrefTimer(timer);
      return timer;
    });
  const clearTimer =
    deps.clearTimer ??
    ((handle: unknown): void => {
      clearTimeout(handle as number);
    });

  /** One resident per factory, built on first use so its restart accounting runs before its first turn. */
  const residents = new Map<FactoryId, ResidentEpisode>();
  // Restart recovery runs once for the db before any launch; an unproven orphan latches.
  const recover = createRestartRecovery(db, port, now, onAlarm, deps.intentRecoveryCutoffMs);
  let latched = false;
  let recovery: Promise<void> | null = null;

  const alarm = (reason: string, factoryId?: FactoryId): void => {
    try {
      onAlarm?.(reason, factoryId);
    } catch {
      // An observer never changes an episode's outcome.
    }
  };

  /** A frame subscriber observes the stream; its failure must never change the episode's outcome. */
  const forwardFrame = (factoryId: FactoryId, frame: ExternalBrainFrame): void => {
    try {
      onFrame?.({ factoryId, frame });
    } catch (error) {
      reportFailure("foreman frame subscriber threw", error);
    }
  };

  /** Runs the shared restart gate once and resolves when its latch decision is known. */
  const ensureRecovered = (): Promise<void> => {
    if (recovery === null) {
      recovery = recover().then((unproven) => {
        if (unproven) latched = true;
      });
    }
    return recovery;
  };

  const residentFor = (factoryId: FactoryId): ResidentEpisode => {
    const cached = residents.get(factoryId);
    if (cached !== undefined) return cached;
    // The shared latch rides the readiness assertion: a latched service launches nothing.
    const resident = createResidentEpisode({
      db,
      factoryId,
      port,
      target,
      now,
      onAlarm: alarm,
      ...(onFrame === undefined ? {} : { onFrame: (frame: ExternalBrainFrame) => forwardFrame(factoryId, frame) }),
      onTurnSettled: (status, reply) =>
        onTurnSettled?.({
          factoryId,
          status,
          ...(reply === undefined ? {} : { reply }),
        }),
      ...(sessionRequest === undefined ? {} : { sessionRequest: () => sessionRequest(factoryId) }),
      ...(handoffHeader === undefined ? {} : { handoffHeader: () => handoffHeader(factoryId) }),
      ...(onSoftWatermark === undefined ? {} : { onSoftWatermark }),
      assert: () => !latched,
    });
    // The resident's other seals are the safe boundary a deferred wake waits for; an unproven
    // reclaim latches the whole service so later wakes refuse before any launch.
    resident.onReclaimed((gone) => {
      if (!gone) latched = true;
      residentReclaimed(factoryId);
    });
    residents.set(factoryId, resident);
    return resident;
  };

  const queue: QueuedWake[] = [];
  let draining: Promise<void> | undefined;
  /** Wakes in a launch right now: a drain with an emptied queue still has one playing. */
  let playing = 0;
  let active: AbortController | undefined;
  let activeSession: ExternalBrainSession | undefined;
  let stopped = false;
  /** Wakes claimed while their factory's resident episode was open, in claim order. */
  const deferred = new Map<FactoryId, DeferredWake[]>();
  /** One armed timer per factory: its oldest deferred wake's deadline. */
  const deferralTimers = new Map<FactoryId, unknown>();
  /** Human turns inside an admission; a wake released by a reclaim waits for them. */
  const admittingTurns = new Map<FactoryId, number>();
  /** In-progress human admissions; stop() settles their cleanup before it returns. */
  const admissions = new Set<Promise<TurnAdmission>>();
  /** The expired deferred claim per factory, kept until that exact claim acquires or is refused. */
  const expiredClaims = new Map<FactoryId, string>();
  /** Expiries in progress; stop() waits for every one of them. */
  const expiring = new Set<Promise<void>>();

  const timestamp = (): string => new Date(now()).toISOString();

  /** A caught failure's message crosses the redaction boundary before it reaches the log. */
  const reportFailure = (label: string, cause: unknown): void => {
    const detail = cause instanceof Error ? cause.message : String(cause);
    console.error(redact(`hub: ${label}: ${detail}`));
  };

  /** A subscriber observes the service; its failure must never change the episode's outcome. */
  const publish = (event: ForemanEpisodeEvent): void => {
    try {
      emit?.(event);
    } catch (error) {
      reportFailure("foreman episode subscriber threw", error);
    }
  };

  /** A refusal is terminal and before process start: the transition, the outcome row and the event. */
  const refuse = (item: QueuedWake, reason: RefusalReason): WakeResult => {
    const { factoryId, cellId } = item.input;
    // A refused claim spends its own preemption; another wake's marker is not this claim's to clear.
    if (expiredClaims.get(factoryId) === item.claim.wakeId) expiredClaims.delete(factoryId);
    const at = timestamp();
    appendEpisodeTransition(db, {
      factoryId,
      wakeId: item.claim.wakeId,
      attempt: EPISODE_ATTEMPT,
      transition: "refused",
      at,
    });
    appendArchiveEntry(db, {
      factoryId,
      wakeId: item.claim.wakeId,
      attempt: EPISODE_ATTEMPT,
      kind: "outcome",
      occurredAt: at,
      text: OUTCOME_REFUSED,
    });
    if (isWakeRefusal(reason)) {
      publish({ factoryId, cellId, status: "refused", reason });
      return { status: "refused", reason };
    }
    publish({ factoryId, cellId, status: "unsuccessful", reason });
    return { status: "unsuccessful", reason };
  };

  const recordUsage = (
    factoryId: FactoryId,
    turnId: string,
    episodeId: string,
    usages: readonly ExternalBrainUsage[],
  ): void => {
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

  const play = async (item: QueuedWake): Promise<WakeResult> => {
    const { factoryId, cellId } = item.input;
    const wakeId = item.claim.wakeId;

    // Settle the previous Hub's open episodes before this wake can launch.
    await ensureRecovered();
    if (stopped) return refuse(item, "hub-stopping");
    if (latched) return refuse(item, "unreclaimed");
    residentFor(factoryId);

    const projection = replayProjection(db, {
      factoryId,
      identityVersion: item.claim.identityVersion,
      throughSequence: item.openingSequence,
    });
    if (!projection.ok) return refuse(item, "unmeasurable");
    const standing = standingOf(projection.value.identity.snapshot);
    if (standing === undefined) return refuse(item, "unmeasurable");

    const measure = measureWorkingSet({
      standing,
      timeline: projection.value.entries,
      event: item.input.event,
      cellId,
    });
    if (!measure.ok) return refuse(item, measure.refusal);

    appendEpisodeTransition(db, {
      factoryId,
      wakeId,
      attempt: EPISODE_ATTEMPT,
      transition: "admitted",
      at: timestamp(),
    });

    const controller = new AbortController();
    active = controller;
    const texts: string[] = [];
    const usages: ExternalBrainUsage[] = [];
    let opened: ExternalBrainResult<ExternalBrainSession>;
    try {
      opened = await port.openSession({ target, ...(sessionRequest?.(factoryId) ?? {}) });
    } catch (cause) {
      opened = {
        ok: false,
        code: "PROVIDER_FAILED",
        message: cause instanceof Error ? cause.message : String(cause),
      };
    }
    if (!opened.ok) {
      active = undefined;
      const hostAuth = opened.code === "HOST_AUTH_UNAVAILABLE";
      alarm(`wake open failed: ${opened.code}: ${redact(opened.message)}`, factoryId);
      // No process ever started: the wake is refused with the port's classified code.
      return refuse(item, hostAuth ? "HOST_AUTH_UNAVAILABLE" : "unavailable");
    }
    const session = opened.value;
    if (typeof session.pgid === "number") {
      recordEpisodeProcess(db, { factoryId, episodeId: wakeId, pgid: session.pgid });
    }
    activeSession = session;
    const deadline = setTimeout(() => {
      controller.abort();
      session.cancel();
    }, EPISODE_DEADLINE_MS);
    unrefTimer(deadline);
    let result: ExternalBrainResult<void>;
    try {
      result = await session.turn(
        measure.firstInput,
        (frame) => {
          forwardFrame(factoryId, frame);
          // All five frame kinds are forwarded; only assistant text becomes the stored reply.
          if (frame.kind === "text") texts.push(frame.text);
          if (frame.usage !== undefined) usages.push(frame.usage);
        },
        controller.signal,
      );
    } catch (cause) {
      result = {
        ok: false,
        code: "CANCELLED",
        message: cause instanceof Error ? cause.message : String(cause),
      };
    } finally {
      clearTimeout(deadline);
      active = undefined;
      activeSession = undefined;
    }

    let state: ExternalBrainReclaimProof["treeState"] = "unverified";
    try {
      recordUsage(factoryId, wakeId, wakeId, usages);
    } finally {
      try {
        state = (await session.close()).treeState;
      } catch {
        state = "unverified";
      }
    }
    const gone = state === null || normalizeReclaimTreeExit(state) === "gone";
    const at = timestamp();
    if (result.ok) {
      appendArchiveEntry(db, {
        factoryId,
        wakeId,
        attempt: EPISODE_ATTEMPT,
        kind: "reply",
        occurredAt: at,
        text: neutralizeMarkers(redact(texts.join(""))),
      });
    }
    appendEpisodeTransition(db, {
      factoryId,
      wakeId,
      attempt: EPISODE_ATTEMPT,
      transition: "sealed",
      at,
    });
    // A success outcome proves the tree gone by construction; a failed close reports its state.
    if (gone) {
      appendEpisodeTransition(db, {
        factoryId,
        wakeId,
        attempt: EPISODE_ATTEMPT,
        transition: "reclaimed",
        at,
      });
    }
    const hostAuth = !result.ok && result.code === "HOST_AUTH_UNAVAILABLE";
    if (!result.ok) alarm(`wake turn failed: ${result.code}: ${redact(result.message)}`, factoryId);
    if (!gone) {
      latched = true;
      alarm(`wake reclaim unproven: ${state}`, factoryId);
    }
    appendArchiveEntry(db, {
      factoryId,
      wakeId,
      attempt: EPISODE_ATTEMPT,
      kind: "outcome",
      occurredAt: at,
      text: result.ok && gone ? OUTCOME_SEALED : OUTCOME_UNSUCCESSFUL,
    });

    if (result.ok) {
      if (gone) {
        publish({ factoryId, cellId, status: "sealed" });
        return { status: "sealed" };
      }
      publish({ factoryId, cellId, status: "unsuccessful", reason: "unreclaimed" });
      return { status: "unsuccessful", reason: "unreclaimed" };
    }
    if (hostAuth) {
      publish({ factoryId, cellId, status: "aborted", reason: "HOST_AUTH_UNAVAILABLE" });
      return { status: "aborted", reason: "HOST_AUTH_UNAVAILABLE" };
    }
    if (!gone) {
      publish({ factoryId, cellId, status: "unsuccessful", reason: "unreclaimed" });
      return { status: "unsuccessful", reason: "unreclaimed" };
    }
    publish({ factoryId, cellId, status: "unsuccessful", reason: "turn-failed" });
    return { status: "unsuccessful", reason: "turn-failed" };
  };

  const drain = (): void => {
    if (draining !== undefined) return;
    const run = (async () => {
      for (;;) {
        const item = queue.shift();
        if (item === undefined) return;
        playing += 1;
        try {
          item.settle(
            stopped ? refuse(item, "hub-stopping") : latched ? refuse(item, "unreclaimed") : await play(item),
          );
        } catch (cause) {
          item.reject(cause);
        } finally {
          playing -= 1;
        }
      }
    })();
    draining = run.then(() => {
      // Release the slot before the final emptiness check: a wake queued from the settling episode's
      // continuation runs after this drain returned, so it must start a new drain, not find a stale owner.
      draining = undefined;
      if (queue.length > 0) drain();
    });
  };

  const clearDeferral = (factoryId: FactoryId): void => {
    const timer = deferralTimers.get(factoryId);
    if (timer === undefined) return;
    clearTimer(timer);
    deferralTimers.delete(factoryId);
  };

  /** That factory's resident has released the slot: its deferred wakes join the drain in claim order. */
  const releaseDeferred = (factoryId: FactoryId): void => {
    clearDeferral(factoryId);
    const items = deferred.get(factoryId);
    if (items === undefined) return;
    deferred.delete(factoryId);
    queue.push(...items);
    drain();
  };

  /** Another seal of that factory's resident is the safe boundary; a turn inside its admission goes first. */
  const residentReclaimed = (factoryId: FactoryId): void => {
    if ((admittingTurns.get(factoryId) ?? 0) > 0) return;
    releaseDeferred(factoryId);
  };

  const expire = async (factoryId: FactoryId): Promise<void> => {
    const pending = deferred.get(factoryId);
    if (stopped || pending === undefined || pending.length === 0) return;
    const oldest = pending[0];
    if (oldest === undefined) return;
    const target = residentFor(factoryId);
    if (target.isOpen()) {
      if (draining !== undefined) {
        // Another factory's wake already owns the drain, so handing this claim over now would let
        // a human replacement admission register its wait first and keep the slot past the
        // deadline. Keep the claim deferred and preempt that replacement at its first turn
        // boundary instead; its reclaim releases the overdue wake.
        expiredClaims.set(factoryId, oldest.claim.wakeId);
      } else {
        // Hand the claim to the drain before sealing: its launch queues behind the resident's hold
        // but ahead of a human admission that has not opened its replacement episode yet, so an
        // expired wake keeps the next slot instead of yielding to that admission.
        releaseDeferred(factoryId);
      }
      // Sealing waits for the turn boundary, so a human turn in flight always ends first.
      try {
        await target.seal("deferral-expired");
      } catch (cause) {
        reportFailure("resident deferral seal failed", cause);
      }
      return;
    }
    // stop() voids the queue itself; a raced expiry must not hand a voided wake to the drain.
    if (stopped) return;
    if ((admittingTurns.get(factoryId) ?? 0) > 0) {
      // No episode to seal and the human admission already owns the next launch position: releasing
      // to the drain would spend the deadline behind that admission. Keep the claim's preemption
      // and honor it at the replacement episode's first turn boundary.
      expiredClaims.set(factoryId, oldest.claim.wakeId);
      return;
    }
    releaseDeferred(factoryId);
  };

  const armDeferral = (factoryId: FactoryId): void => {
    if (deferralTimers.has(factoryId)) return;
    const oldest = deferred.get(factoryId)?.[0];
    if (oldest === undefined) return;
    const remaining = oldest.queuedAt + deferralBoundMs - now();
    const timer = setTimer(() => {
      deferralTimers.delete(factoryId);
      const running = expire(factoryId)
        .catch((cause) => {
          reportFailure("resident deferral expiry failed", cause);
        })
        .finally(() => {
          expiring.delete(running);
        });
      expiring.add(running);
    }, remaining > 0 ? remaining : 0);
    deferralTimers.set(factoryId, timer);
  };

  const service: ForemanEpisodeService = {
    wake(input: WakeInput): Promise<WakeResult> {
      // A stopped service may already be behind the store's close, so it refuses before the
      // claim: the insert-once claim is not spent, and no transition or Archive row is written.
      if (stopped) {
        publish({ factoryId: input.factoryId, cellId: input.cellId, status: "unsuccessful", reason: "hub-stopping" });
        return Promise.resolve({ status: "unsuccessful", reason: "hub-stopping" });
      }
      // Trusted tenancy is resolved before the claim: a refusal spends no claim, writes no row and
      // starts no session or prompt.
      const resolved = contextFor?.(input.factoryId);
      if (resolved !== undefined && !resolved.ok) {
        publish({ factoryId: input.factoryId, cellId: input.cellId, status: "refused", reason: "unavailable" });
        return Promise.resolve({ status: "refused", reason: "unavailable" });
      }
      const wakeId = `cell.ready:${input.cellId}`;
      const claimed = claimWake(db, {
        factoryId: input.factoryId,
        wakeId,
        snapshot: JSON.stringify({ standing: FOREMAN_STANDING }),
      });
      if (claimed.outcome === "duplicate") {
        publish({ factoryId: input.factoryId, cellId: input.cellId, status: "duplicate" });
        return Promise.resolve({ status: "duplicate" });
      }
      // The claim owns the opening record: a wake refused later still shows it opened then refused.
      const openedAt = timestamp();
      appendEpisodeTransition(db, {
        factoryId: input.factoryId,
        wakeId,
        attempt: EPISODE_ATTEMPT,
        transition: "opened",
        at: openedAt,
      });
      const opening = appendArchiveEntry(db, {
        factoryId: input.factoryId,
        wakeId,
        attempt: EPISODE_ATTEMPT,
        kind: "event",
        occurredAt: openedAt,
        text: EVENT_TEXT,
      });
      return new Promise<WakeResult>((settle, reject) => {
        const item: QueuedWake = {
          input,
          claim: claimed.claim,
          openingSequence: opening.sequence,
          settle,
          reject,
        };
        // An open resident owns that factory's child. So does a factory with older deferred wakes
        // still waiting for a human admission to settle: without an open episode in the gap after
        // its reclaim, a later wake would drain ahead of them and reverse the claim order.
        if (residents.get(input.factoryId)?.isOpen() === true || deferred.has(input.factoryId)) {
          const entry: DeferredWake = { ...item, queuedAt: now() };
          const items = deferred.get(input.factoryId);
          if (items === undefined) deferred.set(input.factoryId, [entry]);
          else items.push(entry);
          armDeferral(input.factoryId);
          return;
        }
        queue.push(item);
        drain();
      });
    },
    inFlight(): number {
      let deferredCount = 0;
      for (const items of deferred.values()) deferredCount += items.length;
      let openResidents = 0;
      for (const episode of residents.values()) if (episode.isOpen()) openResidents += 1;
      return queue.length + playing + deferredCount + admissions.size + openResidents;
    },
    turnActive(): boolean {
      for (const episode of residents.values()) if (episode.state().inFlight) return true;
      return false;
    },
    async stop(): Promise<void> {
      stopped = true;
      // A deferred wake is never swapped to a prompt after stop: it is refused like a queued one.
      for (const factoryId of [...deferralTimers.keys()]) clearDeferral(factoryId);
      // Each marked claim spends its own preemption through the hub-stopping refusal below.
      for (const [factoryId, items] of [...deferred.entries()]) {
        deferred.delete(factoryId);
        for (const item of items) item.settle(refuse(item, "hub-stopping"));
      }
      // Every resident stops admitting before any of them is awaited; each drain settles the
      // admission it owns, including a session open already granted but never used.
      await Promise.all(
        [...residents.values()].map(async (target) => {
          try {
            await target.drain();
          } catch (cause) {
            reportFailure("resident episode drain failed", cause);
          }
        }),
      );
      active?.abort();
      activeSession?.cancel();
      // Every expiry already sealing its resident must settle before stop resolves.
      while (expiring.size > 0) await Promise.all([...expiring]);
      // An admission released by the closed slot still owns its cleanup rows.
      while (admissions.size > 0) {
        await Promise.all([...admissions].map((admission) => admission.then(() => undefined, () => undefined)));
      }
      // The active episode settles through the run's own outcome; queued wakes are refused by drain.
      while (draining !== undefined) await draining;
    },
  };

  service.turn = async (input) => {
    if (stopped) return { status: "refused", reason: "hub-stopping" };
    await ensureRecovered();
    if (stopped) return { status: "refused", reason: "hub-stopping" };
    const resident = residentFor(input.factoryId);
    if (latched) return { status: "refused", reason: "latched" };
    admittingTurns.set(input.factoryId, (admittingTurns.get(input.factoryId) ?? 0) + 1);
    const admission = resident.submit({ turnId: input.turnId, text: input.text });
    admissions.add(admission);
    try {
      return await admission;
    } finally {
      admissions.delete(admission);
      const left = (admittingTurns.get(input.factoryId) ?? 1) - 1;
      if (left > 0) admittingTurns.set(input.factoryId, left);
      else {
        admittingTurns.delete(input.factoryId);
        const current = residentFor(input.factoryId);
        if (current.isOpen()) {
          // An expiry that fired during this admission keeps its claim: preempt the replacement
          // episode at its first turn boundary instead of leaving the wake without a deadline.
          // The marker belongs to that claim until it launches or is refused.
          if (expiredClaims.has(input.factoryId)) {
            void current.seal("deferral-expired").catch((cause) => {
              reportFailure("resident deferral seal failed", cause);
              releaseDeferred(input.factoryId);
            });
          }
        } else {
          // An admission that ended without an episode is a safe boundary the reclaim hook missed.
          releaseDeferred(input.factoryId);
        }
      }
    }
  };
  service.conversationState = async (factoryId) => {
    await ensureRecovered();
    return residents.get(factoryId)?.state() ?? { inFlight: false, humanSequence: null };
  };
  service.cancelTurn = async (factoryId) => {
    const resident = residents.get(factoryId);
    if (resident === undefined) return;
    await resident.cancelTurn();
  };
  service.advertisedModels = async (factoryId) => {
    const resident = residents.get(factoryId);
    if (resident?.advertisedModels === undefined) {
      return { ok: false, code: "UNSUPPORTED", message: "no open session advertises models for this factory" };
    }
    return resident.advertisedModels();
  };
  service.currentModel = async (factoryId) => {
    const resident = residents.get(factoryId);
    if (resident?.currentModel === undefined) {
      return { ok: false, code: "UNSUPPORTED", message: "no open session reports its current model for this factory" };
    }
    return resident.currentModel();
  };

  return service;
}
