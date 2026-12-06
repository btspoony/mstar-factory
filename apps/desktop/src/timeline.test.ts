import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  projectTimeline,
  redact,
  type TimelineRecord,
  type TimelineSnapshot,
} from "@mstar-factory/hub";

import type { TimelineOutcome } from "./status.ts";
import {
  timelineModel,
  timelineTime,
  timelineView,
  type TimelineView,
} from "./timeline.ts";

const UTC = { locale: "en-US", timeZone: "UTC" } as const;

const record = (
  sequence: number,
  kind: TimelineRecord["kind"],
  summary: string,
  occurred_at = "2026-12-05T09:41:00Z",
): TimelineRecord => ({ sequence, occurred_at, kind, summary });

const snapshot = (
  records: readonly TimelineRecord[],
  factoryName = "factory-1",
): TimelineSnapshot => ({ factoryName, records });

const ok = (records: readonly TimelineRecord[], factoryName?: string): TimelineOutcome => ({
  ok: true,
  snapshot: snapshot(records, factoryName),
});

const failed = (code = "TIMELINE_UNAVAILABLE"): TimelineOutcome => ({
  ok: false,
  error: { code, message: "the read failed" },
});

const initial: TimelineView = {
  state: "loading",
  busy: true,
  factoryName: null,
  records: [],
  appended: [],
};

const shown = (records: readonly TimelineRecord[], factoryName = "factory-1"): TimelineView =>
  timelineView(initial, ok(records, factoryName));

const headingText = (
  view: TimelineView,
  locale: { readonly locale?: string; readonly timeZone?: string } = UTC,
): string =>
  timelineModel(view, locale)
    .headingParts.map((part) => part.text)
    .join("");

