/**
 * The bounded account-evidence boundary. Only one fresh supported account receipt, returned
 * through the proven host path and bound to the current cycle, attempt, dedicated Foreman
 * profile and workspace, may pass. A cached profile, a saved grant, a credential file or a
 * cached prior pass is not evidence, and `unverified` claims nothing about the host.
 */
import { redactHostText, type HostProofEnvelope, type HostProofReasonCode } from "./host-proof";

export const ACCOUNT_CHECK_STATUSES = [
  "idle",
  "checking",
  "verified",
  "unauthenticated",
  "expired",
  "profile-mismatch",
  "unverified",
  "stopped",
] as const;

export type AccountCheckStatus = (typeof ACCOUNT_CHECK_STATUSES)[number];

/** The settled account states a receipt evaluation can produce. */
export type AccountVerdict = Exclude<AccountCheckStatus, "idle" | "checking">;

/**
 * P55's reviewed environment target, declared structurally so this layer compiles before
 * `dsh-check-controller.ts` merges. Its `VerifiedDshTarget` is the same shape.
 */
export interface VerifiedDshTarget {
  readonly runtimeId: string;
  readonly version: string;
  readonly profileId: string;
  readonly dshHome: string;
  readonly workspaceDir: string;
}

/** P55's reviewed same-cycle environment pass; the account check binds to its target. */
export interface VerifiedDshPass {
  readonly cycleId: string;
  readonly attemptId: number;
  readonly verifiedTarget: VerifiedDshTarget;
}

/** The one supported account source; a source label alone is never proof. */
export const SUPPORTED_ACCOUNT_SOURCE = "dsh-host-proof";

export type SupportedAccountState = "authenticated" | "unauthenticated" | "expired";

/** The narrow allowlisted receipt; no path content, credential or authorization URL. */
export interface SupportedAccountReceipt {
  readonly source: typeof SUPPORTED_ACCOUNT_SOURCE;
  readonly status: SupportedAccountState;
  readonly runtimeId: string;
  readonly profileId: string;
  readonly dshHome: string;
  readonly workspaceDir: string;
  readonly observedAt: number;
  readonly cycleId: string;
  readonly attemptId: number;
}

/** What one account evaluation concluded; `receipt` exists only for a readable receipt. */
export interface AccountCheckResult {
  readonly status: AccountVerdict;
  readonly receipt: SupportedAccountReceipt | null;
  readonly code: HostProofReasonCode | null;
  readonly summary: string;
}

/** Completion covers this launch's environment and account only. */
export interface OnboardingCompletionReceipt {
  readonly complete: boolean;
  readonly cycleId: string;
  readonly conversationReady: false;
  readonly dispatchReady: false;
}

export interface AccountExpectation {
  readonly attemptId: number;
  readonly cycleId: string;
  readonly target: VerifiedDshTarget;
}

function result(
  status: AccountVerdict,
  receipt: SupportedAccountReceipt | null,
  code: HostProofReasonCode | null,
  summary: string,
): AccountCheckResult {
  return { status, receipt, code, summary: redactHostText(summary) };
}

function isIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}


/**
 * Projects the untrusted payload onto the allowlisted receipt. Missing, malformed,
 * credential-shaped or URL-bearing fields are rejected before output; extra fields are dropped.
 */
