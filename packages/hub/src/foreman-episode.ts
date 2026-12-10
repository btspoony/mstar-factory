/**
 * The headless episode service: one wake claim, one working-set admission, one supervised dsh
 * child and one ordered Archive record set per episode (`#headless-episode-runtime-contract`).
 */
import {
  appendArchiveEntry,
  appendEpisodeTransition,
  claimWake,
  replayProjection,
  type CellId,
  type FactoryId,
  type FactoryRuntimeContext,
  type LeaseDb,
  type Result,
  type WakeClaim,
} from "@mstar-factory/node";
import { neutralizeMarkers } from "./dsh/framing.ts";
import { materializeOverlay, overlayArgs, type LaunchComposition } from "./dsh/launch-overlay.ts";
import { redact } from "./dsh/redact.ts";
import type { DshRunner, RunOutcome, RunnerCode } from "./dsh/runner.ts";
import { FOREMAN_STANDING, measureWorkingSet } from "./dsh/working-set.ts";
import {
  carrierUnavailable,
  CARRIER_UNAVAILABLE_OUTCOME,
  CARRIER_UNAVAILABLE_OUTCOME_NO_ALARM,
  noAlarmOutcome,
  type CarrierAttempt,
  type CarrierUnavailableOutcome,
  type FactoryCarrier,
} from "./factory-carrier.ts";
import { createChildLease, type ChildLease } from "./foreman-child-lease.ts";
import {
  createRestartRecovery,
  EPISODE_BOUNDS,
  type ResidentEpisode,
  type TurnAdmission,
} from "./foreman-resident.ts";

/** The bound phase0.ts:990 already runs a headless one-shot under. */
export const EPISODE_DEADLINE_MS = 120_000;

export const EPISODE_ATTEMPT = 1;
/** The presentation contract's controlled copy; the only Archive `text` the factory writes itself. */
export const EVENT_TEXT = "cell.ready → episode opened";
export const OUTCOME_SEALED = "episode sealed (process exit), child reclaimed";
export const OUTCOME_REFUSED = "episode refused before process start";
export const OUTCOME_UNSUCCESSFUL = "episode ended without a clean seal/reclaim outcome";
/** A human turn that was admitted and then ended without a reply. */
export const OUTCOME_TURN_ABORTED = "human turn ended without a reply";
/** The post-claim carrier failure's product-visible outcome; the carrier module owns both copies. */
export const OUTCOME_CARRIER_UNAVAILABLE = CARRIER_UNAVAILABLE_OUTCOME;
export const OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM = CARRIER_UNAVAILABLE_OUTCOME_NO_ALARM;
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

export type WakeRefusal = "unmeasurable" | "over-bound" | "carrier-unavailable";
export type EpisodeReason =
  | "completed" // runner ok, final frame present, reason.kind === "completed"
  | "no-final" // runner ok but the stdout carries no final frame
  | "incomplete" // a final frame whose reason.kind is not "completed"
  | "runner-failed" // RunOutcome.ok === false
  | "carrier-unavailable" // no readiness receipt was accepted before the task input
  | "child-unreclaimed" // descendants reported alive or unverified
  | "hub-stopping"; // a queued wake refused by stop()

export interface WakeInput {
  readonly factoryId: FactoryId;
  readonly cellId: CellId;
  readonly event: "cell.ready";
}
export type WakeResult =
  | { readonly status: "duplicate" }
  | { readonly status: "refused"; readonly reason: WakeRefusal }
  | { readonly status: "aborted"; readonly reason: "carrier-unavailable" }
  | { readonly status: "sealed" }
  | { readonly status: "unsuccessful"; readonly reason: EpisodeReason };

export interface ForemanEpisodeEvent {
  readonly factoryId: FactoryId;
  readonly cellId: CellId;
  readonly status: WakeResult["status"];
  readonly reason?: WakeRefusal | EpisodeReason;
}

