/**
 * Asynchronous `0.6E` handoff header persistence, 4-segment context assembly,
 * and background compaction with a hard post-hoc UTF-8 byte cap.
 *
 * Follows Spike F3 rules:
 * - Trigger background compaction at `0.6 * EPISODE_GROWTH_BOUND_BYTES` (`0.6E`).
 * - Request `reasoningBudget: "low"` on every compaction call.
 * - Enforce a hard post-hoc UTF-8 byte cap (`HANDOFF_MAX_BYTES = 4_096`) because
 *   models can ignore soft byte hints and bloat compacted output past 2×.
 * - Filter superseded/tombstoned entries out of Mindcore `ContextPack` sections.
 *
 * Zero imports from `"mindcore"` or any Node built-in.
 */
import type { LeaseDb } from "@mstar-factory/node";
import { EPISODE_GROWTH_BOUND_BYTES, neutralizeMarkers } from "./foreman-working-set.ts";
import { filterAndRankSuperseded, utf8ByteLength, type MindcoreContextPack } from "./mindcore-port.ts";

/** Soft watermark ratio (`0.6E`) that starts asynchronous handoff compaction. */
export const HANDOFF_SOFT_RATIO = 0.6;

/** Default projected working-set size in bytes that triggers background compaction. */
export const HANDOFF_SOFT_THRESHOLD_BYTES = Math.floor(EPISODE_GROWTH_BOUND_BYTES * HANDOFF_SOFT_RATIO);

/** Hard post-hoc UTF-8 byte cap for a persisted or injected handoff header. */
export const HANDOFF_MAX_BYTES = 4_096;

/** Reasoning budget requested from compaction calls. */
export const HANDOFF_REASONING_BUDGET = "low" as const;

/** Persisted row in `handoff_headers`. */
export interface HandoffHeaderRecord {
  readonly sessionKey: string;
  readonly revision: number;
  readonly headerText: string;
  readonly bytes: number;
  readonly sourceSequence: number;
  readonly updatedAt: string;
}

/** Input for `saveHandoffHeader`. */
export interface SaveHandoffHeaderInput {
  readonly sessionKey: string;
  readonly headerText: string;
  readonly sourceSequence: number;
  readonly maxBytes?: number;
  readonly now?: number;
}

/** One segment of a 4-segment assembled prompt context. */
export interface HandoffContextSegment {
  readonly label: "standing" | "handoff_header" | "recent_turns" | "event_delta";
  readonly text: string;
  readonly bytes: number;
}

/** Input for `assembleFourSegmentContext`. */
export interface FourSegmentContextInput {
  /** Segment 1: frozen standing prompt and tool rules. */
  readonly standing: string;
  /** Segment 2a: compact rolling summary. */
  readonly summary?: string;
  /** Segment 2b: factual ledger (string or bullet lines). */
  readonly ledger?: string | readonly string[];
  /** Segment 2c: verbatim anchors preserved across compactions. */
  readonly verbatimAnchors?: readonly string[];
  /** Segment 2d: Mindcore context pack (filtered of superseded/tombstoned items). */
  readonly contextPack?: MindcoreContextPack | null;
  /** Segment 3: recent turns kept verbatim. */
  readonly recentTurns?: readonly string[];
  /** Segment 4: current turn event delta. */
  readonly eventDelta: string;
  /** Hard UTF-8 byte cap for Segment 2; defaults to `HANDOFF_MAX_BYTES`. */
  readonly maxHeaderBytes?: number;
}

/** Result returned by `assembleFourSegmentContext`. */
export interface FourSegmentContextResult {
  readonly text: string;
  readonly segments: readonly [
    HandoffContextSegment,
    HandoffContextSegment,
    HandoffContextSegment,
    HandoffContextSegment,
  ];
  readonly bytes: number;
  readonly headerTruncated: boolean;
}

/** Request passed to the background compaction callback. */
export interface HandoffCompactionRequest {
  readonly sessionKey: string;
  readonly previousHeader: string | null;
  readonly transcript: string;
  readonly maxBytes: number;
  readonly reasoningBudget: typeof HANDOFF_REASONING_BUDGET;
}

/** Asynchronous compaction function supplied by the Hub host. */
export type HandoffCompactorFn = (request: HandoffCompactionRequest) => Promise<string>;

