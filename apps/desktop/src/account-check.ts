/**
 * The bounded account-evidence boundary. Only one fresh supported account receipt, returned
 * through the proven host path and bound to the current cycle, attempt, dedicated Foreman
 * profile and workspace, may pass. A cached profile, a saved grant, a credential file or a
 * cached prior pass is not evidence, and `unverified` claims nothing about the host.
 */
import type { VerifiedDshTarget } from "./dsh-check";
import type { VerifiedDshPass } from "./dsh-check-controller";
import { redactHostText, type HostProofEnvelope, type HostProofReasonCode } from "./host-proof";

/** P55 owns these shapes; re-exported so this layer's consumers name one import. */
export type { VerifiedDshTarget, VerifiedDshPass };

export const ACCOUNT_CHECK_STATUSES = [
  "idle",
  "checking",
  "verified",
  "unauthenticated",
  "expired",
  "profile-mismatch",
  "incompatible",
  "unverified",
  "stopped",
] as const;

export type AccountCheckStatus = (typeof ACCOUNT_CHECK_STATUSES)[number];

/** The settled account states a receipt evaluation can produce. */
export type AccountVerdict = Exclude<AccountCheckStatus, "idle" | "checking">;

/** The one supported account source; a source label alone is never proof. */
export const SUPPORTED_ACCOUNT_SOURCE = "dsh-host-proof";

export type SupportedAccountState = "authenticated" | "unauthenticated" | "expired";

/** The envelope-owned binding stamped onto a receipt; the payload never supplies it. */
export interface AccountReceiptBinding {
  readonly cycleId: string;
  readonly attemptId: number;
  readonly observedAt: number;
}

/** The narrow allowlisted receipt; no path content, credential or authorization URL. The
 * binding fields come from the HostProof envelope that carried the answer. */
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


/** The untrusted fields one account payload may carry: the adapter's allowlisted answer and an
 * optional source label. Cycle, attempt and time are the envelope's, never the payload's. */
export interface AccountReceiptEvidence {
  readonly source?: unknown;
  readonly status?: unknown;
  /** The adapter's allowlisted answer; `verified` means the plugin answered authenticated. */
  readonly account?: unknown;
  readonly runtimeId?: unknown;
  readonly profileId?: unknown;
  readonly dshHome?: unknown;
  readonly workspaceDir?: unknown;
  readonly target?: unknown;
}

/**
 * Strictly projects a payload onto the allowlisted receipt, stamped with the envelope's binding.
 * Every identity must be present and safe; an absent identity is never filled from a constant,
 * the environment or a timestamp, so incomplete native evidence yields null rather than a
 * synthesized pass.
 */
export function supportedAccountReceipt(
  evidence: AccountReceiptEvidence,
  binding: AccountReceiptBinding,
): SupportedAccountReceipt | null {
  if (evidence.source !== undefined && evidence.source !== SUPPORTED_ACCOUNT_SOURCE) return null;
  const status =
    evidence.status === "authenticated" || evidence.status === "unauthenticated" || evidence.status === "expired"
      ? evidence.status
      : evidence.account === "verified"
        ? "authenticated"
        : evidence.account === "unauthenticated"
          ? "unauthenticated"
          : null;
  if (status === null) return null;
  const { runtimeId, profileId, dshHome, workspaceDir } = evidence;
  if (
    !isIdentity(runtimeId) ||
    !isIdentity(profileId) ||
    !isIdentity(dshHome) ||
    !isIdentity(workspaceDir) ||
    !isIdentity(binding.cycleId) ||
    typeof binding.observedAt !== "number" ||
    !Number.isFinite(binding.observedAt) ||
    typeof binding.attemptId !== "number" ||
    !Number.isSafeInteger(binding.attemptId) ||
    binding.attemptId < 1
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
    observedAt: binding.observedAt,
    cycleId: binding.cycleId,
    attemptId: binding.attemptId,
  };
  for (const field of [receipt.runtimeId, receipt.profileId, receipt.dshHome, receipt.workspaceDir, receipt.cycleId]) {
    // An authorization reference or credential shape is not an identity; reject it before output.
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(field) || redactHostText(field) !== field) return null;
  }
  return receipt;
}

function objectOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseReceipt(value: unknown, binding: AccountReceiptBinding): SupportedAccountReceipt | null {
  const raw = objectOf(value);
  if (raw === null) return null;
  // A future adapter may wrap the receipt beside its own summary fields; both shapes are strict,
  // and either way the envelope, not the payload, decides the binding.
  return supportedAccountReceipt((objectOf(raw["receipt"]) ?? raw) as AccountReceiptEvidence, binding);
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
    // A conclusive absence says the host route is absent, never what the profile is.
    case "missing":
      return result("unverified", null, "MISSING_TOOL", envelope.summary);
    // Only a profile verdict is `profile-mismatch`; a version or composition refusal keeps its
    // own code under `incompatible`, so the two conclusions are never conflated.
    case "incompatible":
      return envelope.code === "PROFILE_MISMATCH"
        ? result("profile-mismatch", null, "PROFILE_MISMATCH", envelope.summary)
        : result("incompatible", null, envelope.code ?? "COMPOSITION_MISMATCH", envelope.summary);
    case "verified":
      break;
  }
  const receipt = parseReceipt(envelope.payload, {
    cycleId: envelope.cycleId,
    attemptId: envelope.attemptId,
    observedAt: envelope.observedAt,
  });
  if (receipt === null) {
    return result(
      "unverified",
      null,
      "MALFORMED_RESPONSE",
      "the account answer is not one supported account receipt for this check",
    );
  }
  if (receipt.runtimeId !== expected.target.runtimeId) {
    return result("unverified", null, "STALE_ATTEMPT", "the account receipt belongs to a changed runtime");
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
