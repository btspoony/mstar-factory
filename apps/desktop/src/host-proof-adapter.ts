/**
 * The transport HostProof runs against the app's own native probe. It maps one typed check to one
 * fixed native operation, binds every answer to the attempt that asked it, and refuses anything
 * that is not an allowlisted report. A supported unauthenticated account answer is connectivity
 * evidence only; it never becomes an authenticated success.
 */
import { nativeModule } from "nsh";
import type { BrainCheck } from "./brain-check";
import {
  nativeAttemptToken,
  type HostProofCheck,
  type HostProofReasonCode,
  type HostProofReport,
  type HostProofTransport,
  type HostProofTransportRequest,
} from "./host-proof";

/** The native operations this transport may call; the install module adds no other. */
export interface RuntimeProbeBridge {
  environmentCheck(attempt: string): Promise<string>;
  dshCheck(attempt: string, runtimeId: string): Promise<string>;
  accountCheck(attempt: string, runtimeId: string): Promise<string>;
  /** Stops the probe owned by `attempt`; another attempt's probe is never named. */
  cancel(attempt: string): Promise<string>;
}

/** The generated `runtime-probe` module namespace shape this transport relies on. */
interface RuntimeProbeNamespace {
  readonly RuntimeProbe: {
    environmentCheck(attempt: string): Promise<string>;
    cancelEnvironmentCheck(attempt: string): Promise<string>;
    dshCheck(attempt: string, runtimeId: string): Promise<string>;
    accountCheck(attempt: string, runtimeId: string): Promise<string>;
  };
}

/** The production bridge, bound at call time so a test (or an unbuilt module) fails closed
 * instead of freezing a namespace that does not exist yet. */
export function nativeRuntimeProbeBridge(): RuntimeProbeBridge {
  const probe = (): RuntimeProbeNamespace["RuntimeProbe"] =>
    nativeModule<RuntimeProbeNamespace>("runtime-probe").RuntimeProbe;
  return {
    environmentCheck: (attempt) => probe().environmentCheck(attempt),
    dshCheck: (attempt, runtimeId) => probe().dshCheck(attempt, runtimeId),
    accountCheck: (attempt, runtimeId) => probe().accountCheck(attempt, runtimeId),
    cancel: (attempt) => probe().cancelEnvironmentCheck(attempt),
  };
}

export interface HostProofAdapterOptions {
  /** The one shipped brain; onboarding depends on this interface, not the native module. */
  readonly brain: BrainCheck;
  readonly bridge: RuntimeProbeBridge;
}

/** The attempt token the native side echoes for one HostProof attempt, scoped to its check. */
export function probeAttemptOf(
  request: Pick<HostProofTransportRequest, "check" | "cycleId" | "attemptId">,
): string | null {
  return nativeAttemptToken(request.check, request.attemptId, request.cycleId);
}

