/**
 * Crash-safe outbox file ingestor over `factory-exec` watch/scan/ack primitives.
 *
 * Zero coupling to `store.db`: Foreman/PM reports arrive as atomic JSON envelopes
 * (including optional `prRef` per I-001580). A file is acknowledged ONLY after its
 * durable callback / `AttentionGate` ingest completes without error.
 */
import type { AttentionGate, EventTier, OutboxOption } from "../../../packages/hub/src/hub-events.ts";
import type { FactoryExecPort } from "./factory-exec";

export const OUTBOX_KINDS = [
  "report",
  "milestone",
  "blocked",
  "decision",
  "completed",
  "pr_update",
] as const;

export type OutboxKind = (typeof OUTBOX_KINDS)[number];

/** Spike F2 requires outbox pickup latency under 5 seconds even on watch fallback. */
export const DEFAULT_OUTBOX_POLL_MS = 1_000;
export const MAX_OUTBOX_POLL_MS = 4_999;

const EVENT_TIERS = new Set<string>(["L0", "L1", "L2"]);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export interface OutboxEnvelope {
  readonly eventId: string;
  readonly factoryId: string;
  readonly kind: OutboxKind;
  readonly summary: string;
  readonly tier?: EventTier;
  readonly cardId?: string;
  readonly prRef?: string;
  readonly bundleId?: string;
  readonly options?: readonly OutboxOption[];
  readonly payload?: unknown;
  readonly createdAt?: string;
  readonly dedupeKey: string;
}

export type ParseOutboxEnvelopeErrorCode =
  | "INVALID_JSON"
  | "INVALID_ENVELOPE"
  | "INVALID_KIND"
  | "INVALID_TIER"
  | "INVALID_PR_REF";

export type ParseOutboxEnvelopeResult =
  | { readonly ok: true; readonly value: OutboxEnvelope }
  | { readonly ok: false; readonly code: ParseOutboxEnvelopeErrorCode; readonly reason: string };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isOutboxKind(value: unknown): value is OutboxKind {
  return typeof value === "string" && (OUTBOX_KINDS as readonly string[]).includes(value);
}

function extractPrRef(record: Record<string, unknown>): string | null | undefined {
  const direct = record.prRef ?? record.pr_ref;
  if (direct !== undefined) {
    if (typeof direct !== "string" || direct.trim().length === 0 || CONTROL_CHAR_RE.test(direct)) {
      return null;
    }
    return direct.trim();
  }
  if (typeof record.payload === "object" && record.payload !== null && !Array.isArray(record.payload)) {
    const payload = record.payload as Record<string, unknown>;
    const nested = payload.prRef ?? payload.pr_ref;
    if (nested !== undefined) {
      if (typeof nested !== "string" || nested.trim().length === 0 || CONTROL_CHAR_RE.test(nested)) {
        return null;
      }
      return nested.trim();
    }
  }
  return undefined;
}

function parseOptions(value: unknown): readonly OutboxOption[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: OutboxOption[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined;
    const rec = item as Record<string, unknown>;
    if (!isNonEmptyString(rec.id) || !isNonEmptyString(rec.label)) return undefined;
    result.push({
      id: rec.id,
      label: rec.label,
      ...(typeof rec.action === "string" ? { action: rec.action } : {}),
      ...(typeof rec.target === "string" ? { target: rec.target } : {}),
      ...(typeof rec.scope === "string" ? { scope: rec.scope } : {}),
      ...(typeof rec.risk === "string" ? { risk: rec.risk } : {}),
      ...(typeof rec.reversibleAlternative === "string"
        ? { reversibleAlternative: rec.reversibleAlternative }
        : {}),
    });
  }
  return result;
}