export interface ForemanEpisodeDeps {
  /** The Hub's lease db: every P18 operation takes it first and opens nothing. */
  readonly db: LeaseDb;
  readonly runner: DshRunner;
  readonly headlessArgs: readonly string[];
  /** The one owner of the factory's `dsh` child; defaults to a lease this service alone holds. */
  readonly lease?: ChildLease;
  /** Timestamp seam; production is `Date.now`. */
  readonly now?: () => number;
  readonly emit?: (event: ForemanEpisodeEvent) => void;
  /** The resident episode of a factory; built on first use and drained by `stop()`. */
  readonly resident?: (factoryId: FactoryId) => ResidentEpisode | undefined;
  /** The per-factory carrier composition: attempt directory, launch env, and the durable failure alarm. */
  readonly carrierFor?: (factoryId: FactoryId) => FactoryCarrier | undefined;
  /**
   * Static carrier prerequisites for a headless wake and the composition admission validated for
   * it: the MCP entrypoint is accessible and the headless contract is valid. Evaluated before the
   * claim, never cached, and the returned bytes are the ones the launch loads.
   */
  readonly headlessLaunch?: () => LaunchComposition | undefined;
  /** The alarm observer the residents use; shared restart recovery reports a survivor through it. */
  readonly onAlarm?: (reason: string) => void;
  /**
   * Resolves the trusted factory context before any claim. A refusal is pre-admission: no claim,
   * transition, Archive row, child launch, or prompt follows.
   */
  readonly contextFor?: (factoryId: FactoryId) => Result<FactoryRuntimeContext>;
  /** How long a wake defers behind an open resident episode; defaults to the measured seed. */
  readonly deferralBoundMs?: number;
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
  /** The human turn entry; absent when no resident target is wired. */
  turn?(input: { readonly factoryId: FactoryId; readonly turnId: string; readonly text: string }): Promise<TurnAdmission>;
  /** The resident conversation's turn; absent when no resident target is wired. */
  conversationState?(factoryId: FactoryId): { readonly inFlight: boolean; readonly humanSequence: number | null };
  /** Refuses every queued wake before process start, drains every resident, aborts the owned child and waits for its result. */
  stop(): Promise<void>;
}

type Verdict =
  | { readonly completed: true; readonly replyText: string }
  | { readonly completed: false; readonly reason: EpisodeReason };

/** The launch refusals that are definitive before any task input exists. Cancellation is not one. */
const PRE_PROVIDER_LAUNCH_FAILURES: Readonly<Partial<Record<RunnerCode, true>>> = {
  HOME_CHANGED: true,
  LAUNCH_FAILED: true,
};

/** The last `final` event of a `--json` run; null when the stream never closed (phase0's rule). */
function finalFrame(stdout: string): Record<string, unknown> | null {
  let final: Record<string, unknown> | null = null;
  for (const line of stdout.split("\n")) {
    if (line.trim().length === 0) continue;
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      continue;
    }
    if (frame !== null && typeof frame === "object" && "type" in frame && frame.type === "final") {
      // Parsed JSON at the protocol boundary; the pinned dsh frame owns this shape.
      final = frame as Record<string, unknown>;
    }
  }
  return final;
}

