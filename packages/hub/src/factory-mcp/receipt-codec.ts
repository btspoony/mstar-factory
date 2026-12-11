/**
 * The attempt-scoped receipt codec: the files one attempt owns, their names and the exact-match
 * gates, with no I/O import. Both runtime domains load this module — the application graph and the
 * owned-Node plugin — so nothing here may read a file, start a process or touch a store (Rule 3 of
 * `specs/native-foundations.md` §0.1). Each domain keeps its own I/O half: the application's is
 * `readiness.ts` over `fs/promises`, the owned-Node one is `receipts.ts` over `node:fs`.
 */
/** The one server name the profile row, the tool registry, and the receipts agree on. */
export const MCP_SERVER_NAME = "factory";
/** The one model-visible tool; a receipt proves exactly this roster. */
export const MCP_TOOL_NAME = "escalate_to_human";
/** The revision pinned dsh 0.2.3-alpha.3 negotiates with the 2.2.0 client and server. */
export const MCP_PROTOCOL_VERSION = "2025-11-25";
/** The Hub waits this long for an admission proof; it exceeds the client's 10 s startup budget. */
export const READINESS_WAIT_MS = 15_000;

/** `MSTAR_FACTORY_READY_DIR`: the attempt directory the Hub creates before launch. */
export const FACTORY_READY_DIR_ENV = "MSTAR_FACTORY_READY_DIR";

/** The attempt record the Hub writes before launch; every receipt needs the id it holds. */
export const ATTEMPT_FILE = "attempt.json";
const SERVER_RECEIPT_FILE = "mcp-ready.json";
const SERVER_LANDED_FILE = "mcp-landed.json";
const CLIENT_RECEIPT_FILE = "dsh-ready.json";
const CLIENT_LANDED_FILE = "dsh-landed.json";
const CLOSED_RECEIPT_FILE = "dsh-closed.json";

const RECEIPT_KEYS = [
  "factoryId",
  "attemptId",
  "serverName",
  "protocolVersion",
  "tools",
  "readyAt",
] as const;

const LANDED_KEYS = ["factoryId", "attemptId", "serverName", "protocolVersion", "landedNs"] as const;

const CLOSED_KEYS = ["factoryId", "attemptId", "serverName", "state", "reason", "closedAt"] as const;

/** The closed list of invalidation causes; each is written once per attempt. */
export const CLOSED_REASONS = ["startup-failed", "connection-lost", "disposed"] as const;

export type ClosedReason = (typeof CLOSED_REASONS)[number];

/** The attempt-scoped readiness record; readiness evidence, never an alarm or intent authority. */
export interface ReadyReceipt {
  readonly factoryId: string;
  readonly attemptId: string;
  readonly serverName: string;
  readonly protocolVersion: string;
  readonly tools: readonly string[];
  readonly readyAt: string;
}

/** The monotonic invalidation record; no DSH error, path, credential, or provider text is persisted. */
export interface ClosedReceipt {
  readonly factoryId: string;
  readonly attemptId: string;
  readonly serverName: string;
  readonly state: "closed";
  readonly reason: ClosedReason;
  readonly closedAt: string;
}

/**
 * The proof that a ready receipt is actually published: the writer samples the shared monotonic clock
 * immediately after its atomic link, so a process paused after sampling still records the later
 * landing time and is refused rather than admitted. It is written beside the receipt, never inside
 * it: a time stamped before the link could only prove intent.
 */
export interface LandingProof {
  readonly factoryId: string;
  readonly attemptId: string;
  readonly serverName: string;
  readonly protocolVersion: string;
  readonly landedNs: string;
}

/** What the Hub knows about the attempt it launched; a receipt must match all of it. */
export interface ReceiptExpectation {
  readonly factoryId: string;
  readonly attemptId: string;
  readonly serverName: string;
  readonly protocolVersion: string;
  readonly tools: readonly string[];
}

export type ReceiptRefusal =
  | "absent"
  | "malformed"
  | "wrong-factory"
  | "wrong-attempt"
  | "wrong-server"
  | "wrong-protocol"
  | "wrong-roster"
  /** A matching closed receipt exists: invalidation outranks either ready proof. */
  | "closed"
  /** The launch-relative deadline passed before an exact proof was accepted. */
  | "expired"
  /** The channel was already dead (child exited, wire latched) before acceptance. */
  | "stopped"
  /** The caller cancelled before acceptance. */
  | "cancelled";

export type ReceiptVerdict =
  /**
   * `admittedAfterDeadline` is set only when the first observation fell at or past the bound and the
   * post-link landing proofs admitted it: the caller that rechecks the same bound at handoff must let
   * that verdict through, while an in-window admission keeps the plain shape.
   */
  | { readonly ok: true; readonly admittedAfterDeadline?: true }
  | { readonly ok: false; readonly reason: ReceiptRefusal };

/**
 * `written`/`kept` name how the receipt came to be on disk; `unproven` means it is published but the
 * landing proof could not be, and `refused` means no receipt was written at all.
 */
export type ReceiptWrite = "written" | "kept" | "unproven" | "refused";

/**
 * One receipt file inside the attempt directory. A plain `/` join keeps this module free of a path
 * import: both names are POSIX on the hosts the application runs on, and Windows is not ported.
 */
function receiptFile(readyDir: string, file: string): string {
  return readyDir === "" || readyDir.endsWith("/") ? `${readyDir}${file}` : `${readyDir}/${file}`;
}