describe("timelineView", () => {
  it("starts in loading and stays busy while the first read is pending", () => {
    const view = timelineView(initial, undefined);
    expect(view.state).toBe("loading");
    expect(view.busy).toBe(true);
    expect(view.records).toEqual([]);
    expect(view.appended).toEqual([]);
  });

  it("shows the empty copy for a successful read with no records", () => {
    const view = timelineView(initial, ok([], "factory-1"));
    expect(view.state).toBe("empty");
    expect(view.busy).toBe(false);
    expect(view.factoryName).toBe("factory-1");
    expect(view.records).toEqual([]);
    expect(timelineModel(view, UTC).status).toBe("No Foreman timeline records yet.");
  });

  it("shows records in the received ascending order with no status copy", () => {
    const records = [
      record(1, "event", "cell.ready → episode opened"),
      record(2, "reply", 'foreman reply: "on it"'),
    ];
    const view = timelineView(initial, ok(records));
    expect(view.state).toBe("records");
    expect(view.records).toEqual(records);
    expect(timelineModel(view, UTC).status).toBeNull();
  });

  it("keeps every row on screen and adds the stale copy when a refresh fails", () => {
    const records = [record(1, "event", "cell.ready → episode opened")];
    const before = shown(records);
    const view = timelineView(before, failed());
    expect(view.state).toBe("stale-read");
    expect(view.busy).toBe(false);
    expect(view.factoryName).toBe("factory-1");
    expect(view.records).toEqual(records);
    expect(view.appended).toEqual([]);
    expect(timelineModel(view, UTC).status).toBe(
      "Foreman timeline could not be refreshed. Showing the last loaded records.",
    );
  });

  it("shows the unavailable copy when a read fails before any record was shown", () => {
    const view = timelineView(initial, failed());
    expect(view.state).toBe("unavailable");
    expect(view.busy).toBe(false);
    expect(view.records).toEqual([]);
    expect(timelineModel(view, UTC).status).toBe(
      "Foreman timeline is unavailable. Reopen this window to try again.",
    );
  });

  it("treats a malformed response as the same failure split", () => {
    const fromLoading = timelineView(initial, failed("HUB_BAD_RESPONSE"));
    expect(fromLoading.state).toBe("unavailable");
    expect(fromLoading.records).toEqual([]);

    const withRows = shown([record(1, "outcome", "episode refused before process start")]);
    const stale = timelineView(withRows, failed("HUB_BAD_RESPONSE"));
    expect(stale.state).toBe("stale-read");
    expect(stale.records).toEqual(withRows.records);

    // A failed refresh after a successful empty read shows no partial rows.
    const afterEmpty = timelineView(timelineView(initial, ok([])), failed("HUB_BAD_RESPONSE"));
    expect(afterEmpty.state).toBe("unavailable");
    expect(afterEmpty.records).toEqual([]);
  });

  it("keeps rows visible instead of a loading-only view during a later refresh", () => {
    const records = [record(1, "event", "cell.ready → episode opened")];
    const view = timelineView(shown(records), undefined);
    expect(view.state).toBe("records");
    expect(view.busy).toBe(true);
    expect(view.records).toEqual(records);
    expect(view.appended).toEqual([]);
  });

  it("marks the view busy only while a read is pending", () => {
    const pending = timelineView(shown([record(1, "event", "cell.ready → episode opened")]), undefined);
    expect(pending.busy).toBe(true);
    expect(timelineView(pending, ok([record(1, "event", "cell.ready → episode opened")])).busy).toBe(false);
    expect(timelineView(pending, failed()).busy).toBe(false);
  });

  it("announces only the rows a successful read added", () => {
    const first = record(1, "event", "cell.ready → episode opened");
    const second = record(2, "reply", 'foreman reply: "on it"');
    const third = record(3, "outcome", "episode sealed (process exit), child reclaimed");
    const before = shown([first, second]);
    const view = timelineView(before, ok([first, second, third]));
    expect(view.state).toBe("records");
    expect(view.records).toEqual([first, second, third]);
    expect(view.appended).toEqual([third]);
  });

  it("announces nothing on a first successful read", () => {
    const view = timelineView(initial, ok([record(1, "event", "cell.ready → episode opened")]));
    expect(view.state).toBe("records");
    expect(view.appended).toEqual([]);
  });

  it("announces the added rows when records arrive after an empty read and a pending refresh", () => {
    // The real refresh sequence: a successful empty read, then a pending read
    // (transient `loading`, rows none), then the first records.
    const empty = timelineView(initial, ok([], "factory-1"));
    const pending = timelineView(empty, undefined);
    expect(pending.state).toBe("loading");
    expect(pending.factoryName).toBe("factory-1");
    const added = record(1, "event", "cell.ready → episode opened");
    const view = timelineView(pending, ok([added]));
    expect(view.state).toBe("records");
    expect(view.appended).toEqual([added]);
    expect(timelineModel(view, UTC).announcements).toHaveLength(1);
  });

  it("keeps the known factory name across an empty read that fails and announces the rows of its recovery", () => {
    // The real refresh sequence: a successful empty read, a failed refresh
    // during a Hub outage, its pending retry, then the first recorded rows.
    const empty = timelineView(initial, ok([], "Factory A"));
    const failedRead = timelineView(empty, failed());
    expect(failedRead.state).toBe("unavailable");
    expect(failedRead.records).toEqual([]);
    expect(headingText(failedRead)).toBe("Foreman timeline — Factory A");

    const pending = timelineView(failedRead, undefined);
    expect(pending.state).toBe("loading");
    expect(pending.busy).toBe(true);
    expect(headingText(pending)).toBe("Foreman timeline — Factory A");

    const added = record(1, "event", "cell.ready → episode opened");
    const recovered = timelineView(pending, ok([added], "Factory A"));
    expect(recovered.state).toBe("records");
    expect(recovered.factoryName).toBe("Factory A");
    expect(recovered.appended).toEqual([added]);
    expect(timelineModel(recovered, UTC).announcements).toHaveLength(1);
  });
});