export function parseOutboxEnvelope(rawJson: string): ParseOutboxEnvelopeResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, code: "INVALID_JSON", reason: "outbox file is not valid JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, code: "INVALID_ENVELOPE", reason: "outbox envelope must be a JSON object" };
  }
  const record = parsed as Record<string, unknown>;
  if (!isNonEmptyString(record.eventId)) {
    return { ok: false, code: "INVALID_ENVELOPE", reason: "eventId is required" };
  }
  if (!isNonEmptyString(record.factoryId)) {
    return { ok: false, code: "INVALID_ENVELOPE", reason: "factoryId is required" };
  }
  if (!isOutboxKind(record.kind)) {
    return { ok: false, code: "INVALID_KIND", reason: `unsupported kind: ${String(record.kind)}` };
  }
  if (!isNonEmptyString(record.summary)) {
    return { ok: false, code: "INVALID_ENVELOPE", reason: "summary is required" };
  }

  let tier: EventTier | undefined;
  if (record.tier !== undefined) {
    if (typeof record.tier !== "string" || !EVENT_TIERS.has(record.tier)) {
      return { ok: false, code: "INVALID_TIER", reason: `unsupported tier: ${String(record.tier)}` };
    }
    tier = record.tier as EventTier;
  }

  const prRef = extractPrRef(record);
  if (prRef === null) {
    return { ok: false, code: "INVALID_PR_REF", reason: "prRef must be a non-empty single-line string" };
  }

  const dedupeKey = isNonEmptyString(record.dedupeKey)
    ? record.dedupeKey.trim()
    : `outbox:${record.factoryId.trim()}:${record.eventId.trim()}`;

  const options = record.options !== undefined ? parseOptions(record.options) : undefined;
  if (record.options !== undefined && options === undefined) {
    return { ok: false, code: "INVALID_ENVELOPE", reason: "options must contain { id, label } entries" };
  }

  const bundleId = isNonEmptyString(record.bundleId) ? record.bundleId.trim() : undefined;

  return {
    ok: true,
    value: {
      eventId: record.eventId.trim(),
      factoryId: record.factoryId.trim(),
      kind: record.kind,
      summary: record.summary.trim(),
      ...(tier !== undefined ? { tier } : {}),
      ...(isNonEmptyString(record.cardId) ? { cardId: record.cardId.trim() } : {}),
      ...(prRef !== undefined ? { prRef } : {}),
      ...(bundleId !== undefined ? { bundleId } : {}),
      ...(options !== undefined ? { options } : {}),
      ...(Object.hasOwn(record, "payload") ? { payload: record.payload } : {}),
      ...(isNonEmptyString(record.createdAt) ? { createdAt: record.createdAt.trim() } : {}),
      dedupeKey,
    },
  };
}

function defaultTierForKind(kind: OutboxKind): EventTier {
  if (kind === "blocked" || kind === "decision") return "L2";
  return "L1";
}

export interface OutboxQuarantineRecord {
  readonly fileName: string;
  readonly code: ParseOutboxEnvelopeErrorCode;
  readonly reason: string;
}

export interface OutboxScanSummary {
  readonly scanned: number;
  readonly ingested: number;
  readonly duplicates: number;
  readonly quarantined: number;
  readonly failed: number;
  readonly acked: number;
}

export interface OutboxIngestorStats {
  readonly scans: number;
  readonly ingested: number;
  readonly duplicates: number;
  readonly quarantined: number;
  readonly failed: number;
  readonly acked: number;
  readonly watchActive: boolean;
}

export interface OutboxIngestorOptions {
  readonly factoryExec: FactoryExecPort;
  readonly factoryId: string;
  readonly outboxDir: string;
  readonly pollIntervalMs?: number;
  readonly maxBytes?: number;
  readonly attentionGate?: AttentionGate;
  /** Durable commit callback; returning `false` or throwing prevents ack so the file retries. */
  readonly onEnvelope?: (
    envelope: OutboxEnvelope,
    fileName: string,
  ) => Promise<boolean | void> | boolean | void;
  /** Optional persistent dedupe check (e.g. querying `hub_inbox`) surviving process restarts. */
  readonly isDuplicate?: (dedupeKey: string) => boolean;
  readonly onQuarantine?: (record: OutboxQuarantineRecord) => void;
  readonly now?: () => number;
  readonly setIntervalFn?: typeof setInterval;
  readonly clearIntervalFn?: typeof clearInterval;
}

export interface OutboxIngestor {
  start(): Promise<{ readonly watchId: string | null; readonly pollIntervalMs: number }>;
  scanOnce(): Promise<OutboxScanSummary>;
  stop(): Promise<void>;
  isRunning(): boolean;
  stats(): OutboxIngestorStats;
}

const MAX_COMMITTED_DEDUPE_KEYS = 4_096;
const MAX_QUARANTINED_FILES = 1_024;

function rememberBounded(set: Set<string>, key: string, maxEntries: number): void {
  if (set.has(key)) {
    set.delete(key);
  } else if (set.size >= maxEntries) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
}

