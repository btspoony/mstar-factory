/**
 * The environment stage's DSH stage: one controller per console. An attempt is numbered
 * and bounded by the P53 runner and bound to the cycle that verified the external node, so
 * a pass from an earlier cycle, a superseded attempt or a late reply can never stand in
 * for the current one, and a previous pass is never reported as the current state.
 */
import {
  buildDshGuidance,
  evaluateExternalDshProof,
  type DshCheckCode,
  type DshCheckStatus,
  type DshGuidance,
  type DshProfileGap,
  type ExternalDshPayload,
  type VerifiedDshTarget,
} from "./dsh-check";
import { DSH_BRAIN_PROFILE } from "./dsh-brain";
import {
  createHostProofRunner,
  type HostProofEnvelope,
  type HostProofOptions,
  type HostProofRunner,
  type HostProofTransport,
} from "./host-proof";

/** P54's `VerifiedNodeProof`: the current-cycle environment pass this stage requires.
 * Structurally typed so a checkout without the merged P54 file still compiles. */
export interface VerifiedNodePrerequisite {
  readonly cycleId: string;
  readonly attemptId: number;
  readonly runtimeId: string;
  readonly observedVersion: string;
}

export type DshControllerStatus = "idle" | "checking" | DshCheckStatus;

export interface DshControllerSnapshot {
  readonly status: DshControllerStatus;
  readonly cycleId: string | null;
  readonly attemptId: number | null;
  /** Present only on a pass in the current cycle. */
  readonly verifiedTarget?: VerifiedDshTarget;
  readonly code: DshCheckCode | null;
  readonly summary: string;
  /** Which dedicated-target gap this answer proved; null for every other outcome. */
  readonly profile: DshProfileGap | null;
  /** An earlier pass: history for the console, never a substitute for the current one. */
  readonly previouslyVerified: boolean;
  readonly guidance: DshGuidance | null;
}

/** What the account stage consumes: a current pass, so it always carries the target. */
export interface VerifiedDshPass {
  readonly cycleId: string;
  readonly attemptId: number;
  readonly verifiedTarget: VerifiedDshTarget;
}

export interface ExternalDshControllerDeps {
  /** P53's proven transport; the controller never reaches the host itself. */
  readonly transport: HostProofTransport;
  /** `releaseLock()`: the versions this build requires, and the guidance copy's reference. */
  readonly reference: { readonly node: string; readonly dsh: string };
  readonly deadlineMs?: number;
  /** Test seam: the deadline timer, as `HostProofOptions.schedule`. */
  readonly schedule?: HostProofOptions["schedule"];
}

export interface ExternalDshController {
  state(): DshControllerSnapshot;
  check(nodePass?: VerifiedNodePrerequisite | null): Promise<DshControllerSnapshot>;
  stop(): void;
  reopenSnapshot(): DshControllerSnapshot;
}

/** The current pass, or null when the snapshot carries no target for this cycle. */
export function verifiedDshPass(snapshot: DshControllerSnapshot): VerifiedDshPass | null {
  const target = snapshot.verifiedTarget;
  if (snapshot.status !== "verified" || target === undefined || snapshot.cycleId === null || snapshot.attemptId === null) {
    return null;
  }
  return { cycleId: snapshot.cycleId, attemptId: snapshot.attemptId, verifiedTarget: target };
}

interface BoundCycle {
  readonly cycleId: string;
  readonly runtimeId: string;
  readonly runner: HostProofRunner<ExternalDshPayload>;
}

function usablePass(pass: VerifiedNodePrerequisite | null | undefined): pass is VerifiedNodePrerequisite {
  return (
    pass !== null &&
    pass !== undefined &&
    typeof pass.cycleId === "string" &&
    pass.cycleId.length > 0 &&
    typeof pass.runtimeId === "string" &&
    pass.runtimeId.length > 0
  );
}

