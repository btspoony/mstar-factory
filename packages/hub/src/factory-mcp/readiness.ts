import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { ESCALATE_OPERATION } from "@mstar-factory/node";

/** The one server name the profile row, the tool registry, and the receipt agree on. */
export const MCP_SERVER_NAME = "factory";
/** The one model-visible tool; the receipt proves exactly this roster. */
export const MCP_TOOL_NAME = ESCALATE_OPERATION;
/** The revision pinned dsh 0.2.3-alpha.3 negotiates with the 2.2.0 client and server. */
export const MCP_PROTOCOL_VERSION = "2025-11-25";
/** The Hub waits this long for a receipt; it exceeds the client's 10 s startup budget. */
export const READINESS_WAIT_MS = 15_000;

/** `MSTAR_FACTORY_READY_DIR`: the attempt directory the Hub creates before launch. */
export const FACTORY_READY_DIR_ENV = "MSTAR_FACTORY_READY_DIR";

const ATTEMPT_FILE = "attempt.json";
const RECEIPT_FILE = "mcp-ready.json";
const RECEIPT_KEYS = [
  "factoryId",
  "attemptId",
  "serverName",
  "protocolVersion",
  "tools",
  "readyAt",
] as const;

/** The attempt-scoped readiness record; readiness evidence, never an alarm or intent authority. */
export interface ReadyReceipt {
  readonly factoryId: string;
  readonly attemptId: string;
  readonly serverName: string;
  readonly protocolVersion: string;
  readonly tools: readonly string[];
  readonly readyAt: string;
}

/** What the Hub knows about the attempt it launched; the receipt must match all of it. */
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
  /** The launch-relative deadline passed before an exact receipt was accepted. */
  | "expired"
  /** The channel was already dead (child exited, wire latched) before acceptance. */
  | "stopped"
  /** The caller cancelled before acceptance. */
  | "cancelled";

export type ReceiptVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: ReceiptRefusal };

export type ReceiptWrite = "written" | "kept" | "refused";

/** `<factoryDir>/runtime/<sha256(attemptId)>`: the one directory an attempt owns. */
export function attemptReadyDir(factoryDir: string, attemptId: string): string {
  return join(factoryDir, "runtime", createHash("sha256").update(attemptId).digest("hex"));
}

/** The Hub writes the claimed attempt id here because the hashed directory does not reveal it. */
export function createAttemptReadyDir(factoryDir: string, attemptId: string): string {
  const readyDir = attemptReadyDir(factoryDir, attemptId);
  mkdirSync(readyDir, { recursive: true, mode: 0o700 });
  // A crashed attempt may have left its receipt in this directory: readiness is proven by the
  // server this launch starts, never by a previous attempt's evidence.
  try {
    unlinkSync(readyReceiptPath(readyDir));
  } catch {
    // No receipt is the normal case.
  }
  writeFileSync(join(readyDir, ATTEMPT_FILE), JSON.stringify({ attemptId }), { mode: 0o600 });
  return readyDir;
}

export function readyReceiptPath(readyDir: string): string {
  return join(readyDir, RECEIPT_FILE);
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

/** The raw stored receipt, or `null` when it is absent or not JSON. */
export function readReadyReceipt(readyDir: string): unknown {
  try {
    return JSON.parse(readFileSync(readyReceiptPath(readyDir), "utf8")) as unknown;
  } catch {
    return null;
  }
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
  if (
    keys.length !== RECEIPT_KEYS.length ||
    !RECEIPT_KEYS.every((key) => keys.includes(key))
  ) {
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
 * Writes one receipt atomically (`tmp` + `link`, mode `0600`) and never replaces a different one:
 * an existing receipt with the same identity is kept, anything else is refused. No attempt id means
 * no receipt, so a missing `attempt.json` stays a readiness failure rather than a false proof.
 */
export function writeReadyReceipt(input: {
  readonly readyDir: string;
  readonly factoryId: string;
  readonly protocolVersion: string;
  readonly tools: readonly string[];
}): ReceiptWrite {
  if (!isAbsolute(input.readyDir)) return "refused";
  const attemptId = readAttemptId(input.readyDir);
  if (attemptId === null) return "refused";
  const receipt: ReadyReceipt = {
    factoryId: input.factoryId,
    attemptId,
    serverName: MCP_SERVER_NAME,
    protocolVersion: input.protocolVersion,
    tools: [...input.tools],
    readyAt: new Date().toISOString(),
  };
  const target = readyReceiptPath(input.readyDir);
  if (existsSync(target)) return sameReceipt(readReadyReceipt(input.readyDir), receipt) ? "kept" : "refused";

  const staging = `${target}.${process.pid}.tmp`;
  writeFileSync(staging, JSON.stringify(receipt), { mode: 0o600 });
  try {
    // A hard link refuses to replace a receipt another process created between the check and here.
    linkSync(staging, target);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "EEXIST") {
      return sameReceipt(readReadyReceipt(input.readyDir), receipt) ? "kept" : "refused";
    }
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
