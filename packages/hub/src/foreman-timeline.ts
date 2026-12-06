import type { AlarmProjection, ArchiveEntry, ArchiveKind } from "@mstar-factory/node";
import { redact } from "./dsh/redact.ts";
import {
  EVENT_TEXT,
  OUTCOME_CARRIER_UNAVAILABLE,
  OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM,
} from "./foreman-episode.ts";
import type { CarrierUnavailableOutcome } from "./factory-carrier.ts";
import { isInstant, OUTCOMES } from "./foreman-projection.ts";

/** The presentation contract's record; a carrier failure row additionally carries the closed result. */
export interface TimelineRecord {
  readonly sequence: number;
  readonly occurred_at: string;
  readonly kind: ArchiveKind;
  readonly summary: string;
  /** The closed carrier failure result, on the one outcome row that records it. */
  readonly carrierOutcome?: CarrierUnavailableOutcome;
}

export interface TimelineSnapshot {
  readonly factoryName: string;
  readonly records: readonly TimelineRecord[];
}

export type TimelineProjection =
  | { readonly ok: true; readonly records: readonly TimelineRecord[] }
  | { readonly ok: false; readonly reason: "malformed-store"; readonly sequence: number };

/** Maps one factory's Archive rows, in ascending `sequence`, to timeline records; never rewrites a row. */
export function projectTimeline(
  entries: readonly ArchiveEntry[],
  alarmFor?: (attemptId: string) => AlarmProjection | null,
): TimelineProjection {
  const records: TimelineRecord[] = [];
  for (const entry of entries) {
    const summary = isInstant(entry.occurredAt) ? summarize(entry) : undefined;
    if (summary === undefined) return { ok: false, reason: "malformed-store", sequence: entry.sequence };
    const carrierOutcome = carrierOutcomeOf(entry, alarmFor);
    records.push({
      sequence: entry.sequence,
      occurred_at: entry.occurredAt,
      kind: entry.kind,
      summary,
      ...(carrierOutcome === undefined ? {} : { carrierOutcome }),
    });
  }
  return { ok: true, records };
}

/**
 * The closed post-claim, pre-provider result the outcome row records. The row's attempt is the
 * alarm's occurrence key, so the operator sees exactly which durable alarm belongs to it, or null.
 */
function carrierOutcomeOf(
  entry: ArchiveEntry,
  alarmFor: ((attemptId: string) => AlarmProjection | null) | undefined,
): CarrierUnavailableOutcome | undefined {
  if (
    alarmFor === undefined ||
    entry.kind !== "outcome" ||
    (entry.text !== OUTCOME_CARRIER_UNAVAILABLE && entry.text !== OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM)
  ) {
    return undefined;
  }
  return {
    outcome: "aborted",
    reason: "carrier-unavailable",
    actionTaken: false,
    providerRequested: false,
    alarm: alarmFor(`${entry.wakeId}:${entry.attempt}`),
    message: entry.text,
  };
}

/** The row's presentation copy, or `undefined` when the row is not the shape the archive writes. */
function summarize(entry: ArchiveEntry): string | undefined {
  switch (entry.kind) {
    case "event":
      // Exact copy, not a shape: an event row carrying anything else is a legacy or foreign row.
      return entry.text === EVENT_TEXT ? entry.text : undefined;
    case "reply":
      // The stored text is already what the writer saw; a credential shape here means the row
      // predates the redaction boundary or bypassed it, so the read refuses rather than echoes it.
      return redact(entry.text) === entry.text ? `foreman reply: "${entry.text}"` : undefined;
    case "human":
      return redact(entry.text) === entry.text ? `you wrote: "${entry.text}"` : undefined;
    case "outcome":
      return OUTCOMES.includes(entry.text) ? entry.text : undefined;
  }
}
