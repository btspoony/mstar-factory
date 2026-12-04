---
module: hub/signin
date: 2026-12-04
problem_type: architecture_pattern
category: architecture-patterns
severity: high
applies_when:
  - an application drives a long-lived interactive operation it cannot complete on its own
  - a caller-visible operation id must outlive the child process that performs the work
  - a supervised child is a line protocol whose stream, exit and tree all carry meaning
  - a resource slot or a shutdown may only be released on proven cleanup
plan_id: 16-a27-hub-signin-bridge
tags:
  - dsh
  - sign-in
  - attempt-lifecycle
  - process-supervision
  - line-protocol
  - cancellation
  - child-reclaim
  - shutdown
related_components:
  - packages/hub/src/signin.ts
  - packages/hub/src/server.ts
  - packages/hub/src/serve.ts
  - packages/hub/src/dsh/process.ts
  - packages/hub/src/bus.ts
  - packages/hub/src/ws.ts
  - packages/hub/src/signin.test.ts
---

# Hub sign-in bridge: caller-owned attempts, gated side effects, proven reclaim

## Context

A sign-in is a short-lived, user-visible operation that the Hub cannot perform itself: it opens a browser, waits on a person, and may be cancelled at any moment. The Hub drives it by spawning the pinned console profile and reading that child's `AccountUpdate` lines, so one outcome is spread across an HTTP command surface, an event stream, a guard, a process tree, a line protocol and the HTTP shutdown. Every one of those boundaries fails silently: a refused start that still spawned, a cancel that still opened a browser, a terminal frame that hid trailing bytes, a released slot that leaked a process tree, a shutdown that reported success over a surviving child.

The plug-in half of the channel — trigger lines, verbatim framing, exit codes, predecessor fixture upgrades — is `{KNOWLEDGE_DIR}/architecture-patterns/foreman-console-signin-profile.md`. This document covers the Hub's half: who owns an attempt, when an external side effect is allowed, how the stream is validated, and what must be true before a slot or a shutdown counts as done. The supervision primitives it leans on (`launchTree`, `collectTree`, pre-reclaim descendant evidence) are `{KNOWLEDGE_DIR}/architecture-patterns/supervised-dsh-runtime-lifecycle.md`; the surrounding drain-and-force shutdown is `{KNOWLEDGE_DIR}/architecture-patterns/http-shutdown-and-force-upgrade.md`.

## Guidance

1. **Mint the operation id on the caller and keep the runtime's id inside the process channel.** The wire accepts only the caller's shape (`/^[A-Za-z0-9_-]{8,64}$/`) and echoes that id on every response and event, so a subscriber can drop an event that belongs to an earlier attempt. The runtime's own attempt id never leaves the child channel: it is validated against the pinned UUID shape before it is retained, because it is written back as a trigger line on cancel and a newline-bearing value would inject a command. One id rule per direction, enforced on the way in and on the way out.

2. **Verify runtime identity before the first side-effecting step, and again after every asynchronous hand-off.** The guard's profile assertion is a side effect: it materializes files into the managed home. Check `verifyHomePath` and `containedDestinations` before it runs, and re-check the same identity after its asynchronous stages and before the spawn, since the home can be replaced while the assertion is in flight. A mismatch ends the attempt as `HOME_CHANGED` with no guard invocation and no launch.

3. **Answer the command before any child work, then schedule the run.** The start path validates the id, refuses a second live attempt, publishes `starting`, returns the attempt, and only then schedules the assertion and spawn in a microtask; cancel publishes `cancelling` and defers escalation the same way. This is what makes a `202` honest, and it is what lets a cancel that lands in the gap own the verdict: the run checks its own abort signal first, so an attempt cancelled before its scheduled start never reaches the guard.

4. **Let cancellation own the verdict, and stop escalating once the runtime commits.** A cancel repaints every later non-terminal phase as `cancelling`, so an in-flight update cannot walk the card back from a requested cancel. A guard that answers an abort with its own violation is not the outcome — check the abort before the guard report. Arm the escalation clock with the cancel command, not with the cancel frame's write callback, so a stalled write cannot disable it; clear it when `committing` or a terminal phase is observed, and re-check ownership and `committing` before aborting on a failed write. A committing attempt is dsh's to finish.

