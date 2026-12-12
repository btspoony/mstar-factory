/**
 * The one shipped brain adapter. It consumes the installed official Factory DSH plugin's report
 * through a native route that starts one fresh DSH process per check and makes exactly one
 * `getProfile()` call in it. This module never starts a process, reads a profile or a credential;
 * it binds the report to the request and narrows it to allowlisted status.
 */
import type {
  BrainAccountCode,
  BrainAccountReport,
  BrainAccountStatus,
  BrainCheck,
  BrainCheckRequest,
  BrainDescriptor,
} from "./brain-check";
import { nativeAttemptToken } from "./host-proof";

/** The dedicated query-only profile external setup installs. */
export const DSH_BRAIN_PROFILE = "factory-brain";

/** The official Factory DSH plugin; `package.json` of the same directory carries this identity. */
export const DSH_BRAIN_PLUGIN = { name: "@mstar-factory/dsh-brain-check", version: "0.1.0" } as const;

/**
 * The native account route: it starts the dedicated profile in one fresh process, waits for the
 * plugin's single allowlisted report, bounds it and cancels its own child. The opaque `attempt`
 * is a correlation token; it never selects a command, path, environment or URL.
 */
export type DshAccountRoute = (request: {
  readonly attempt: string;
  readonly runtimeId: string;
  readonly signal: AbortSignal;
}) => Promise<unknown>;

export const DSH_BRAIN_DESCRIPTOR: BrainDescriptor = {
  id: "dsh",
  label: "DeepSeek Harness",
  profile: DSH_BRAIN_PROFILE,
  plugin: DSH_BRAIN_PLUGIN,
};

/** The attempt token the native side echoes; the account stage's own prefix keeps it apart from
 * the node and DSH attempts of the same cycle. */
export function attemptOf(request: Pick<BrainCheckRequest, "cycleId" | "attemptId">): string | null {
  return nativeAttemptToken("account", request.attemptId, request.cycleId);
}

interface Parsed {
  readonly status: BrainAccountStatus;
  readonly code: BrainAccountCode | null;
  readonly target: string | null;
  readonly profileId: string | null;
  readonly dshHome: string | null;
  readonly workspaceDir: string | null;
}

/** A 16-hex opaque identity, or `null`: a path, a claim or another shape is not one. */
function opaque(value: unknown): string | null {
  return typeof value === "string" && /^[0-9a-f]{16}$/.test(value) ? value : null;
}

/** The native refusal vocabulary, translated once so onboarding never sees a native-only code. */
const NATIVE_ACCOUNT_CODES: Readonly<Record<string, BrainAccountCode>> = {
  RUNTIME_STALE: "ACCOUNT_STALE_RUNTIME",
  RUNTIME_INVALID: "ACCOUNT_STALE_RUNTIME",
  STALE_ATTEMPT: "ACCOUNT_STALE_RUNTIME",
  NODE_VERSION_MISMATCH: "ACCOUNT_STALE_RUNTIME",
  DSH_VERSION_MISMATCH: "ACCOUNT_STALE_RUNTIME",
  FOREMAN_TARGET_MISSING: "FOREMAN_TARGET_MISSING",
  FOREMAN_TARGET_UNSAFE: "FOREMAN_TARGET_UNSAFE",
  CANDIDATE_UNRESOLVED: "FOREMAN_TARGET_MISSING",
  CANDIDATE_UNSAFE: "FOREMAN_TARGET_UNSAFE",
  COMPOSITION_MISMATCH: "ACCOUNT_COMPOSITION_MISMATCH",
  PLUGIN_MISMATCH: "ACCOUNT_PLUGIN_MISSING",
  TIMEOUT: "ACCOUNT_ROUTE_UNAVAILABLE",
  OUTPUT_OVERFLOW: "ACCOUNT_ROUTE_UNAVAILABLE",
  RUNTIME_UNAVAILABLE: "ACCOUNT_ROUTE_UNAVAILABLE",
  RUNTIME_OUTPUT_MALFORMED: "ACCOUNT_ROUTE_MALFORMED",
  ACCOUNT_QUERY_FAILED: "ACCOUNT_QUERY_FAILED",
  ACCOUNT_ROUTE_MALFORMED: "ACCOUNT_ROUTE_MALFORMED",
  STOPPED_BY_USER: "STOPPED_BY_USER",
};

