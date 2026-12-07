/**
 * Per-factory composition of the MCP carrier: the attempt-scoped ready directory and launch
 * environment, the readiness gate, and the one durable carrier-unavailable outcome. Tool business
 * logic stays in the Plan 32 core; this module only composes the channel.
 */
import {
  recordAlarm,
  type AlarmProjection,
  type FactoryNotepadDb,
  type FactoryRuntimeContext,
} from "@mstar-factory/node";
import {
  createAttemptReadyDir,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_TOOL_NAME,
  READINESS_WAIT_MS,
  acceptReadyReceipt,
  monotonicNs,
  readAttemptAnchorNs,
  readLandingNs,
  readReadyReceipt,
  type ReceiptExpectation,
  type ReceiptVerdict,
} from "./factory-mcp/readiness.ts";

/** The operator copy the aborted outcome carries when the alarm is durable. */
export const CARRIER_UNAVAILABLE_OUTCOME =
  "The factory action carrier is unavailable. No action was taken and no model request was sent. An operator alarm has been recorded.";
/** The same outcome when persistence failed: it never claims the accepted one-alarm path. */
export const CARRIER_UNAVAILABLE_OUTCOME_NO_ALARM =
  "The factory action carrier is unavailable. No action was taken and no model request was sent. The operator alarm could not be durably recorded.";

/** What one launch needs: the exact entrypoint, the attempt directory, and the receipt it must produce. */
export interface CarrierLaunch {
  readonly mcpEntry: string;
  readonly readyDir: string;
  readonly expected: ReceiptExpectation;
}

export interface CarrierAttempt extends CarrierLaunch {
  readonly attemptId: string;
}

/** The product-visible outcome of a post-claim, pre-provider readiness failure. */
export interface CarrierUnavailableOutcome {
  readonly outcome: "aborted";
  readonly reason: "carrier-unavailable";
  readonly actionTaken: false;
  readonly providerRequested: false;
  readonly alarm: AlarmProjection | null;
  readonly message: string;
}

export interface FactoryCarrier {
  /** Creates the attempt directory and its `attempt.json`; a failure is the caller's readiness failure. */
  attempt(attemptId: string): CarrierAttempt;
  /** Records one deduplicated `CARRIER_UNAVAILABLE` alarm for the attempt. */
  unavailable(attemptId: string): CarrierUnavailableOutcome;
}

export interface FactoryCarrierOptions {
  readonly context: FactoryRuntimeContext;
  readonly db: FactoryNotepadDb;
  /** Absolute path to the Hub-owned MCP server entrypoint. */
  readonly mcpEntry: string;
}

export function createFactoryCarrier(options: FactoryCarrierOptions): FactoryCarrier {
  const { context, db, mcpEntry } = options;
  const expected = (attemptId: string): ReceiptExpectation => ({
    factoryId: context.factoryId,
    attemptId,
    serverName: MCP_SERVER_NAME,
    protocolVersion: MCP_PROTOCOL_VERSION,
    tools: [MCP_TOOL_NAME],
  });
  return {
    attempt(attemptId) {
      return {
        attemptId,
        mcpEntry,
        readyDir: createAttemptReadyDir(context.factoryDir, attemptId),
        expected: expected(attemptId),
      };
    },
    unavailable(attemptId) {
      try {
        const recorded = recordAlarm(db, {
          factoryId: context.factoryId,
          source: { code: "CARRIER_UNAVAILABLE", attemptId },
        });
        if (recorded.ok) {
          return {
            outcome: "aborted",
            reason: "carrier-unavailable",
            actionTaken: false,
            providerRequested: false,
            alarm: recorded.value.alarm,
            message: CARRIER_UNAVAILABLE_OUTCOME,
          };
        }
      } catch {
        // Unconfirmed persistence takes the no-alarm copy below.
      }
      return noAlarmOutcome();
    },
  };
}

/** The outcome a caller uses when no carrier composition exists to record the alarm. */
export function noAlarmOutcome(): CarrierUnavailableOutcome {
  return {
    outcome: "aborted",
    reason: "carrier-unavailable",
    actionTaken: false,
    providerRequested: false,
    alarm: null,
    message: CARRIER_UNAVAILABLE_OUTCOME_NO_ALARM,
  };
}

/** The one outcome helper both channels use; a missing carrier can only report unconfirmed persistence. */
export function carrierUnavailable(
  carrier: FactoryCarrier | undefined,
  attemptId: string,
): CarrierUnavailableOutcome {
  return carrier?.unavailable(attemptId) ?? noAlarmOutcome();
}