5. **Treat the browser opener as a gated, once-per-attempt external effect.** Open only the URL carried by a `waiting-browser` frame — a `waiting-browser` frame without a URL clears any value an earlier phase stored, so neither the opener nor the card can show a stale URL. Never open after an accepted cancel, never open a non-HTTPS URL (the single opener decision for that attempt is spent and reported as `BROWSER_OPEN_FAILED` while the attempt keeps running), and settle the opener at spawn instead of waiting for the browser. Publish `awaiting_browser` only after the opener settles, and let a late settlement repaint only an attempt that still owns the run in an awaiting phase.

6. **Collect counts, observe frames, and audit a declared read.** The protocol channel is line data, so the collector keeps a byte count and an empty stderr window while the observer receives decoded text; a token-shaped value in a rejected frame or on stderr must not stay in application memory. Expose the retained attempt through one snapshot helper derived from the attempt object itself (handles and transient buffers excluded), so a newly retained field reaches the audit instead of escaping it.

7. **Validate the protocol to end of stream, not to the first terminal frame.** Keep parsing every complete line after the verdict: the first terminal phase is the candidate outcome, a repeat of that same phase is tolerable, and any other terminal, backwards phase, unparsable line or changed attempt id is `BAD_FRAME`. Then treat the leftover partial buffer as evidence — a clean run with an unterminated trailing frame is not a valid stream. The collector must flush its incremental UTF-8 decoders at the EOF hand-off, otherwise a truncated final sequence stays inside the decoder and the trailing bytes never reach the validator.

8. **Separate the historical survivor from the final tree when gating release.** A descendant observed at leader exit decides the business verdict (`DESCENDANTS_ALIVE`) even when the bounded reclaim then proves it gone. The post-reclaim group state is what decides whether the active slot may be released: `gone` releases it, `alive` or `unverified` keeps it, so readmission answers busy and the shutdown can fail instead of quietly reporting a clean stop. Two facts, two consumers; keying the latch on history pins the slot forever, and keying the verdict on the final state certifies a run that outlived its leader.

9. **Decide the outcome from exit facts, not from an exit code.** A real spawn failure outranks a stdin write that also failed (`ENOENT` is `EXECUTABLE_MISSING`, anything else `LAUNCH_FAILED`). Success requires a `succeeded` update plus code 0, no signal, no abort, no deadline, an observed exit and no forced stdio close; a `succeeded` update with any other exit fact is `ABNORMAL_EXIT`. With no update, deadline expiry is `TIMEOUT`, an abort is `cancelled`, and a natural exit is `BAD_OUTPUT`. The runtime's own `cancelled`, `expired` and `failed` phases are reported as written.

10. **Stop the service inside the existing shutdown sequence and fail a close you cannot prove.** Stop the operation after in-flight handlers and the response drain settle and before WebSocket clients are closed, so the terminal `cancelled` still reaches summary subscribers; a forced close escalates the same join rather than skipping it. A stop that cannot prove the tree is gone rejects with a named error, which the server propagates, keeping the close retryable instead of reporting a clean shutdown over a surviving child. While the listener is closing, every request answers `503 SHUTTING_DOWN`; after a refused close leaves the Hub serving with the service stopped, `GET /signin` answers `200 { available: false, reason: "SHUTTING_DOWN", attempt }` so a reload can still restore the last attempt.

## Why This Matters

Each rule above closes a window that produces a plausible-looking success. A start that asserts and spawns before answering cannot be refused early, and a client that sees the refusal after the side effect has already lost the race. An unguarded opener turns a cancel into a browser window the user did not ask for, and a stale `authorizeUrl` opens a URL the current attempt never received. Retained raw output silently copies whatever the child printed — including a token a rejected frame carried — into long-lived process memory. Validating only up to the terminal frame accepts a stream that was cut off mid-frame, and a truncated multi-byte tail is invisible unless the decoder is flushed. Releasing the slot on history leaks a process tree for the lifetime of the process; releasing it on a final `unverified` group claims a cleanup nobody proved. Shutting the service down after the transport closes drops the very event that tells the card the attempt ended.

The negative guarantees are the load-bearing half of the contract: no browser opens for a cancelled attempt, no dsh attempt id appears outside the child channel, no terminal status is repainted by a later frame, and no close reports done without a verified reclaim. They are cheap to state and expensive to recover from once broken, because the failure surfaces as a stuck card, a leaked process or a Hub that cannot restart.

## When to Apply