/** The attempt record itself: the launch anchor and claimed id every receipt is matched against. */
export function attemptPath(readyDir: string): string {
  return receiptFile(readyDir, ATTEMPT_FILE);
}

export function serverReadyReceiptPath(readyDir: string): string {
  return receiptFile(readyDir, SERVER_RECEIPT_FILE);
}

export function serverLandingPath(readyDir: string): string {
  return receiptFile(readyDir, SERVER_LANDED_FILE);
}

export function clientReadyReceiptPath(readyDir: string): string {
  return receiptFile(readyDir, CLIENT_RECEIPT_FILE);
}

export function clientLandingPath(readyDir: string): string {
  return receiptFile(readyDir, CLIENT_LANDED_FILE);
}

export function closedReceiptPath(readyDir: string): string {
  return receiptFile(readyDir, CLOSED_RECEIPT_FILE);
}

/** A canonical decimal nanosecond count; JSON has no integer type, so the value crosses as text. */
export function isNsText(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]+$/.test(value);
}

/**
 * The exact-match gate: the field set, `readyAt`, and every identity field must match the attempt,
 * and the raw tool list must be exactly the expected one in order.
 */
export function acceptReadyReceipt(value: unknown, expected: ReceiptExpectation): ReceiptVerdict {
  if (value === null || value === undefined) return { ok: false, reason: "absent" };
  if (typeof value !== "object" || Array.isArray(value)) return { ok: false, reason: "malformed" };
  const receipt = value as Record<string, unknown>;
  const keys = Object.keys(receipt);
  if (keys.length !== RECEIPT_KEYS.length || !RECEIPT_KEYS.every((key) => keys.includes(key))) {
    return { ok: false, reason: "malformed" };
  }
  if (typeof receipt.readyAt !== "string" || Number.isNaN(Date.parse(receipt.readyAt))) {
    return { ok: false, reason: "malformed" };
  }
  if (receipt.factoryId !== expected.factoryId) return { ok: false, reason: "wrong-factory" };
  if (receipt.attemptId !== expected.attemptId) return { ok: false, reason: "wrong-attempt" };
  if (receipt.serverName !== expected.serverName) return { ok: false, reason: "wrong-server" };
  if (receipt.protocolVersion !== expected.protocolVersion) {
    return { ok: false, reason: "wrong-protocol" };
  }
  const tools = receipt.tools;
  if (
    !Array.isArray(tools) ||
    tools.length !== expected.tools.length ||
    !tools.every((tool, index) => tool === expected.tools[index])
  ) {
    return { ok: false, reason: "wrong-roster" };
  }
  return { ok: true };
}

/** The exact-match gate for the invalidation record; a receipt for another attempt is not authority. */
export function acceptClosedReceipt(value: unknown, expected: ReceiptExpectation): ReceiptVerdict {
  if (value === null || value === undefined) return { ok: false, reason: "absent" };
  if (typeof value !== "object" || Array.isArray(value)) return { ok: false, reason: "malformed" };
  const receipt = value as Record<string, unknown>;
  const keys = Object.keys(receipt);
  if (keys.length !== CLOSED_KEYS.length || !CLOSED_KEYS.every((key) => keys.includes(key))) {
    return { ok: false, reason: "malformed" };
  }
  if (typeof receipt.closedAt !== "string" || Number.isNaN(Date.parse(receipt.closedAt))) {
    return { ok: false, reason: "malformed" };
  }
  if (receipt.state !== "closed") return { ok: false, reason: "malformed" };
  if (!CLOSED_REASONS.includes(receipt.reason as ClosedReason)) return { ok: false, reason: "malformed" };
  if (receipt.factoryId !== expected.factoryId) return { ok: false, reason: "wrong-factory" };
  if (receipt.attemptId !== expected.attemptId) return { ok: false, reason: "wrong-attempt" };
  if (receipt.serverName !== expected.serverName) return { ok: false, reason: "wrong-server" };
  return { ok: true };
}

function identity(receipt: ReadyReceipt): string {
  return JSON.stringify([
    receipt.factoryId,
    receipt.attemptId,
    receipt.serverName,
    receipt.protocolVersion,
    receipt.tools,
  ]);
}

/** Whether a stored receipt is the same attempt's receipt as the one a writer would publish. */
export function sameReceipt(value: unknown, expected: ReadyReceipt): boolean {
  if (typeof value !== "object" || value === null) return false;
  const keys = Object.keys(value);
  if (keys.length !== RECEIPT_KEYS.length || !RECEIPT_KEYS.every((key) => keys.includes(key))) {
    return false;
  }
  return identity(value as ReadyReceipt) === identity(expected);
}

/** The landing proof's own exact-match gate; a proof for another attempt is not a time for this one. */
export function acceptLandingProof(value: unknown, expected: ReceiptExpectation): LandingProof | null {
  if (typeof value !== "object" || value === null) return null;
  const proof = value as Record<string, unknown>;
  const keys = Object.keys(proof);
  if (keys.length !== LANDED_KEYS.length || !LANDED_KEYS.every((key) => keys.includes(key))) return null;
  if (
    proof.factoryId !== expected.factoryId ||
    proof.attemptId !== expected.attemptId ||
    proof.serverName !== expected.serverName ||
    proof.protocolVersion !== expected.protocolVersion
  ) {
    return null;
  }
  return isNsText(proof.landedNs) ? (proof as unknown as LandingProof) : null;
}
