/**
 * The narrow brain-verification boundary onboarding consumes. It names a descriptor and one
 * current-cycle account check; it owns no registry and no alternate brain. Only `dsh-brain.ts`
 * ships an implementation in this iteration.
 */

/** The account states this route can observe. Expiry has no signal on the one-shot query, so it
 * is not inferred; an explicit expiry signal would extend this union, not map onto these. */
export const BRAIN_ACCOUNT_STATUSES = ["verified", "unauthenticated", "unverified", "stopped"] as const;

export type BrainAccountStatus = (typeof BRAIN_ACCOUNT_STATUSES)[number];

/** The allowlisted reason a non-verified account answer carries. */
export const BRAIN_ACCOUNT_CODES = [
  "ACCOUNT_ROUTE_UNAVAILABLE",
  "ACCOUNT_ROUTE_MALFORMED",
  "ACCOUNT_QUERY_FAILED",
  "ACCOUNT_STALE_RUNTIME",
  "ACCOUNT_COMPOSITION_MISMATCH",
  "ACCOUNT_PLUGIN_MISSING",
  "FOREMAN_TARGET_MISSING",
  "FOREMAN_TARGET_UNSAFE",
  "STOPPED_BY_USER",
] as const;

export type BrainAccountCode = (typeof BRAIN_ACCOUNT_CODES)[number];

/** What the selected brain is and which external profile proves it. */
export interface BrainDescriptor {
  readonly id: "dsh";
  readonly label: string;
  /** The dedicated query-only DSH profile external setup installs. */
  readonly profile: string;
  /** The official Factory DSH plugin that profile must load. */
  readonly plugin: { readonly name: string; readonly version: string };
}

/** One account check is bound to the cycle and attempt that requested it, and to the opaque
 * runtime identity the environment pass registered. Callers never supply a path or command. */
export interface BrainCheckRequest {
  readonly cycleId: string;
  readonly attemptId: number;
  /** The environment pass's opaque runtime identity; the route revalidates it before use. */
  readonly runtimeId: string;
  readonly signal: AbortSignal;
}

export interface BrainAccountReport {
  readonly status: BrainAccountStatus;
  readonly code: BrainAccountCode | null;
  /** An allowlisted target identity from the route; never a path, profile content or secret. */
  readonly target: string | null;
  /** The dedicated profile the route proved; absent on a refusal that never reached one. */
  readonly profileId?: string | null;
  /** The target's opaque 16-hex home and workspace identities; never a path. */
  readonly dshHome?: string | null;
  readonly workspaceDir?: string | null;
}

/** The interface onboarding depends on; another brain later implements its own adapter. */
export interface BrainCheck {
  readonly descriptor: BrainDescriptor;
  checkAccount(request: BrainCheckRequest): Promise<BrainAccountReport>;
}
