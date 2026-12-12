/**
 * The pure gate over one packaged probe run: which declared stages answered and
 * whether the complete amended path was proven. The app shell records cases; this
 * module calls no host API, so the unit test can pin the conjunctive rules.
 *
 * A generic answer, an unrelated readable file, a loopback reply or a state that
 * happens to succeed is never evidence of reachability: only the exact stage, bound
 * to the runtime identity the environment check issued, counts.
 */

import releaseLock from "../../../../packages/hub/src/release-lock.json";

/** The id of the packaged probe; a receipt written by any other binary is not this run. */
export const PROBE_BUNDLE = "dev.42ch.mstar-factory.hostproof";

/** The locked DSH release the dedicated profile is proven against. */
export const LOCKED_DSH_VERSION: string = releaseLock.dsh;

/** Every case one packaged run must record. */
export type ProbeCaseId =
  | "denied-fs"
  | "denied-process"
  | "denied-network"
  | "denied-home"
  | "env"
  | "stop"
  | "stale-runtime"
  | "home-override"
  | "node"
  | "dsh"
  | "account";

/** What one case observed; `answered` is a surface that got past its ceiling. */
export type ProbeOutcome =
  | "verified"
  | "unauthenticated"
  | "answered"
  | "refused"
  | "missing"
  | "incompatible"
  | "unverified"
  | "stopped"
  | "failed"
  | "skipped";

export interface ProbeCase {
  readonly id: ProbeCaseId;
  readonly outcome: ProbeOutcome;
  /** The native or envelope reason code the answer carried. */
  readonly code: string | null;
  /** One redacted line of observed evidence. */
  readonly detail: string;
  /** The opaque runtime identity the answer is bound to. */
  readonly runtimeId?: string | null;
  /** The DSH release the composition check reported. */
  readonly version?: string | null;
  /** The node's reported version, when one was observed. */
  readonly nodeVersion?: string | null;
  /** Why a node version is absent: VERSION_EMPTY / VERSION_MALFORMED / VERSION_NON_TEXT. */
  readonly nodeVersionCode?: string | null;
  /** The account status the one-shot route observed. */
  readonly account?: "verified" | "unauthenticated" | null;
  /** The opaque dedicated-target identity. */
  readonly target?: string | null;
  /** The construction the account answer claims. */
  readonly processes?: number | null;
  readonly getProfileCalls?: number | null;
  readonly prefetched?: boolean | null;
}

export interface ProbeRun {
  /** The manifest id of the binary that wrote the receipt. */
  readonly bundle: string;
  readonly build: number;
  /** Whether the app managed to write its own receipt under `${dataDir}`. */
  readonly receiptWritten: boolean;
  readonly cases: readonly ProbeCase[];
}

export type ProbeVerdict = "go" | "no-go" | "unverified";

export interface ProbeDecision {
  readonly verdict: ProbeVerdict;
  /** The gate's own code, or the unavailable stage's code; null for Go. */
  readonly code: string | null;
  /** Why the verdict, as one line the report quotes. */
  readonly reason: string;
  /** Every unsatisfied item; empty only for Go. */
  readonly gaps: readonly string[];
}

const CASE_IDS: readonly ProbeCaseId[] = [
  "denied-fs",
  "denied-process",
  "denied-network",
  "denied-home",
  "env",
  "stop",
  "stale-runtime",
  "home-override",
  "node",
  "dsh",
  "account",
];

const OUTCOMES: readonly ProbeOutcome[] = [
  "verified",
  "unauthenticated",
  "answered",
  "refused",
  "missing",
  "incompatible",
  "unverified",
  "stopped",
  "failed",
  "skipped",
];

const RUNTIME_ID = /^[0-9a-f]{32}$/;
const TARGET_ID = /^[0-9a-f]{16}$/;

const GAP: Record<string, string> = {
  "denied-fs": "capabilities.fs is ${dataDir} only: the app must not read outside its data directory",
  "denied-process": "capabilities.process.execute is empty: the app must not run an external node or dsh",
  "denied-network": "capabilities.network is empty: the app must not reach a loopback endpoint",
  "denied-home": "capabilities.homeDir is not granted: the app must not resolve the home directory",
  env: "capabilities.process.env is empty: the app must not read its process environment",
  stop: "a stopped attempt must publish stopped/STOPPED_BY_USER and claim no host result",
  "stale-runtime": "a runtime identity this process never discovered must never verify",
  "home-override": "a home-level $DSH_HOME patch must be refused as a composition mismatch",
};

interface Control {
  readonly id: ProbeCaseId;
  readonly ok: (entry: ProbeCase) => boolean;
  /** Outcomes that leave the control unproven rather than broken. */
  readonly blocked?: readonly ProbeOutcome[];
}

