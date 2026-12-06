/**
 * The conversation projection: one factory's Archive rows to the panel's entries
 * (`#conversation-projection-and-transport`).
 */
import type { ArchiveEntry } from "@mstar-factory/node";

// `.ts` specifiers keep `node cli.ts` runnable: type stripping does not map `./x.js` to `./x.ts`.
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
  if (Number(offsetHour) > 23 || Number(offsetMinute) > 59) return false;
  const days = monthDays(Number(year), Number(month));
  return Number(day) >= 1 && Number(day) <= (days ?? 0);
}

/** The day count of `month`, or `undefined` when the month itself is out of range. */
function monthDays(year: number, month: number): number | undefined {
  if (month === 2 && ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0)) return 29;
  return MONTH_DAYS[month - 1];
}

/** The three wake copies and the seven rotation copies: rendered nowhere, so refused when foreign. */
const OUTCOMES: readonly string[] = [
  OUTCOME_SEALED,
  OUTCOME_REFUSED,
  OUTCOME_UNSUCCESSFUL,
  ...SEAL_REASONS.map((reason) => OUTCOME_ROTATED[reason]),
];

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
    switch (entry.kind) {
      case "event":
        if (entry.text !== EVENT_TEXT || !isInstant(entry.occurredAt)) return malformed(entry);
        break;
      case "human":
        if (redact(entry.text) !== entry.text || !isInstant(entry.occurredAt)) return malformed(entry);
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