function objectOf(value: unknown): Record<string, unknown> | null {
  let raw = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

function sameAttempt(report: Record<string, unknown>, attempt: string): boolean {
  return report["attempt"] === attempt;
}

function unverified(code: HostProofReasonCode, summary: string): never {
  throw new Error(`${code}: ${summary}`);
}

/** A report that does not belong to this attempt or target is not evidence: the runner publishes
 * `unverified` / `MALFORMED_RESPONSE` for an unreadable transport answer. */
type Refused = null;

/** One transport per app: the checks this proof knows, and nothing the caller can widen. */
export function createHostProofTransport(options: HostProofAdapterOptions): HostProofTransport {
  return async (request, signal) => {
    const attempt = probeAttemptOf(request);
    if (attempt === null) unverified("MALFORMED_RESPONSE", "the check request cannot be bound to one attempt");
    const cancelOnAbort = () => {
      void options.bridge.cancel(attempt).catch(() => {
        // The stop claim belongs to the runner; this only bounds the native child.
      });
    };
    signal.addEventListener("abort", cancelOnAbort, { once: true });
    try {
      // A caller that is not the typed one (a probe, a stale bundle) gets no surface at all;
      // in particular an unknown check must never fall through to the account query.
      if (!HOST_PROOF_CHECKS.includes(request.check)) return null;
      switch (request.check) {
        case "node":
          return await nodeCheck(options.bridge, attempt, signal);
        case "dsh":
          return await dshCheck(options.bridge, request, attempt, signal);
        case "account":
          return await accountCheck(options, request, attempt, signal);
      }
    } finally {
      signal.removeEventListener("abort", cancelOnAbort);
    }
  };
}

async function nodeCheck(bridge: RuntimeProbeBridge, attempt: string, signal: AbortSignal): Promise<HostProofReport | Refused> {
  const report = objectOf(await bridge.environmentCheck(attempt));
  if (report === null || !sameAttempt(report, attempt)) return null;
  const status = report["status"];
  if (signal.aborted) unverified("STOPPED_BY_USER", "the environment check was stopped");
  if (status === "found") {
    const runtimeId = report["runtimeId"];
    if (typeof runtimeId !== "string" || !/^[0-9a-f]{32}$/.test(runtimeId)) return null;
    // The discovered node's own version is what a runtime identity selects; without it the
    // identity names no interpreter, so this is not a verified node.
    const nodeVersion = report["nodeVersion"];
    if (typeof nodeVersion !== "string" || !/^v?\d+\.\d+\.\d+$/.test(nodeVersion)) return null;
    return {
      outcome: "verified",
      summary: "the external node and dsh executables resolved in the default shell's PATH order; discovery only",
      payload: { runtimeId, nodeVersion, shell: report["shell"], tools: report["tools"] },
    };
  }
  if (status === "missing") {
    // The native answer names which executable the completed search did not find. A report without
    // that answer keeps the fields out of the payload, so the console never invents an absence.
    const tools = objectOf(report["tools"]);
    const nodeState = tools === null ? undefined : tools["node"];
    const dshState = tools === null ? undefined : tools["dsh"];
    const nodeFound = nodeState === "found" ? true : nodeState === "missing" ? false : null;
    const dshFound = dshState === "found" ? true : dshState === "missing" ? false : null;
    // A lone discovered node keeps its own bounded version as standalone evidence, but only when
    // the same answer says the search found it: a version the answer did not attribute to a found
    // node proves nothing, and the missing answer still never carries a runtime identity.
    const nodeVersion = report["nodeVersion"];
    const observedVersion =
      nodeFound === true && typeof nodeVersion === "string" && /^v?\d+\.\d+\.\d+$/.test(nodeVersion)
        ? nodeVersion
        : null;
    return {
      outcome: "missing",
      code: "MISSING_TOOL",
      summary: "a completed search did not find every external executable",
      payload: {
        ...(nodeFound === null ? {} : { nodeFound }),
        ...(dshFound === null ? {} : { dshFound }),
        ...(observedVersion === null ? {} : { nodeVersion: observedVersion }),
        tools: report["tools"],
      },
    };
  }
  const code = typeof report["code"] === "string" ? report["code"] : "HOST_PATH_UNAVAILABLE";
  return unverified("HOST_PATH_UNAVAILABLE", `the environment probe refused with ${code}`);
}

async function dshCheck(
  bridge: RuntimeProbeBridge,
  request: HostProofTransportRequest,
  attempt: string,
  signal: AbortSignal,
): Promise<HostProofReport | Refused> {
  if (request.runtimeId === undefined) return null;
  const report = objectOf(await bridge.dshCheck(attempt, request.runtimeId));
  if (report === null || !sameAttempt(report, attempt) || report["runtimeId"] !== request.runtimeId) return null;
  if (signal.aborted) unverified("STOPPED_BY_USER", "the composition check was stopped");
  const status = report["status"];
  if (status === "verified") {
    return {
      outcome: "verified",
      summary: "the DSH runtime reports the locked version through the resolved node",
      payload: {
        runtimeId: request.runtimeId,
        version: report["version"],
        profileId: report["profileId"],
        dshHome: report["dshHome"],
        workspaceDir: report["workspaceDir"],
      },
    };
  }
  if (status === "incompatible") {
    const nativeCode = report["code"];
    const code: HostProofReasonCode =
      nativeCode === "NODE_VERSION_MISMATCH" || nativeCode === "DSH_VERSION_MISMATCH" ? "VERSION_MISMATCH" : "COMPOSITION_MISMATCH";
    return {
      outcome: "incompatible",
      code,
      summary: code === "VERSION_MISMATCH" ? "the resolved node or DSH version is outside the locked pair" : "the dedicated profile composition is not the query-only Factory composition",
    };
  }
  // An unprepared or unsafe dedicated target is a profile that cannot be used, not an absent
  // probe. The two native refusals stay distinct here: only a missing target is recoverable by
  // creating it, while an unsafe one needs its directory fixed first.
  const nativeCode = report["code"];
  if (nativeCode === "FOREMAN_TARGET_MISSING" || nativeCode === "FOREMAN_TARGET_UNSAFE") {
    return {
      outcome: "incompatible",
      code: nativeCode === "FOREMAN_TARGET_MISSING" ? "PROFILE_MISSING" : "PROFILE_UNSAFE",
      summary:
        nativeCode === "FOREMAN_TARGET_MISSING"
          ? "the dedicated Factory target is not prepared"
          : "the dedicated Factory target cannot be used safely",
    };
  }
  return unverified("HOST_PATH_UNAVAILABLE", "the composition probe was unavailable");
}

async function accountCheck(
  options: HostProofAdapterOptions,
  request: HostProofTransportRequest,
  attempt: string,
  signal: AbortSignal,
): Promise<HostProofReport | Refused> {
  if (request.runtimeId === undefined) return null;
  const report = await options.brain.checkAccount({
    cycleId: request.cycleId,
    attemptId: request.attemptId,
    runtimeId: request.runtimeId,
    signal,
  });
  if (report.status === "stopped" || signal.aborted) unverified("STOPPED_BY_USER", "the account check was stopped");
  if (report.status === "verified" || report.status === "unauthenticated") {
    return {
      outcome: "verified",
      summary:
        report.status === "verified"
          ? "one fresh DSH process answered the single getProfile call for this runtime"
          : "one fresh DSH process answered without an account grant; connectivity only",
      payload: {
        runtimeId: request.runtimeId,
        account: report.status,
        target: report.target,
        profileId: report.profileId ?? null,
        dshHome: report.dshHome ?? null,
        workspaceDir: report.workspaceDir ?? null,
      },
    };
  }
  switch (report.code) {
    case "FOREMAN_TARGET_MISSING":
    case "FOREMAN_TARGET_UNSAFE":
    case "ACCOUNT_COMPOSITION_MISMATCH":
    case "ACCOUNT_PLUGIN_MISSING":
      return {
        outcome: "incompatible",
        code: "PROFILE_MISMATCH",
        summary: `the dedicated Factory profile cannot be used: ${report.code}`,
      };
    case "ACCOUNT_ROUTE_MALFORMED":
      // A report for another attempt or construction is not evidence of availability either.
      return null;
    case "ACCOUNT_STALE_RUNTIME":
      return unverified("HOST_PATH_UNAVAILABLE", "the runtime identity is stale; run the environment check again");
    default:
      return unverified(
        "HOST_PATH_UNAVAILABLE",
        `the account route refused with ${report.code ?? "no code"}; the environment check may need to run again`,
      );
  }
}

/** The checks the adapter accepts; a caller cannot ask for another surface. */
export const HOST_PROOF_CHECKS: readonly HostProofCheck[] = ["node", "dsh", "account"];
