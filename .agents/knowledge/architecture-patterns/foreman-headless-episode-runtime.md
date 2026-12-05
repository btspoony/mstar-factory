---
module: packages/hub/src/foreman-episode.ts
date: 2026-12-05
problem_type: architecture_pattern
category: architecture-patterns
severity: high
applies_when:
  - one durable event must start at most one bounded child process, including after a restart
  - a replayed input must be exactly the history that existed when the episode claimed its wake
  - a single-owner queue must leave no accepted item unstarted
  - a child process tree that cannot be proven gone must stop all further admission
plan_id: 19-foreman-headless-episode
tags:
  - wake-dedupe
  - episode-runtime
  - replay-cutoff
  - queue-drain
  - child-reclaim
  - archive
  - shutdown
  - fire-and-forget
related_components:
  - packages/hub/src/foreman-episode.ts
  - packages/hub/src/foreman-episode.test.ts
  - packages/hub/src/dsh/working-set.ts
  - packages/hub/src/dsh/framing.ts
  - packages/hub/src/server.ts
  - packages/hub/src/serve.ts
  - packages/node/src/workspace/foreman-archive.ts
---

# One headless episode per claimed wake, with the opening record as its replay cutoff

## Context

A durable event — the Hub's landing success — must become at most one bounded headless Foreman episode. The storage half of that contract (the insert-once claim, the append-only Archive, the frozen Identity) is `{KNOWLEDGE_DIR}/architecture-patterns/foreman-archive-identity.md`. This document covers the runtime half: the Hub-owned service that turns a claim into exactly one child process, the admission that can refuse it before any spawn, and the records that make a later rebuild of that episode identical.

The chain is short and every link can produce a plausible-looking success. A redelivered wake spawns a second child. A claimed wake has no opening record, so a refusal looks like a loss. A replay has only a lower bound, so a row appended after the episode ran changes its input on rebuild. A wake accepted from a settling episode's continuation is never started. A child that outlived its leader is followed by another. A service whose lease handle already closed still writes. A 201 fails because the episode did.

Service shape and seam style (`now?`, `emit?`) follow the Hub's sign-in bridge (`{KNOWLEDGE_DIR}/architecture-patterns/hub-signin-bridge-lifecycle.md`); supervision and tree reclamation are `{KNOWLEDGE_DIR}/architecture-patterns/supervised-dsh-runtime-lifecycle.md` and are read here, never re-proved.

## Guidance

1. **Derive the wake id and let the durable claim be the dedupe.** `wakeId = "cell.ready:" + cellId`; no caller supplies it. `claimWake(db, { factoryId, wakeId, snapshot: JSON.stringify({ standing: FOREMAN_STANDING }) })` returns `duplicate` with the stored claim, and that path writes nothing else: no transition, no Archive row, no spawn, only a `duplicate` event. Because the refusal comes from the insert-once claim row rather than process memory, a second service opened over the same lease db answers `duplicate` for a wake the first one claimed — restart included.

2. **Write the opening record where the claim succeeds, not where the wake is played.** Immediately after a successful claim and before the wake is enqueued: `appendEpisodeTransition(…, transition: "opened")`, then `appendArchiveEntry(…, kind: "event", text: EVENT_TEXT)`. Keep that entry's `sequence` on the queued wake as its `throughSequence`. A wake that `stop()` or the unreclaimed latch later refuses therefore still reads claimed → opened → refused; a play-time opening would leave such a claim with no record at all, and a duplicate must still write nothing.

3. **Bound the replay on both ends, and read the standing text from the stored snapshot only.** `replayProjection(db, { factoryId, identityVersion, throughSequence })` returns rows with `archive_after < sequence <= throughSequence` in ascending order. The lower bound is the claim's own mark; the upper bound is the episode's own opening row, so no later append can enter its input and a rebuild after a retry is byte-identical. `identity.snapshot` is parsed as JSON and `standing` must be a non-empty string; a failed read, an unparsable snapshot, or a missing, empty or non-string `standing` makes the wake `refused` with reason `unmeasurable`, and the measure's `malformed-snapshot` detail stays internal. There is no default standing text.

