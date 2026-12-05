---
module: packages/hub/src/foreman-timeline.ts
date: 2026-12-05
problem_type: architecture_pattern
category: architecture-patterns
severity: high
applies_when:
  - a console must display durable history it is not allowed to change
  - stored rows carry secrets that must not cross a process or IPC boundary
  - several boundaries each hand a string to a renderer
  - refreshes can overlap, and an older answer must not replace a newer one
  - a failed read must not erase what the operator already saw
plan_id: 20-foreman-timeline-readview
tags:
  - readonly-projection
  - secret-boundary
  - ipc-trust-boundary
  - refresh-generation
  - timestamp-validation
  - view-state
related_components:
  - packages/hub/src/foreman-timeline.ts
  - packages/hub/src/server.ts
  - apps/desktop/src-tauri/src/commands.rs
  - apps/desktop/src-tauri/src/hub.rs
  - apps/desktop/src/timeline.ts
  - apps/desktop/src/status.ts
  - apps/desktop/src/main.ts
---

# Project durable history into a read-only console view through one judged IPC boundary

## Context

The Foreman Archive holds what a factory did: `event`, `reply` and `outcome` rows appended in `sequence` order. Its write side is append-only and secret-screened (`{KNOWLEDGE_DIR}/architecture-patterns/foreman-archive-identity.md`); what produces those rows is the headless episode runtime (`{KNOWLEDGE_DIR}/architecture-patterns/foreman-headless-episode-runtime.md`). This document covers the read side: one authenticated Hub route that projects one factory's rows, one Rust command that judges the answer, and one view-state function in the existing desktop console.

Read-only is the hard part. Every layer can produce a plausible success while breaking the contract. A projection that rewrites a malformed row turns a corrupt archive into a clean-looking timeline. A route that echoes row text in its refusal moves a stored secret across the wire. A timestamp that matches a shape but names no instant passes every string check and then makes the renderer throw after it has already replaced its last-good rows. Overlapping refreshes let an older answer clear `busy` or overwrite newer records. A failed read after an empty success loses the factory's identity and never announces the rows its recovery shows. Each of those states is silent; none is visible as an error.

## Guidance

1. **One pure projection owns the copy contract; the route owns only auth and selection.** `projectTimeline` in `packages/hub/src/foreman-timeline.ts` maps `ArchiveEntry[]` to `TimelineRecord[]` with exactly `sequence`, `occurred_at`, `kind` and `summary`, and never reads a database. `GET /foreman/timeline` in `packages/hub/src/server.ts` passes the shared `refused()` gate (Origin, then bearer) before any store touch, takes no factory id and projects `deps.store.listFactories()[0]`; no factory is `404 NOT_FOUND`. The single factory is the view's scope, not a limitation of the projection: adding a picker later is a route parameter, not a second projection.

2. **Refuse a row, never rewrite it.** Per `kind`, the summary is one controlled copy: an `event` row passes only when its text is exactly `EVENT_TEXT`; an `outcome` row passes only for one of `OUTCOME_SEALED`, `OUTCOME_REFUSED`, `OUTCOME_UNSUCCESSFUL`; a `reply` row passes only when `redact(text) === text`, which means a credential shape never survived the write boundary. The first row that violates a rule fails the whole read as `{ ok: false, reason: "malformed-store", sequence }`; the row's text is not in the error, and no partial list is rendered. Rewriting would make the read side a second writer whose corrections no later reader can distinguish from history.

3. **Validate that a timestamp names a real instant, at every boundary that hands it to a renderer.** The projection's `TIMESTAMP` regex demands an explicit offset (`Z` or `±HH:MM`), because a bare local time cannot be ordered against a wake. The regex is not sufficient: `isInstant` also bounds hour, minute, second and the offset components and checks the calendar day through `monthDays`, so `2026-02-30T09:41:00.000Z`, `2026-13-05…` and `…T25:41:00` are refused. The Rust command repeats the check before IPC: `occurred_at_has_offset_shape` enforces the same digits and separators and rejects `:60` and lowercase `t`/`z` that `Date.parse` refuses, then `chrono::DateTime::parse_from_rfc3339` decides the calendar question. Both ends check because either can be reached first and the renderer cannot recover from a throw that already replaced its records.

4. **Keep the secret boundary at the last possible writer.** The route answers `{ factoryName: redact(factory.name), records }`, so a credential-shaped factory name cannot cross the wire. The bearer exists only inside `TokenCell` and `hub::send`; the timeline getter takes `Option<&str>`, sends one loopback GET, and returns `(status, body)` without inspecting either. A non-2xx answer becomes a fixed `TIMELINE_UNAVAILABLE` whose message is the literal `foreman timeline unavailable: TIMELINE_UNAVAILABLE` — the body's `error.code` is untrusted text and is never read, so a secret smuggled into a refusal message cannot reach the webview.

5. **Let the shell judge the answer; the view trusts it.** `TimelineRecord` and `TimelineSnapshot` in `apps/desktop/src-tauri/src/commands.rs` derive `deny_unknown_fields`; the snapshot's `camelCase` rename reaches `factory_name` only, because the record keeps its own field names. A 2xx body that does not parse, an empty factory name, a sequence that repeats or reverses, or a timestamp that fails the real-instant check is `HUB_BAD_RESPONSE`. TypeScript performs no second shape check and renders what the shell returned; a duplicated check would let the two copies drift and would not protect a boundary that has already been crossed.

