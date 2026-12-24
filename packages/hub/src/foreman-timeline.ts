import type { AlarmProjection, ArchiveEntry, ArchiveKind } from "@mstar-factory/node";
import { redact } from "./foreman-redact.ts";
import {
  EVENT_TEXT,
  OUTCOME_CARRIER_UNAVAILABLE,
  OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM,
} from "./foreman-episode.ts";
import { isInstant, OUTCOMES } from "./foreman-projection.ts";

/** The closed post-claim, pre-provider result a legacy Archive outcome row can carry. */
export interface CarrierUnavailableOutcome {
  readonly outcome: "aborted";
  readonly reason: "carrier-unavailable";
  readonly actionTaken: false;
  readonly providerRequested: false;
  readonly alarm: AlarmProjection | null;
  readonly message: string;
}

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
  | { readonly ok: false; readonly reason: "malformed-store"; readonly sequence: number }
  | { readonly ok: false; readonly reason: "carrier-outcome-unavailable"; readonly sequence: number };

/**
 * Resolves the attempt's durable alarm. `null` is a successful read that found no alarm; `undefined`
 * means the fact could not be established. A missing lookup is the same unknown state.
 */
type CarrierAlarmLookup = (attemptId: string) => AlarmProjection | null | undefined;

/** Maps one factory's Archive rows, in ascending `sequence`, to timeline records; never rewrites a row. */
export function projectTimeline(
  entries: readonly ArchiveEntry[],
  alarmFor?: CarrierAlarmLookup,
): TimelineProjection {
  const records: TimelineRecord[] = [];
  for (const entry of entries) {
    if (!isInstant(entry.occurredAt)) return { ok: false, reason: "malformed-store", sequence: entry.sequence };
    const carrierOutcome = carrierOutcomeOf(entry, alarmFor);
    if (carrierOutcome === "unavailable") {
      return { ok: false, reason: "carrier-outcome-unavailable", sequence: entry.sequence };
    }
    // The outcome row's visible copy is the resolved state, so a confirmed absence never shows the
    // alarm-claiming text; `summarize` still validates every other row's shape.
    const summary = carrierOutcome?.message ?? summarize(entry);
    if (summary === undefined) return { ok: false, reason: "malformed-store", sequence: entry.sequence };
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
 * The no-alarm copy is its own confirmed absence; an alarm-claiming row needs a live lookup, and an
 * unreadable lookup is reported as unavailable rather than turned into a false absent.
 */
function carrierOutcomeOf(
  entry: ArchiveEntry,
  alarmFor: CarrierAlarmLookup | undefined,
): CarrierUnavailableOutcome | "unavailable" | undefined {
  if (entry.kind !== "outcome") return undefined;
  if (entry.text === OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM) {
    return {
      outcome: "aborted",
      reason: "carrier-unavailable",
      actionTaken: false,
      providerRequested: false,
      alarm: null,
      message: entry.text,
    };
  }
  if (entry.text !== OUTCOME_CARRIER_UNAVAILABLE) return undefined;
  if (alarmFor === undefined) return "unavailable";
  const alarm = alarmFor(`${entry.wakeId}:${entry.attempt}`);
  if (alarm === undefined) return "unavailable";
  // A confirmed absence carries the no-alarm copy: the alarm-claiming row text would otherwise
  // assert an alarm the operator cannot see.
  return {
    outcome: "aborted",
    reason: "carrier-unavailable",
    actionTaken: false,
    providerRequested: false,
    alarm,
    message: alarm === null ? OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM : entry.text,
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