/**
 * Waits for the attempt's exact receipt. A stale attempt directory was reset by the Hub before
 * launch, so only this attempt's server can write the accepted file. Cancellation, a dead channel,
 * and the launch-relative deadline are terminal: a matching receipt first seen after any of them
 * cannot reopen admission. `timeoutMs: 0` is an explicit single immediate check, used to read the
 * current state without waiting.
 *
 * A receipt first observed at the bound is still admitted when it proves timely arrival: the
 * writer's landing proof (`mcp-landed.json`, sampled from `process.hrtime` on the same host only
 * after the atomic link published the receipt) must fall inside the budget. The budget and its
 * anchor are the caller's: `budgetMs` measures the whole factory budget from the attempt's launch
 * anchor in `attempt.json` (the SDK channel, where `initialize` spends the same budget), while its
 * absence measures this wait from its own monotonic start (the headless channel). Neither the wall
 * clock nor a filesystem timestamp takes part, so a stepped clock cannot change the verdict, and a
 * missing, partial or foreign proof fails closed.
 */
export async function awaitReadyReceipt(input: {
  readonly readyDir: string;
  readonly expected: ReceiptExpectation;
  readonly timeoutMs?: number;
  /**
   * The absolute local deadline in `performance.now()` units. A channel that already spent part of
   * its budget before waiting passes the shared deadline instead of a fresh timeout.
   */
  readonly deadlineAt?: number;
  /**
   * The whole factory budget the landing proof is measured against, from the attempt's launch
   * anchor. Omitted, the proof is measured from this wait's own monotonic start.
   */
  readonly budgetMs?: number;
  readonly pollMs?: number;
  readonly signal?: AbortSignal;
  /** The channel died (child exited or the wire latched): stop waiting on a receipt that cannot come. */
  readonly stop?: () => boolean;
  /** The receipt read; the controlled-clock seam defaults to the file read. */
  readonly readReceipt?: (readyDir: string) => unknown;
  /** The proof clock; the controlled-clock seam defaults to the host's `process.hrtime`. */
  readonly nowNs?: () => bigint;
}): Promise<ReceiptVerdict> {
  const timeoutMs = input.timeoutMs ?? READINESS_WAIT_MS;
  const pollMs = input.pollMs ?? 50;
  const readReceipt = input.readReceipt ?? readReadyReceipt;
  const immediate = input.deadlineAt === undefined && timeoutMs <= 0;
  // `performance.now()` is monotonic: a wall-clock jump cannot extend the admission bound.
  const deadline = input.deadlineAt ?? performance.now() + Math.max(0, timeoutMs);
  // Sub-millisecond remainders from the caller's own budget are floored, never rounded up.
  const budgetNs = BigInt(Math.max(0, Math.floor(input.budgetMs ?? timeoutMs))) * 1_000_000n;
  // A local wait is anchored where it starts; a launch-wide budget is anchored in `attempt.json`.
  const localAnchorNs = input.budgetMs === undefined ? (input.nowNs ?? monotonicNs)() : null;
  for (;;) {
    if (input.signal?.aborted === true) return { ok: false, reason: "cancelled" };
    if (input.stop?.() === true) return { ok: false, reason: "stopped" };
    const verdict = acceptReadyReceipt(readReceipt(input.readyDir), input.expected);
    // Sampled after the read: a read that stalls past the bound must not be judged by an earlier
    // sample, or a receipt linked after the deadline would still look timely.
    const seenAt = performance.now();
    if (verdict.ok) {
      // Observed inside the window: the observation itself proves timely arrival.
      if (immediate || seenAt < deadline) return verdict;
      // First observed at or past the bound: only the post-link landing proof admits it, and only
      // when that landing falls inside the caller's budget counted from that budget's own anchor.
      const anchorNs = localAnchorNs ?? readAttemptAnchorNs(input.readyDir);
      const landedNs = readLandingNs(input.readyDir, input.expected);
      const landedInBudget =
        anchorNs !== null && landedNs !== null && landedNs >= anchorNs && landedNs - anchorNs <= budgetNs;
      return landedInBudget ? verdict : { ok: false, reason: "expired" };
    }
    if (immediate) return verdict;
    if (seenAt >= deadline) return { ok: false, reason: "expired" };
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, deadline - seenAt)));
  }
}
