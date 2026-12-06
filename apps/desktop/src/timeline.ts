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

export interface TimelineTextPart {
  readonly text: string;
  /** Visible copy, an arrow hidden from assistive technology, or copy read but visually hidden. */
  readonly presentation: "text" | "decorative" | "assistive";
  /**
   * Present on the factory's controlled English copy, including a reply's `foreman reply: "` frame
   * and its closing quote. Absent on archive-derived text — the quoted reply body, a factory name —
   * which inherits the document's language.
   */
  readonly lang?: "en";
}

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
  /** The section heading's parts: the English label, plus the factory name once a read named it. */
  readonly headingParts: readonly TimelineTextPart[];
  readonly busy: boolean;
  /** The state's exact English copy; null for `records`. */
  readonly status: string | null;
  readonly rows: readonly TimelineRowModel[];
  readonly announcements: readonly TimelineAnnouncement[];
}

export interface TimelineAnnouncement {
  /** The stored ISO 8601 timestamp with its offset: the `time` element's machine value. */
  readonly datetime: string;
  /** The full localized date, time and zone: the `time` element's text. */
  readonly time: string;
  /** The locale `time` was formatted in: the `time` element's language tag. */
  readonly timeLang: string;
  /** The row's parts, each carrying its own language tag where it is controlled English. */
  readonly parts: readonly TimelineTextPart[];
}

const HEADING_LABEL = "Foreman timeline";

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

/**
 * The Hub frames a reply as its English label around archive text, which keeps its own language:
 * `foreman reply: "<archive text>"`. Greedy `.*` anchors the closing quote to the summary's end.
 */
const REPLY_PARTS = /^(foreman reply: ")(.*)(")$/su;
/** The Hub frames a human row the same way: `you wrote: "<archive text>"`. */
const HUMAN_PARTS = /^(you wrote: ")(.*)(")$/su;

function rowParts(record: TimelineRecord): readonly TimelineTextPart[] {
  if (record.kind === "event") {
    const event = /^(.+) → episode opened$/u.exec(record.summary);
    if (event !== null) {
      // The factory writes this event copy itself; the arrow and its a11y comma are punctuation.
      return [
        { text: event[1]!, presentation: "text", lang: "en" },
        { text: " →", presentation: "decorative" },
        { text: ",", presentation: "assistive" },
        { text: " episode opened", presentation: "text", lang: "en" },
      ];
    }
  }
  if (record.kind === "outcome") {
    // The Hub projects only its three controlled outcome sentences.
    return [{ text: record.summary, presentation: "text", lang: "en" }];
  }
  if (record.kind === "human") {
    const human = HUMAN_PARTS.exec(record.summary);
    if (human !== null) {
      return [
        { text: human[1]!, presentation: "text", lang: "en" },
        // The quoted human text in any language: it inherits the document's language.
        { text: human[2]!, presentation: "text" },
        { text: human[3]!, presentation: "text", lang: "en" },
      ];
    }
  }
  const reply = REPLY_PARTS.exec(record.summary);
  if (reply !== null) {
    return [
      { text: reply[1]!, presentation: "text", lang: "en" },
      // The quoted archive text in any language: it inherits the document's language.
      { text: reply[2]!, presentation: "text" },
      { text: reply[3]!, presentation: "text", lang: "en" },
    ];
  }
  // A reply row outside the Hub's frame is archive text all the way: untagged, and kept whole.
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
    headingParts:
      view.factoryName === null
        ? [{ text: HEADING_LABEL, presentation: "text", lang: "en" }]
        : [
            { text: HEADING_LABEL, presentation: "text", lang: "en" },
            // The archive's name is not English copy: it inherits the document's language.
            { text: ` — ${view.factoryName}`, presentation: "text" },
          ],
    busy: view.busy,
    status: view.state === "records" ? null : STATUS_COPY[view.state],
    rows,
    announcements,
  };
}
