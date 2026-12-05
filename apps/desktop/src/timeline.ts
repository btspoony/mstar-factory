import type { TimelineRecord } from "@mstar-factory/hub";

import type { TimelineOutcome } from "./status.ts";

export type TimelineState = "loading" | "empty" | "records" | "unavailable" | "stale-read";

export interface TimelineView {
  readonly state: TimelineState;
  /** A read is in flight. */
  readonly busy: boolean;
  /** Known once a successful read named the factory and kept by every later view; null only before the first successful read. */
  readonly factoryName: string | null;
  /** Rows on screen: the last successful read's records, or none. */
  readonly records: readonly TimelineRecord[];
  /** Rows the latest successful read added over the one before it. */
  readonly appended: readonly TimelineRecord[];
}

export type TimelineTextPart =
  | { readonly text: string; readonly presentation: "text" }
  /** Visible, hidden from assistive technology: an event row's arrow. */
  | { readonly text: string; readonly presentation: "decorative" }
  /** Hidden visually, read by assistive technology. */
  | { readonly text: string; readonly presentation: "assistive" };

export interface TimelineRowModel {
  /** `String(sequence)`: the stable row key. */
  readonly key: string;
  /** The stored ISO 8601 timestamp with its offset. */
  readonly datetime: string;
  /** Local 24-hour `HH:mm`. */
  readonly visibleTime: string;
  /** The full localized date, time and zone. */
  readonly accessibleTime: string;
  /** The locale the two times above were formatted in: the `time` element's language tag. */
  readonly timeLang: string;
  readonly parts: readonly TimelineTextPart[];
}

export interface TimelineModel {
  readonly heading: string;
  /** The section's copy is English whatever the document's language; the rows carry their own tags. */
  readonly lang: "en";
  readonly busy: boolean;
  /** The state's exact copy; null for `records`. */
  readonly status: string | null;
  readonly rows: readonly TimelineRowModel[];
  readonly announcements: readonly TimelineAnnouncement[];
}

export interface TimelineAnnouncement {
  /** The stored ISO 8601 timestamp with its offset: the `time` element's machine value. */
  readonly datetime: string;
  /** The full localized date, time and zone: the `time` element's text. */
  readonly time: string;
  /** The locale `time` was formatted in: the `time` element's language tag inside the English region. */
  readonly timeLang: string;
  /** The English copy that follows the time. */
  readonly parts: readonly TimelineTextPart[];
}

const STATUS_COPY: Record<Exclude<TimelineState, "records">, string> = {
  loading: "Loading Foreman timeline…",
  empty: "No Foreman timeline records yet.",
  unavailable: "Foreman timeline is unavailable. Reopen this window to try again.",
  "stale-read": "Foreman timeline could not be refreshed. Showing the last loaded records.",
};

/** `undefined` is a pending read. */
export function timelineView(
  previous: TimelineView,
  outcome: TimelineOutcome | undefined,
): TimelineView {
  if (outcome === undefined) {
    return previous.records.length > 0
      ? { ...previous, busy: true, appended: [] }
      : { ...previous, state: "loading", busy: true, appended: [] };
  }
  if (outcome.ok) {
    const { factoryName, records } = outcome.snapshot;
    if (records.length === 0) {
      return { state: "empty", busy: false, factoryName, records: [], appended: [] };
    }
    // A factory name is the successful-read marker: only a view that never had
    // one (a true first read) announces nothing; rows added over the ones
    // already on screen are announced, including after empty → pending, where
    // the transient `loading` state still carries the name.
    const appended =
      previous.factoryName === null
        ? []
        : records.filter(
            (next) => !previous.records.some((shown) => shown.sequence === next.sequence),
          );
    return { state: "records", busy: false, factoryName, records, appended };
  }
  if (previous.state === "records" || previous.state === "stale-read") {
    return { ...previous, state: "stale-read", busy: false, appended: [] };
  }
  // A failed read keeps the name (and with it the recovery marker): the next
  // successful read still announces the rows this view never showed.
  return { state: "unavailable", busy: false, factoryName: previous.factoryName, records: [], appended: [] };
}

export function timelineTime(
  iso: string,
  locale?: { readonly locale?: string; readonly timeZone?: string },
): { readonly visible: string; readonly accessible: string; readonly lang: string } {
  const date = new Date(iso);
  const visibleFormat = new Intl.DateTimeFormat(locale?.locale, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: locale?.timeZone,
  });
  const visible = visibleFormat.format(date);
  const accessible = new Intl.DateTimeFormat(locale?.locale, {
    dateStyle: "full",
    timeStyle: "full",
    timeZone: locale?.timeZone,
  }).format(date);
  // The locale the platform actually resolved, not the request: that is what the text says.
  return { visible, accessible, lang: visibleFormat.resolvedOptions().locale };
}

function rowParts(record: TimelineRecord): readonly TimelineTextPart[] {
  if (record.kind === "event") {
    const event = /^(.+) → episode opened$/u.exec(record.summary);
    if (event !== null) {
      // The arrow is visual only; assistive technology reads `{event}, episode opened`.
      return [
        { text: event[1]!, presentation: "text" },
        { text: " →", presentation: "decorative" },
        { text: ",", presentation: "assistive" },
        { text: " episode opened", presentation: "text" },
      ];
    }
  }
  return [{ text: record.summary, presentation: "text" }];
}

export function timelineModel(
  view: TimelineView,
  locale?: { readonly locale?: string; readonly timeZone?: string },
): TimelineModel {
  const rows = view.records.map((record) => {
    const time = timelineTime(record.occurred_at, locale);
    return {
      key: String(record.sequence),
      datetime: record.occurred_at,
      visibleTime: time.visible,
      accessibleTime: time.accessible,
      timeLang: time.lang,
      parts: rowParts(record),
    };
  });
  const announcements = view.appended.map((record) => {
    const time = timelineTime(record.occurred_at, locale);
    return {
      datetime: record.occurred_at,
      time: time.accessible,
      timeLang: time.lang,
      parts: rowParts(record),
    };
  });
  return {
    heading:
      view.factoryName === null ? "Foreman timeline" : `Foreman timeline — ${view.factoryName}`,
    lang: "en",
    busy: view.busy,
    status: view.state === "records" ? null : STATUS_COPY[view.state],
    rows,
    announcements,
  };
}