6. **Publish only the latest read.** `createRefreshFlow` in `apps/desktop/src/status.ts` keeps a monotonic `timelineReads` counter; each refresh takes `const generation = ++timelineReads`, publishes the pending signal, and both the success and failure branches publish only when `generation === timelineReads`. A snapshot read needs only the cached bearer, so it rides every refresh and never waits for a live stream, and an older answer can neither clear `busy` nor replace newer records.

7. **Encode the state contract in one pure function, with `factoryName` as the have-shown-something marker.** `timelineView` in `apps/desktop/src/timeline.ts` is the only place a state is decided. A pending read keeps rows already on screen and marks `busy` instead of blanking to `loading`. A failure keeps `records`/`stale-read` rows and their factory name; `loading`, `unavailable` and `empty` become `unavailable` with no rows but retain `factoryName`. Because only a successful read sets a name, an empty success followed by a failure still reads `unavailable` under `Foreman timeline — {factory}`, and the recovery announces every row the failed view never showed. `appended` is the sequence-difference against the previous records, not a count.

8. **Render a model, announce additions, and never repaint an unchanged view.** `timelineModel` produces the heading, the exact state copy, the rows and the announcement texts; `renderTimeline` in `apps/desktop/src/main.ts` compares `JSON.stringify(model)` with the last paint key and returns on equality, and the static document already carries the initial model. Each row is an `li` with a `time[datetime]` holding an `aria-hidden` `HH:mm` span and an `sr-only` full localized date, time and zone. An event row's arrow is a decorative part hidden from assistive technology while a comma part is assistive-only, so it reads `cell.ready, episode opened`. Appended rows are announced in the section's `sr-only` polite region only; state messages occupy one atomic `role="status"` and the section's `aria-busy` follows `busy`. Nothing moves focus and rows carry no controls.

## Why This Matters

- A read-only view that rewrites rows destroys the only evidence a future reader has: a corrected timeline and a corrupt archive become indistinguishable.
- Refusal is the only answer that keeps both properties at once — no partial render and no secret echo. A message carrying the offending text is a leak channel that looks like a helpful diagnostic.
- Shape validation without instant validation fails exactly where recovery is impossible: `Date.parse` answers `NaN` rather than throwing, so the invalid date only surfaces when the renderer formats it — `Intl.DateTimeFormat.format` (as a `toISOString` round-trip) throws `RangeError` — and by then the new records are already committed, so last-good data is gone and no later check can restore it.
- A trusted shell boundary keeps one authority per boundary. Two shape checks in two languages drift; a second check in TypeScript adds no protection because the shell is the last point able to refuse before IPC.
- Without a read generation, a slow answer silently reinstates stale records and clears a `busy` that a newer read still owns.
- Preserving `factoryName` through a failed empty read is what makes recovery announce rows instead of presenting them as if they had always been there.
- Exact copy per `kind` is what makes the timeline a presentation contract rather than a rendering of whatever the archive happens to hold.

## When to Apply

- A console reads durable history it must never change, and the operator needs to trust what is on screen.
- Stored values can carry credentials, and a refusal message is a path back across a boundary.
- More than one layer hands the same string to a renderer, so a value check has more than one entry point.
- Refreshes can overlap, and responses can arrive out of order.
- A failed read must degrade to stale-but-visible rather than empty.

## Verification Boundaries and Deferred Scope

- The shipped proof is unit and route fixtures in the Hub and desktop packages plus embedded Rust tests: projection cases, route gate and refusal cases, `serve_once` request shape, IPC judging, view-state cases, and a linked pipeline that imports the production `redact`, `projectTimeline`, `timelineView` and `timelineModel`.
- Real assistive-technology, browser, device and provider behavior is unverified by those tests and belongs to a separately authorized workflow.
- No cross-language end-to-end harness carries a real Hub refusal through Rust into TypeScript; the route, the IPC boundary and the linked downstream pipeline are proven independently.
- The slice excludes a composer, retry control, tool-output renderer, second window, cross-factory aggregation, pagination, and any timeline event or WebSocket subscription. A refresh happens on the initial load, the refresh button and `hub.disconnected`; there is no push path.
- Rows are rebuilt on every paint rather than diffed, and the append comparison is quadratic in the record count; acceptable while the timeline of one factory stays small, and the place to change when it does not.

## Examples

### Before

```ts
// Rewrites the row so the timeline always looks valid, and trusts the shape.
function project(entries: readonly ArchiveEntry[]): TimelineRecord[] {
  return entries.map((entry) => ({
    sequence: entry.sequence,
    occurred_at: entry.occurredAt,
    kind: entry.kind,
    summary: entry.text.slice(0, 120), // truncation hides a secret-shaped tail, it does not remove it
  }));
}

// Any answer publishes; a slow one overwrites a newer one.
const snapshot = await deps.invoke("read_foreman_timeline");
deps.showTimeline({ ok: true, snapshot });
```

### After

```ts
// The first violating row fails the whole read and names only its sequence.
for (const entry of entries) {
  const summary = isInstant(entry.occurredAt) ? summarize(entry) : undefined;
  if (summary === undefined) {
    return { ok: false, reason: "malformed-store", sequence: entry.sequence };
  }
  records.push({ sequence: entry.sequence, occurred_at: entry.occurredAt, kind: entry.kind, summary });
}

// Only the newest read may publish.
const generation = ++timelineReads;
deps.showTimeline(undefined);
try {
  const snapshot = (await deps.invoke("read_foreman_timeline")) as TimelineSnapshot;
  if (generation === timelineReads) deps.showTimeline({ ok: true, snapshot });
} catch (error) {
  if (generation === timelineReads) deps.showTimeline({ ok: false, error: toShellError(error) });
}
```
