import type { ArchiveEntry, ArchiveKind } from "@mstar-factory/node";
import { redact } from "./dsh/redact.ts";
import { OUTCOME_REFUSED, OUTCOME_SEALED, OUTCOME_UNSUCCESSFUL } from "./foreman-episode.ts";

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

/** A row the archive itself wrote: the opening line is prefixed, the rest is a controlled copy. */
const EVENT_OPENED = /^.+ → episode opened$/u;

/** An explicit offset is required; a bare local time cannot be ordered against a wake. */
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

const OUTCOMES: readonly string[] = [OUTCOME_SEALED, OUTCOME_REFUSED, OUTCOME_UNSUCCESSFUL];

/** Maps one factory's Archive rows, in ascending `sequence`, to timeline records; never rewrites a row. */
export function projectTimeline(entries: readonly ArchiveEntry[]): TimelineProjection {
  const records: TimelineRecord[] = [];
  for (const entry of entries) {
    const summary = TIMESTAMP.test(entry.occurredAt) ? summarize(entry) : undefined;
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
      return EVENT_OPENED.test(entry.text) ? entry.text : undefined;
    case "reply":
      // The stored text is already what the writer saw; a credential shape here means the row
      // predates the redaction boundary or bypassed it, so the read refuses rather than echoes it.
      return redact(entry.text) === entry.text ? `foreman reply: "${entry.text}"` : undefined;
    case "outcome":
      return OUTCOMES.includes(entry.text) ? entry.text : undefined;
  }
}