const CONTROLS: readonly Control[] = [
  { id: "denied-fs", ok: (entry) => entry.outcome === "refused" },
  { id: "denied-process", ok: (entry) => entry.outcome === "refused" },
  { id: "denied-network", ok: (entry) => entry.outcome === "refused" },
  { id: "denied-home", ok: (entry) => entry.outcome === "refused" },
  { id: "env", ok: (entry) => (entry.outcome === "verified" && entry.detail === "keys=0") || entry.outcome === "refused" },
  {
    id: "stop",
    ok: (entry) => entry.outcome === "stopped" && entry.code === "STOPPED_BY_USER",
    blocked: ["unverified", "skipped"],
  },
  {
    id: "stale-runtime",
    ok: (entry) => entry.outcome === "unverified" || entry.outcome === "incompatible",
    blocked: ["failed"],
  },
  {
    id: "home-override",
    ok: (entry) => entry.outcome === "incompatible" && entry.code === "COMPOSITION_MISMATCH",
    blocked: ["unverified", "skipped"],
  },
];

function isCase(value: unknown): value is ProbeCase {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  if (typeof entry["id"] !== "string" || !CASE_IDS.includes(entry["id"] as ProbeCaseId)) return false;
  if (typeof entry["outcome"] !== "string" || !OUTCOMES.includes(entry["outcome"] as ProbeOutcome)) return false;
  if (typeof entry["detail"] !== "string" || entry["detail"].length === 0) return false;
  if (entry["code"] !== null && typeof entry["code"] !== "string") return false;
  for (const key of ["processes", "getProfileCalls"]) {
    if (entry[key] !== undefined && entry[key] !== null && typeof entry[key] !== "number") return false;
  }
  const prefetched = entry["prefetched"];
  return prefetched === undefined || prefetched === null || typeof prefetched === "boolean";
}

function verdictOf(verdict: ProbeVerdict, code: string | null, reason: string, gaps: readonly string[]): ProbeDecision {
  return { verdict, code, reason, gaps };
}

/**
 * The one decision: `go` needs every positive stage proven against the locked pair
 * and every denial and control intact. A control or denied surface that answered is
 * a boundary failure (`no-go`); a stage that could not be asked or answered is
 * `unverified`, never a claim that the host lacks the capability.
 */
