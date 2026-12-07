/**
 * The attempt-scoped receipt codec: the files one attempt owns.
 *
 * `mcp-ready.json` is the server's health proof at `tools/list` time; `dsh-ready.json` is the DSH
 * plugin's proof that the pinned client registered the exact tool generation; `dsh-closed.json` is
 * the monotonic invalidation that outranks both. Each ready receipt carries a landing proof beside
 * it, sampled after its own atomic link, so a receipt first observed at the deadline can still be
 * shown to have been published inside the budget. Nothing here imports the Hub package, so the
 * DSH-side plugin can load this module from the pinned runtime.
 */
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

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

const ATTEMPT_FILE = "attempt.json";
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

/**
 * `process.hrtime.bigint()` reads the host's monotonic clock, which every process on the same host
 * shares. The Hub records the launch anchor and each writer records its own landing time in the same
 * units, so "written within the deadline" is comparable across processes without a wall clock.
 */
export function monotonicNs(): bigint {
  return process.hrtime.bigint();
}

/** A canonical decimal nanosecond count; JSON has no integer type, so the value crosses as text. */
function isNsText(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]+$/.test(value);
}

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

/** `<factoryDir>/runtime/<sha256(attemptId)>`: the one directory an attempt owns. */
export function attemptReadyDir(factoryDir: string, attemptId: string): string {
  return join(factoryDir, "runtime", createHash("sha256").update(attemptId).digest("hex"));
}

/**
 * The Hub writes the claimed attempt id here because the hashed directory does not reveal it. Every
 * receipt file is reset: a crashed attempt's evidence is never reused by the next launch.
 */
export function createAttemptReadyDir(factoryDir: string, attemptId: string): string {
  const readyDir = attemptReadyDir(factoryDir, attemptId);
  mkdirSync(readyDir, { recursive: true, mode: 0o700 });
  for (const target of [
    serverReadyReceiptPath(readyDir),
    serverLandingPath(readyDir),
    clientReadyReceiptPath(readyDir),
    clientLandingPath(readyDir),
    closedReceiptPath(readyDir),
  ]) {
    try {
      unlinkSync(target);
    } catch {
      // No receipt is the normal case.
    }
  }
  // The anchor is the launch-relative start every landing proof is measured against.
  writeFileSync(
    join(readyDir, ATTEMPT_FILE),
    JSON.stringify({ attemptId, anchorNs: monotonicNs().toString() }),
    { mode: 0o600 },
  );
  return readyDir;
}

export function serverReadyReceiptPath(readyDir: string): string {
  return join(readyDir, SERVER_RECEIPT_FILE);
}

export function serverLandingPath(readyDir: string): string {
  return join(readyDir, SERVER_LANDED_FILE);
}

export function clientReadyReceiptPath(readyDir: string): string {
  return join(readyDir, CLIENT_RECEIPT_FILE);
}

export function clientLandingPath(readyDir: string): string {
  return join(readyDir, CLIENT_LANDED_FILE);
}

export function closedReceiptPath(readyDir: string): string {
  return join(readyDir, CLOSED_RECEIPT_FILE);
}

/** The attempt id the Hub wrote before launch; anything unreadable means no receipt may be written. */
export function readAttemptId(readyDir: string): string | null {
  try {
    const value: unknown = JSON.parse(readFileSync(join(readyDir, ATTEMPT_FILE), "utf8"));
    if (typeof value !== "object" || value === null || !("attemptId" in value)) return null;
    const attemptId = value.attemptId;
    return typeof attemptId === "string" && attemptId.length > 0 ? attemptId : null;
  } catch {
    return null;
  }
}

/**
 * The launch anchor the Hub wrote before starting the channel. A missing or malformed anchor means
 * the Hub cannot prove when a receipt was published, so a bound-time observation cannot be accepted.
 */
export function readAttemptAnchorNs(readyDir: string): bigint | null {
  try {
    const value: unknown = JSON.parse(readFileSync(join(readyDir, ATTEMPT_FILE), "utf8"));
    if (typeof value !== "object" || value === null || !("anchorNs" in value)) return null;
    const anchorNs = value.anchorNs;
    return isNsText(anchorNs) ? BigInt(anchorNs) : null;
  } catch {
    return null;
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return null;
  }
}

/** The raw stored server receipt, or `null` when it is absent or not JSON. */
export function readServerReadyReceipt(readyDir: string): unknown {
  return readJson(serverReadyReceiptPath(readyDir));
}

