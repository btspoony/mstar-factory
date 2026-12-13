/**
 * One console-level environment check: it owns the cycle it starts, numbers the attempt through the
 * P53 runner and publishes only the newest attempt's verdict. A new check is a new cycle, so every
 * earlier downstream proof is invalidated by construction.
 */
import { buildEnvironmentGuidance, EXTERNAL_REFERENCE, type ExternalGuidance } from "./external-guidance";
import {
  createHostProofRunner,
  type HostProofEnvelope,
  type HostProofReasonCode,
  type HostProofRunner,
  type HostProofTransport,
} from "./host-proof";
import {
  evaluateExternalNodeProof,
  satisfiesExternalNodeRange,
  type ExternalNodePayload,
  type ExternalNodeStatus,
  type NodeCheckResult,
} from "./node-check";

/** The current pass's opaque native selection; only a verified snapshot carries it. */
export interface VerifiedNodeProof {
  readonly cycleId: string;
  readonly attemptId: number;
  readonly runtimeId: string;
  readonly observedVersion: string;
}

export type NodeControllerStatus = "idle" | "checking" | ExternalNodeStatus;

export interface NodeControllerSnapshot {
  readonly status: NodeControllerStatus;
  readonly cycleId: string;
  readonly attemptId: number;
  /** The node version this attempt observed; for a pair that is the only standalone proof,
   * because `verifiedNode` needs the runtime identity only a complete pair earns. */
  readonly observedVersion: string | null;
  /** What the completed search answered about each executable; absent when it never named it. */
  readonly nodeFound?: boolean;
  readonly dshFound?: boolean;
  /** Present only while the newest attempt is a current pass. */
  readonly verifiedNode?: VerifiedNodeProof;
  readonly code: HostProofReasonCode | null;
  /** A prior pass in this console session: history, never a substitute for the current check. */
  readonly previouslyVerified: boolean;
  readonly guidance: ExternalGuidance | null;
}

/** Whether this check's evidence ticks the Node row: a compatible validated version and, for a
 * missing pair, the search's own answer that node was found. Presence alone is never a tick. */
export function nodeTickEvidence(snapshot: NodeControllerSnapshot): boolean {
  if (snapshot.observedVersion === null || !satisfiesExternalNodeRange(snapshot.observedVersion)) {
    return false;
  }
  return snapshot.status === "verified" || (snapshot.status === "missing" && snapshot.nodeFound === true);
}

export interface ExternalNodeController {
  state(): NodeControllerSnapshot;
  check(): Promise<NodeControllerSnapshot>;
  /** Stops this check only; the host path's external work is not this app's to end. */
  stop(): void;
  /** The live snapshot a hidden console reopens with; never restarts a bounded check. */
  reopenSnapshot(): NodeControllerSnapshot;
}

export interface ExternalNodeControllerOptions {
  /** The proven transport; the controller never names a command, path or shell. */
  readonly transport: HostProofTransport;
  readonly deadlineMs?: number;
  /** Test seam: the attempt deadline timer, as `HostProofOptions.schedule`. */
  readonly schedule?: (fire: () => void, ms: number) => () => void;
  /** One check is one cycle; a new cycle invalidates every earlier downstream proof. */
  readonly newCycleId?: () => string;
  readonly reference?: { readonly node: string; readonly dsh: string };
}

const IDLE: NodeControllerSnapshot = {
  status: "idle",
  cycleId: "",
  attemptId: 0,
  observedVersion: null,
  code: null,
  previouslyVerified: false,
  guidance: null,
};

export function createExternalNodeController(options: ExternalNodeControllerOptions): ExternalNodeController {
  const reference = options.reference ?? EXTERNAL_REFERENCE;
  const newCycleId = options.newCycleId ?? (() => `cycle-${Date.now().toString(36)}-${(cycles += 1)}`);
  let cycles = 0;
  let snapshot: NodeControllerSnapshot = IDLE;
  let active: HostProofRunner<ExternalNodePayload> | null = null;
  /** Only the newest attempt may publish; a late answer settles against an older token. */
  let token = 0;
  let previouslyVerified = false;

  const snapshotOf = (cycleId: string, attemptId: number, result: NodeCheckResult): NodeControllerSnapshot => {
    // `previouslyVerified` describes the earlier passes, so this pass reads the sticky flag before
    // it can claim itself as history.
    const wasVerified = previouslyVerified;
    if (result.status === "verified") previouslyVerified = true;
    const guidance =
      result.status === "missing" || result.status === "incompatible" || result.status === "unverified"
        ? buildEnvironmentGuidance(result.status, reference, {
            nodeFound: result.nodeFound,
            dshFound: result.dshFound,
          })
        : null;
    const verifiedNode =
      result.status === "verified" && result.runtimeId !== null && result.observedVersion !== null
        ? {
            cycleId,
            attemptId,
            runtimeId: result.runtimeId,
            observedVersion: result.observedVersion,
          }
        : undefined;
    return {
      status: result.status,
      cycleId,
      attemptId,
      observedVersion: result.observedVersion,
      ...(result.nodeFound === null ? {} : { nodeFound: result.nodeFound }),
      ...(result.dshFound === null ? {} : { dshFound: result.dshFound }),
      ...(verifiedNode === undefined ? {} : { verifiedNode }),
      code: result.code,
      previouslyVerified: wasVerified,
      guidance,
    };
  };

  const publish = (
    runToken: number,
    cycleId: string,
    attemptId: number,
    result: NodeCheckResult,
  ): NodeControllerSnapshot => {
    if (runToken !== token) return snapshot;
    snapshot = snapshotOf(cycleId, attemptId, result);
    return snapshot;
  };

  return {
    state() {
      return snapshot;
    },
    check() {
      if (active !== null) return Promise.resolve(snapshot);

      const cycleId = newCycleId();
      const runToken = (token += 1);
      const runner = createHostProofRunner<ExternalNodePayload>(options.transport, {
        cycleId,
        ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
        ...(options.schedule === undefined ? {} : { schedule: options.schedule }),
      });
      active = runner;
      snapshot = {
        status: "checking",
        cycleId,
        attemptId: 0,
        observedVersion: null,
        code: null,
        previouslyVerified,
        guidance: null,
      };

      return runner.run({ check: "node" }).then((settlement) => {
        if (runToken !== token) return snapshot;
        active = null;
        if (!settlement.published) return snapshot;
        return publish(
          runToken,
          cycleId,
          settlement.envelope.attemptId,
          evaluateExternalNodeProof(settlement.envelope, reference.node),
        );
      });
    },
    stop() {
      if (active === null) return;
      const runner = active;
      active = null;
      const runToken = (token += 1);
      // The runner settles in its own microtask, so a stop can arrive after it published but before
      // this controller's continuation ran: `stop()` then has nothing to stop, and the answer that
      // already exists is what the console must show instead of staying on `checking`.
      const envelope: HostProofEnvelope<ExternalNodePayload> | null = runner.stop() ?? runner.current();
      if (envelope === null) return;
      publish(runToken, envelope.cycleId, envelope.attemptId, evaluateExternalNodeProof(envelope, reference.node));
    },
    reopenSnapshot() {
      return snapshot;
    },
  };
}