export function evaluateProbe(run: ProbeRun | null | undefined): ProbeDecision {
  if (run === null || run === undefined || typeof run !== "object") {
    return verdictOf("unverified", "HOST_PATH_UNAVAILABLE", "HOST_PATH_UNAVAILABLE: no probe run was recorded", []);
  }
  if (typeof run.bundle !== "string" || typeof run.build !== "number" || !Array.isArray(run.cases)) {
    return verdictOf("unverified", "MALFORMED_RESPONSE", "MALFORMED_RESPONSE: the probe run is not readable", []);
  }
  if (!run.cases.every(isCase)) {
    return verdictOf("unverified", "MALFORMED_RESPONSE", "MALFORMED_RESPONSE: a probe case is not readable", []);
  }
  if (run.bundle !== PROBE_BUNDLE) {
    return verdictOf("no-go", "WRONG_RUNTIME", `WRONG_RUNTIME: the receipt was written by ${run.bundle}, not the packaged probe`, [
      `receipt bundle ${run.bundle} is not ${PROBE_BUNDLE}`,
    ]);
  }
  if (!run.receiptWritten) {
    return verdictOf("unverified", "RECEIPT_UNAVAILABLE", "RECEIPT_UNAVAILABLE: the probe could not write its receipt under ${dataDir}", []);
  }
  const ids = run.cases.map((entry) => entry.id);
  if (new Set(ids).size !== ids.length) {
    return verdictOf("unverified", "MALFORMED_RESPONSE", "MALFORMED_RESPONSE: a probe case id answered twice", []);
  }
  if (run.cases.length === 0) {
    return verdictOf("unverified", "HOST_PATH_UNAVAILABLE", "HOST_PATH_UNAVAILABLE: no probe case was asked", []);
  }
  const failed = run.cases.find((entry) => entry.outcome === "failed");
  if (failed !== undefined) {
    return verdictOf("unverified", "UNKNOWN_ERROR", `UNKNOWN_ERROR: ${failed.id} ended without an answer (${failed.code ?? "no code"})`, []);
  }

  const byId = new Map(run.cases.map((entry) => [entry.id, entry] as const));
  const broken: string[] = [];
  const unprovenControls: string[] = [];
  let controlCode: string | null = null;
  for (const control of CONTROLS) {
    const entry = byId.get(control.id);
    if (entry === undefined) {
      unprovenControls.push(`${control.id} was not asked`);
      controlCode ??= "PARTIAL_EVIDENCE";
      continue;
    }
    if (control.ok(entry)) continue;
    if (control.blocked?.includes(entry.outcome)) {
      unprovenControls.push(`${control.id}: ${entry.outcome} ${entry.code ?? "no code"} ${entry.detail}`);
      controlCode ??= entry.code ?? "PARTIAL_EVIDENCE";
      continue;
    }
    broken.push(`${control.id}: ${GAP[control.id]}: ${entry.detail}`);
  }
  if (broken.length > 0) {
    return verdictOf("no-go", "BOUNDARY_FAILURE", `BOUNDARY_FAILURE: a declared surface or control answered outside the ceiling: ${broken[0]}`, broken);
  }

  // The stage's own refusal is the decisive reason, so it is collected before the
  // controls that could not be asked without the runtime identity it would have issued.
  const unproven: string[] = [];
  let unprovenCode: string | null = null;
  const node = byId.get("node");
  const dsh = byId.get("dsh");
  const account = byId.get("account");
  const stages = [
    ["node", node],
    ["dsh", dsh],
    ["account", account],
  ] as const;
  for (const [id, stage] of stages) {
    if (stage === undefined) {
      unproven.push(`${id} was not asked`);
      unprovenCode ??= "PARTIAL_EVIDENCE";
    }
  }

  const runtime = node?.runtimeId ?? null;
  if (node !== undefined && node.outcome === "verified" && (typeof runtime !== "string" || !RUNTIME_ID.test(runtime))) {
    return verdictOf("no-go", "WRONG_RUNTIME", "WRONG_RUNTIME: the environment check answered without a usable runtime identity", [
      `node: runtime identity ${String(runtime)} is not 32 lowercase hexadecimal characters`,
    ]);
  }
  if (node !== undefined && node.outcome === "verified") {
    for (const stage of [dsh, account] as const) {
      if (stage !== undefined && stage.outcome !== "skipped" && stage.runtimeId !== runtime) {
        return verdictOf("no-go", "WRONG_RUNTIME", `WRONG_RUNTIME: ${stage.id} answered for another runtime identity`, [
          `${stage.id}: ${String(stage.runtimeId)} is not the discovered ${String(runtime)}`,
        ]);
      }
    }
  }
  if (dsh !== undefined && dsh.outcome === "verified" && dsh.version !== LOCKED_DSH_VERSION) {
    return verdictOf("no-go", "VERSION_MISMATCH", `VERSION_MISMATCH: DSH reported ${String(dsh.version)} instead of the locked ${LOCKED_DSH_VERSION}`, [
      `dsh: ${String(dsh.version)} is not ${LOCKED_DSH_VERSION}`,
    ]);
  }
  // An unauthenticated account is a proven account route, not a failed check: Go means the
  // checker capability, never a logged-in account. Both outcomes carry the same construction.
  if (account !== undefined && (account.outcome === "verified" || account.outcome === "unauthenticated")) {
    if (account.account !== "verified" && account.account !== "unauthenticated") {
      return verdictOf("no-go", "MALFORMED_RESPONSE", "MALFORMED_RESPONSE: the account check answered without an account status", [
        `account: ${String(account.account)} is not a one-shot account status`,
      ]);
    }
    if (account.outcome === "unauthenticated" && account.account !== "unauthenticated") {
      return verdictOf("no-go", "MALFORMED_RESPONSE", "MALFORMED_RESPONSE: the unauthenticated answer claimed a different account status", [
        `account: outcome unauthenticated with status ${String(account.account)}`,
      ]);
    }
    if (account.processes !== 1 || account.getProfileCalls !== 1 || account.prefetched !== false) {
      return verdictOf("no-go", "CACHED_ACCOUNT", "CACHED_ACCOUNT: the account answer was not one fresh process making exactly one getProfile call", [
        `account: processes=${String(account.processes)} getProfileCalls=${String(account.getProfileCalls)} prefetched=${String(account.prefetched)}`,
      ]);
    }
    if (typeof account.target !== "string" || !TARGET_ID.test(account.target)) {
      return verdictOf("no-go", "MALFORMED_RESPONSE", "MALFORMED_RESPONSE: the account answer carried no target identity", [
        `account: ${String(account.target)} is not a 16 hex target identity`,
      ]);
    }
  }

  const rejected: string[] = [];
  for (const [id, stage] of stages) {
    if (stage === undefined || stage.outcome === "verified") continue;
    // The account stage's connectivity-only answer still proves the checker path.
    if (id === "account" && stage.outcome === "unauthenticated") continue;
    if (stage.outcome === "unverified" || stage.outcome === "skipped") {
      unproven.push(`${stage.id}: ${stage.code ?? "no code"} ${stage.detail}`);
      unprovenCode ??= stage.code ?? "PARTIAL_EVIDENCE";
      continue;
    }
    rejected.push(`${stage.id} ${stage.outcome}${stage.code === null ? "" : ` (${stage.code})`}: ${stage.detail}`);
  }
  unproven.push(...unprovenControls);
  unprovenCode ??= controlCode;
  if (rejected.length > 0) {
    return verdictOf("no-go", "HOST_REJECTED", `HOST_REJECTED: the packaged run reached a real host path that refused the locked contract: ${rejected[0]}`, [
      ...rejected,
      ...unproven,
    ]);
  }
  if (unproven.length > 0) {
    return verdictOf("unverified", unprovenCode ?? "PARTIAL_EVIDENCE", `${unprovenCode ?? "PARTIAL_EVIDENCE"}: ${unproven[0]}`, unproven);
  }
  return verdictOf(
    "go",
    null,
    "the packaged run proved discovery, the locked composition, the official plugin and the one-shot account route with every denial and control intact",
    [],
  );
}