/** The raw stored client receipt, or `null` when it is absent or not JSON. */
export function readClientReadyReceipt(readyDir: string): unknown {
  return readJson(clientReadyReceiptPath(readyDir));
}

/** The raw stored closed receipt, or `null` when it is absent or not JSON. */
export function readClosedReceipt(readyDir: string): unknown {
  return readJson(closedReceiptPath(readyDir));
}

/**
 * The raw closed receipt with a probe between the read and its evaluation: `during` runs after
 * `readJson` returns, never inside the filesystem read, and before any caller interprets the value.
 */
export function readClosedReceiptFile(readyDir: string, during?: () => void): unknown {
  const raw = readJson(closedReceiptPath(readyDir));
  during?.();
  return raw;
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

/**
 * Dual-proof admission: a matching closed receipt refuses first, then the server's health proof,
 * then the client's registration proof. Either proof alone is insufficient.
 */
export function acceptCarrierReady(readyDir: string, expected: ReceiptExpectation): ReceiptVerdict {
  if (acceptClosedReceipt(readClosedReceipt(readyDir), expected).ok) {
    return { ok: false, reason: "closed" };
  }
  const server = acceptReadyReceipt(readServerReadyReceipt(readyDir), expected);
  if (!server.ok) return server;
  return acceptReadyReceipt(readClientReadyReceipt(readyDir), expected);
}

/**
 * The receipt's landing time in the host's monotonic units, or `null` when the proof is absent,
 * partial, or belongs to another attempt. Every doubt is a refusal: the Hub may then only deny.
 */
export function readLandingNs(landedPath: string, expected: ReceiptExpectation): bigint | null {
  const value = readJson(landedPath);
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
  return isNsText(proof.landedNs) ? BigInt(proof.landedNs) : null;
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

function sameReceipt(value: unknown, expected: ReadyReceipt): boolean {
  if (typeof value !== "object" || value === null) return false;
  const keys = Object.keys(value);
  if (keys.length !== RECEIPT_KEYS.length || !RECEIPT_KEYS.every((key) => keys.includes(key))) {
    return false;
  }
  return identity(value as ReadyReceipt) === identity(expected);
}

/**
 * Writes one readiness receipt atomically (`tmp` + `link`, mode `0600`) and never replaces a
 * different one: an existing receipt with the same identity is kept, anything else is refused, and
 * either way its landing proof is sampled after the receipt is published. No attempt id means no
 * receipt, so a missing `attempt.json` stays a failure rather than a false proof.
 */
function writeReadyReceipt(target: string, landedPath: string, expected: ReadyReceipt): ReceiptWrite {
  if (existsSync(target)) {
    if (!sameReceipt(readJson(target), expected)) return "refused";
    // An earlier writer published this receipt without its landing time; the proof sampled now is
    // still a post-link moment, so readiness stays provable instead of failing closed.
    return writeLandingProof(landedPath, expected) === "refused" ? "unproven" : "kept";
  }

  const staging = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(staging, JSON.stringify(expected), { mode: 0o600 });
  } catch {
    // ENOSPC/EACCES/ENOENT on the staging file publishes nothing; never an escaping error.
    return "refused";
  }
  try {
    // A hard link refuses to replace a receipt another process created between the check and here.
    linkSync(staging, target);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "EEXIST") {
      if (!sameReceipt(readJson(target), expected)) return "refused";
      return writeLandingProof(landedPath, expected) === "refused" ? "unproven" : "kept";
    }
    return "refused";
  } finally {
    try {
      unlinkSync(staging);
    } catch {
      // The staging file is already gone when the link never happened on some filesystems.
    }
  }
  // Sampled only now: the receipt is published, so this is the moment admission could have seen it.
  // A failed proof leaves the receipt in place, so the outcome is unproven, never unwritten.
  return writeLandingProof(landedPath, expected) === "refused" ? "unproven" : "written";
}

/**
 * Publishes the landing proof for an already published receipt. A failed or lost proof is a refusal
 * even though the receipt stays: readiness without a landing time cannot be shown to be timely. An
 * un-writable staging file (`ENOSPC`, `EACCES`) is the same refusal, never an escaping error.
 */