4. **Refuse before spawn, and admit immediately before the single `run`.** A `measureWorkingSet` refusal appends the `refused` transition and an outcome row with `OUTCOME_REFUSED`, publishes, and returns without calling `runner.run`; the wake observes `refused` with reason `unmeasurable` or `over-bound`, while the measure's `malformed-snapshot` and `marker-collision` details remain internal. A measurement that passes appends `admitted` and then makes the one and only `runner.run({ args: headlessArgs, stdin: firstInput, deadlineMs: EPISODE_DEADLINE_MS }, signal)` call — no `RunRequest.env`, so the runner's `guardedEnv` stays the only environment. One `run` call site is what makes "at most one spawn per wake" checkable; admission before it is what makes a refusal provably process-free.

5. **One child, one queue, one owner — and release the owner before re-checking.** `draining: Promise<void> | undefined` is the ownership token; `wake` enqueues and calls `drain`, which shifts one item at a time. When the queue is empty the drain must clear `draining` first and then re-check `queue.length`, starting a new drain if the queue refilled. A wake enqueued from the settling episode's continuation runs after that drain already decided to stop, sees the flag set and starts no drain of its own; clearing after the check, or awaiting an inner settle before clearing, strands that item until the next arrival. `stop()` waits `while (draining !== undefined)`, so no drain outlives the service.

6. **Latch a tree you cannot prove gone, for the rest of the service lifetime.** When an outcome reports `descendants` as `"alive"` or `"unverified"`, set `latched`. The drain then refuses every queued wake, and every later wake takes the same path — claim, `opened`, `event` row, `refused` transition, outcome row — resolving `child-unreclaimed`, and no second `run` starts. The asymmetry is deliberate: `undefined` is the runner's statement that it has no survivor to report, while `alive`/`unverified` is an unproven tree. Only "proven gone" admits the next child, so a leaked tree costs throughput instead of producing two children over one home.

7. **Short-circuit a stopped service before touching the db.** `wake` reads `stopped` first and resolves `hub-stopping` without `claimWake`. An in-flight landing can otherwise wake the service after `stop()` and after the lease handle closed; the refusal must neither spend the insert-once claim nor write a transition or Archive row behind a closing handle. The active episode is not cut off by this branch — the drain refuses only queued items, and `stop()` aborts the owned child so its run settles through its own outcome.

8. **Keep the wake fire-and-forget at the request boundary, with both failure channels closed.** After publishing `cell.created`:

```ts
void Promise.resolve()
  .then(() => deps.episodes?.wake({ factoryId: landed.cell.factoryId, cellId: landed.cell.id, event: "cell.ready" }))
  .catch(() => undefined);
```

The `.then` wrapper catches a synchronous throw from `wake`; `.catch` absorbs an asynchronous rejection. Awaiting the wake would let an episode outcome change the landing's 201, and a bare `void episodes?.wake(…)` would turn a synchronous throw into a 500 and an asynchronous rejection into a process-level `unhandledRejection`. The cost is deliberate: an episode failure is observed through its own Archive rows and events, not through the landing response.

9. **Decide the outcome from the protocol final frame plus process exit, never from screen text.** Success requires `outcome.ok === true` and a final frame whose `reason.kind === "completed"`; a missing final frame is `no-final`, a different `kind` is `incomplete`, and a failed run is `runner-failed` or `child-unreclaimed`. The reply is stored as `neutralizeMarkers(redact(frame.text))`; `stderr` and `RunOutcome.message` are never stored, published or logged, and Archive `text` is factory-controlled copy or a redacted reply — nothing else.

10. **Order the terminal writes, and write `reclaimed` only behind proof.** reply row (completed only) → `sealed` → `reclaimed` (only when `outcome.ok` or `descendants === undefined`) → outcome row (`OUTCOME_SEALED` or `OUTCOME_UNSUCCESSFUL`). `reclaimed` asserts the tree is gone, so it is never written on an unverified tree; `sealed` is written on every played episode, so a run always ends with a terminal state.

