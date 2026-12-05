import type { ArchiveEntry, ArchiveKind } from "@mstar-factory/node";
import { redact } from "./dsh/redact.ts";
import {
  EVENT_TEXT,
  OUTCOME_REFUSED,
  OUTCOME_ROTATED,
  OUTCOME_SEALED,
  OUTCOME_TURN_ABORTED,
  OUTCOME_UNSUCCESSFUL,
  SEAL_REASONS,
} from "./foreman-episode.ts";

/** The presentation contract's record: exactly these four fields cross the wire. */
export interface TimelineRecord {
  readonly sequence: number;
  readonly occurred_at: string;
  readonly kind: ArchiveKind;
  readonly summary: string;
}

export interface TimelineSnapshot {
  readonly factoryName: string;
  readonly records: readonly TimelineRecord[];
}

export type TimelineProjection =
  | { readonly ok: true; readonly records: readonly TimelineRecord[] }
  | { readonly ok: false; readonly reason: "malformed-store"; readonly sequence: number };

/** An explicit offset is required; a bare local time cannot be ordered against a wake. */
const TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/u;

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** The shape regex is not enough: the value must also name a real instant. */
function isInstant(iso: string): boolean {
  const match = TIMESTAMP.exec(iso);
  if (match === null) return false;
  const [, year, month, day, hour, minute, second, , offsetHour, offsetMinute] = match;
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return false;
  // `Z` leaves these unmatched, and `Number(undefined)` compares false.
  if (Number(offsetHour) > 23 || Number(offsetMinute) > 59) return false;
  const days = monthDays(Number(year), Number(month));
  return Number(day) >= 1 && Number(day) <= (days ?? 0);
}

/** The day count of `month`, or `undefined` when the month itself is out of range. */
function monthDays(year: number, month: number): number | undefined {
  if (month === 2 && ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0)) return 29;
  return MONTH_DAYS[month - 1];
}

const OUTCOMES: readonly string[] = [
  OUTCOME_SEALED,
  OUTCOME_REFUSED,
  OUTCOME_UNSUCCESSFUL,
  OUTCOME_TURN_ABORTED,
  ...SEAL_REASONS.map((reason) => OUTCOME_ROTATED[reason]),
];

/** Maps one factory's Archive rows, in ascending `sequence`, to timeline records; never rewrites a row. */
export function projectTimeline(entries: readonly ArchiveEntry[]): TimelineProjection {
  const records: TimelineRecord[] = [];
  for (const entry of entries) {
    const summary = isInstant(entry.occurredAt) ? summarize(entry) : undefined;
    if (summary === undefined) return { ok: false, reason: "malformed-store", sequence: entry.sequence };
    records.push({
      sequence: entry.sequence,
      occurred_at: entry.occurredAt,
      kind: entry.kind,
      summary,
    });
  }
  return { ok: true, records };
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
