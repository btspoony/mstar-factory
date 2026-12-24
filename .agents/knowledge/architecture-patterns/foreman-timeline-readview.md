---
module: Foreman timeline projection and read view
date: 2026-12-05
last_updated: 2026-12-24
problem_type: architecture_pattern
category: architecture-patterns
severity: high
applies_when:
  - a console must display durable history it is not allowed to change
  - stored rows carry secrets that must not cross an adapter or view boundary
  - more than one layer validates a timestamp or string before a renderer uses it
  - refreshes can overlap, and an older answer must not replace a newer one
  - a failed read must not erase what the operator already saw
plan_id: 20-foreman-timeline-readview
tags:
  - readonly-projection
  - secret-boundary
  - boundary-validation
  - refresh-generation
  - timestamp-validation
  - view-state
related_components:
  - packages/node/src/workspace/foreman-archive.ts
  - packages/node/src/workspace/factory-registry.ts
  - apps/desktop/src/store-nsh.ts
  - apps/desktop/src/components/ReadinessHull.tsx
  - apps/desktop/nsh.json
---

# Project durable history into a read-only console view through one judged read boundary

## Context

The Foreman Archive holds what a factory did: append-only `event`, `reply`, `outcome`, and `human` rows ordered by `sequence`. Its write side is append-only and secret-screened ([foreman-archive-identity.md](foreman-archive-identity.md)); what produces those rows is the episode runtime ([foreman-headless-episode-runtime.md](foreman-headless-episode-runtime.md)). This document covers the read side: one pure projection over Archive rows, one Factory read boundary that enforces the result contract, and one view-state function in the console.

Since this pattern was captured, two transport assumptions have changed and must not be carried forward blindly. The Tauri desktop shell and its `read_foreman_timeline` Rust IPC command (`apps/desktop/src-tauri/...`, `src/status.ts`, `src/timeline.ts`, `src/main.ts`) were already removed by the NSH native-shell cutover, and the standalone Node Hub's local HTTP/WS gateway with bearer-token auth (`bin/hub`) is being retired with the single-process NSH `agents-hub` cutover. The durable read-view contract survives both removals because it lives below transport: pure projection rules, refusal-without-echo, real-instant validation, one judged boundary response, read generations, and pure view-state mapping. Today the desktop hull (`ReadinessHull.tsx`) renders readiness slices rather than a live timeline; these rules govern the projection and Factory read interface now and the in-process NSH timeline view when it lands.

Read-only is still the hard part. Every layer can produce a plausible-looking success while breaking the contract: a projection that rewrites a malformed row turns a corrupt archive into a clean-looking timeline; a refusal that echoes row text moves a stored secret across the wire; a timestamp that matches a shape but names no instant passes string checks and then throws when formatted after last-good rows were replaced; overlapping refreshes let an older answer clear `busy` or overwrite newer records; and a failed read after an empty success loses the factory's identity and never announces the rows its recovery shows.

## Guidance

1. **One pure projection owns the copy contract; the read boundary owns only access and selection.** `projectTimeline` maps `ArchiveEntry[]` to `TimelineRecord[]` (with `sequence`, `occurred_at`, `kind`, `summary`, plus the optional `carrierOutcome` on its designated outcome row) and never opens or writes a database connection. Keep the projection in the pure-domain layer as it migrates out of the legacy Node Hub (`packages/hub/src/foreman-timeline.ts` is its pre-migration home, not its long-term runtime host). The Factory read interface authorizes the caller (transport auth while any HTTP route exists; in-process Factory interface authorization inside NSH), refuses when shutting down, and projects the hydrated factory registry's earliest-registered factory rather than accepting an unchecked caller-supplied id; no factory yields `NOT_FOUND`. Adding a factory picker later is a selection parameter, not a second projection.
2. **Refuse a row, never rewrite it.** Per `kind`, `summary` is controlled copy: an `event` row passes only when its text is the exact `EVENT_TEXT` copy (`cell.ready → episode opened`); an `outcome` row passes only for controlled outcome copy (wake outcomes, human-turn-ended copy, rotation copies, or the paired carrier-unavailable alarm copy that alone carries `carrierOutcome`); a `reply` or `human` row passes only when `redact(text) === text` and wraps that full plain text in its fixed label (`foreman reply: "..."` or `you wrote: "..."`). Never truncate text as a substitute for redaction — truncation hides a secret-shaped tail, it does not remove it. The first row that violates a rule fails the whole read (`TIMELINE_UNAVAILABLE` with `details.sequence` / `malformed-store` + `sequence`); the row's text is never included, and no partial list is rendered.
3. **Validate that a timestamp names a real instant at every boundary that hands it to a renderer.** Require an explicit offset (`Z` or `±HH:MM`) because a bare local time cannot be ordered against a wake. Regex shape is not sufficient: also check hour, minute, second, offset components, and real calendar day (rejecting February 30, 31 April, non-leap 29 February, hour 25, second `:60`). Factory's projection is the first value-validation boundary, and the desktop client/native boundary validates `occurred_at` a second time with a real RFC 3339 parser before rendering — never relying on `Date.parse` alone, which returns `NaN` rather than throwing and lets a bad value crash `Intl.DateTimeFormat.format` after state commit.
4. **Keep the secret boundary at the last possible writer and refuse without echoing untrusted text.** Pass `factory.name` through `redact()` before returning `factoryName`, and treat a name that redacts to empty as a malformed response at the client boundary, never as an unnamed factory heading. Do not carry bearer tokens into UI state or projection code: in single-process NSH the read is an in-process Factory call, and where a legacy loopback HTTP route is still present its token stays inside the transport layer. A failed read surfaces a fixed refusal code (`TIMELINE_UNAVAILABLE`); an error body's free-text `error` message or driver diagnostic is untrusted text and is never rendered into the console or a refusal string.
5. **Let the boundary judge the response shape; the view trusts one judged contract.** Validate the complete snapshot before handing it to view state: unknown/extra fields rejected, required fields present, non-empty redacted factory name, strictly increasing non-repeating sequences, and valid real-instant timestamps. Perform that structural shape check at one designated client boundary rather than duplicating slightly different checks in projection, IPC/native shim, and renderer — duplicated checks drift, and TypeScript re-checking what the boundary already guaranteed adds no protection once the boundary is crossed. (This complements rule 3: instant validity is checked at the value boundary and re-verified by a real parser at the client boundary because the failure mode there destroys last-good UI state.)
6. **Publish only the latest read.** Track a monotonic read generation counter (`timelineReads`); each refresh takes `const generation = ++timelineReads`, publishes its pending signal, and both its success and failure branches publish only when `generation === timelineReads`. A read is a plain snapshot query and can run on initial load, explicit refresh, and reconnect without waiting for a live push stream, and an older answer can neither clear `busy` nor replace newer records.
7. **Encode the state contract in one pure function, with `factoryName` as the have-shown-something marker.** A single pure `timelineView`-style function decides `loading`, `empty`, `records`, `unavailable`, and `stale-read`. A pending refresh keeps rows already on screen and marks `aria-busy` instead of blanking to a loading-only view. A failure with last-good records becomes `stale-read` and keeps every row and the factory name; a failure with no last-good records (including after a successful `empty` read) becomes `unavailable` with no rows. Because only a successful read sets `factoryName`, the heading falls back to `Foreman timeline` until a read names the factory, and recovery can announce rows the failed view never showed. `appended` counts are computed from the sequence difference against previous records, not list lengths.
8. **Render a model, announce additions, and never repaint an unchanged view.** Produce heading, exact state copy, rows, and announcement strings from one pure model builder. Compare the model against the last rendered model (or a stable serialization key) and skip DOM/view mutation on equality. Render timestamps with a semantic time value for `HH:mm` visible text and the full localized date, time and zone exposed to assistive technology; mark decorative separators `aria-hidden` and keep state messages in one atomic status region. Announce only appended rows in a polite live region — never re-announce the whole list on every refresh.