function parseReceipt(value: unknown): SupportedAccountReceipt | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw["source"] !== SUPPORTED_ACCOUNT_SOURCE) return null;
  const status = raw["status"];
  if (status !== "authenticated" && status !== "unauthenticated" && status !== "expired") return null;
  const { runtimeId, profileId, dshHome, workspaceDir, cycleId, observedAt, attemptId } = raw;
  if (
    !isIdentity(runtimeId) ||
    !isIdentity(profileId) ||
    !isIdentity(dshHome) ||
    !isIdentity(workspaceDir) ||
    !isIdentity(cycleId) ||
    typeof observedAt !== "number" ||
    !Number.isFinite(observedAt) ||
    typeof attemptId !== "number" ||
    !Number.isSafeInteger(attemptId) ||
    attemptId < 1
  ) {
    return null;
  }
  const receipt: SupportedAccountReceipt = {
    source: SUPPORTED_ACCOUNT_SOURCE,
    status,
    runtimeId,
    profileId,
    dshHome,
    workspaceDir,
    observedAt,
    cycleId,
    attemptId,
  };
  for (const field of [receipt.runtimeId, receipt.profileId, receipt.dshHome, receipt.workspaceDir, receipt.cycleId]) {
    // An authorization reference or credential shape is not an identity; reject it before output.
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(field) || redactHostText(field) !== field) return null;
  }
  return receipt;
}

/** Maps one envelope to one verdict; a mismatch in the receipt's target is not a pass. */
export function evaluateAccountReceipt(
  envelope: HostProofEnvelope<unknown>,
  expected: AccountExpectation,
): AccountCheckResult {
  if (envelope.attemptId !== expected.attemptId || envelope.cycleId !== expected.cycleId) {
    return result("unverified", null, "STALE_ATTEMPT", "the account answer belongs to another cycle or attempt");
  }
  switch (envelope.outcome) {
    case "stopped":
      return result(
        "stopped",
        null,
        "STOPPED_BY_USER",
        "the application stopped waiting for the account answer; the external DSH environment is untouched",
      );
    case "unverified":
      return result("unverified", null, envelope.code ?? "HOST_PATH_UNAVAILABLE", envelope.summary);
    case "missing":
      return result("unverified", null, "MISSING_TOOL", envelope.summary);
    case "incompatible":
      return result("profile-mismatch", null, envelope.code ?? "PROFILE_MISMATCH", envelope.summary);
    case "verified":
      break;
  }
  const receipt = parseReceipt(envelope.payload);
  if (receipt === null) {
    return result(
      "unverified",
      null,
      "MALFORMED_RESPONSE",
      "the account answer is not one supported account receipt for this check",
    );
  }
  if (
    receipt.runtimeId !== expected.target.runtimeId ||
    receipt.cycleId !== expected.cycleId ||
    receipt.attemptId !== expected.attemptId
  ) {
    return result("unverified", null, "STALE_ATTEMPT", "the account receipt belongs to a changed runtime, cycle or attempt");
  }
  if (
    receipt.profileId !== expected.target.profileId ||
    receipt.dshHome !== expected.target.dshHome ||
    receipt.workspaceDir !== expected.target.workspaceDir
  ) {
    return result(
      "profile-mismatch",
      null,
      "PROFILE_MISMATCH",
      "the account receipt answered for another DSH profile or workspace",
    );
  }
  switch (receipt.status) {
    case "authenticated":
      return result("verified", receipt, null, envelope.summary);
    case "unauthenticated":
      return result("unauthenticated", receipt, null, envelope.summary);
    case "expired":
      return result("expired", receipt, null, envelope.summary);
  }
}

/**
 * Completion requires the current environment target and cycle plus a verified account receipt
 * for the same target. Attempt numbers may differ; conversation and dispatch stay closed.
 */
export function evaluateOnboardingCompletion(
  environment: VerifiedDshPass,
  account: AccountCheckResult,
): OnboardingCompletionReceipt {
  const receipt = account.receipt;
  const target = environment.verifiedTarget;
  const complete =
    account.status === "verified" &&
    receipt !== null &&
    receipt.cycleId === environment.cycleId &&
    receipt.runtimeId === target.runtimeId &&
    receipt.profileId === target.profileId &&
    receipt.dshHome === target.dshHome &&
    receipt.workspaceDir === target.workspaceDir;
  return {
    complete,
    cycleId: environment.cycleId,
    conversationReady: false,
    dispatchReady: false,
  };
}
