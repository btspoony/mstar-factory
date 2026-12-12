/**
 * The bounded account check controller. It runs one account attempt at a time through the proven
 * P53 HostProof path, binds every answer to the same-cycle environment target, and keeps stop,
 * retry and hide/reopen scoped to the application's own wait. It owns no external sign-in.
 */
import {
  evaluateAccountReceipt,
  evaluateOnboardingCompletion,
  type AccountCheckStatus,
  type OnboardingCompletionReceipt,
  type VerifiedDshPass,
  type VerifiedDshTarget,
} from "./account-check";
import { ACCOUNT_EXTERNAL_GUIDANCE, type AccountGuidance } from "./external-guidance";
import {
  createHostProofRunner,
  type HostProofOptions,
  type HostProofReasonCode,
  type HostProofTransport,
} from "./host-proof";

/** What one account check leaves for the journey; only a current pass fills `completion`. */
export interface AccountControllerSnapshot {
  readonly status: AccountCheckStatus;
  readonly cycleId: string;
  readonly attemptId: number;
  readonly code: HostProofReasonCode | null;
  readonly completion: OnboardingCompletionReceipt | null;
  /** Whether an earlier attempt in this controller verified; the current pass is not its own history. */
  readonly previouslyVerified: boolean;
  /** The redacted diagnosis of the settled attempt; null while no answer has settled. */
  readonly summary: string | null;
  readonly guidance: AccountGuidance;
}

export interface AccountController {
  state(): AccountControllerSnapshot;
  /** Starts a check; while one is active the same checking snapshot is returned. */
  check(dshPass: VerifiedDshPass): Promise<AccountControllerSnapshot>;
  /** Stops waiting for the application's own check; never a claim about an external login. */
  stop(): void;
  /** Hide/reopen reads the same in-memory state; no new attempt is started. */
  reopenSnapshot(): AccountControllerSnapshot;
}

export interface AccountControllerDeps {
  /** The proven P53 transport; the controller numbers its own single-flight attempts. */
  readonly transport: HostProofTransport;
  /** The verification cycle this controller belongs to; another cycle refuses and clears. */
  readonly cycleId: string;
  readonly deadlineMs?: number;
  readonly schedule?: HostProofOptions["schedule"];
}

/** P55 hands a target only with a current pass; an absent or empty target is not one. */
function verifiedTargetOf(dshPass: VerifiedDshPass | null | undefined): VerifiedDshTarget | null {
  const target = dshPass?.verifiedTarget;
  if (target === undefined || target === null) return null;
  const values = [target.runtimeId, target.version, target.profileId, target.dshHome, target.workspaceDir];
  return values.every((value) => typeof value === "string" && value.length > 0) ? target : null;
}

export function createExternalAccountController(deps: AccountControllerDeps): AccountController {
  const guidance = ACCOUNT_EXTERNAL_GUIDANCE;
  const runner = createHostProofRunner<unknown>(deps.transport, {
    cycleId: deps.cycleId,
    ...(deps.deadlineMs === undefined ? {} : { deadlineMs: deps.deadlineMs }),
    ...(deps.schedule === undefined ? {} : { schedule: deps.schedule }),
  });
  let snapshot: AccountControllerSnapshot = {
    status: "idle",
    cycleId: deps.cycleId,
    attemptId: 0,
    code: null,
    completion: null,
    previouslyVerified: false,
    summary: null,
    guidance,
  };
  let attempts = 0;
  let active: number | null = null;
  let everVerified = false;

  const publish = (
    status: AccountCheckStatus,
    attemptId: number,
    code: HostProofReasonCode | null,
    completion: OnboardingCompletionReceipt | null,
    summary: string | null = null,
  ): AccountControllerSnapshot => {
    // The flag describes earlier attempts only, so a verified answer publishes before it is
    // folded into the history.
    snapshot = {
      status,
      cycleId: deps.cycleId,
      attemptId,
      code,
      completion,
      previouslyVerified: everVerified,
      summary,
      guidance,
    };
    return snapshot;
  };

  return {
    state: () => snapshot,
    reopenSnapshot: () => snapshot,
    async check(dshPass) {
      if (active !== null) return snapshot;
      const target = verifiedTargetOf(dshPass);
      if (target === null) {
        return publish(
          "unverified",
          snapshot.attemptId,
          "STALE_ATTEMPT",
          null,
          "the account check needs a current-cycle DSH target; check the environment and DSH again",
        );
      }
      if (dshPass.cycleId !== deps.cycleId) {
        // A pass from another cycle cannot complete this one; its old completion is not evidence.
        return publish("unverified", snapshot.attemptId, "STALE_ATTEMPT", null);
      }
      attempts += 1;
      const attemptId = attempts;
      active = attemptId;
      publish("checking", attemptId, null, null);
      const settlement = await runner.run({ check: "account", runtimeId: target.runtimeId });
      // A stop or a retry took this attempt off the wire; its late answer is not this cycle's.
      if (active !== attemptId) return snapshot;
      active = null;
      if (!settlement.published) return publish("unverified", attemptId, "STALE_ATTEMPT", null);
      const evaluated = evaluateAccountReceipt(settlement.envelope, {
        attemptId,
        cycleId: deps.cycleId,
        target,
      });
      const completion =
        evaluated.status === "verified" ? evaluateOnboardingCompletion(dshPass, evaluated) : null;
      const settled = publish(evaluated.status, attemptId, evaluated.code, completion, evaluated.summary);
      if (evaluated.status === "verified") everVerified = true;
      return settled;
    },
    stop() {
      if (active === null) return;
      const stopped = runner.stop();
      // The attempt settled before the stop arrived; its own result still applies.
      if (stopped === null) return;
      active = null;
      publish("stopped", stopped.attemptId, "STOPPED_BY_USER", null);
    },
  };
}
