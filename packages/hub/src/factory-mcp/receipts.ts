/**
 * The owned-Node receipt I/O: the four files the dsh-hosted processes write inside an attempt
 * directory (`mcp-ready.json`, `mcp-landed.json`, `dsh-ready.json`, `dsh-closed.json`) and the read
 * the carrier plugin needs before it may write.
 *
 * This module is the owned-Node half of the Rule 3 split (`specs/native-foundations.md` §0.1): it
 * runs under dsh's Node and imports `node:fs`, so the application graph must not load it. The
 * application's half is `readiness.ts`; both domains share `receipt-codec.ts`, which this module
 * re-exports so a caller that only needs the names and gates imports one specifier.
 *
 * The application-owned durable-write route (P45) removes the MCP server's own write; until then the
 * server is the one owned-Node writer of `mcp-ready.json` and the plugin is the one of
 * `dsh-ready.json`/`dsh-closed.json`.
 */
import { existsSync, linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  CLOSED_REASONS,
  MCP_SERVER_NAME,
  acceptLandingProof,
  attemptPath,
  closedReceiptPath,
  clientLandingPath,
  clientReadyReceiptPath,
  sameReceipt,
  serverLandingPath,
  serverReadyReceiptPath,
  type ClosedReason,
  type ClosedReceipt,
  type LandingProof,
  type ReadyReceipt,
  type ReceiptExpectation,
  type ReceiptWrite,
} from "./receipt-codec.ts";

export * from "./receipt-codec.ts";

/**
 * `process.hrtime.bigint()` reads the host's monotonic clock, which every process on the same host
 * shares. The Hub records the launch anchor and each writer records its own landing time in the same
 * units, so "written within the deadline" is comparable across processes without a wall clock.
 */
export function monotonicNs(): bigint {
  return process.hrtime.bigint();
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return null;
  }
}


/** The attempt id the Hub wrote before launch; anything unreadable means no receipt may be written. */
export function readAttemptId(readyDir: string): string | null {
  const value = readJson(attemptPath(readyDir));
  if (typeof value !== "object" || value === null || !("attemptId" in value)) return null;
  const attemptId = value.attemptId;
  return typeof attemptId === "string" && attemptId.length > 0 ? attemptId : null;
}

/** The raw stored server receipt, or `null` when it is absent or not JSON. */
export function readServerReadyReceipt(readyDir: string): unknown {
  return readJson(serverReadyReceiptPath(readyDir));
}

/**
 * The receipt's landing time in the host's monotonic units, or `null` when the proof is absent,
 * partial, or belongs to another attempt. Every doubt is a refusal: the Hub may then only deny.
 */
export function readLandingNs(landedPath: string, expected: ReceiptExpectation): bigint | null {
  const proof = acceptLandingProof(readJson(landedPath), expected);
  return proof === null ? null : BigInt(proof.landedNs);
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

/** The raw stored closed receipt, or `null` when it is absent or not JSON. */
export function readClosedReceipt(readyDir: string): unknown {
  return readJson(closedReceiptPath(readyDir));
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
