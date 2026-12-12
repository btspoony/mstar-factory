/**
 * The one shipped brain adapter. It consumes the installed official Factory DSH plugin's report
 * through a native route that starts one fresh DSH process per check and makes exactly one
 * `getProfile()` call in it. This module never starts a process, reads a profile or a credential;
 * it binds the report to the request and narrows it to allowlisted status.
 */
import {
  BRAIN_ACCOUNT_CODES,
  BRAIN_ACCOUNT_STATUSES,
  type BrainAccountCode,
  type BrainAccountReport,
  type BrainAccountStatus,
  type BrainCheck,
  type BrainCheckRequest,
  type BrainDescriptor,
} from "./brain-check";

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

/** The attempt token the native side echoes; only letters, digits, `-` and `_` are accepted. */
export function attemptOf(request: Pick<BrainCheckRequest, "cycleId" | "attemptId">): string | null {
  const attempt = `a${request.attemptId}-${request.cycleId}`;
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(attempt) ? attempt : null;
}

interface Parsed {
  readonly status: BrainAccountStatus;
  readonly code: BrainAccountCode | null;
  readonly target: string | null;
}

/**
 * The one-shot construction this adapter accepts: a report may only answer the request that ran
 * it. A report for another cycle, attempt or runtime is a stale or substituted target, and a
 * report that does not carry the one-process/one-call construction is not current evidence.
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
  if (report["runtimeId"] !== request.runtimeId) return null;
  if (report["profile"] !== DSH_BRAIN_PROFILE) return null;
  if (report["plugin"] !== DSH_BRAIN_PLUGIN.name || report["pluginVersion"] !== DSH_BRAIN_PLUGIN.version) return null;
  // The construction, not a claim: one fresh process and exactly one profile call.
  if (report["processes"] !== 1 || report["getProfileCalls"] !== 1 || report["prefetched"] !== false) return null;
  const status = report["status"];
  if (typeof status !== "string" || !(BRAIN_ACCOUNT_STATUSES as readonly string[]).includes(status)) return null;
  const code = report["code"];
  if (code !== null && (typeof code !== "string" || !(BRAIN_ACCOUNT_CODES as readonly string[]).includes(code))) return null;
  const target = report["target"];
  return {
    status: status as BrainAccountStatus,
    code: (code ?? null) as BrainAccountCode | null,
    target: typeof target === "string" && /^[0-9a-f]{16}$/.test(target) ? target : null,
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