/**
 * The one-shot construction this adapter accepts: a success report may only answer the request
 * that ran it. A refusal is a smaller shape — status, code, attempt and runtime — because the
 * route never reached the plugin's construction fields; it is ambiguous otherwise. A report for
 * another cycle, attempt or runtime is a stale or substituted target.
 */
function parse(value: unknown, request: BrainCheckRequest, attempt: string): Parsed | null {
  let raw = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const report = raw as Record<string, unknown>;
  if (report["attempt"] !== attempt) return null;
  const status = report["status"];
  if (status === "cancelled") {
    return { status: "stopped", code: "STOPPED_BY_USER", target: null, profileId: null, dshHome: null, workspaceDir: null };
  }
  if (status === "unverified" || status === "incompatible") {
    if (report["runtimeId"] !== request.runtimeId) return null;
    const native = report["code"];
    const code = typeof native === "string" ? NATIVE_ACCOUNT_CODES[native] : undefined;
    if (code === undefined) return null;
    return {
      status: "unverified",
      code,
      target: null,
      profileId: typeof report["profileId"] === "string" ? report["profileId"] : null,
      dshHome: opaque(report["dshHome"]),
      workspaceDir: opaque(report["workspaceDir"]),
    };
  }
  if (status !== "verified" && status !== "unauthenticated") return null;
  if (report["runtimeId"] !== request.runtimeId) return null;
  if (report["profile"] !== DSH_BRAIN_PROFILE) return null;
  if (report["plugin"] !== DSH_BRAIN_PLUGIN.name || report["pluginVersion"] !== DSH_BRAIN_PLUGIN.version) return null;
  // The construction, not a claim: one fresh process and exactly one profile call.
  if (report["processes"] !== 1 || report["getProfileCalls"] !== 1 || report["prefetched"] !== false) return null;
  const code = report["code"];
  if (code !== null) return null;
  const profileId = report["profileId"];
  return {
    status,
    code: null,
    target: opaque(report["target"]),
    profileId: profileId === DSH_BRAIN_PROFILE ? profileId : null,
    dshHome: opaque(report["dshHome"]),
    workspaceDir: opaque(report["workspaceDir"]),
  };
}

/** Builds the DSH adapter over an injected route. No cached report is kept between checks. */
export function createDshBrainAdapter(route: DshAccountRoute): BrainCheck {
  return {
    descriptor: DSH_BRAIN_DESCRIPTOR,
    async checkAccount(request): Promise<BrainAccountReport> {
      if (request.signal.aborted) return { status: "stopped", code: "STOPPED_BY_USER", target: null };
      const attempt = attemptOf(request);
      if (attempt === null) return { status: "unverified", code: "ACCOUNT_ROUTE_MALFORMED", target: null };
      let answer: unknown;
      try {
        answer = await route({ attempt, runtimeId: request.runtimeId, signal: request.signal });
      } catch {
        return {
          status: request.signal.aborted ? "stopped" : "unverified",
          code: request.signal.aborted ? "STOPPED_BY_USER" : "ACCOUNT_ROUTE_UNAVAILABLE",
          target: null,
        };
      }
      if (request.signal.aborted) return { status: "stopped", code: "STOPPED_BY_USER", target: null };
      const report = parse(answer, request, attempt);
      if (report === null) return { status: "unverified", code: "ACCOUNT_ROUTE_MALFORMED", target: null };
      return report;
    },
  };
}
