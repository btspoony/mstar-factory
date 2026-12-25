---
module: Foreman brain episode runtime (agents-hub sessions)
date: 2026-12-05
last_updated: 2026-12-25
problem_type: architecture_pattern
category: architecture-patterns
severity: high
status: current on in-process agents-hub sessions; pre-cutover DSH/Node Hub carrier Historical / Retired
applies_when:
  - one durable event must start at most one bounded brain episode, including after a restart
  - a replayed input must be exactly the history that existed when the episode claimed its wake
  - a single-owner queue must leave no accepted item unstarted
  - an agents-hub brain session whose process tree cannot be proven gone must stop all further admission
plan_id: 19-foreman-headless-episode
tags:
  - wake-dedupe
  - episode-runtime
  - agents-hub
  - replay-cutoff
  - queue-drain
  - reclaim-proof
  - archive
  - shutdown
related_components:
  - packages/hub/src/foreman-episode.ts
  - packages/hub/src/foreman-resident.ts
  - packages/hub/src/external-brain-port.ts
  - packages/node/src/workspace/foreman-archive.ts
  - packages/node/src/workspace/factory-registry.ts
  - packages/node/src/workspace/alarm-log.ts
  - apps/desktop/src/single-process-hub.ts
  - apps/desktop/src/agents-hub-brain.ts
  - apps/desktop/src/store-nsh.ts
  - apps/desktop/ext/mstar-store/src/lib.rs
  - apps/desktop/nsh.json
---

# One bounded brain episode per claimed wake, with the opening record as its replay cutoff

