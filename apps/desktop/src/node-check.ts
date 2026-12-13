/**
 * The pure external-Node verdict: one HostProof answer becomes exactly one of five states. It reads
 * no environment, starts nothing and exposes no path, so the console has one way to turn an
 * attempt into a verdict.
 *
 * The range and the reference version come from the Hub release lock, the same JSON the probe and
 * the guidance read: one re-pin moves every reader, and nothing here restates a version.
 */
import releaseLock from "../../../packages/hub/src/release-lock.json";
import { redactHostText, type HostProofEnvelope, type HostProofReasonCode } from "./host-proof";

/** The compatibility evidence every verdict uses; the release lock owns the range. */
export const DESKTOP_NODE_RANGE: string = releaseLock.nodeRange;

/** What a proven `node` attempt must carry: the selected runtime's own `--version` report and the
 * opaque identity the native pass registered. Either one missing proves no runtime. */
export interface ExternalNodePayload {
  readonly nodeVersion: string;
  readonly runtimeId: string;
}

export type ExternalNodeStatus = "verified" | "missing" | "incompatible" | "unverified" | "stopped";

export interface NodeCheckResult {
  readonly status: ExternalNodeStatus;
  readonly code: HostProofReasonCode | null;
  /** The selected runtime's version, kept only when it has a version shape. */
  readonly observedVersion: string | null;
  readonly runtimeId: string | null;
  /** What the search answered about each executable; `null` when the report never named it. */
  readonly nodeFound: boolean | null;
  readonly dshFound: boolean | null;
  /** Redacted, path-free text for disclosure; never a command or a host path. */
  readonly summary: string;
}

/** The executables a `missing` answer names, when the report carries that distinction. */
interface ToolAvailability {
  readonly nodeFound: boolean | null;
  readonly dshFound: boolean | null;
}

const UNKNOWN_AVAILABILITY: ToolAvailability = { nodeFound: null, dshFound: null };

type Tuple = readonly [number, number, number];

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/;

/** An opaque native identity, not a path or a credential. */
const RUNTIME_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

