import type { ArchiveEntry, ArchiveKind } from "@mstar-factory/node";
import { redact } from "./dsh/redact.ts";
import { EVENT_TEXT } from "./foreman-episode.ts";
import { isInstant, OUTCOMES } from "./foreman-projection.ts";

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
