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
 */
export async function awaitReadyReceipt(input: {
  readonly readyDir: string;
  readonly expected: ReceiptExpectation;
  readonly timeoutMs?: number;
  readonly pollMs?: number;
  readonly signal?: AbortSignal;
  /** The channel died (child exited or the wire latched): stop waiting on a receipt that cannot come. */
  readonly stop?: () => boolean;
}): Promise<ReceiptVerdict> {
  const timeoutMs = input.timeoutMs ?? READINESS_WAIT_MS;
  const pollMs = input.pollMs ?? 50;
  const immediate = timeoutMs <= 0;
  // `performance.now()` is monotonic: a wall-clock jump cannot extend the admission bound.
  const deadline = performance.now() + Math.max(0, timeoutMs);
  for (;;) {
    if (input.signal?.aborted === true) return { ok: false, reason: "cancelled" };
    if (input.stop?.() === true) return { ok: false, reason: "stopped" };
    if (!immediate && performance.now() >= deadline) return { ok: false, reason: "expired" };
    const verdict = acceptReadyReceipt(readReadyReceipt(input.readyDir), input.expected);
    if (verdict.ok || immediate) return verdict;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return verdict;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
  }
}