11. **Stop the service before the lease handle closes, on every exit path.** `runShutdown` awaits `episodes.stop()` after the listener has closed and before `db.close()`; each failed-start path that closes the lease does the same. A shutdown that closes the lease first turns the service's own writes into errors on a handle nobody owns.

## Why This Matters

- The claim row, not process state, is what survives a restart; dedupe in memory is exactly the layer that a restart resets.
- An opening record written at play time makes a refusal indistinguishable from a lost wake, and makes "every claimed wake has evidence" false the moment the queue is refused.
- An unbounded replay silently rewrites history: a projection rebuilt after later appends returns rows the episode never saw, so the same wake composes a different input and the stored evidence stops explaining the stored reply.
- The release-before-recheck order in the drain is the only thing that keeps an accepted wake from waiting on a drain that already finished; the bug surfaces as a timeout, not as an error.
- Each of these failures is silent in production — a second spawn, a missing row, a stranded queue item and a surviving child all leave a Hub that answers 201.

## When to Apply

- A durable event source must start at most one child process per event, across restarts.
- A child's input is rebuilt from stored history, and that history keeps growing.
- One process owns a single child at a time and accepts work while another child runs.
- A supervised tree's reclamation is proven per run and must gate further admission.
- A process shuts down while request handlers may still be scheduling work.

## Examples

### Before — the drain releases its slot after the last check

```ts
const drain = (): void => {
  if (draining !== undefined) return;
  draining = (async () => {
    for (const item of queue.splice(0)) await play(item);
  })();
  void draining.then(() => {
    draining = undefined;
    if (queue.length > 0) drain();
  });
};
```

`for (const item of queue.splice(0))` also takes a snapshot: an item appended during the loop is invisible to that drain, and whether it ever starts depends on whether the `then` continuation runs before or after the append — a race the queue is supposed to remove.

### After — shift one item at a time, clear the slot, then re-check

```ts
const drain = (): void => {
  if (draining !== undefined) return;
  const run = (async () => {
    for (;;) {
      const item = queue.shift();
      if (item === undefined) return;
      try {
        item.settle(stopped ? refuse(item, "hub-stopping") : latched ? refuse(item, "child-unreclaimed") : await play(item));
      } catch (cause) {
        item.reject(cause);
      }
    }
  })();
  draining = run.then(() => {
    draining = undefined;
    if (queue.length > 0) drain();
  });
};
```

### Before — the wake is awaited on the request path

```ts
const result = await deps.episodes?.wake({ factoryId, cellId, event: "cell.ready" });
json(res, 201, landed.cell); // a refused or failed episode now decides the landing's status
```

### After — fire-and-forget with both channels closed

```ts
void Promise.resolve()
  .then(() => deps.episodes?.wake({ factoryId: landed.cell.factoryId, cellId: landed.cell.id, event: "cell.ready" }))
  .catch(() => undefined);
json(res, 201, landed.cell);
```

## Limits

- The replayed timeline in this slice is exactly the wake's own opening `event` row: `archive_after` freezes at `MAX(sequence)` when the wake is claimed and the cutoff is the wake's own row, so no earlier reply or outcome history enters a Working Set. Composing the full admitted history is deferred, and the bounds above are what must not be widened to add it.
- The claim and the opening record are two statements, not one transaction: a crash between them leaves a claimed wake with no `opened` transition or `event` row. A failure after the opening record but before the terminal writes leaves an episode with no outcome row. Both are surfaced, not repaired.
- Proven over a fake runner and a real temporary lease db: no live provider, account, browser, device or deployed Hub, and no crash injected between the claim and the opening writes.
- The unreclaimed latch is terminal for the process: the service never starts another child after it, and only a restart clears it.

## Edit history

| Time (ISO-8601) | Seat | Model | Iteration | Scope |
| --- | --- | --- | --- | --- |
| 2026-12-05T06:05:00Z | writing-specialist | opencode-go/deepseek-v4.1-flash | iter-6 / 19-foreman-headless-episode | initial capture of wake dedupe, opening-before-enqueue, the two-ended replay cutoff, the drain/reclaim latch, the stopped short-circuit and the fire-and-forget landing boundary (observed attribution time; the exact edit time was not observed) |