export function createExternalDshController(deps: ExternalDshControllerDeps): ExternalDshController {
  const { transport, reference } = deps;
  let snapshot: DshControllerSnapshot = {
    status: "idle",
    cycleId: null,
    attemptId: null,
    code: null,
    summary: "",
    profile: null,
    previouslyVerified: false,
    guidance: null,
  };
  let bound: BoundCycle | null = null;
  const retired = new Set<string>();
  let active: Promise<DshControllerSnapshot> | null = null;
  let generation = 0;
  let everVerified = false;

  const apply = (envelope: HostProofEnvelope<ExternalDshPayload>, cycle: BoundCycle): DshControllerSnapshot => {
    const result = evaluateExternalDshProof(envelope, {
      dshVersion: reference.dsh,
      cycleId: cycle.cycleId,
      runtimeId: cycle.runtimeId,
      // The locked profile is a dependency of this build, never a field the answer supplies.
      profileId: DSH_BRAIN_PROFILE,
    });
    // History means an *earlier* pass: the current pass is folded in only after its own
    // snapshot reads the flag, so the first verified answer is not its own history.
    const previouslyVerified = everVerified;
    if (result.status === "verified") everVerified = true;
    const guidance =
      result.status === "missing" || result.status === "incompatible" || result.status === "unverified"
        ? buildDshGuidance(result.status, reference, result.code)
        : null;
    return {
      status: result.status,
      cycleId: envelope.cycleId,
      attemptId: envelope.attemptId,
      ...(result.verifiedTarget === undefined ? {} : { verifiedTarget: result.verifiedTarget }),
      code: result.code,
      summary: result.summary,
      profile: result.profile,
      previouslyVerified,
      guidance,
    };
  };

  // A refusal answers the request it refused, never the identity of an earlier pass, and it
  // supersedes whatever was still waiting: a late answer to a request the controller no longer
  // stands behind must not overwrite the refusal.
  const refuse = (cycleId: string | null, retiredCycle: boolean, summary: string): DshControllerSnapshot => {
    generation += 1;
    active = null;
    if (bound !== null) {
      bound.runner.stop();
      // A retired cycle's own binding is dead; a newer cycle's binding stays, so its proven
      // runtime identity still guards against a target change within one cycle.
      if (retiredCycle && bound.cycleId === cycleId) bound = null;
    }
    snapshot = {
      status: "unverified",
      cycleId,
      attemptId: null,
      code: "NODE_PREREQUISITE_MISSING",
      summary,
      profile: null,
      previouslyVerified: everVerified,
      guidance: null,
    };
    return snapshot;
  };

  return {
    state: () => snapshot,
    reopenSnapshot: () => snapshot,
    async check(nodePass) {
      if (!usablePass(nodePass)) {
        return refuse(null, false, "the environment check has not verified a node in this cycle");
      }
      if (retired.has(nodePass.cycleId)) {
        return refuse(nodePass.cycleId, true, "that node pass belongs to a superseded verification cycle");
      }
      if (bound !== null && bound.cycleId === nodePass.cycleId && bound.runtimeId !== nodePass.runtimeId) {
        return refuse(nodePass.cycleId, false, "the node target changed within one cycle; check the environment again");
      }
      if (bound !== null && bound.cycleId !== nodePass.cycleId) {
        // The environment was rechecked: the earlier cycle's target and its in-flight
        // attempt are history, and a late reply from them never reaches this snapshot.
        retired.add(bound.cycleId);
        generation += 1;
        active = null;
        bound.runner.stop();
        bound = null;
        snapshot = {
          status: "idle",
          cycleId: nodePass.cycleId,
          attemptId: null,
          code: null,
          summary: "",
          profile: null,
          previouslyVerified: everVerified,
          guidance: null,
        };
      }
      if (snapshot.status === "checking" && active !== null) return active;

      if (bound === null) {
        bound = {
          cycleId: nodePass.cycleId,
          runtimeId: nodePass.runtimeId,
          runner: createHostProofRunner<ExternalDshPayload>(transport, {
            cycleId: nodePass.cycleId,
            ...(deps.deadlineMs === undefined ? {} : { deadlineMs: deps.deadlineMs }),
            ...(deps.schedule === undefined ? {} : { schedule: deps.schedule }),
          }),
        };
      }
      const cycle = bound;
      const own = ++generation;
      snapshot = {
        status: "checking",
        cycleId: cycle.cycleId,
        // The runner numbers the attempt; a number is published only once it settles.
        attemptId: null,
        code: null,
        summary: "",
        profile: null,
        previouslyVerified: everVerified,
        guidance: null,
      };
      const pending: Promise<DshControllerSnapshot> = cycle.runner
        .run({ check: "dsh", runtimeId: cycle.runtimeId })
        .then((settlement) => {
          // The attempt is settled: it is no longer waiting, so a later stop has nothing to
          // cancel and must leave the published verdict alone.
          if (active === pending) active = null;
          // A superseded attempt, or one a stop or a new cycle already replaced, decides nothing.
          if (!settlement.published || own !== generation) return snapshot;
          snapshot = apply(settlement.envelope, cycle);
          return snapshot;
        });
      active = pending;
      return pending;
    },
    stop() {
      if (active === null) return;
      const envelope = bound === null ? null : bound.runner.stop();
      generation += 1;
      active = null;
      snapshot =
        bound !== null && envelope !== null
          ? apply(envelope, bound)
          : {
              ...snapshot,
              status: "stopped",
              code: "STOPPED_BY_USER",
              summary: "stopped by user; no host result is claimed",
              profile: null,
              guidance: null,
            };
    },
  };
}
