/**
 * The bounded contract for proving what the host can actually do. One attempt
 * yields one envelope; only `verified` claims the host path answered, while
 * `missing` and `incompatible` are answers too. `unverified` and `stopped`
 * claim nothing about the host, so an absent host path is never read as
 * missing software, and a late reply never overwrites a newer attempt.
 */

/** The bounded result of one attempt. */
export type HostProofOutcome = "verified" | "missing" | "incompatible" | "unverified" | "stopped";

/** Why an outcome was reported; only `verified` carries no code. */
export type HostProofReasonCode =
  | "HOST_PATH_UNAVAILABLE"
  | "TIMEOUT"
  | "MALFORMED_RESPONSE"
  | "STALE_ATTEMPT"
  | "STOPPED_BY_USER"
  | "MISSING_TOOL"
  | "VERSION_MISMATCH"
  | "COMPOSITION_MISMATCH"
  | "PROFILE_MISMATCH"
  | "PROFILE_MISSING"
  | "PROFILE_UNSAFE";

/** What to prove, named by the caller; this module assumes no host API. */
export type HostProofCheck = "node" | "dsh" | "account";

/** Each check binds its attempt to the native probe under its own prefix, so the three stages
 * of one cycle never share a token and cancelling one names exactly one probe. */
const NATIVE_ATTEMPT_PREFIX: Readonly<Record<HostProofCheck, string>> = {
  node: "n",
  dsh: "d",
  account: "a",
};

/** The native probe's attempt token for one check; only letters, digits, `-` and `_` fit. */
export function nativeAttemptToken(check: HostProofCheck, attemptId: number, cycleId: string): string | null {
  const attempt = `${NATIVE_ATTEMPT_PREFIX[check]}${attemptId}-${cycleId}`;
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(attempt) ? attempt : null;
}

/** The caller names the check and, where required, the opaque runtime identity an earlier
 * `node` attempt registered. The runner adds the cycle and attempt it numbered. */
export interface HostProofRequest {
  readonly check: HostProofCheck;
  /** The environment pass's opaque target identity; required by `dsh` and `account`. */
  readonly runtimeId?: string;
}

/** What the transport sees: the caller's request bound to the attempt that asks it. */
export interface HostProofTransportRequest extends HostProofRequest {
  readonly cycleId: string;
  readonly attemptId: number;
}

/** What an injected transport may answer; `unverified` and `stopped` are the
 * runner's own verdicts, so a transport cannot claim them. */
export interface HostProofReport<T = unknown> {
  readonly outcome: "verified" | "missing" | "incompatible";
  readonly code?: HostProofReasonCode | null;
  readonly summary: string;
  readonly payload?: T;
}

/** The one result the console may show for an attempt. */
export interface HostProofEnvelope<T = unknown> {
  readonly attemptId: number;
  readonly cycleId: string;
  readonly outcome: HostProofOutcome;
  readonly code: HostProofReasonCode | null;
  readonly summary: string;
  readonly observedAt: number;
  readonly payload?: T;
}

/** How an attempt ended for its caller: a published envelope, or a superseded
 * attempt whose answer never reaches `HostProof`. */
export type HostProofSettlement<T = unknown> =
  | { readonly published: true; readonly envelope: HostProofEnvelope<T> }
  | { readonly published: false; readonly attemptId: number; readonly code: "STALE_ATTEMPT" };

/** The seam a proven host surface plugs into; the reply is the untrusted JSON
 * report a native module or host probe returns. */
export type HostProofTransport = (request: HostProofTransportRequest, signal: AbortSignal) => Promise<unknown>;

export interface HostProofOptions {
  /** One cycle groups the attempts a console check makes (initial, retry). */
  readonly cycleId?: string;
  readonly deadlineMs?: number;
  /** Test seam: the deadline timer, as `ShortcutOptions.schedule`. */
  readonly schedule?: (fire: () => void, ms: number) => () => void;
}

export interface HostProofRunner<T = unknown> {
  /** Starts an attempt. Only the newest attempt may publish: a superseded
   * attempt settles `STALE_ATTEMPT`, and its late answer is discarded. */
  run(request: HostProofRequest): Promise<HostProofSettlement<T>>;
  /** Stops the active attempt: publishes `stopped` and claims no host result.
   * With nothing active it returns null and keeps the last envelope. */
  stop(): HostProofEnvelope<T> | null;
  /** The last published envelope, or null before the first one. */
  current(): HostProofEnvelope<T> | null;
}

const DEFAULT_DEADLINE_MS = 15_000;

/** The codes a transport may claim, per outcome: the runner owns every other
 * outcome (`unverified`, `stopped`) and their codes. */
const OUTCOME_CODES: Record<"missing" | "incompatible", readonly HostProofReasonCode[]> = {
  missing: ["MISSING_TOOL"],
  incompatible: ["VERSION_MISMATCH", "COMPOSITION_MISMATCH", "PROFILE_MISMATCH", "PROFILE_MISSING", "PROFILE_UNSAFE"],
};

const REASON_CODES: readonly string[] = [
  "HOST_PATH_UNAVAILABLE",
  "TIMEOUT",
  "MALFORMED_RESPONSE",
  "STALE_ATTEMPT",
  "STOPPED_BY_USER",
  "MISSING_TOOL",
  "VERSION_MISMATCH",
  "COMPOSITION_MISMATCH",
  "PROFILE_MISMATCH",
  "PROFILE_MISSING",
  "PROFILE_UNSAFE",
];

function isReasonCode(value: unknown): value is HostProofReasonCode {
  return typeof value === "string" && REASON_CODES.includes(value);
}

/** The output boundary: the same five credential shapes Phase 0 scans with
 * (`packages/hub/src/dsh/redact.ts`), kept here as shape evidence instead of a
 * Hub dependency. A secret matching none of these shapes, or split across
 * fields, is not caught. */
