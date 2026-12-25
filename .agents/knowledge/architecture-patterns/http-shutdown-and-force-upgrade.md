---
module: hub/server (retired standalone HTTP Hub)
date: 2026-12-01
last_updated: 2026-12-25
problem_type: architecture_pattern
category: architecture-patterns
severity: medium
carrier_status: retired and deleted; historical HTTP-shutdown lesson only
applies_when:
  - a local HTTP server owns work that outlives the request
  - shutdown must be both graceful and interruptible
  - resource ownership must be provable
plan_id: 04-foundation-hub
tags:
  - http
  - shutdown
  - drain
  - force
  - node
  - graceful
  - ownership
  - historical
related_components:
  - apps/desktop/src/single-process-hub.ts
  - apps/desktop/ext/updater-native/src/coordinator.rs
  - packages/node/src/workspace/land.ts
---

# HTTP shutdown: drain responses, bound the wait, and let force upgrade a graceful attempt

**Status: Historical / Retired.** The standalone Node Hub HTTP/WS server this pattern was learned on (`packages/hub/src/dev.ts`, `packages/hub/src/serve.ts`, the local `127.0.0.1:4270` gateway) was retired and deleted in the single-process NSH cutover (PR #108/#109/#112). The current runtime has no HTTP listener and no separate Hub process; the pure-domain Hub core is mounted in-process by `apps/desktop/src/single-process-hub.ts` over `mstar-store` with `agents-hub-nshm` linked in-process. The HTTP guidance below is kept as historical explanation for any future local server; the current equivalents are `hubActivity()` (`activeWork()`, `drain()`, `resume()`) and `SingleProcessHub.dispose()` for in-process drain/teardown, and `agents-hub` session `close()` with `ReclaimProof` (`tree_exit == Gone`) for brain-session reclamation.

## Context

The retired Hub accepted `POST /factories/:id/cells`, which started an asynchronous landing that allocates
leases, a worktree and a mount row. Stopping the Hub had to satisfy three things at once: an
accepted request must receive its complete response, a landing that failed mid-way must stay
recoverable, and an operator must always be able to stop the process.

The first implementation tracked the route **handler promise** and then called
`closeAllConnections()`. That passed a naive test and failed the real one: `res.end()` returns
before the response is flushed, so a large body could be truncated after the handler resolved.
A second implementation bounded the drain with a timer but left force unable to interrupt an
already-running graceful attempt, because the attempt was created before the force flag existed.

The in-process cutover replaced that gateway with direct function calls: there is no listener to close, no accepted HTTP response to flush, and no separate process to force-stop. The same ownership question survives at the application boundary — the updater drains active in-process Hub work before installing (`updater-native` `prepare_update` receives `active_work` from `hubActivity().activeWork()`; `drain()` closes open `agents-hub` brain sessions cleanly; `dispose()` closes the store and brain), and a forced application quit still abandons in-flight work intentionally.

## Guidance

1. **Track the response, not the handler.** (Historical HTTP rule.) Register every accepted `ServerResponse` and retire it
   on `finish` (plus `close`/`error`). `close()` awaits every response, then the listener. In the current in-process runtime, track the actual work unit (`SingleProcessHub.activeWork()` / in-flight episodes) rather than the caller that requested it.
2. **Bound the drain explicitly.** A peer that stops reading a large body never emits `finish`.
   Race the drain against a named constant (`CLOSE_DRAIN_TIMEOUT_MS`) and, on timeout, reset the
   sockets — a peer silent that long has already lost the response. Write the constant and the
   truncation rule into the server's public contract, not only into code. The current drain bound is the episode deadline (`EPISODE_DEADLINE_MS` in `packages/hub/src/foreman-episode.ts`) plus `agents-hub` session close; the updater's rollback helper bounds its own wait in `apps/desktop/ext/updater-native/src/coordinator.rs`.
3. **One shared attempt, upgradeable.** Keep one in-progress shutdown attempt as server-scoped
   closure state: the `attempt` promise, a `forced` flag, and an `escalate` resolver. A graceful
   caller joins the attempt; a forced caller sets `forced`, calls `escalate()`, and every wait
   stage — handlers, response drain, listener close — races that stop signal. A later graceful
   call simply awaits the forced attempt. A `WeakMap<server, attempt>` is an equivalent
   alternative when the state has to live outside the closure. The current single-process analogue is the idempotent `SingleProcessHub.dispose()` promise plus `hubActivity().drain()` / `resume()`: a second dispose joins the same attempt, and `updater-native` refuses a second live update attempt with its own named refusal.
4. **Refuse, then stay reachable.** If a recoverable failure is pending (for example an incomplete
   landing), `close()` rejects with a named error and keeps serving so the recovery route stays
   reachable; the attempt is cleared so a retry is a real retry. In the current runtime, `prepare_update` answers `{ status: "deferred" | "unavailable", code, reason }` while active work or a live attempt exists and leaves the app and state directory untouched so a retry is real.
5. **Escalate on repeated signals.** The first SIGINT/SIGTERM starts the graceful path; every later
   one calls the forced path immediately. Exit 0 only when the stop reports success; otherwise log
   and exit non-zero. Close owned handles before a successful exit. The current application owns quit explicitly (`application.quitMode: "explicit"` in `apps/desktop/nsh.json`) and disposes the in-process Hub on unmount; `agents-hub` sessions close with `ReclaimProof` (`tree_exit == Gone`) before the store handle closes (`mstar-store`).
6. **Make destructive cleanup provable.** Unrelated to HTTP but forced by the same tests: a failed
   operation never hands the caller a destructive cleanup callback. Cleanup is an explicit operator
   function whose target is validated against a root derived from the repository, not from the ids
   it validates.

## Why This Matters

`res.end()` is a write request, not a write completion. Shutdown code that treats handler
settlement as delivery completion can silently truncate an accepted response — a data-loss bug that
only appears under load or backpressure. Symmetrically, a shutdown that cannot be forced pins the
process on a peer that will never read, and an operator's only remaining tool is `SIGKILL`, which
loses in-memory recovery state and leaves leases to expire on their own.

In the current single-process runtime the same discipline applies to in-process work: `mstar-store` is the sole application SQLite writer and must not be closed while a `agents-hub` session or episode is still writing, and an update must drain active work before replacing the app bundle. `hubActivity()` exposes the held runtime's `activeWork()`, `drain()` and `resume()` to the updater for exactly this gate; `dispose()` is idempotent and closes the brain and store handles in order.

## When to Apply

- Historical: a local server owns asynchronous work that can outlive its request (landing, provisioning, imports) — no such HTTP server exists in the current runtime.
- Current: an in-process runtime owns asynchronous work that must drain before an update or teardown (`single-process-hub.ts`, `updater-native`, `agents-hub` session close with `ReclaimProof`).
- Shutdown must preserve accepted work and remain interruptible.
- A forced path exists and must be documented, because it intentionally abandons in-flight work.

## Examples

### Before (Historical / Retired HTTP server)

```ts
await Promise.all(inflightHandlers); // handlers resolve at res.end(), before flush
server.closeAllConnections();       // truncates a buffered response
```

### After (Historical HTTP lesson; retained for any future local server)

```ts
let forced = false;
let escalate: (() => void) | undefined;
const stop = new Promise<"forced">((resolve) => {
  escalate = () => resolve("forced");
  if (forced) resolve("forced");
});
const wait = <T>(p: Promise<T>) => Promise.race([p, stop]);
// One bounded shape for both drains: `true` only when the work settled before the deadline, and
// the force signal abandons the wait exactly like a timeout does. A peer that stops reading can
// never pin shutdown, which is the whole point of bounding it.
const within = (work: Promise<unknown>): Promise<boolean> =>
  wait(Promise.race([work.then(() => true), sleep(CLOSE_DRAIN_TIMEOUT_MS).then(() => false)]));

const handlersSettled = await within(Promise.all(inflightHandlers)); // resolve at 'finish' / 'close'
const responsesFlushed = await within(Promise.all(inflightResponses));
if (!handlersSettled || !responsesFlushed || forced) reset(); // reset = () => server.closeAllConnections()
```

### Current in-process equivalent

```ts
// The updater asks the in-process Hub how much work is live and drains it before installing.
const activity = hubActivity();            // apps/desktop/src/single-process-hub.ts
const activeWork = activity.activeWork();  // passed to updater-native prepare_update
await activity.drain();                    // stops episodes and closes open agents-hub sessions
// Teardown joins one idempotent dispose attempt; the store closes only after the brain closes.
await hub.dispose();
```