## Why This Matters

- A read-only view that rewrites rows destroys the only evidence a future reader has: a corrected timeline and a corrupt archive become indistinguishable.
- Refusal is the only answer that keeps both properties at once — no partial render and no secret echo. A message carrying the offending text is a leak channel that looks like a helpful diagnostic.
- Shape validation without instant validation fails where recovery is hardest: formatting a calendar-invalid string throws only at render time, after last-good records have already been replaced in state.
- One judged boundary response keeps one shape authority per transport; transport removal (Tauri IPC, then local Hub HTTP) does not rewrite the read contract when the contract sits in pure functions.
- Without a read generation, a slow answer silently reinstates stale records and clears a `busy` that a newer read still owns.
- Preserving `factoryName` through a failed read with existing rows — and distinguishing a post-empty failure — is what keeps stale-but-honest UI truthful.
- Exact controlled copy per `kind` (and evidence strings backed by `ReclaimProof` rather than raw process claims) is what makes the timeline a presentation contract rather than a dump of whatever text landed in storage.

## When to Apply

- A console reads durable history it must never change, and the operator needs to trust what is on screen.
- Stored values can carry credentials, and a refusal message is a path back across a boundary.
- More than one layer hands the same string or timestamp to a renderer.
- Refreshes can overlap, and responses can arrive out of order.
- A failed read must degrade to stale-but-visible (or honest unavailable) rather than fabricated rows.

## Verification Boundaries and Deferred Scope

- Prove the projection, refusal codes, and view-state mapping with unit tests and linked pipeline tests that import the production `redact`, `projectTimeline`, view-state and model-builder functions (so tests never diverge onto fixture-only copies). Drive any `agents-hub` producer side with a thin TypeScript adapter fake (`Pick<AgentsHub, ...>`) or `hub.registerAcpAgent()` against a local stdio ACP mock script, never live billed turns.
- Real assistive-technology, browser, and device behavior is not proven by unit tests; treat it as a separate verification boundary.
- The read contract requires no timeline push/WebSocket subscription: initial load, explicit refresh, and reconnect refreshes suffice. Live timeline rendering in the NSH hull remains gated on the in-process timeline surface landing; `ReadinessHull.tsx` itself is not evidence of timeline behavior.

## Examples

### Before

```ts
// Rewrites the row so the timeline always looks valid, and truncates instead of refusing.
function project(entries: readonly ArchiveEntry[]): TimelineRecord[] {
  return entries.map((entry) => ({
    sequence: entry.sequence,
    occurred_at: entry.occurredAt,
    kind: entry.kind,
    summary: entry.text.slice(0, 120), // truncation hides a secret-shaped tail, it does not remove it
  }));
}

// Any answer publishes; a slow one overwrites a newer one.
const snapshot = await readFactoryTimeline();
showTimeline({ ok: true, snapshot });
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
publishPending();
try {
  const snapshot = await readFactoryTimeline();
  if (generation === timelineReads) showTimeline({ ok: true, snapshot });
} catch {
  if (generation === timelineReads) showTimeline({ ok: false, code: "TIMELINE_UNAVAILABLE" });
}
```