function tupleOf(match: RegExpExecArray): Tuple {
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function parseVersion(version: string): Tuple | null {
  const match = VERSION.exec(version);
  return match === null ? null : tupleOf(match);
}

/** The normal spelling of an observed version, or `null` when the text is not a version. */
export function normalizeNodeVersion(version: string): string | null {
  const match = VERSION.exec(version);
  return match === null ? null : `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}`;
}

function compareTuples(left: Tuple, right: Tuple): number {
  for (let index = 0; index < 3; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * The Hub pin's range semantics: `^X.Y.Z` and `>=X.Y.Z` alternatives on the numeric tuple. Any
 * other syntax is unsupported instead of silently accepted, as in the Hub pin.
 */
export function satisfiesExternalNodeRange(version: string, range: string = DESKTOP_NODE_RANGE): boolean {
  const tuple = parseVersion(version);
  if (tuple === null) return false;
  for (const alternative of range.split("||").map((part) => part.trim())) {
    const caret = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(alternative);
    if (caret !== null) {
      const floor = tupleOf(caret);
      const ceiling: Tuple = [floor[0] + 1, 0, 0];
      if (compareTuples(tuple, floor) >= 0 && compareTuples(tuple, ceiling) < 0) return true;
      continue;
    }
    const atLeast = /^>=(\d+)\.(\d+)\.(\d+)$/.exec(alternative);
    if (atLeast !== null) {
      if (compareTuples(tuple, tupleOf(atLeast)) >= 0) return true;
      continue;
    }
    throw new Error(`NODE_RANGE_UNSUPPORTED: ${range}`);
  }
  return false;
}

function payloadOf(value: unknown): ExternalNodePayload | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const nodeVersion = record["nodeVersion"];
  const runtimeId = record["runtimeId"];
  if (typeof nodeVersion !== "string" || typeof runtimeId !== "string" || !RUNTIME_ID.test(runtimeId)) return null;
  return { nodeVersion, runtimeId };
}

function availabilityOf(value: unknown): ToolAvailability {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return UNKNOWN_AVAILABILITY;
  const record = value as Record<string, unknown>;
  const nodeFound = record["nodeFound"];
  const dshFound = record["dshFound"];
  return {
    nodeFound: typeof nodeFound === "boolean" ? nodeFound : null,
    dshFound: typeof dshFound === "boolean" ? dshFound : null,
  };
}

/** The lone discovered node's own version from a missing answer: no found node, no version. */
function missingVersionOf(value: unknown, availability: ToolAvailability): string | null {
  if (availability.nodeFound !== true) return null;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const version = (value as Record<string, unknown>)["nodeVersion"];
  return typeof version === "string" ? normalizeNodeVersion(version) : null;
}

function verdict(
  status: ExternalNodeStatus,
  code: HostProofReasonCode | null,
  observedVersion: string | null,
  runtimeId: string | null,
  summary: string,
  availability: ToolAvailability = UNKNOWN_AVAILABILITY,
): NodeCheckResult {
  return {
    status,
    code,
    observedVersion,
    runtimeId,
    nodeFound: availability.nodeFound,
    dshFound: availability.dshFound,
    summary: redactHostText(summary),
  };
}

/**
 * Turns one `node` attempt into the console's verdict. A `verified` report is only a claim until
 * its payload names the selected runtime and that runtime's version satisfies the range; an
 * unreadable or incomplete answer is `unverified`, never `missing`.
 */
export function evaluateExternalNodeProof(
  envelope: HostProofEnvelope<ExternalNodePayload>,
  referenceNode: string,
): NodeCheckResult {
  const payload = payloadOf(envelope.payload);

  if (envelope.outcome === "stopped") {
    return verdict("stopped", "STOPPED_BY_USER", null, null, envelope.summary);
  }
  if (envelope.outcome === "unverified") {
    return verdict("unverified", envelope.code ?? "MALFORMED_RESPONSE", null, null, envelope.summary);
  }
  if (envelope.outcome === "missing") {
    // The native search says which executable it did not find; without that answer the console
    // must not turn one missing tool into two, so the summary stays neutral.
    const availability = availabilityOf(envelope.payload);
    const summary =
      availability.nodeFound === false && availability.dshFound === false
        ? "no external node or dsh was found on the host path"
        : availability.nodeFound === false
          ? "no external node was found on the host path"
          : availability.dshFound === false
            ? "no external dsh was found on the host path"
            : "the host path reported no usable external runtime";
    // A missing pair can still prove the node it found: the version is standalone evidence, never
    // a runtime identity, and compatibility stays the snapshot consumer's tick decision.
    return verdict(
      "missing",
      "MISSING_TOOL",
      missingVersionOf(envelope.payload, availability),
      null,
      summary,
      availability,
    );
  }
  if (envelope.outcome === "incompatible") {
    const observed = payload === null ? null : normalizeNodeVersion(payload.nodeVersion);
    return verdict(
      "incompatible",
      envelope.code ?? "VERSION_MISMATCH",
      observed,
      null,
      observed === null
        ? `the selected external node is outside ${DESKTOP_NODE_RANGE}; the application's reference is node ${referenceNode}`
        : `the selected external node ${observed} is outside ${DESKTOP_NODE_RANGE}; the application's reference is node ${referenceNode}`,
    );
  }

  if (payload === null) {
    return verdict(
      "unverified",
      "MALFORMED_RESPONSE",
      null,
      null,
      "the host path reported a node without a readable runtime identity and version",
    );
  }
  const observed = normalizeNodeVersion(payload.nodeVersion);
  if (observed === null) {
    return verdict(
      "unverified",
      "MALFORMED_RESPONSE",
      null,
      null,
      "the host path reported a node version without a version shape",
    );
  }
  if (!satisfiesExternalNodeRange(observed)) {
    return verdict(
      "incompatible",
      "VERSION_MISMATCH",
      observed,
      null,
      `the selected external node ${observed} is outside ${DESKTOP_NODE_RANGE}; the application's reference is node ${referenceNode}`,
    );
  }
  return verdict(
    "verified",
    null,
    observed,
    payload.runtimeId,
    `external node ${observed} is compatible with ${DESKTOP_NODE_RANGE}`,
  );
}