function writeLandingProof(
  landedPath: string,
  expected: ReadyReceipt,
): "written" | "kept" | "refused" {
  const proof: LandingProof = {
    factoryId: expected.factoryId,
    attemptId: expected.attemptId,
    serverName: expected.serverName,
    protocolVersion: expected.protocolVersion,
    landedNs: monotonicNs().toString(),
  };
  const staging = `${landedPath}.${process.pid}.tmp`;
  try {
    writeFileSync(staging, JSON.stringify(proof), { mode: 0o600 });
  } catch {
    return "refused";
  }
  try {
    linkSync(staging, landedPath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EEXIST") return "refused";
    // Another writer landed the same receipt first; its proof is the one that counts.
    return readLandingNs(landedPath, expected) === null ? "refused" : "kept";
  } finally {
    try {
      unlinkSync(staging);
    } catch {
      // The staging file is already gone when the link never happened on some filesystems.
    }
  }
  return "written";
}

function composeReady(input: {
  readonly readyDir: string;
  readonly factoryId: string;
  readonly protocolVersion: string;
  readonly tools: readonly string[];
}): ReadyReceipt | null {
  if (!isAbsolute(input.readyDir)) return null;
  const attemptId = readAttemptId(input.readyDir);
  if (attemptId === null) return null;
  return {
    factoryId: input.factoryId,
    attemptId,
    serverName: MCP_SERVER_NAME,
    protocolVersion: input.protocolVersion,
    tools: [...input.tools],
    readyAt: new Date().toISOString(),
  };
}

/** `mcp-ready.json`: the server had a live owner and negotiated the expected protocol at list time. */
export function writeServerReadyReceipt(input: {
  readonly readyDir: string;
  readonly factoryId: string;
  readonly protocolVersion: string;
  readonly tools: readonly string[];
}): ReceiptWrite {
  const composed = composeReady(input);
  if (composed === null) return "refused";
  return writeReadyReceipt(
    serverReadyReceiptPath(input.readyDir),
    serverLandingPath(input.readyDir),
    composed,
  );
}

/**
 * `dsh-ready.json`: the pinned client registered the exact generation this plugin observed. Returns
 * `"refused"` once any closed receipt exists, whatever its reason, so a replacement plugin cannot
 * make the same attempt ready again.
 */
export function writeClientReadyReceipt(input: {
  readonly readyDir: string;
  readonly factoryId: string;
  readonly protocolVersion: string;
  readonly tools: readonly string[];
}): ReceiptWrite {
  const composed = composeReady(input);
  if (composed === null) return "refused";
  // Monotonic: any closed receipt, including a normal disposal, ends this attempt's readiness.
  if (readClosedReceipt(input.readyDir) !== null) return "refused";
  return writeReadyReceipt(
    clientReadyReceiptPath(input.readyDir),
    clientLandingPath(input.readyDir),
    composed,
  );
}

/**
 * `dsh-closed.json`: written once and never replaced. A later, different reason is refused, so a
 * normal disposal cannot erase the connection loss that already invalidated the attempt.
 */
export function writeClosedReceipt(input: {
  readonly readyDir: string;
  readonly factoryId: string;
  readonly reason: ClosedReason;
}): ReceiptWrite {
  if (!isAbsolute(input.readyDir) || !CLOSED_REASONS.includes(input.reason)) return "refused";
  const attemptId = readAttemptId(input.readyDir);
  if (attemptId === null) return "refused";
  const receipt: ClosedReceipt = {
    factoryId: input.factoryId,
    attemptId,
    serverName: MCP_SERVER_NAME,
    state: "closed",
    reason: input.reason,
    closedAt: new Date().toISOString(),
  };
  const target = closedReceiptPath(input.readyDir);
  const same = (): boolean => {
    const stored = readJson(target);
    if (typeof stored !== "object" || stored === null) return false;
    const fields = stored as Record<string, unknown>;
    return (
      fields["factoryId"] === receipt.factoryId &&
      fields["attemptId"] === receipt.attemptId &&
      fields["serverName"] === receipt.serverName &&
      fields["state"] === receipt.state &&
      fields["reason"] === receipt.reason
    );
  };
  if (existsSync(target)) return same() ? "kept" : "refused";
  const staging = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(staging, JSON.stringify(receipt), { mode: 0o600 });
  } catch {
    return "refused";
  }
  try {
    linkSync(staging, target);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "EEXIST") return same() ? "kept" : "refused";
    return "refused";
  } finally {
    try {
      unlinkSync(staging);
    } catch {
      // The staging file is already gone when the link never happened on some filesystems.
    }
  }
  return "written";
}
