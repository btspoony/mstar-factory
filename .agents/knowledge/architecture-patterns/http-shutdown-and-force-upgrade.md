---
module: hub/server
date: 2026-12-01
problem_type: architecture_pattern
category: architecture-patterns
severity: medium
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
related_components:
  - packages/node/src/workspace/land.ts
  - packages/hub/src/dev.ts
---

# HTTP shutdown: drain responses, bound the wait, and let force upgrade a graceful attempt

## Context

The Hub accepts `POST /factories/:id/cells`, which starts an asynchronous landing that allocates
leases, a worktree and a mount row. Stopping the Hub had to satisfy three things at once: an
accepted request must receive its complete response, a landing that failed mid-way must stay
recoverable, and an operator must always be able to stop the process.

The first implementation tracked the route **handler promise** and then called
`closeAllConnections()`. That passed a naive test and failed the real one: `res.end()` returns
before the response is flushed, so a large body could be truncated after the handler resolved.
A second implementation bounded the drain with a timer but left force unable to interrupt an
already-running graceful attempt, because the attempt was created before the force flag existed.

## Guidance

1. **Track the response, not the handler.** Register every accepted `ServerResponse` and retire it
   on `finish` (plus `close`/`error`). `close()` awaits every response, then the listener.
2. **Bound the drain explicitly.** A peer that stops reading a large body never emits `finish`.
   Race the drain against a named constant (`CLOSE_DRAIN_TIMEOUT_MS`) and, on timeout, reset the
   sockets — a peer silent that long has already lost the response. Write the constant and the
   truncation rule into the server's public contract, not only into code.
3. **One shared attempt, upgradeable.** Keep one in-progress shutdown attempt as server-scoped
   closure state: the `attempt` promise, a `forced` flag, and an `escalate` resolver. A graceful
   caller joins the attempt; a forced caller sets `forced`, calls `escalate()`, and every wait
   stage — handlers, response drain, listener close — races that stop signal. A later graceful
   call simply awaits the forced attempt. A `WeakMap<server, attempt>` is an equivalent
   alternative when the state has to live outside the closure.
4. **Refuse, then stay reachable.** If a recoverable failure is pending (for example an incomplete
   landing), `close()` rejects with a named error and keeps serving so the recovery route stays
   reachable; the attempt is cleared so a retry is a real retry.
5. **Escalate on repeated signals.** The first SIGINT/SIGTERM starts the graceful path; every later
   one calls the forced path immediately. Exit 0 only when the stop reports success; otherwise log
   and exit non-zero. Close owned handles before a successful exit.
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

## When to Apply

- A local server owns asynchronous work that can outlive its request (landing, provisioning,
  imports).
- Shutdown must preserve accepted responses and remain interruptible.
- A forced path exists and must be documented, because it intentionally abandons in-flight work.

## Examples

### Before

```ts
await Promise.all(inflightHandlers); // handlers resolve at res.end(), before flush
server.closeAllConnections();       // truncates a buffered response
```

### After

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
