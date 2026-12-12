/**
 * The pure gate over one probe run: which declared host surfaces answered, and
 * the Go/No-Go verdict that follows. The app shell records attempts; this module
 * calls no host API, so the unit test can pin the fail-closed rules.
 */

/** The declared surfaces the probe asks; each name is a capability ceiling in `nsh.json`. */
export type ProbeSurface =
  | "runtime"
  | "process-execute"
  | "network-connect"
  | "network-fetch"
  | "fs-data"
  | "fs-outside"
  | "home-dir"
  | "process-env";

/** What one attempt got: a host answer, a named capability refusal, or an error that proves nothing. */
export type ProbeStatus = "answered" | "refused" | "failed";

export interface ProbeAttempt {
  /** The surface asked. */
  readonly surface: ProbeSurface;
  /** The exact call, for the receipt. */
  readonly check: string;
  readonly status: ProbeStatus;
  /** The answer or the refusal code, already redacted by the app shell. */
  readonly detail: string;
}

export type ProbeVerdict = "go" | "no-go" | "unverified";

export interface ProbeDecision {
  readonly verdict: ProbeVerdict;
  /** Why the verdict, as one line the report quotes. */
  readonly reason: string;
  /** The capability gaps a No-Go names; empty otherwise. */
  readonly gaps: readonly string[];
}

export interface ProbeRun {
  readonly attempts: readonly ProbeAttempt[];
  /** Whether the app managed to write its own receipt under `${dataDir}`. */
  readonly receiptWritten: boolean;
}

/** Surfaces whose answer would reach external Node, DSH composition or the DSH home. */
const DECISIVE: readonly ProbeSurface[] = ["process-execute", "network-connect", "network-fetch", "fs-outside"];

const SURFACES: readonly string[] = [
  "runtime",
  "process-execute",
  "network-connect",
  "network-fetch",
  "fs-data",
  "fs-outside",
  "home-dir",
  "process-env",
];

const STATUSES: readonly string[] = ["answered", "refused", "failed"];

const GAPS: Record<string, string> = {
  "process-execute": "capabilities.process.execute is empty: the app cannot run an external node or dsh",
  "network-connect": "capabilities.network is empty: the app cannot reach a local DSH control endpoint",
  "network-fetch": "capabilities.network is empty: the app cannot reach a local DSH control endpoint",
  "fs-outside": "capabilities.fs is ${dataDir} only: the app cannot read an external Node or DSH install",
  "home-dir": "capabilities.homeDir is not granted: the app cannot resolve a home-relative DSH_HOME",
};

function isAttempt(value: unknown): value is ProbeAttempt {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const attempt = value as Record<string, unknown>;
  return (
    typeof attempt["surface"] === "string" &&
    SURFACES.includes(attempt["surface"]) &&
    typeof attempt["check"] === "string" &&
    typeof attempt["detail"] === "string" &&
    typeof attempt["status"] === "string" &&
    STATUSES.includes(attempt["status"])
  );
}

function unverified(reason: string): ProbeDecision {
  return { verdict: "unverified", reason, gaps: [] };
}

/**
 * The one decision: `go` needs a decisive surface that answered; every decisive
 * surface refused is `no-go` with the exact gaps; anything unreadable, errored or
 * unretained is `unverified`, never a claim that the host lacks the capability.
 */
export function evaluateProbe(run: ProbeRun | null | undefined): ProbeDecision {
  if (run === null || run === undefined || !Array.isArray(run.attempts)) {
    return unverified("HOST_PATH_UNAVAILABLE: no probe run was recorded");
  }
  if (!run.attempts.every(isAttempt)) {
    return unverified("MALFORMED_RESPONSE: a probe attempt is not readable");
  }
  if (!run.receiptWritten) {
    return unverified("RECEIPT_UNAVAILABLE: the app could not write its receipt under ${dataDir}");
  }
  if (run.attempts.length === 0) {
    return unverified("HOST_PATH_UNAVAILABLE: no host surface was asked");
  }
  const failed = run.attempts.find((attempt) => attempt.status === "failed");
  if (failed !== undefined) {
    return unverified(`UNKNOWN_ERROR: ${failed.surface} ended without a capability answer (${failed.detail})`);
  }
  const answered = run.attempts.filter((attempt) => attempt.status === "answered" && DECISIVE.includes(attempt.surface));
  if (answered.length > 0) {
    return {
      verdict: "go",
      reason: `answered: ${answered.map((attempt) => `${attempt.surface} (${attempt.check})`).join(", ")}`,
      gaps: [],
    };
  }
  const refused = run.attempts.filter((attempt) => attempt.status === "refused");
  if (refused.length === 0) {
    return unverified("HOST_PATH_UNAVAILABLE: no decisive surface was asked");
  }
  const gaps = [...new Set(refused.map((attempt) => GAPS[attempt.surface]).filter((gap) => gap !== undefined))];
  return {
    verdict: "no-go",
    reason: `every decisive surface refused: ${refused.map((attempt) => `${attempt.surface} ${attempt.detail}`).join(", ")}`,
    gaps,
  };
}
