/**
 * The guard both Archive reads share (`#conversation-projection-and-transport`): one timestamp shape
 * and one closed outcome set, so the conversation and the timeline cannot disagree about a row.
 */
import {
  OUTCOME_CARRIER_UNAVAILABLE,
  OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM,
  OUTCOME_REFUSED,
  OUTCOME_ROTATED,
  OUTCOME_SEALED,
  OUTCOME_TURN_ABORTED,
  OUTCOME_UNSUCCESSFUL,
  SEAL_REASONS,
} from "./foreman-episode.ts";

/** An explicit offset is required; a bare local time cannot be ordered against a wake. */
const TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/u;

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** The shape regex is not enough: the value must also name a real instant. */
export function isInstant(iso: string): boolean {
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

/** The three wake copies, the aborted-turn copies, and the seven rotation copies; nothing else is a row. */
export const OUTCOMES: readonly string[] = [
  OUTCOME_SEALED,
  OUTCOME_REFUSED,
  OUTCOME_UNSUCCESSFUL,
  OUTCOME_TURN_ABORTED,
  OUTCOME_CARRIER_UNAVAILABLE,
  OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM,
  ...SEAL_REASONS.map((reason) => OUTCOME_ROTATED[reason]),
];
