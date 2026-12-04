---
module: desktop
date: 2026-12-04
problem_type: architecture_pattern
category: architecture-patterns
severity: high
applies_when:
  - A desktop card coordinates asynchronous commands with a live event stream and periodic status snapshots.
  - A command can adopt an attempt id different from the id it requested.
  - Subscription generations can be replaced while requests or restores are in flight.
plan_id: 17-a27-desktop-onboarding-manual-retry
tags:
  - tauri
  - sign-in
  - lifecycle
  - concurrency
  - subscription
  - retry
related_components:
  - apps/desktop/src/signin.ts
  - apps/desktop/src/status.ts
  - apps/desktop/src-tauri/src/commands.rs
  - apps/desktop/src-tauri/src/subscriptions.rs
---

# Desktop sign-in lifecycle handoff

## Context

The desktop sign-in card combines four independent ordering domains: the start/cancel/status IPC replies, the Hub's live `signin.attempt` stream, the card's local user actions, and subscription-generation replacement. A reply, an event and a refresh can each be authoritative for a different fact. Treating them as one ordered sequence creates stuck cards, lost cancellations and stale browser addresses.

## Guidance

- Keep attempt ownership separate from render revision. A revision rejects stale repaint payloads; it does not decide which request owns a Cancel or which attempt is active.
- Model a start as requested/pending until its reply confirms the started or adopted attempt. Bind early Cancel intent to that start request. Only the owning request may settle the intent, and it must target the confirmed attempt id.
- Coalesce repeated Cancel for the attempt whose transport is already in flight. Retain one deferred target for the current confirmed attempt; a stale target must not block a successor's first Cancel.
- Treat subscription attachment as a precondition, not a guarantee. `subscribe_hub_events` returns only after the native command attached the socket; a failed, dropped or timed-out handshake retires that generation and refuses. The stream can still end between that answer and the snapshot, so refresh must also require a live generation before it restores.
- Scope restore flights and event buffers to the subscription generation. Replacing or ending a generation invalidates the old flight; its HTTP reply and buffered events must not drain into the replacement.
- Buffer live events received while a status snapshot is in flight, then flush them exactly once through normal attempt routing on every live exit, including fenced and revision-superseded snapshots.
- Fence refresh while a manual start is unresolved. A null or older snapshot must not erase provisional start state; reconcile again after settlement without blocking the unrelated environment probe.
- Validate IPC values at the boundary, not only object keys. Required ids/statuses and optional scalar/enum fields must match the contract before crossing into TypeScript.
- Give native shutdown one deadline across flight acquisition, start settlement, reconciliation and cancellation. Clear or mark the shutdown decision on timeout so the hook's own close/exit cannot start a second wait.

## Why This Matters

The Hub retains the latest terminal attempt in status snapshots and does not replay events missed before subscription attachment. The card therefore cannot infer activity from a non-null snapshot, treat one successful subscribe answer as a live stream for the rest of the refresh, or infer ownership from revision equality. Explicit ownership and generation boundaries are what make retry, cancellation and reload deterministic.

## When to Apply

- Adding or changing a desktop command that adopts a server-owned attempt id.
- Adding refresh/reconnect logic around a live event stream.
- Allowing Cancel while Start is still pending.
- Replacing a subscription while status requests are in flight.
- Reviewing tests that model races with deferred promises, barriers or held transports.

## Examples

### Before

```ts
// A non-null status is treated as active, and one subscribe answer is trusted
// for the rest of the refresh.
if (snapshot.attempt) return busy(snapshot.attempt);
await subscribe();
const snapshot = await status();
apply(snapshot);
```

### After

```ts
// Ownership and rendering are separate facts.
const flight = startFlights.get(requestId);
if (flight?.attemptId === current.attemptId) {
  applyAttemptReplyPreservingNewerSameAttemptState(reply);
  await settleCancelIntent(flight, current.attemptId);
}

// subscribe_hub_events resolves after attachment (or refuses), but the stream
// can end before the snapshot: restore only while that generation is live.
await subscribe();
const generation = flow.liveGeneration();
if (generation === null) return; // ended meanwhile; the next refresh retries
const restore = beginRestore(generation);
const snapshot = await status();
if (restore.isCurrent(generation)) applySnapshot(snapshot);
restore.flushBufferedEventsExactlyOnce();
```