describe("timelineModel", () => {
  it("headings name the factory once a read named it", () => {
    expect(headingText(initial)).toBe("Foreman timeline");
    const view = shown([], "Cell One");
    expect(headingText(view)).toBe("Foreman timeline — Cell One");
    // A failed refresh keeps the name; an unavailable read never had one.
    const withRows = shown([record(1, "event", "cell.ready → episode opened")], "Cell One");
    expect(headingText(timelineView(withRows, failed()))).toBe("Foreman timeline — Cell One");
    expect(headingText(timelineView(initial, failed()))).toBe("Foreman timeline");
  });

  it("uses the exact state copy and none for records", () => {
    expect(timelineModel(initial, UTC).status).toBe("Loading Foreman timeline…");
    expect(timelineModel(timelineView(initial, ok([])), UTC).status).toBe(
      "No Foreman timeline records yet.",
    );
    expect(timelineModel(timelineView(initial, failed()), UTC).status).toBe(
      "Foreman timeline is unavailable. Reopen this window to try again.",
    );
    const records = shown([record(1, "event", "cell.ready → episode opened")]);
    expect(timelineModel(records, UTC).status).toBeNull();
    expect(timelineModel(timelineView(records, failed()), UTC).status).toBe(
      "Foreman timeline could not be refreshed. Showing the last loaded records.",
    );
  });

  it("gives each row a machine-readable timestamp, a local 24-hour time and a full accessible date, time and zone", () => {
    const model = timelineModel(
      shown([record(7, "event", "cell.ready → episode opened", "2026-12-05T09:41:00Z")]),
      UTC,
    );
    const [row] = model.rows;
    expect(row!.key).toBe("7");
    expect(row!.datetime).toBe("2026-12-05T09:41:00Z");
    expect(row!.visibleTime).toBe("09:41");
    expect(row!.accessibleTime).toMatch(/2026/);
    expect(row!.accessibleTime).toMatch(/9:41:00 AM/);
    expect(row!.accessibleTime).toMatch(/Coordinated Universal Time|UTC|GMT/);
  });

  it("tags the controlled English copy as English and each time with the locale it was formatted in", () => {
    const model = timelineModel(shown([record(1, "event", "cell.ready → episode opened")]), UTC);
    // The label is English; the archive's name beside it is not.
    expect(model.headingParts).toEqual([
      { text: "Foreman timeline", presentation: "text", lang: "en" },
      { text: " — factory-1", presentation: "text" },
    ]);
    expect(model.rows[0]!.timeLang).toBe(new Intl.DateTimeFormat("en-US").resolvedOptions().locale);

    // The document is zh-CN: the factory's copy stays English, the time carries the app's locale.
    const zh = { locale: "zh-CN", timeZone: "UTC" } as const;
    const localized = timelineModel(shown([record(1, "event", "cell.ready → episode opened")]), zh);
    expect(localized.rows[0]!.timeLang).toBe(new Intl.DateTimeFormat("zh-CN").resolvedOptions().locale);
    expect(localized.rows[0]!.timeLang).not.toBe("en");
  });

  // The static document is the first paint, and no DOM runs under vitest: its English
  // fragments must already carry the tags `renderTimeline` sets, and the regions that also
  // hold archive or localized text must leave the document's language alone.
  it("tags the static heading label and status as English and the additions region as the document's language", () => {
    const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
    expect(html).toContain('<html lang="zh-CN">');

    const tag = (id: string, element: string) =>
      new RegExp(`<${element}[^>]*id="${id}"[^>]*>`).exec(html)?.[0];

    expect(tag("foreman-timeline-heading", "h2"), "the mixed heading inherits zh-CN").not.toContain(
      "lang=",
    );
    expect(html).toContain('<span lang="en">Foreman timeline</span>');
    expect(tag("foreman-timeline-status", "p"), "the English status copy").toContain('lang="en"');
    expect(tag("foreman-timeline-additions", "div"), "the additions region").not.toContain("lang=");
  });

  it("hides an event row's arrow from assistive technology and reads it as {event_name}, episode opened", () => {
    const model = timelineModel(shown([record(1, "event", "cell.ready → episode opened")]), UTC);
    expect(model.rows[0]!.parts).toEqual([
      { text: "cell.ready", presentation: "text", lang: "en" },
      { text: " →", presentation: "decorative" },
      { text: ",", presentation: "assistive" },
      { text: " episode opened", presentation: "text", lang: "en" },
    ]);
  });

  it("tags the controlled outcome sentence as English", () => {
    const model = timelineModel(
      shown([record(4, "outcome", "episode sealed (process exit), child reclaimed")]),
      UTC,
    );
    expect(model.rows[0]!.parts).toEqual([
      { text: "episode sealed (process exit), child reclaimed", presentation: "text", lang: "en" },
    ]);
  });

  it("splits a reply into the Hub's English frame and the archive text it quotes", () => {
    const summary = 'foreman reply: "first line\nsecond line"';
    const model = timelineModel(shown([record(1, "reply", summary)]), UTC);
    const parts = model.rows[0]!.parts;
    expect(parts).toEqual([
      { text: 'foreman reply: "', presentation: "text", lang: "en" },
      // Line breaks and all: the quoted archive text inherits the document's language.
      { text: "first line\nsecond line", presentation: "text" },
      { text: '"', presentation: "text", lang: "en" },
    ]);
    // The split is presentational only: the parts rejoin to the stored summary byte for byte.
    expect(parts.map((part) => part.text).join("")).toBe(summary);
  });

  it("wraps a human row in the human frame with the quoted text untagged", () => {
    const summary = 'you wrote: "first line\nsecond line"';
    const model = timelineModel(shown([record(1, "human", summary)]), UTC);
    const parts = model.rows[0]!.parts;
    expect(parts).toEqual([
      { text: 'you wrote: "', presentation: "text", lang: "en" },
      { text: "first line\nsecond line", presentation: "text" },
      { text: '"', presentation: "text", lang: "en" },
    ]);
    // Presentational only: the parts rejoin to the stored summary byte for byte.
    expect(parts.map((part) => part.text).join("")).toBe(summary);
  });

  it("announces an appended row as its localized time and the row's tagged parts", () => {
    const first = record(1, "event", "cell.ready → episode opened");
    const added = record(2, "reply", 'foreman reply: "on it"');
    const model = timelineModel(timelineView(shown([first]), ok([first, added])), UTC);
    expect(model.announcements).toHaveLength(1);
    const [announcement] = model.announcements;
    const time = timelineTime(added.occurred_at, UTC);
    expect(announcement).toEqual({
      datetime: added.occurred_at,
      time: time.accessible,
      timeLang: time.lang,
      parts: [
        { text: 'foreman reply: "', presentation: "text", lang: "en" },
        { text: "on it", presentation: "text" },
        { text: '"', presentation: "text", lang: "en" },
      ],
    });
    expect(announcement!.time).toMatch(/2026/);
  });

  it("keeps an announcement mixed: English parts tagged, archive copy untagged, the time in the app's locale", () => {
    const zh = { locale: "zh-CN", timeZone: "UTC" } as const;
    const first = record(1, "event", "cell.ready → episode opened");
    const event = record(2, "event", "cell.ready → episode opened");
    const reply = record(3, "reply", 'foreman reply: "收到"');
    const model = timelineModel(timelineView(shown([first]), ok([first, event, reply])), zh);
    const [eventAnnouncement, replyAnnouncement] = model.announcements;
    const timeLang = new Intl.DateTimeFormat("zh-CN").resolvedOptions().locale;

    expect(eventAnnouncement!.parts).toEqual([
      { text: "cell.ready", presentation: "text", lang: "en" },
      { text: " →", presentation: "decorative" },
      { text: ",", presentation: "assistive" },
      { text: " episode opened", presentation: "text", lang: "en" },
    ]);
    expect(eventAnnouncement!.timeLang).toBe(timeLang);
    expect(eventAnnouncement!.timeLang).not.toBe("en");
    // The timestamp is the only localized text; the copy around it never enters it.
    expect(eventAnnouncement!.time).not.toContain("cell.ready");
    expect(eventAnnouncement!.time).not.toContain("episode opened");

    // The reply's frame is the Hub's English copy; the archive quote keeps the document's language.
    expect(replyAnnouncement!.parts).toEqual([
      { text: 'foreman reply: "', presentation: "text", lang: "en" },
      { text: "收到", presentation: "text" },
      { text: '"', presentation: "text", lang: "en" },
    ]);
    expect(replyAnnouncement!.timeLang).toBe(timeLang);
  });

  it("leaves a localized factory name untagged beside the English heading label", () => {
    const zh = { locale: "zh-CN", timeZone: "UTC" } as const;
    const view = shown([record(1, "reply", 'foreman reply: "第一行\n第二行"')], "第一车间");
    const model = timelineModel(view, zh);
    expect(model.headingParts).toEqual([
      { text: "Foreman timeline", presentation: "text", lang: "en" },
      { text: " — 第一车间", presentation: "text" },
    ]);
    expect(model.rows[0]!.parts).toEqual([
      { text: 'foreman reply: "', presentation: "text", lang: "en" },
      { text: "第一行\n第二行", presentation: "text" },
      { text: '"', presentation: "text", lang: "en" },
    ]);
    expect(model.rows[0]!.timeLang).toBe(new Intl.DateTimeFormat("zh-CN").resolvedOptions().locale);
  });

  // The route's two answer paths, run through the Hub's own production
  // functions (`projectTimeline`, `redact`) and then through the desktop's
  // view/model pipeline: no secret the Archive holds can reach state or text.
  type ArchiveEntry = Parameters<typeof projectTimeline>[0][number];
  const entry = (sequence: number, kind: ArchiveEntry["kind"], text: string): ArchiveEntry => ({
    factoryId: "factory-1" as ArchiveEntry["factoryId"],
    sequence,
    wakeId: "wake-1",
    attempt: 1,
    kind,
    occurredAt: "2026-12-05T09:41:00Z",
    text,
  });
  const nameSentinel = `sk-${"E".repeat(24)}`;
  const replySentinel = `sk-${"a".repeat(20)}`;

  it("renders the projected records and the redacted factory name, with no secret in state", () => {
    // Both fixtures are credential-shaped by the production redactor's own judgement.
    expect(redact(nameSentinel)).not.toBe(nameSentinel);
    expect(redact(replySentinel)).not.toBe(replySentinel);
    const sanitizedReply = redact(replySentinel);

    // The route's success path: projectTimeline over the writer's sanitized
    // rows, redact over the name.
    const projected = projectTimeline([
      entry(1, "event", "cell.ready → episode opened"),
      entry(2, "reply", sanitizedReply),
    ]);
    expect(projected.ok).toBe(true);
    if (!projected.ok) return;
    const outcome: TimelineOutcome = {
      ok: true,
      snapshot: { factoryName: redact(`factory ${nameSentinel}`), records: projected.records },
    };

    const view = timelineView(initial, outcome);
    expect(view.state).toBe("records");
    const model = timelineModel(view, UTC);
    expect(headingText(view)).toBe("Foreman timeline — factory [redacted]");
    expect(model.rows).toHaveLength(2);
    // The sanitized reply reaches the rendered model whole; the sentinel does not.
    expect(model.rows[1]!.parts).toEqual([
      { text: 'foreman reply: "', presentation: "text", lang: "en" },
      { text: sanitizedReply, presentation: "text" },
      { text: '"', presentation: "text", lang: "en" },
    ]);
    const surfaces = JSON.stringify([view, model]);
    expect(surfaces).toContain(sanitizedReply);
    expect(surfaces).not.toContain(nameSentinel);
    expect(surfaces).not.toContain(replySentinel);
  });

  it("splits the frame from the body of a reply the Hub itself projected", () => {
    // The producer's own frame, not a hand-written literal: an embedded quote, a line break and
    // CJK body prove the splitter still binds to what `projectTimeline` emits.
    const body = '他说 "done"，\n第二行';
    const projected = projectTimeline([entry(1, "reply", body)]);
    expect(projected.ok).toBe(true);
    if (!projected.ok) return;
    const [projectedRow] = projected.records;
    expect(projectedRow!.summary).toBe(`foreman reply: "${body}"`);

    const model = timelineModel(shown(projected.records), UTC);
    expect(model.rows[0]!.parts).toEqual([
      { text: 'foreman reply: "', presentation: "text", lang: "en" },
      // The quoted archive body in any language: untagged, so it inherits the document's language.
      { text: body, presentation: "text" },
      { text: '"', presentation: "text", lang: "en" },
    ]);
  });

  it("refuses a raw credential reply the way the route does, and renders only the fixed copy", () => {
    expect(redact(replySentinel)).not.toBe(replySentinel);

    // The route's refusal path: projectTimeline refuses the credential-shaped
    // row, so its text never leaves the Hub; the shell's fixed refusal is all
    // the webview ever sees.
    const projected = projectTimeline([entry(1, "reply", `credential ${replySentinel} leaked`)]);
    expect(projected).toEqual({ ok: false, reason: "malformed-store", sequence: 1 });
    const outcome: TimelineOutcome = {
      ok: false,
      error: {
        code: "TIMELINE_UNAVAILABLE",
        message: "foreman timeline unavailable: TIMELINE_UNAVAILABLE",
      },
    };

    const view = timelineView(initial, outcome);
    expect(view.state).toBe("unavailable");
    expect(view.records).toEqual([]);
    const model = timelineModel(view, UTC);
    expect(model.status).toBe(
      "Foreman timeline is unavailable. Reopen this window to try again.",
    );
    expect(model.rows).toEqual([]);
    const surfaces = JSON.stringify([view, model]);
    expect(surfaces).not.toContain(nameSentinel);
    expect(surfaces).not.toContain(replySentinel);
  });
});