/** Protocol evidence decides the outcome; the runner's own diagnostics never take part. */
function classify(outcome: RunOutcome, carrierAttempt: boolean): Verdict {
  if (!outcome.ok) {
    // No task input was written, so a carrier launch refusal is the post-claim pre-provider
    // carrier failure, not a run failure. A launched tree that survived stays child-unreclaimed.
    if (outcome.code === "CARRIER_UNAVAILABLE") return { completed: false, reason: "carrier-unavailable" };
    if (carrierAttempt && outcome.descendants === undefined && PRE_PROVIDER_LAUNCH_FAILURES[outcome.code] === true) {
      return { completed: false, reason: "carrier-unavailable" };
    }
    return {
      completed: false,
      reason: outcome.descendants === undefined ? "runner-failed" : "child-unreclaimed",
    };
  }
  const frame = finalFrame(outcome.stdout);
  if (frame === null) return { completed: false, reason: "no-final" };
  const reason = frame["reason"];
  const kind = reason !== null && typeof reason === "object" && "kind" in reason ? reason.kind : undefined;
  if (kind !== "completed") return { completed: false, reason: "incomplete" };
  return { completed: true, replyText: typeof frame["text"] === "string" ? frame["text"] : "" };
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

type RefusalReason = WakeRefusal | "hub-stopping" | "child-unreclaimed";

interface QueuedWake {
  readonly input: WakeInput;
  readonly claim: WakeClaim;
  /** The opening event's sequence: the replay cutoff for this episode's input. */
  readonly openingSequence: number;
  /** Resolved before the claim; the child receives exactly this tenancy. */
  readonly context?: FactoryRuntimeContext;
  /** The composition admission validated before the claim; the launch loads exactly these bytes. */
  readonly launch?: LaunchComposition;
  readonly settle: (result: WakeResult) => void;
  readonly reject: (cause: unknown) => void;
}

interface DeferredWake extends QueuedWake {
  /** Claimed at; the wake's deferral bound is measured from here. */
  readonly queuedAt: number;
}

export function createForemanEpisodeService(deps: ForemanEpisodeDeps): ForemanEpisodeService {
  const { db, runner, headlessArgs, now = Date.now, emit, resident, onAlarm, contextFor, carrierFor, headlessLaunch } =
    deps;
  const lease = deps.lease ?? createChildLease();
  const deferralBoundMs = deps.deferralBoundMs ?? EPISODE_BOUNDS.deferralBoundMs;
  const setTimer =
    deps.setTimer ??
    ((callback: () => void, delayMs: number): unknown => {
      const timer = setTimeout(callback, delayMs);
      // A pending deferral never keeps the Hub's process alive on its own.
      timer.unref?.();
      return timer;
    });
  const clearTimer =
    deps.clearTimer ??
    ((handle: unknown): void => {
      clearTimeout(handle as NodeJS.Timeout);
    });

  /** One resident per factory, built on first use so its restart accounting runs before its first turn. */
  const residents = new Map<FactoryId, ResidentEpisode>();
  // One lease covers every factory, so its recovery runs once for all of them before any launch.
  const recover = createRestartRecovery(db, lease, now, onAlarm);
  const residentFor = (factoryId: FactoryId): ResidentEpisode | undefined => {
    if (resident === undefined) return undefined;
    const cached = residents.get(factoryId);
    if (cached !== undefined) return cached;
    recover();
    const target = resident(factoryId);
    // A refused composition (live claim, transient failure) is never cached: a later admission
    // retries it after expiry or recovery instead of inheriting a permanent refusal.
    if (target === undefined) return undefined;
    // The resident's other seals are the safe boundary a deferred wake waits for.
    target.onReclaimed(() => residentReclaimed(factoryId));
    residents.set(factoryId, target);
    return target;
  };

  const queue: QueuedWake[] = [];
  let draining: Promise<void> | undefined;
  /** Wakes in a launch right now: a drain with an emptied queue still has one playing. */
  let playing = 0;
  let active: AbortController | undefined;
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
    if (reason === "unmeasurable" || reason === "over-bound" || reason === "carrier-unavailable") {
      publish({ factoryId, cellId, status: "refused", reason });
      return { status: "refused", reason };
    }
    publish({ factoryId, cellId, status: "unsuccessful", reason });
    return { status: "unsuccessful", reason };
  };

  const play = async (item: QueuedWake): Promise<WakeResult> => {
    const { factoryId, cellId } = item.input;
    const wakeId = item.claim.wakeId;

    // Settle the previous Hub's open episodes for every factory sharing this lease before this wake
    // can launch. When a resident is wired, its construction runs the same one-shot gate first.
    if (residentFor(factoryId) === undefined) recover();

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

    const hold = lease.tryAcquire() ?? (await lease.acquire());
    if (hold === null) return refuse(item, stopped ? "hub-stopping" : "child-unreclaimed");
    // A hold handed off by the holder's release just before stop() resumes here after stop began.
    if (stopped) {
      hold.release("gone");
      return refuse(item, "hub-stopping");
    }
    // The overdue claim now owns the slot: only its own retained preemption is spent.
    if (expiredClaims.get(factoryId) === wakeId) expiredClaims.delete(factoryId);

    appendEpisodeTransition(db, {
      factoryId,
      wakeId,
      attempt: EPISODE_ATTEMPT,
      transition: "admitted",
      at: timestamp(),
    });

    const attemptId = `${wakeId}:${EPISODE_ATTEMPT}`;
    const carrier = carrierFor?.(factoryId);
    let attempt: CarrierAttempt | undefined;
    let unready: CarrierUnavailableOutcome | undefined;
    // A wired carrier that cannot compose is a readiness failure, never an ungated launch.
    if (carrierFor !== undefined && carrier === undefined) {
      unready = noAlarmOutcome();
    } else if (carrier !== undefined) {
      try {
        attempt = carrier.attempt(attemptId);
      } catch {
        // The attempt directory is the readiness proof's home: no launch without it.
        unready = carrierUnavailable(carrier, attemptId);
      }
    }

    /** One post-claim, pre-provider failure: durable outcome, no reply, no retry, no second child. */
    const abortCarrier = (failure: CarrierUnavailableOutcome): WakeResult => {
      const at = timestamp();
      appendEpisodeTransition(db, { factoryId, wakeId, attempt: EPISODE_ATTEMPT, transition: "sealed", at });
      appendEpisodeTransition(db, { factoryId, wakeId, attempt: EPISODE_ATTEMPT, transition: "reclaimed", at });
      appendArchiveEntry(db, {
        factoryId,
        wakeId,
        attempt: EPISODE_ATTEMPT,
        kind: "outcome",
        occurredAt: at,
        text: failure.message,
      });
      publish({ factoryId, cellId, status: "aborted", reason: "carrier-unavailable" });
      return { status: "aborted", reason: "carrier-unavailable" };
    };

    if (unready !== undefined) {
      hold.release("gone");
      return abortCarrier(unready);
    }

    // The launch loads the bytes admission validated, never the live path: a replacement written
    // while this wake waited for the lease must not become the child's composition. The attempt
    // directory owns the materialized file and its plugin link.
    let args: readonly string[] = headlessArgs;
    if (item.launch !== undefined) {
      const materialized = attempt === undefined ? null : materializeOverlay(item.launch, attempt.readyDir);
      const bound = materialized === null ? null : overlayArgs(headlessArgs, materialized.patch);
      if (bound === null) {
        // Without a bound composition the live overlay would launch unchecked. This is the same
        // post-claim, pre-provider failure as an unproven carrier: no child, one durable outcome,
        // one alarm keyed by the attempt, and a seal/reclaim.
        hold.release("gone");
        return abortCarrier(carrierUnavailable(carrier, attemptId));
      }
      args = bound;
    }

    const controller = new AbortController();
    active = controller;
    let outcome: RunOutcome;
    try {
      outcome = await runner.run(
        {
          args,
          stdin: measure.firstInput,
          deadlineMs: EPISODE_DEADLINE_MS,
          ...(attempt === undefined ? {} : { carrier: attempt }),
          ...(item.context === undefined ? {} : { factoryContext: item.context }),
        },
        controller.signal,
      );
    } catch (cause) {
      // A run that threw proved nothing about the tree: the lease latches like a survivor report.
      hold.release("unverified");
      throw cause;
    } finally {
      active = undefined;
    }
    hold.release(outcome.ok || outcome.descendants === undefined ? "gone" : outcome.descendants);

    const verdict = classify(outcome, attempt !== undefined);
    const carrierFailure =
      !verdict.completed && verdict.reason === "carrier-unavailable"
        ? carrierUnavailable(carrier, attemptId)
        : undefined;
    if (verdict.completed) {
      appendArchiveEntry(db, {
        factoryId,
        wakeId,
        attempt: EPISODE_ATTEMPT,
        kind: "reply",
        occurredAt: timestamp(),
        text: neutralizeMarkers(redact(verdict.replyText)),
      });
    }
    appendEpisodeTransition(db, {
      factoryId,
      wakeId,
      attempt: EPISODE_ATTEMPT,
      transition: "sealed",
      at: timestamp(),
    });
    // A success outcome proves the tree gone by construction; a failure reports it in `descendants`.
    if (outcome.ok || outcome.descendants === undefined) {
      appendEpisodeTransition(db, {
        factoryId,
        wakeId,
        attempt: EPISODE_ATTEMPT,
        transition: "reclaimed",
        at: timestamp(),
      });
    }
    appendArchiveEntry(db, {
      factoryId,
      wakeId,
      attempt: EPISODE_ATTEMPT,
      kind: "outcome",
      occurredAt: timestamp(),
      text: verdict.completed ? OUTCOME_SEALED : (carrierFailure?.message ?? OUTCOME_UNSUCCESSFUL),
    });

    if (verdict.completed) {
      publish({ factoryId, cellId, status: "sealed" });
      return { status: "sealed" };
    }
    if (carrierFailure !== undefined) {
      publish({ factoryId, cellId, status: "aborted", reason: "carrier-unavailable" });
      return { status: "aborted", reason: "carrier-unavailable" };
    }
    publish({ factoryId, cellId, status: "unsuccessful", reason: verdict.reason });
    return { status: "unsuccessful", reason: verdict.reason };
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
            stopped ? refuse(item, "hub-stopping") : lease.latched ? refuse(item, "child-unreclaimed") : await play(item),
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
    if (target !== undefined && target.isOpen()) {
      if (draining !== undefined) {
        // Another factory's wake already owns the drain, so handing this claim over now would let
        // a human replacement admission register its lease wait first and keep the slot past the
        // deadline. Keep the claim deferred and preempt that replacement at its first turn
        // boundary instead; its reclaim releases the overdue wake.
        expiredClaims.set(factoryId, oldest.claim.wakeId);
      } else {
        // Hand the claim to the drain before sealing: its acquire queues behind the resident's own
        // hold but ahead of a human admission that has not opened its replacement episode yet, so an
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
      // No episode to seal and the human admission already owns the next lease position: releasing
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
      // A stopped service may already be behind the lease handle's close, so it refuses before the
      // claim: the insert-once claim is not spent, and no transition or Archive row is written.
      if (stopped) {
        publish({ factoryId: input.factoryId, cellId: input.cellId, status: "unsuccessful", reason: "hub-stopping" });
        return Promise.resolve({ status: "unsuccessful", reason: "hub-stopping" });
      }
      // Static carrier prerequisites and the launch composition are decided before the claim: a
      // missing entrypoint, an invalid contract, or a drifted overlay spends no claim and writes no
      // row, child, or alarm. The validated bytes travel with the wake into the launch.
      const launch = headlessLaunch?.();
      if (headlessLaunch !== undefined && launch === undefined) {
        publish({ factoryId: input.factoryId, cellId: input.cellId, status: "refused", reason: "carrier-unavailable" });
        return Promise.resolve({ status: "refused", reason: "carrier-unavailable" });
      }
      // Trusted tenancy is resolved before the claim: a refusal spends no claim, writes no row and
      // starts no child or prompt.
      const resolved = contextFor?.(input.factoryId);
      if (resolved !== undefined && !resolved.ok) {
        publish({ factoryId: input.factoryId, cellId: input.cellId, status: "refused", reason: "carrier-unavailable" });
        return Promise.resolve({ status: "refused", reason: "carrier-unavailable" });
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
          ...(resolved === undefined ? {} : { context: resolved.value }),
          ...(launch === undefined ? {} : { launch }),
          settle,
          reject,
        };
        // An open resident owns the one child slot. So does a factory with older deferred wakes
        // still waiting for a human admission to settle: without an open episode in the gap after
        // its reclaim, a later wake would drain ahead of them and reverse the claim order.
        if (residentFor(input.factoryId)?.isOpen() === true || deferred.has(input.factoryId)) {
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
    async stop(): Promise<void> {
      stopped = true;
      // A deferred wake is never swapped to a prompt after stop: it is refused like a queued one.
      for (const factoryId of [...deferralTimers.keys()]) clearDeferral(factoryId);
      // Each marked claim spends its own preemption through the hub-stopping refusal below.
      for (const [factoryId, items] of [...deferred.entries()]) {
        deferred.delete(factoryId);
        for (const item of items) item.settle(refuse(item, "hub-stopping"));
      }
      // Close the shared slot's admission before any resident drain: a reclaim released while a
      // resident drains cannot hand a waiting admission a hold it would spend after stop began.
      lease.stop();
      // Every resident stops admitting before any of them is awaited; each drain settles the
      // admission it owns, including a hold already granted but never used.
      await Promise.all(
        [...residents.values()].map(async (target) => {
          try {
            await target?.drain();
          } catch (cause) {
            reportFailure("resident episode drain failed", cause);
          }
        }),
      );
      active?.abort();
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

  if (resident !== undefined) {
    service.turn = async (input) => {
      if (stopped) return { status: "refused", reason: "hub-stopping" };
      // No cached resident means its carrier composition is not available yet; a later admission
      // retries composition after expiry or recovery.
      const target = residentFor(input.factoryId);
      if (target === undefined) return { status: "refused", reason: "carrier-unavailable" };
      admittingTurns.set(input.factoryId, (admittingTurns.get(input.factoryId) ?? 0) + 1);
      const admission = target.submit({ turnId: input.turnId, text: input.text });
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
          if (current?.isOpen() === true) {
            // An expiry that fired during this admission keeps its claim: preempt the replacement
            // episode at its first turn boundary instead of leaving the wake without a deadline.
            // The marker belongs to that claim until it acquires the lease or is refused.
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
    service.conversationState = (factoryId) =>
      residentFor(factoryId)?.state() ?? { inFlight: false, humanSequence: null };
  }

  return service;
}
