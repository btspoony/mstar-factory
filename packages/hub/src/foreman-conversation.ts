/**
 * The conversation projection: one factory's Archive rows to the panel's entries
 * (`#conversation-projection-and-transport`).
 */
import type { ArchiveEntry } from "@mstar-factory/node";

// `.ts` specifiers keep `node cli.ts` runnable: type stripping does not map `./x.js` to `./x.ts`.
import { redact } from "./dsh/redact.ts";
import {
  EVENT_TEXT,
  OUTCOME_CARRIER_UNAVAILABLE,
  OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM,
  OUTCOME_TURN_ABORTED,
} from "./foreman-episode.ts";
import { isInstant, OUTCOMES } from "./foreman-projection.ts";

export type ConversationRole = "human" | "foreman" | "turn-failed";

export interface ConversationEntry {
  readonly sequence: number;
  readonly occurredAt: string;
  readonly role: ConversationRole;
  /** The stored text for `human` and `foreman`; empty for `turn-failed`, whose copy is the panel's. */
  readonly text: string;
}

export type ConversationProjection =
  | { readonly ok: true; readonly entries: readonly ConversationEntry[] }
  | { readonly ok: false; readonly reason: "malformed-store"; readonly sequence: number };

/** The conversation read's answer: the redacted name, its entries and the resident turn. */
export interface ConversationSnapshot {
  readonly factoryName: string;
  readonly entries: readonly ConversationEntry[];
  readonly turn: { readonly inFlight: boolean; readonly humanSequence: number | null };
}

/** A human row shares its episode and ordinal with its reply and its aborted-turn outcome. */
function turnOf(entry: ArchiveEntry): string {
  return `${entry.wakeId}\u0000${entry.attempt}`;
}

/** Maps one factory's Archive rows, in ascending `sequence`, to conversation entries; never rewrites a row. */
export function projectConversation(entries: readonly ArchiveEntry[]): ConversationProjection {
  const humans = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "human") humans.add(turnOf(entry));
  }

  const projected: ConversationEntry[] = [];
  for (const entry of entries) {
    // Every row carries the instant both reads order by, so the timeline refuses the same row.
    if (!isInstant(entry.occurredAt)) return malformed(entry);
    switch (entry.kind) {
      case "event":
        if (entry.text !== EVENT_TEXT) return malformed(entry);
        break;
      case "human":
        if (redact(entry.text) !== entry.text) return malformed(entry);
        projected.push(entryOf(entry, "human", entry.text));
        break;
      case "reply":
        if (redact(entry.text) !== entry.text) return malformed(entry);
        // A reply of a wake or a rotation is not part of the resident conversation.
        if (humans.has(turnOf(entry))) projected.push(entryOf(entry, "foreman", entry.text));
        break;
      case "outcome":
        if (entry.text === OUTCOME_TURN_ABORTED) {
          if (!humans.has(turnOf(entry))) return malformed(entry);
          projected.push(entryOf(entry, "turn-failed", ""));
          break;
        }
        if (
          (entry.text === OUTCOME_CARRIER_UNAVAILABLE || entry.text === OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM) &&
          humans.has(turnOf(entry))
        ) {
          // A resident turn's carrier failure renders as a failed turn; a wake episode has no human row.
          projected.push(entryOf(entry, "turn-failed", ""));
          break;
        }
        // Rendered nowhere, so refused when foreign.
        if (!OUTCOMES.includes(entry.text)) return malformed(entry);
        break;
    }
  }
  return { ok: true, entries: projected };
}

function entryOf(
  entry: ArchiveEntry,
  role: ConversationRole,
  text: string,
): ConversationEntry {
  return { sequence: entry.sequence, occurredAt: entry.occurredAt, role, text };
}

function malformed(entry: ArchiveEntry): ConversationProjection {
  return { ok: false, reason: "malformed-store", sequence: entry.sequence };
}