- Adding a Hub-owned operation that drives a supervised child over a line protocol and reports an outcome to a UI.
- Changing attempt-id rules, the single-active-attempt policy or the response/event payload of such an operation.
- Adding or altering an external side effect on the operation's behalf (browser, window, network callback).
- Touching the collector boundary, the stream validator or the terminal mapping of a protocol child.
- Gating a resource slot or a shutdown on cleanup of a supervised tree.
- Auditing token or credential isolation across an operation that handles provider-issued URLs.

## Examples

### Before — validation ends at the verdict, and history pins the slot

```ts
const survivors = collected.descendantsBeforeReclaim;
// the historical snapshot is the only fact consulted, so a reclaimed tree keeps the slot forever
if (survivors !== "gone") cleanupFailure = { attemptId: a.attemptId, tree: survivors };
if (a.phase !== undefined && TERMINAL.includes(a.phase)) return; // the tail after the verdict is never read
```

A run whose last bytes were a cut-off frame passes as `succeeded`, and a descendant the reclaim then proved gone blocks every later attempt and every close.

### After — two facts, two consumers, and the stream is final at collection

```ts
const survivors = survivorsOf(collected);            // history: the business verdict
if (collected.descendants !== "gone") {              // final state: the cleanup latch
  cleanupFailure = { attemptId: a.attemptId, tree: collected.descendants };
}
let verdict = outcome(a, child, collected, survivors);
// The stream is final at collection: a clean run with an unterminated trailing frame is not valid.
if (a.frame === undefined && a.buffer.length > 0 && verdict.status === "succeeded") {
  verdict = { attemptId: a.attemptId, status: "failed", reason: "BAD_FRAME" };
}
publish(verdict);
```

### Before — escalation wired to the pipe, opener unguarded

```ts
void writeFrame(a.child, `cancel ${a.dshId}\n`).then(() => arm(a)); // a stalled write disables the grace
if (a.phase === "waiting-browser" && a.authorizeUrl !== undefined && !a.opened) {
  a.opened = true;
  void openUrl(a.authorizeUrl);                                     // a cancelled attempt still opens
}
```

### After — the clock starts with the command, and the opener has its own gate

```ts
arm(a);                                                             // before the write, not after it
void writeFrame(a.child, `cancel ${a.dshId}\n`).catch(() => {
  if (owns(a) && !a.committing) a.signal.abort();                   // never kill a committed verdict
});
if (a.phase === "waiting-browser" && a.authorizeUrl !== undefined && !a.opened && !a.cancelled) {
  a.opened = true;
  a.opening = true;
  const settled = (repaint: () => void): void => {
    a.opening = false;
    if (!owns(a) || a.phase === undefined || statusFor(a.phase) !== "awaiting_browser") return;
    repaint();
  };
  void openUrl(a.authorizeUrl).then(() => settled(() => publishUpdate(a, "awaiting_browser")), () => {
    settled(() => {
      a.reason = "BROWSER_OPEN_FAILED";
      publishUpdate(a, "awaiting_browser");
    });
  });
}
```

## Limits

- The bridge is proven against fixtures: a supervised-child double whose streams are real `PassThrough`s fed to the real collector, a real guard on a temporary home, and an injected spawner for the opener. No live account, browser, provider, clean-machine or Windows run is evidence for this bridge, and the opener's Windows command is asserted as a table entry, not exercised.
- OS-level process-tree reclamation is the supervisor's own coverage (`{KNOWLEDGE_DIR}/architecture-patterns/supervised-dsh-runtime-lifecycle.md`); the bridge reads its result and never re-probes a group itself.
- An unreclaimed tree keeps the active slot for the lifetime of the process: readmission answers busy and every close fails until the Hub restarts. That is surfaced, not repaired.
- A non-HTTPS authorize URL spends the attempt's single opener decision; a later HTTPS URL for the same attempt is not dispatched.
- The retained-state audit snapshot is shallow — a retained field holding an object is scanned as one blob rather than by its inner keys.
- Recorded evidence for the cases above: `{HARNESS_DIR}/sdd/16-a27-hub-signin-bridge/review/qc-consolidated.md` and `pm-acceptance.md`.

## Edit history

| Time (ISO-8601) | Seat | Model | Iteration | Scope |
| --- | --- | --- | --- | --- |
| 2026-12-04T03:05:00Z | writing-specialist | opencode-go/deepseek-v4.1-flash | iter-5 / 16-a27-hub-signin-bridge | initial capture: attempt ownership, gated side effects, count-only collection, EOF validation, reclaim gating, opener and shutdown semantics |