**Status: current runtime on in-process `agents-hub` sessions; the pre-cutover DSH/Node Hub carrier is Historical / Retired (deleted).** The pure-domain episode service (`packages/hub/src/foreman-episode.ts`, `foreman-resident.ts`) runs over `ExternalBrainPort` (`packages/hub/src/external-brain-port.ts`) adapted by `apps/desktop/src/agents-hub-brain.ts` to the linked `agents-hub-nshm` module, mounted by `apps/desktop/src/single-process-hub.ts` over `mstar-store` as sole application SQLite writer (landed with PR #108/#109/#112). The retired standalone Node Hub (`bin/hub`), its HTTP/WS gateway, the DSH runner/profile patches (`packages/hub/src/dsh/`, `foreman-headless.yml`), `apps/desktop/ext/runtime-probe` and the `factory-mcp` stdio carrier are deleted and must not be reintroduced. Remaining open items are production Foreman conversation/timeline UI wiring and streaming passthrough, write-ahead offloading, cache-hit measurement and full admitted-history composition.

## Context

A durable event — a cell's landing success — must become at most one bounded Foreman episode on the factory's external brain. The storage half of that contract (the insert-once claim, the append-only Archive, the frozen Identity) is [foreman-archive-identity.md](foreman-archive-identity.md). This document covers the runtime half: the episode service that turns a durable claim into exactly one bounded brain run, the admission that can refuse it before any session or turn starts, and the records that make a later rebuild of that episode identical.

The runtime carrier has changed since the first capture. Originally this service spawned one headless dsh child process per wake through a Node runner (`DshRunner`, stdout framing, `foreman-headless.yml` profile patches, process-group `descendants` checks) inside a standalone Node Hub (`bin/hub` with a local HTTP/WS gateway). That DSH runner, profile patch composition, owned Node bootstrap, standalone Hub server, `runtime-probe` and the deleted `packages/hub/src/dsh/` directory are Historical / Retired and deleted by the `agents-hub` single-process NSH cutover (PR #108/#109/#112). The current pure-domain `packages/hub/src/foreman-episode.ts` and `foreman-resident.ts` run on `ExternalBrainPort` over in-process `agents-hub-nshm` sessions: an isolated one-shot `agents-hub` session per event wake (or a resident `agents-hub` session for multi-turn human episodes), driven by `openSession`/`open`, streaming `turn`, `cancel`, and `close()`, with `mstar-store` as Factory's sole application SQLite writer. The retired `factory-mcp` stdio carrier and its readiness receipt files are not part of this runtime.

What does **not** change is the runtime half's durable invariants: claim-based dedupe, opening-before-enqueue, two-ended replay bounds, single admission point, owner-safe drain, reclamation-gated admission, and bounded shutdown. Only the execution handle changes — from a spawned child process to an `agents-hub` session, and from process-group inspection to `ReclaimProof` (`tree_exit == Gone`).

The chain is still short and every link can produce a plausible-looking success: a redelivered wake opens a second session; a claimed wake has no opening record so a refusal looks like a loss; a replay has only a lower bound so later Archive appends rewrite its input; a wake enqueued from a settling episode's continuation is never started; a leaked session tree is followed by another session; a closed store handle is written after shutdown.

## Guidance

> **Cutover status (Guidance 4–6 and session/`ReclaimProof` items):** the `agents-hub` session lease, isolated `agents-hub` session driving, and `ReclaimProof`-based session reclamation in Guidance 4–6 (and the session-specific parts of Guidance 7, 9–11 and the examples) are current behavior on the in-process `agents-hub` runtime (landed with PR #108/#109/#112). The legacy DSH runner and deleted `packages/hub/src/dsh/` directory are Historical / Retired; the pure-domain episode service in `packages/hub/src/foreman-episode.ts` and `foreman-resident.ts` is the current producer, mounted by `apps/desktop/src/single-process-hub.ts` over `mstar-store`. Guidance 5's queue drain and release-before-recheck order remains a pure-domain rule.

1. **Derive the wake id and let the durable claim be the dedupe.** `wakeId = "cell.ready:" + cellId`; no caller supplies it. `claimWake(db, ...)` returns `duplicate` with the stored claim, and that path writes nothing else: no transition, no Archive row, no session open, only a `duplicate` observation. Because the refusal comes from the insert-once claim row rather than process memory, reopening the same SQLite store answers `duplicate` for a wake claimed before a restart.
2. **Write the opening record where the claim succeeds, not where the wake is played.** Immediately after a successful claim and before the wake is enqueued: `appendEpisodeTransition(..., transition: "opened")` and append the opening `event` row. Keep that entry's `sequence` on the queued wake as its `throughSequence`. A wake that `stop()` or the unreclaimed latch later refuses still reads claimed → opened → refused; a duplicate still writes nothing.
3. **Bound the replay on both ends, and read the standing text from the stored snapshot only.** `replayProjection` returns rows in `(identity.archive_after, throughSequence]` in ascending `sequence` order. The lower bound is the claim's Identity high-water mark; the upper bound is the episode's own opening row, so no later append can enter its input and a rebuild after a retry is byte-identical. `identity.snapshot` must parse as JSON with a non-empty string `standing`; a failed read, an unparsable snapshot, or missing/empty/non-string `standing` refuses the wake with `unmeasurable` (keeping internal diagnostic detail internal). There is no default standing text.
4. **Refuse before session open, and admit immediately before the single turn boundary.** A `measureWorkingSet` refusal appends the `refused` transition and an outcome row with the controlled refusal outcome copy, publishes, and returns without touching `agents-hub` — `malformed-snapshot` and other internal measurement details stay out of user-facing copy. An admissible wake acquires the per-factory brain session lease, appends `admitted`, and drives one bounded isolated `agents-hub` session through a single episode-run call site with the frozen Working Set as its input and an explicit deadline/abort signal. Keep `agents-hub` calls inside one adapter call site: that is what makes "at most one brain run per wake" checkable. Do not pass custom Factory environment secrets or provider API keys (`RunRequest.env`-style overrides or credential maps do not belong here) — each Harness manages its own credentials — and apply no Cordis patch, strip no built-in Harness tool, and inject no Factory host plugin.
5. **One active run, one queue, one owner — and release the owner before re-checking.** `draining: Promise<void> | undefined` is the ownership token; `wake` enqueues and calls `drain`, which shifts one item at a time. When the queue is empty the drain must clear `draining` first and then re-check `queue.length`, starting a new drain if the queue refilled. A wake enqueued from the settling episode's continuation runs after that drain already decided to stop, sees the flag set and starts no drain of its own; clearing after the check, or awaiting an inner settle before clearing, strands that item until the next arrival. `stop()` waits `while (draining !== undefined)`, so no drain outlives the service.
6. **Latch a brain session whose tree you cannot prove gone, for the rest of the service lifetime.** Treat reclamation as proven only when session close yields a clean `ReclaimProof` with `tree_exit == Gone` (on both normal close and cancel paths). When a run fails to close its session or returns a `ReclaimProof` whose `tree_exit` is not `Gone` (or omits proof for a session that may have spawned processes), set `latched`. The drain then refuses every queued wake, and every later wake takes the same non-executing path — claim (if not already claimed and not stopped), `opened`, `event` row, `refused` transition, outcome row — resolving with an unreclaimed reason, and no new session opens. The asymmetry is deliberate: the former legacy runner's `undefined` descendant report meant it had no survivor to report, whereas `alive`/`unverified` marked an unproven tree; on `agents-hub` the corresponding boundary is a proven `ReclaimProof` (`tree_exit == Gone`) versus missing proof or any non-`Gone` tree state (`alive`/`unverified` equivalent), and missing proof is never treated as proven gone. Only "proven gone" admits the next brain session, so a leaked Harness/MCP process tree costs throughput instead of letting two sessions run over one factory workspace concurrently.
7. **Short-circuit a stopped service before touching the store.** `wake` reads `stopped` first and resolves without calling `claimWake`. An in-flight landing can otherwise trigger a wake after `stop()` and after the SQLite handle closed; the refusal must neither spend the insert-once claim nor write a transition or Archive row on a closing handle. The active run is not silently abandoned by this branch — the drain refuses only queued items, and `stop()` cancels the active session (`cancel()` then `close()` and `ReclaimProof` check) so its run settles through its own outcome records.
8. **Keep the wake fire-and-forget at the landing boundary, with both failure channels closed.** Trigger the wake from Factory's cell-landing completion path (in single-process NSH, an in-process Factory entry point — not dependent on a standalone Hub HTTP server) without awaiting the episode outcome:

```ts
void Promise.resolve()
  .then(() => deps.episodes?.wake({ factoryId: landed.cell.factoryId, cellId: landed.cell.id, event: "cell.ready" }))
  .catch(() => undefined);
```

The `.then` wrapper catches a synchronous throw from `wake`; `.catch` absorbs an asynchronous rejection. Awaiting the wake would let an episode outcome change the landing result, and a bare `void episodes?.wake(...)` would turn a synchronous throw into a request failure and an asynchronous rejection into an `unhandledRejection`. An episode failure is observed through its own Archive rows and events, never through the landing's success response.

9. **Decide the outcome from the `agents-hub` turn terminal result plus `ReclaimProof`, never from raw stream text.** A successful episode requires a completed turn terminal status/reason with a final reply from the `agents-hub` turn result (plus a clean close); a missing reply is `no-final`, an incomplete/aborted/cancelled terminal reason is `incomplete`, and a failed adapter call or unproven reclaim maps to its explicit failure reason. Store the reply only after secret screening (`redact`), and never store, publish, or log raw child stdout/stderr, driver free-text diagnostics, or MCP readiness receipts — the retired `factory-mcp` carrier is deleted and there is no `factory-mcp` carrier or `mcp-ready.json` / `dsh-ready.json` proof in this architecture.
10. **Order the terminal writes, and write `reclaimed` only behind `ReclaimProof`.** reply row (completed only) → `sealed` → `reclaimed` (only when `ReclaimProof` proves `tree_exit == Gone`) → outcome row. `reclaimed` asserts the session's process tree is gone, so it is never written on an unverified tree or inferred from a PID/process-group column; `sealed` is written on every played episode, so a run always ends with a terminal state. Escalation to a human on a failed or blocked episode uses Factory's retained pure-domain `ESCALATE_ALARM` / `escalateToHuman` ledger core directly (idempotent request ids, operator-only acknowledgement), never a mandatory model-callable MCP server.
11. **Stop the episode service before the store handle closes, on every exit path.** `SingleProcessHub.dispose()` awaits `episodes.stop()` before closing `mstar-store` / the SQLite connection; each failed-start cleanup path that closes the store does the same. Because the brain runs in-process in single-process NSH, there is no separate Node Hub listener or `bin/hub` process to drain first — the owned resources to order against the store are the brain sessions and the episode drain itself.

## Why This Matters

- The claim row, not process or in-memory session state, is what survives a restart; dedupe in memory is exactly the layer that a restart resets.
- An opening record written at play time makes a refusal indistinguishable from a lost wake, and makes "every claimed wake has evidence" false the moment the queue is refused.
- An unbounded replay silently rewrites history: a projection rebuilt after later appends returns rows the episode never saw, so the same wake composes a different input and the stored evidence stops explaining the stored reply.
- The release-before-recheck order in the drain is the only thing that keeps an accepted wake from waiting on a drain that already finished; the bug surfaces as a timeout, not as an error.
- `ReclaimProof` (`tree_exit == Gone`) is a stronger, driver-verified boundary than probing process groups from outside: it covers the Harness and any child MCP servers it spawned without Factory running its own tree-walking supervisor. Each failure here — a second session, a missing row, a stranded queue item, and a surviving session tree — otherwise leaves a system that reports normal landings.

## When to Apply

- A durable event source must start at most one brain episode per event, across restarts.
- A session's input is rebuilt from stored history, and that history keeps growing.
- One service owns a bounded set of `agents-hub` sessions and accepts work while another episode runs.
- Session reclamation is proven per run via `ReclaimProof` and must gate further admission.
- A process or NSH host shuts down while event handlers may still be scheduling brain work.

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

(`play(item)` here is the single admission-plus-session boundary: open an isolated `agents-hub` session, run the bounded turn, close the session, and require `ReclaimProof.tree_exit == "Gone"` before reporting `reclaimed`.)

### Before — the wake is awaited on the landing path

```ts
const result = await deps.episodes?.wake({ factoryId, cellId, event: "cell.ready" });
return landedCellResponse(result); // a refused or failed episode now decides the landing outcome
```

### After — fire-and-forget with both channels closed

```ts
void Promise.resolve()
  .then(() => deps.episodes?.wake({ factoryId: landed.cell.factoryId, cellId: landed.cell.id, event: "cell.ready" }))
  .catch(() => undefined);
return landedCellResponse(landed); // landing outcome depends only on Factory's own committed state
```

### Desktop SingleProcessHub: lazy runtime discovery and working-state admission

- `apps/desktop/src/agents-hub-brain.ts` is mounted by `SingleProcessHub` without a prior `discover()` call, so the runtime cache can be empty when a factory session starts. `probe`, `openSession`, and `listModels` therefore call `refreshRuntimes()` lazily (concurrent callers share one in-flight refresh); without it `openSession` fails with `UNSUPPORTED` and a live turn never starts.
- `apps/desktop/src/components/ForemanConsole.tsx` marks a message id working before `await hub.sendMessage(...)` resolves, because an immediate `foreman.turn` event can arrive first. Refused/expired paths clear the working mark; an admitted turn is never added twice.
- The r3 startup state machine renders `ForemanConsole` directly when `readPreferences()` returns saved preferences (Onboarding only when `null`), keeps the console on a missing or failing saved engine with an engine alert, and switches engines inside Settings rather than clearing preferences to re-enter Onboarding.

## Limits

- The replayed input for an isolated event wake stops at the wake's own opening `event` row (`throughSequence`), so earlier reply/outcome history does not silently widen a bounded replay. Composing earlier history into a wake replay is a separate Working Set decision and must not loosen these bounds implicitly.
- The opening writes and the terminal outcome writes are not one single database transaction across the whole episode: a crash between `claimWake` and the opening writes can leave a claimed wake without `opened`, and a crash mid-episode leaves an episode with no outcome row. On restart, unclosed open episodes are surfaced (and closed/refused explicitly through recovery), never silently re-run under a fresh claim.
- The unreclaimed latch is terminal for the service instance: it opens no further brain sessions after a `ReclaimProof` failure, and only an explicit restart (after operator inspection) clears it.
- Downstream verification does not boot real dsh releases or require unpublished test packages: deterministic logic is tested over a thin TypeScript adapter fake (`Pick<AgentsHub, ...>` with a fake `Session`) and a real temporary SQLite store, while `agents-hub` native-boundary integration tests use `hub.registerAcpAgent()` against a trusted local stdio ACP JSON-RPC mock script. Live provider accounts, real model billing, and cross-machine behavior are outside that proof boundary.
