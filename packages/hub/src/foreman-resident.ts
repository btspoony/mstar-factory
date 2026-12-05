/**
 * One bounded resident `sdk` episode: the held child lease, the frozen baseline, the admitted
 * turns, the seal rule and restart accounting. The Hub service wires it; the route never does.
 */
import {
  appendArchiveEntry,
  appendEpisodeTransition,
  appendModelCall,
  claimHumanTurn,
  findHumanTurn,
  listArchiveEntries,
  listArchiveTail,
  listOpenEpisodes,
  openEpisode,
  recordEpisodeProcess,
  type FactoryId,
  type HumanTurnClaim,
  type LeaseDb,
} from "@mstar-factory/node";
import { neutralizeMarkers } from "./dsh/framing.ts";
import { composeFirstInput } from "./dsh/layout.ts";
import { treeState, type TreeState } from "./dsh/process.ts";
import { redact } from "./dsh/redact.ts";
import type { PromptOutcome, PromptResult, SdkOpenOutcome, SdkSession } from "./dsh/sdk-runner.ts";
import {
  EPISODE_WORKING_SET_LIMIT_BYTES,
  FOREMAN_STANDING,
  measureEpisodeWorkingSet,
  type EpisodeWorkingSetMeasure,
} from "./dsh/working-set.ts";
import type { ChildLease, ChildLeaseHold } from "./foreman-child-lease.ts";
import { OUTCOME_ROTATED, OUTCOME_TURN_ABORTED, type SealReason } from "./foreman-episode.ts";