export function redactHostText(input: string): string {
  return input
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted]")
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, "[redacted]")
    .replace(/Bearer\s+\S{16,}/g, "[redacted]")
    .replace(/(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/g, (match, lead: string, token: string) =>
      /^[0-9a-fA-F]{43}$/.test(token) ? match : `${lead}[redacted]`,
    )
    .replace(/(\b(?:api[_-]?key|token|secret|password)\b\s*["']?\s*[:=]\s*["']?)([^\s{[][^\s"']{7,})/gi, "$1[redacted]");
}

/** Every string in `value` redacted; arrays and plain objects keep their shape, other values pass through. */
function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactHostText(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value === null || typeof value !== "object") return value;
  const redacted: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) redacted[key] = redactValue(entry);
  return redacted;
}

interface ParsedReport {
  readonly outcome: "verified" | "missing" | "incompatible";
  readonly code: HostProofReasonCode | null;
  readonly summary: string;
  readonly payload: unknown;
}

function parseReport(value: unknown): ParsedReport | null {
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
  const outcome = report["outcome"];
  if (outcome !== "verified" && outcome !== "missing" && outcome !== "incompatible") return null;
  const summary = report["summary"];
  if (typeof summary !== "string") return null;
  const code = report["code"];
  // Only `verified` carries no code: a verified reply that names a reason contradicts itself.
  const codeAllowed =
    outcome === "verified"
      ? code === null || code === undefined
      : isReasonCode(code) && OUTCOME_CODES[outcome].includes(code);
  if (!codeAllowed) return null;
  return {
    outcome,
    code: outcome === "verified" ? null : (code as HostProofReasonCode),
    summary,
    payload: report["payload"],
  };
}

function envelopeOf<T>(
  attemptId: number,
  cycleId: string,
  outcome: HostProofOutcome,
  code: HostProofReasonCode | null,
  summary: string,
  payload?: T,
): HostProofEnvelope<T> {
  return {
    attemptId,
    cycleId,
    outcome,
    code,
    summary: redactHostText(summary),
    observedAt: Date.now(),
    ...(payload === undefined ? {} : { payload: redactValue(payload) as T }),
  };
}

interface ActiveAttempt<T> {
  readonly attemptId: number;
  readonly abort: () => void;
  readonly stale: () => void;
  readonly stop: () => HostProofEnvelope<T>;
}

const defaultSchedule: NonNullable<HostProofOptions["schedule"]> = (fire, ms) => {
  const timer = setTimeout(fire, ms);
  return () => clearTimeout(timer);
};

/** One single-flight runner: attempts are numbered monotonically, only the
 * newest may publish, and every summary and payload string leaves redacted. */
export function createHostProofRunner<T = unknown>(
  transport: HostProofTransport,
  options: HostProofOptions = {},
): HostProofRunner<T> {
  const { cycleId = "host-proof", deadlineMs = DEFAULT_DEADLINE_MS, schedule = defaultSchedule } = options;
  let attemptCount = 0;
  let active: ActiveAttempt<T> | null = null;
  let last: HostProofEnvelope<T> | null = null;

  return {
    run(request) {
      attemptCount += 1;
      const attemptId = attemptCount;
      const previous = active;
      active = null;
      if (previous) {
        previous.abort();
        previous.stale();
      }

      const controller = new AbortController();
      let settled = false;
      let cancelDeadline: () => void = () => {};
      let resolve: (value: HostProofSettlement<T>) => void = () => {};
      const settlement = new Promise<HostProofSettlement<T>>((done) => {
        resolve = done;
      });
      const finish = (value: HostProofSettlement<T>) => {
        if (settled) return;
        settled = true;
        cancelDeadline();
        resolve(value);
      };
      const publish = (
        outcome: HostProofOutcome,
        code: HostProofReasonCode | null,
        summary: string,
        payload?: T,
      ): HostProofEnvelope<T> => {
        active = null;
        last = envelopeOf(attemptId, cycleId, outcome, code, summary, payload);
        finish({ published: true, envelope: last });
        return last;
      };

      const attempt: ActiveAttempt<T> = {
        attemptId,
        abort: () => controller.abort(),
        stale: () => finish({ published: false, attemptId, code: "STALE_ATTEMPT" }),
        // No reclaim claim: the host path's work is not this module's to end.
        stop: () => {
          controller.abort();
          return publish(
            "stopped",
            "STOPPED_BY_USER",
            "stopped by user; the host path's result was discarded and no host capability is claimed",
          );
        },
      };
      active = attempt;
      cancelDeadline = schedule(() => {
        if (settled || active !== attempt) return;
        controller.abort();
        publish("unverified", "TIMEOUT", `host path did not answer within ${deadlineMs} ms`);
      }, deadlineMs);

      let answer: Promise<unknown>;
      try {
        answer = transport({ ...request, cycleId, attemptId }, controller.signal);
      } catch (error) {
        answer = Promise.reject(error);
      }
      answer.then(
        (value) => {
          if (settled || active !== attempt) return;
          const report = parseReport(value);
          if (!report) {
            publish("unverified", "MALFORMED_RESPONSE", "host path answered without a readable host proof report");
            return;
          }
          publish(report.outcome, report.code, report.summary, report.payload as T | undefined);
        },
        (error: unknown) => {
          if (settled || active !== attempt) return;
          const detail = error instanceof Error ? error.message : typeof error === "string" ? error : "transport failed";
          publish("unverified", "HOST_PATH_UNAVAILABLE", `host path unavailable: ${detail}`);
        },
      );
      return settlement;
    },
    stop() {
      return active ? active.stop() : null;
    },
    current() {
      return last;
    },
  };
}