/** Options for `createHandoffCompactor`. */
export interface HandoffCompactorOptions {
  readonly db: LeaseDb;
  readonly compact: HandoffCompactorFn;
  readonly maxBytes?: number;
  readonly growthBoundBytes?: number;
  readonly now?: () => number;
  readonly onError?: (error: unknown, sessionKey: string) => void;
  readonly onUpdated?: (record: HandoffHeaderRecord) => void;
}

/** Trigger payload passed to `compactor.maybeCompact`. */
export interface MaybeCompactInput {
  readonly sessionKey: string;
  readonly projectedBytes: number;
  readonly transcript: string;
  readonly sourceSequence: number;
}

/** Non-blocking background handoff compactor keyed by `sessionKey`. */
export interface HandoffCompactor {
  /** Schedules background compaction when at or above `0.6E` and idle for `sessionKey`. */
  maybeCompact(input: MaybeCompactInput): boolean;
  /** Returns `true` when compaction is running (for `sessionKey`, or any session if omitted). */
  inFlight(sessionKey?: string): boolean;
  /** Resolves once all currently scheduled compactions have settled. */
  waitForIdle(): Promise<void>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS handoff_headers (
  session_key     TEXT PRIMARY KEY,
  revision        INTEGER NOT NULL,
  header_text     TEXT NOT NULL,
  bytes           INTEGER NOT NULL,
  source_sequence INTEGER NOT NULL,
  updated_at      TEXT NOT NULL
)`;

interface HandoffHeaderRow {
  readonly session_key: string;
  readonly revision: number;
  readonly header_text: string;
  readonly bytes: number;
  readonly source_sequence: number;
  readonly updated_at: string;
}

function toRecord(row: HandoffHeaderRow): HandoffHeaderRecord {
  return {
    sessionKey: row.session_key,
    revision: row.revision,
    headerText: row.header_text,
    bytes: row.bytes,
    sourceSequence: row.source_sequence,
    updatedAt: row.updated_at,
  };
}

function runImmediate<T>(db: LeaseDb, fn: () => T): T {
  db.connection.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.connection.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
    throw error;
  }
}

/** Creates the `handoff_headers` table if it does not already exist. */
export function ensureHandoffHeaderSchema(db: LeaseDb): void {
  db.connection.exec(SCHEMA);
}

/**
 * Truncates `text` to at most `maxBytes` UTF-8 bytes without splitting Unicode
 * code points or UTF-16 surrogate pairs. Uses no `node:buffer` dependency.
 */
export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  const limit = Math.floor(maxBytes);
  if (limit <= 0 || text.length === 0) return "";
  if (utf8ByteLength(text) <= limit) return text;

  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const code = text.charCodeAt(end);
    let charBytes = 3;
    let width = 1;
    if (code <= 0x7f) {
      charBytes = 1;
    } else if (code <= 0x7ff) {
      charBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = end + 1 < text.length ? text.charCodeAt(end + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        charBytes = 4;
        width = 2;
      } else {
        // Lone surrogate encodes to U+FFFD (3 bytes) in UTF-8.
        charBytes = 3;
      }
    }
    if (bytes + charBytes > limit) break;
    bytes += charBytes;
    end += width;
  }
  return text.slice(0, end);
}

/** Returns `true` when `projectedBytes` reaches or exceeds the `0.6E` soft watermark. */
export function shouldTriggerHandoffCompaction(
  projectedBytes: number,
  growthBoundBytes: number = EPISODE_GROWTH_BOUND_BYTES,
): boolean {
  if (!Number.isFinite(projectedBytes) || !Number.isFinite(growthBoundBytes) || growthBoundBytes <= 0) {
    return false;
  }
  return projectedBytes >= Math.floor(growthBoundBytes * HANDOFF_SOFT_RATIO);
}

/**
 * Saves a session's handoff header with a monotonically bumped revision and
 * deterministic UTF-8 truncation strictly within `maxBytes` (`HANDOFF_MAX_BYTES`).
 * Protocol markers are neutralized before truncation so the byte cap stays exact.
 */
export function saveHandoffHeader(db: LeaseDb, input: SaveHandoffHeaderInput): HandoffHeaderRecord {
  const maxBytes = Math.max(0, Math.floor(input.maxBytes ?? HANDOFF_MAX_BYTES));
  const sanitized = truncateUtf8Bytes(neutralizeMarkers(input.headerText), maxBytes);
  const bytes = utf8ByteLength(sanitized);
  const updatedAt = new Date(input.now ?? Date.now()).toISOString();

  return runImmediate(db, () => {
    const existing = db.connection
      .prepare("SELECT revision FROM handoff_headers WHERE session_key = ?")
      .get(input.sessionKey) as { readonly revision: number } | undefined;
    const revision = (existing?.revision ?? 0) + 1;

    db.connection
      .prepare(
        `INSERT INTO handoff_headers (session_key, revision, header_text, bytes, source_sequence, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_key) DO UPDATE SET
           revision = excluded.revision,
           header_text = excluded.header_text,
           bytes = excluded.bytes,
           source_sequence = excluded.source_sequence,
           updated_at = excluded.updated_at`,
      )
      .run(input.sessionKey, revision, sanitized, bytes, input.sourceSequence, updatedAt);

    return {
      sessionKey: input.sessionKey,
      revision,
      headerText: sanitized,
      bytes,
      sourceSequence: input.sourceSequence,
      updatedAt,
    };
  });
}

/** Loads the latest persisted handoff header for `sessionKey`, or `null` when absent. */
export function loadHandoffHeader(db: LeaseDb, sessionKey: string): HandoffHeaderRecord | null {
  const row = db.connection
    .prepare(
      "SELECT session_key, revision, header_text, bytes, source_sequence, updated_at FROM handoff_headers WHERE session_key = ?",
    )
    .get(sessionKey) as HandoffHeaderRow | undefined;
  return row === undefined ? null : toRecord(row);
}

function compactSingleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Formats a Mindcore `ContextPack` into compact lines capped to `maxBytes` UTF-8 bytes.
 * Runs `filterAndRankSuperseded` on both `records` and `knowledge` so superseded or
 * tombstoned drafts never appear or outrank active corrections.
 */
export function formatContextPackSection(
  pack: MindcoreContextPack | null | undefined,
  maxBytes: number = HANDOFF_MAX_BYTES,
): string {
  const limit = Math.floor(maxBytes);
  if (pack === null || pack === undefined || limit <= 0) return "";

  const activeRecords = filterAndRankSuperseded(pack.records);
  const activeKnowledge = filterAndRankSuperseded(pack.knowledge);

  const lines: string[] = [];
  for (const record of activeRecords) {
    const body = compactSingleLine(record.summary ?? record.content);
    if (body.length === 0) continue;
    const kind = record.kind ? ` [${compactSingleLine(record.kind)}]` : "";
    lines.push(`- record ${record.recordId}${kind}: ${body}`);
  }
  for (const entry of activeKnowledge) {
    const body = compactSingleLine(entry.content);
    if (body.length === 0) continue;
    const title = entry.title ? ` [${compactSingleLine(entry.title)}]` : "";
    lines.push(`- knowledge ${entry.entryId}${title}: ${body}`);
  }

  if (lines.length === 0) return "";

  const kept: string[] = [];
  let usedBytes = 0;
  for (const line of lines) {
    const separatorBytes = kept.length > 0 ? 1 : 0;
    const lineBytes = utf8ByteLength(line);
    if (usedBytes + separatorBytes + lineBytes <= limit) {
      kept.push(line);
      usedBytes += separatorBytes + lineBytes;
      continue;
    }
    if (kept.length === 0) {
      return truncateUtf8Bytes(line, limit);
    }
    break;
  }
  return kept.join("\n");
}

function makeSegment(
  label: HandoffContextSegment["label"],
  text: string,
): HandoffContextSegment {
  return {
    label,
    text,
    bytes: utf8ByteLength(text),
  };
}

/**
 * Canonical 4-segment context assembler:
 * 1. Frozen standing prompt & tools (neutralized)
 * 2. Handoff header (`summary` · `ledger` · `verbatimAnchors` · filtered Mindcore `contextPack`), capped to `maxHeaderBytes`
 * 3. Recent turns (optional compact lines)
 * 4. Current turn event delta
 */
export function assembleFourSegmentContext(
  input: FourSegmentContextInput,
): FourSegmentContextResult {
  const maxHeaderBytes = Math.max(0, Math.floor(input.maxHeaderBytes ?? HANDOFF_MAX_BYTES));

  const standingText = neutralizeMarkers(input.standing);

  const headerParts: string[] = [];
  const summary = input.summary?.trim() ?? "";
  if (summary.length > 0) {
    headerParts.push(`summary: ${summary}`);
  }
  if (typeof input.ledger === "string") {
    const ledgerText = input.ledger.trim();
    if (ledgerText.length > 0) {
      headerParts.push(`ledger:\n${ledgerText}`);
    }
  } else if (input.ledger !== undefined && input.ledger.length > 0) {
    const ledgerLines = input.ledger.map((line) => line.trim()).filter((line) => line.length > 0);
    if (ledgerLines.length > 0) {
      headerParts.push(`ledger:\n${ledgerLines.map((line) => `- ${line}`).join("\n")}`);
    }
  }
  if (input.verbatimAnchors !== undefined && input.verbatimAnchors.length > 0) {
    const anchors = input.verbatimAnchors
      .map((anchor) => anchor.trim())
      .filter((anchor) => anchor.length > 0);
    if (anchors.length > 0) {
      headerParts.push(`anchors:\n${anchors.map((anchor) => `- ${anchor}`).join("\n")}`);
    }
  }
  const packSection = formatContextPackSection(input.contextPack, maxHeaderBytes);
  if (packSection.length > 0) {
    headerParts.push(`context:\n${packSection}`);
  }

  const rawHeader = neutralizeMarkers(headerParts.join("\n\n"));
  const headerTruncated = utf8ByteLength(rawHeader) > maxHeaderBytes;
  const headerText = headerTruncated ? truncateUtf8Bytes(rawHeader, maxHeaderBytes) : rawHeader;

  const recentTurnsText = (input.recentTurns ?? [])
    .map((turn) => neutralizeMarkers(turn))
    .filter((turn) => turn.length > 0)
    .join("\n");

  const eventDeltaText = neutralizeMarkers(input.eventDelta);

  const segments: readonly [
    HandoffContextSegment,
    HandoffContextSegment,
    HandoffContextSegment,
    HandoffContextSegment,
  ] = [
    makeSegment("standing", standingText),
    makeSegment("handoff_header", headerText),
    makeSegment("recent_turns", recentTurnsText),
    makeSegment("event_delta", eventDeltaText),
  ];

  const text = segments
    .filter((segment) => segment.text.length > 0)
    .map((segment) => `[segment: ${segment.label}]\n${segment.text}`)
    .join("\n\n");

  return {
    text,
    segments,
    bytes: utf8ByteLength(text),
    headerTruncated,
  };
}

/**
 * Creates a non-blocking background `0.6E` handoff header compactor.
 *
 * Never throws into the active turn path, deduplicates concurrent compactions per
 * `sessionKey`, requests `reasoningBudget: "low"`, and enforces a hard post-hoc
 * UTF-8 byte cap before persisting to `handoff_headers`.
 */
export function createHandoffCompactor(options: HandoffCompactorOptions): HandoffCompactor {
  const {
    db,
    compact,
    maxBytes = HANDOFF_MAX_BYTES,
    growthBoundBytes = EPISODE_GROWTH_BOUND_BYTES,
    now = Date.now,
    onError,
    onUpdated,
  } = options;
  const active = new Map<string, Promise<void>>();

  return {
    maybeCompact(input: MaybeCompactInput): boolean {
      if (!shouldTriggerHandoffCompaction(input.projectedBytes, growthBoundBytes)) {
        return false;
      }
      if (active.has(input.sessionKey)) {
        return false;
      }

      let previousHeader: string | null = null;
      try {
        previousHeader = loadHandoffHeader(db, input.sessionKey)?.headerText ?? null;
      } catch (error) {
        onError?.(error, input.sessionKey);
        return false;
      }

      let task!: Promise<void>;
      task = (async () => {
        try {
          const rawOutput = await compact({
            sessionKey: input.sessionKey,
            previousHeader,
            transcript: input.transcript,
            maxBytes,
            reasoningBudget: HANDOFF_REASONING_BUDGET,
          });
          const saved = saveHandoffHeader(db, {
            sessionKey: input.sessionKey,
            headerText: typeof rawOutput === "string" ? rawOutput : "",
            sourceSequence: input.sourceSequence,
            maxBytes,
            now: now(),
          });
          onUpdated?.(saved);
        } catch (error) {
          onError?.(error, input.sessionKey);
        } finally {
          if (active.get(input.sessionKey) === task) {
            active.delete(input.sessionKey);
          }
        }
      })();
      active.set(input.sessionKey, task);
      return true;
    },

    inFlight(sessionKey?: string): boolean {
      if (sessionKey !== undefined) return active.has(sessionKey);
      return active.size > 0;
    },

    async waitForIdle(): Promise<void> {
      while (active.size > 0) {
        await Promise.all([...active.values()]);
      }
    },
  };
}
