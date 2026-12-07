/**
 * Per-factory composition of the MCP carrier: the attempt-scoped ready directory and launch
 * environment, the dual-proof readiness gate, the cached-resident health check, and the one durable
 * carrier-unavailable outcome. Tool business logic stays in the Plan 32 core; this module only
 * composes the channel.
 */
import {
  recordAlarm,
  type AlarmProjection,
  type FactoryNotepadDb,
  type FactoryRuntimeContext,
} from "@mstar-factory/node";
import {
  acceptCarrierReady,
  awaitCarrierReady,
  attemptReadyDir,
  createAttemptReadyDir,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_TOOL_NAME,
  type ReceiptExpectation,
  type ReceiptVerdict,
} from "./factory-mcp/readiness.ts";

/** The operator copy the aborted outcome carries when the alarm is durable. */
export const CARRIER_UNAVAILABLE_OUTCOME =
  "The factory action carrier is unavailable. No action was taken and no model request was sent. An operator alarm has been recorded.";
/** The same outcome when persistence failed: it never claims the accepted one-alarm path. */
export const CARRIER_UNAVAILABLE_OUTCOME_NO_ALARM =
  "The factory action carrier is unavailable. No action was taken and no model request was sent. The operator alarm could not be durably recorded.";

/** The trusted paths one factory's DSH child receives; the profile row's name and args come from here. */
export interface FactoryCarrierEnv {
  /** The Hub-owned MCP server entrypoint the stdio row launches. */
  readonly mcpEntry: string;
  /** The Hub-owned DSH plugin entrypoint the profile row names. */
  readonly pluginEntry: string;
  /** The pinned `@deepseek-ai/dsh-mcp-client` root entry the plugin imports. */
  readonly mcpClientEntry: string;
  /** The attempt-scoped readiness directory. */
  readonly readyDir: string;
}

/** What one launch needs: the trusted paths, the attempt directory, and the receipts it must produce. */
export interface CarrierLaunch extends FactoryCarrierEnv {
  readonly attemptId: string;
  readonly expected: ReceiptExpectation;
}

export interface CarrierAttempt extends CarrierLaunch {
  readonly attemptId: string;
}

/** Synchronous carrier health of one cached resident: both proofs valid and no closed receipt. */
export interface CarrierHealth {
  readonly attemptId: string;
  /** False when either ready proof is absent/mismatched or a matching closed receipt exists. */
  ready(): boolean;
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
  /** Creates the attempt directory and resets every receipt; a failure is the caller's readiness failure. */
  attempt(attemptId: string): CarrierAttempt;
  /** Records one deduplicated `CARRIER_UNAVAILABLE` alarm for the attempt. */
  unavailable(attemptId: string): CarrierUnavailableOutcome;
  /**
   * Records the same deduplicated alarm without constructing a pre-provider outcome: the
   * between-turn disconnect already spent a provider request, so its refusal copy must not be reused.
   */
  recordUnavailableAlarm(attemptId: string): AlarmProjection | null;
  /** Reads both ready proofs and the closed receipt; used to gate a cached resident before a claim. */
  health(attemptId: string): CarrierHealth;
}

export interface FactoryCarrierOptions {
  readonly context: FactoryRuntimeContext;
  readonly db: FactoryNotepadDb;
  /** Absolute path to the Hub-owned MCP server entrypoint. */
  readonly mcpEntry: string;
  /** Absolute path to the Hub-owned DSH plugin entrypoint. */
  readonly pluginEntry: string;
  /** Absolute path to the pinned MCP client root entrypoint. */
  readonly mcpClientEntry: string;
}

export function createFactoryCarrier(options: FactoryCarrierOptions): FactoryCarrier {
  const { context, db, mcpEntry, pluginEntry, mcpClientEntry } = options;
  const expected = (attemptId: string): ReceiptExpectation => ({
    factoryId: context.factoryId,
    attemptId,
    serverName: MCP_SERVER_NAME,
    protocolVersion: MCP_PROTOCOL_VERSION,
    tools: [MCP_TOOL_NAME],
  });
  const alarm = (attemptId: string): AlarmProjection | null => {
    try {
      const recorded = recordAlarm(db, {
        factoryId: context.factoryId,
        source: { code: "CARRIER_UNAVAILABLE", attemptId },
      });
      return recorded.ok ? recorded.value.alarm : null;
    } catch {
      return null;
    }
  };
  return {
    attempt(attemptId) {
      return {
        attemptId,
        mcpEntry,
        pluginEntry,
        mcpClientEntry,
        readyDir: createAttemptReadyDir(context.factoryDir, attemptId),
        expected: expected(attemptId),
      };
    },
    unavailable(attemptId) {
      const recorded = alarm(attemptId);
      if (recorded === null) return noAlarmOutcome();
      return {
        outcome: "aborted",
        reason: "carrier-unavailable",
        actionTaken: false,
        providerRequested: false,
        alarm: recorded,
        message: CARRIER_UNAVAILABLE_OUTCOME,
      };
    },
    recordUnavailableAlarm: (attemptId) => alarm(attemptId),
    health(attemptId) {
      const receiptExpected = expected(attemptId);
      return {
        attemptId,
        // Read-only: health must never reset or create the attempt directory.
        ready: () => acceptCarrierReady(attemptReadyDir(context.factoryDir, attemptId), receiptExpected).ok,
      };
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
 * Waits for the attempt's dual ready proof. A stale attempt directory was reset by the Hub before
 * launch, so only this attempt's own processes can write the accepted files. Cancellation, a dead
 * channel, the launch-relative deadline, and a closed receipt are terminal; a proof first observed at
 * the bound is admitted only by its post-link landing proof, and that verdict carries
 * `admittedAfterDeadline` so the caller does not discard it by rechecking the same bound. The caller
 * passes the whole factory budget when it already spent part of it before waiting.
 */
export async function awaitCarrierReceipt(input: {
  readonly readyDir: string;
  readonly expected: ReceiptExpectation;
  readonly timeoutMs?: number;
  readonly pollMs?: number;
  readonly signal?: AbortSignal;
  /** The channel died (child exited or the wire latched): stop waiting on a proof that cannot come. */
  readonly stop?: () => boolean;
  /** The one launch-relative admission bound the caller will also recheck at handoff. */
  readonly deadline?: number;
  /**
   * The whole factory budget the landing proofs are measured against, from the attempt's launch
   * anchor. Omitted, the proofs are measured from this wait's own monotonic start.
   */
  readonly budgetMs?: number;
  /** The proof clock; the controlled-clock seam defaults to the host's `process.hrtime`. */
  readonly nowNs?: () => bigint;
  /** The admission read; the stalled-read seam defaults to the dual-proof gate. */
  readonly readCarrier?: () => ReceiptVerdict;
}): Promise<ReceiptVerdict> {
  return awaitCarrierReady(input);
}