export function createOutboxIngestor(options: OutboxIngestorOptions): OutboxIngestor {
  const now = options.now ?? Date.now;
  const pollIntervalMs = Math.min(
    MAX_OUTBOX_POLL_MS,
    Math.max(10, options.pollIntervalMs ?? DEFAULT_OUTBOX_POLL_MS),
  );
  const setTimer = options.setIntervalFn ?? setInterval;
  const clearTimer = options.clearIntervalFn ?? clearInterval;

  let watchId: string | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  let scanning = false;

  const committedDedupeKeys = new Set<string>();
  const quarantinedFiles = new Set<string>();

  let scans = 0;
  let ingestedTotal = 0;
  let duplicatesTotal = 0;
  let quarantinedTotal = 0;
  let failedTotal = 0;
  let ackedTotal = 0;

  const scanOnce = async (): Promise<OutboxScanSummary> => {
    if (scanning || options.factoryExec.scanOutbox === undefined) {
      return { scanned: 0, ingested: 0, duplicates: 0, quarantined: 0, failed: 0, acked: 0 };
    }
    scanning = true;
    scans += 1;
    let ingested = 0;
    let duplicates = 0;
    let quarantined = 0;
    let failed = 0;
    const toAck: string[] = [];
    const seenInScan = new Set<string>();
    const pendingGateAck: {
      readonly fileName: string;
      readonly envelope: OutboxEnvelope;
      readonly tier: EventTier;
      readonly isSameScanDuplicate: boolean;
    }[] = [];
    try {
      if (watchId !== null && options.factoryExec.drainWatchEvents !== undefined) {
        await options.factoryExec.drainWatchEvents({ watchId });
      }

      const scanResult = await options.factoryExec.scanOutbox({
        outboxDir: options.outboxDir,
        ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
      });
      if (!scanResult.ok) {
        failed += 1;
        failedTotal += 1;
        return { scanned: 0, ingested, duplicates, quarantined, failed, acked: 0 };
      }

      const files = scanResult.value.files;
      for (const file of files) {
        const parsed = parseOutboxEnvelope(file.content);
        if (!parsed.ok) {
          if (!quarantinedFiles.has(file.fileName)) {
            rememberBounded(quarantinedFiles, file.fileName, MAX_QUARANTINED_FILES);
            quarantined += 1;
            quarantinedTotal += 1;
            options.onQuarantine?.({
              fileName: file.fileName,
              code: parsed.code,
              reason: parsed.reason,
            });
          }
          // Never ack invalid/quarantined files automatically.
          continue;
        }

        const envelope = parsed.value;
        if (committedDedupeKeys.has(envelope.dedupeKey) || options.isDuplicate?.(envelope.dedupeKey) === true) {
          rememberBounded(committedDedupeKeys, envelope.dedupeKey, MAX_COMMITTED_DEDUPE_KEYS);
          duplicates += 1;
          duplicatesTotal += 1;
          toAck.push(file.fileName);
          continue;
        }

        if (seenInScan.has(envelope.dedupeKey)) {
          // Defer duplicate resolution/ack until the first entry's flush confirms durability.
          pendingGateAck.push({
            fileName: file.fileName,
            envelope,
            tier: envelope.tier ?? defaultTierForKind(envelope.kind),
            isSameScanDuplicate: true,
          });
          continue;
        }

        try {
          if (options.onEnvelope !== undefined) {
            const committed = await options.onEnvelope(envelope, file.fileName);
            if (committed === false) {
              failed += 1;
              failedTotal += 1;
              continue;
            }
          }
          if (options.attentionGate !== undefined) {
            const tier = envelope.tier ?? defaultTierForKind(envelope.kind);
            options.attentionGate.ingest({
              sessionKey: envelope.factoryId,
              factoryId: envelope.factoryId,
              nodeKey: envelope.prRef ?? envelope.eventId,
              source: "outbox",
              eventType: `outbox.${envelope.kind}`,
              explicitTier: tier,
              summary: envelope.summary,
              dedupeKey: envelope.dedupeKey,
              ...(envelope.cardId !== undefined ? { cardId: envelope.cardId } : {}),
              ...(envelope.prRef !== undefined ? { deliverableRef: envelope.prRef } : {}),
              ...(envelope.bundleId !== undefined ? { bundleId: envelope.bundleId } : {}),
              ...(envelope.options !== undefined ? { options: envelope.options } : {}),
              payload: {
                eventId: envelope.eventId,
                ...(envelope.cardId !== undefined ? { cardId: envelope.cardId } : {}),
                kind: envelope.kind,
                ...(envelope.prRef !== undefined ? { prRef: envelope.prRef } : {}),
                ...(envelope.bundleId !== undefined ? { bundleId: envelope.bundleId } : {}),
                ...(envelope.payload !== undefined ? { payload: envelope.payload } : {}),
              },
              at: now(),
            });
            seenInScan.add(envelope.dedupeKey);
            // Defer committedDedupeKeys and ack until attentionGate.flush() persists to hub_inbox.
            pendingGateAck.push({
              fileName: file.fileName,
              envelope,
              tier,
              isSameScanDuplicate: false,
            });
          } else {
            rememberBounded(committedDedupeKeys, envelope.dedupeKey, MAX_COMMITTED_DEDUPE_KEYS);
            ingested += 1;
            ingestedTotal += 1;
            toAck.push(file.fileName);
          }
        } catch {
          // Crash-safety invariant: leave unacked when durable processing fails.
          failed += 1;
          failedTotal += 1;
        }
      }

      if (pendingGateAck.length > 0 && options.attentionGate !== undefined) {
        try {
          const flushed = options.attentionGate.flush(now());
          const durableKeys = new Set<string>();
          for (const item of flushed.l1Feed) durableKeys.add(item.dedupeKey);
          for (const item of flushed.l2Interrupts) durableKeys.add(item.dedupeKey);
          for (const entry of pendingGateAck) {
            // L0 events project directly to Canvas with no hub_inbox row by design.
            if (entry.tier === "L0" || durableKeys.has(entry.envelope.dedupeKey)) {
              rememberBounded(committedDedupeKeys, entry.envelope.dedupeKey, MAX_COMMITTED_DEDUPE_KEYS);
              if (entry.isSameScanDuplicate) {
                duplicates += 1;
                duplicatesTotal += 1;
              } else {
                ingested += 1;
                ingestedTotal += 1;
              }
              toAck.push(entry.fileName);
            } else {
              // Item was not confirmed durable by flush (e.g. invalid L2 card or cooldown drop).
              failed += 1;
              failedTotal += 1;
            }
          }
        } catch {
          // Crash-safety invariant: flush failed before DB commit; leave every pending file unacked.
          failed += pendingGateAck.length;
          failedTotal += pendingGateAck.length;
        }
      }

      let acked = 0;
      if (toAck.length > 0 && options.factoryExec.ackOutbox !== undefined) {
        const ackResult = await options.factoryExec.ackOutbox({
          outboxDir: options.outboxDir,
          fileNames: toAck,
        });
        if (ackResult.ok) {
          acked = ackResult.value.acked.length;
          ackedTotal += acked;
        } else {
          failed += 1;
          failedTotal += 1;
        }
      }

      return {
        scanned: files.length,
        ingested,
        duplicates,
        quarantined,
        failed,
        acked,
      };
    } finally {
      scanning = false;
    }
  };

  const start = async (): Promise<{ readonly watchId: string | null; readonly pollIntervalMs: number }> => {
    if (running) return { watchId, pollIntervalMs };
    running = true;
    if (options.factoryExec.startOutboxWatch !== undefined) {
      const watch = await options.factoryExec.startOutboxWatch({
        factoryId: options.factoryId,
        outboxDir: options.outboxDir,
      });
      if (watch.ok) {
        if (!running) {
          await options.factoryExec.stopWatch?.({ watchId: watch.value.watchId });
          return { watchId: null, pollIntervalMs };
        }
        watchId = watch.value.watchId;
      }
    }
    if (timer === null && running) {
      timer = setTimer(() => {
        void scanOnce();
      }, pollIntervalMs);
    }
    return { watchId, pollIntervalMs };
  };

  const stop = async (): Promise<void> => {
    running = false;
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    const activeWatch = watchId;
    watchId = null;
    if (activeWatch !== null && options.factoryExec.stopWatch !== undefined) {
      await options.factoryExec.stopWatch({ watchId: activeWatch });
    }
  };

  return {
    start,
    scanOnce,
    stop,
    isRunning: () => running,
    stats: () => ({
      scans,
      ingested: ingestedTotal,
      duplicates: duplicatesTotal,
      quarantined: quarantinedTotal,
      failed: failedTotal,
      acked: ackedTotal,
      watchActive: watchId !== null,
    }),
  };
}