/** Seeds, each an inference until the implementing phase's measurement record says otherwise. */
export const EPISODE_BOUNDS = {
  turnDeadlineMs: 300_000,
  idleBoundMs: 600_000,
  deferralBoundMs: 900_000,
  growthBoundBytes: EPISODE_WORKING_SET_LIMIT_BYTES,
  reservedMarginBytes: 32_768,
  tailBudgetBytes: 16_384,
  /** The `launchTree` lifetime guard: an episode-level fuse behind the idle bound; at most `2_147_483_647`. */
  processLifetimeMs: 86_400_000,
  initializeTimeoutMs: 60_000,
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

export type TurnRefusal = "unmeasurable" | "over-bound" | "sdk-unavailable" | "latched" | "hub-stopping";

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
  readonly open: (signal: AbortSignal, onLaunched: (pgid: number) => void) => Promise<SdkOpenOutcome>;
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

/** Builds the holder and runs restart accounting once, before the first `submit`. */
export function createResidentEpisode(deps: ResidentDeps): ResidentEpisode {
  const { db, factoryId, lease, open, assert, now = Date.now, onAlarm } = deps;

  let episode: ResidentState | null = null;
  let inFlight = false;
  let stopping = false;
  let pendingSeal: SealReason | null = null;
  let turn: TurnHandle | null = null;
  let turnAbort: AbortController | null = null;
  let humanSequence: number | null = null;
  let reclaiming: Promise<void> | null = null;
  let unavailableAlarmed = false;
  let openCount = 0;

  const timestamp = (): string => new Date(now()).toISOString();

  const alarm = (reason: string): void => {
    try {
      onAlarm?.(reason);
    } catch {
      // An observer never changes the episode's outcome.
    }
  };

  const refuse = (reason: TurnRefusal): TurnAdmission => ({ status: "refused", reason });

  const humanRows = (episodeId: string): number =>
    listArchiveEntries(db, factoryId).filter((row) => row.wakeId === episodeId && row.kind === "human").length;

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

  const ensureReclaim = (reason: SealReason, proof: TreeState | null = null): Promise<void> => {
    if (reclaiming !== null) return reclaiming;
    const current = episode;
    if (current === null) return Promise.resolve();
    reclaiming = (async () => {
      let state: TreeState = proof ?? "gone";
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
        text: OUTCOME_ROTATED[reason],
      });
      current.hold.release(state);
      episode = null;
      pendingSeal = null;
      reclaiming = null;
      if (state !== "gone" && !current.alarmed) {
        current.alarmed = true;
        alarm(`resident reclaim unproven: ${state}`);
      }
    })();
    return reclaiming;
  };

  const seal = async (reason: SealReason): Promise<void> => {
    if (episode === null) return;
    pendingSeal = reason;
    if (inFlight && turn !== null) await turn.done;
    await ensureReclaim(pendingSeal ?? reason);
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
  ): Promise<void> => {
    writeAborted(state, handle.ordinal, at);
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
      return;
    }

    const code = outcome.ok ? "INCOMPLETE" : outcome.code;
    if (code === "PROMPT_REFUSED" && pendingSeal === null) {
      // A refused prompt leaves the session for the close ladder; the episode stays open.
      writeAborted(state, handle.ordinal, timestamp());
      endTurn(handle);
      return;
    }
    await failTurn(state, handle, session, pendingSeal ?? "turn-failed", timestamp());
  };

  // Restart accounting: an episode whose process outlived the Hub is closed, never adopted.
  for (const orphan of listOpenEpisodes(db, factoryId)) {
    const state: TreeState = orphan.pgid === null ? "gone" : treeState(orphan.pgid);
    const entries = listArchiveEntries(db, factoryId).filter((row) => row.wakeId === orphan.episodeId);
    const unsettled: number[] = [];
    let ordinal = 0;
    let open = 0;
    for (const entry of entries) {
      if (entry.kind === "human") {
        ordinal += 1;
        if (open !== 0) unsettled.push(open);
        open = ordinal;
      } else if (entry.kind === "reply") {
        open = 0;
      }
    }
    if (open !== 0) unsettled.push(open);
    const at = timestamp();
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
      text: OUTCOME_ROTATED.restart,
    });
    if (state !== "gone") {
      // The tree is still there: no later holder may start a second child.
      lease.tryAcquire()?.release(state);
      alarm(`restart reclaim unproven: ${state}`);
    }
  }

  const submit = async (input: { readonly turnId: string; readonly text: string }): Promise<TurnAdmission> => {
    if (stopping) return refuse("hub-stopping");
    if (lease.latched) return refuse("latched");
    if (inFlight) return { status: "busy" };

    // The measure reads the turn as delivered; a marker collision is refused, never rewritten into a pass.
    const candidate = input.text;
    let tail = episode?.tail ?? freshTail();
    let measurement = measure(tail, episode?.admitted ?? [], candidate);
    if (!measurement.ok) return refuse(measurement.refusal);

    if (episode === null && !assert()) {
      if (!unavailableAlarmed) {
        unavailableAlarmed = true;
        alarm("sdk-unavailable");
      }
      return refuse("sdk-unavailable");
    }

    const existing = findHumanTurn(db, { factoryId, turnId: input.turnId });
    if (existing !== undefined) {
      return { status: "duplicate", turnId: input.turnId, humanSequence: existing.humanSequence };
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
        tail = freshTail();
        measurement = measure(tail, [], candidate);
        if (!measurement.ok) return refuse(measurement.refusal);
      }
    }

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
          text: OUTCOME_ROTATED[reason],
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
      ordinal: humanRows(current.episodeId),
      done: handle.promise,
      settle: handle.resolve,
    };
    inFlight = true;
    turn = turnHandle;
    humanSequence = claimed.claim.humanSequence;
    const controller = new AbortController();
    turnAbort = controller;

    let first = false;
    if (current.session === null) {
      const opened = await open(controller.signal, (pgid) => {
        recordEpisodeProcess(db, { factoryId, episodeId: current.episodeId, pgid });
      });
      if (!opened.ok) {
        const reason: SealReason = pendingSeal ?? "turn-failed";
        writeAborted(current, turnHandle.ordinal, timestamp());
        endTurn(turnHandle);
        await ensureReclaim(reason, opened.reclaim.treeState ?? "gone");
        return refuse("sdk-unavailable");
      }
      current.session = opened.session;
      first = true;
    }

    void runTurn(current, turnHandle, current.session, text, input.turnId, controller, first);
    return { status: "admitted", turnId: input.turnId, humanSequence: claimed.claim.humanSequence };
  };

  return {
    submit,
    state: () => ({ inFlight, humanSequence }),
    isOpen: () => episode !== null,
    seal,
    async drain(): Promise<void> {
      stopping = true;
      turnAbort?.abort();
      await seal("drain");
    },
  };
}
