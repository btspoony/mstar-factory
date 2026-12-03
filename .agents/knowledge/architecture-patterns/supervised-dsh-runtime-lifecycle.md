---
module: packages/hub/src/dsh
date: 2026-12-03
problem_type: architecture_pattern
category: architecture-patterns
severity: high
applies_when:
  - an application supervises a pinned CLI or server across startup, cancellation and shutdown
  - a startup gate must finish before a listener binds or a token is published
  - process identity, filesystem residue and cleanup diagnostics determine acceptance
  - a regression fixture must prove tree settlement without cleaning away the failure
plan_id: 12-supervised-dsh-runner
tags:
  - dsh
  - process-supervision
  - cancellation
  - startup
  - descendant-reclaim
  - quarantine
  - e2e-proof
related_components:
  - packages/hub/src/dsh/process.ts
  - packages/hub/src/dsh/runner.ts
  - packages/hub/src/dsh/guard.ts
  - packages/hub/src/dsh/installer.ts
  - packages/hub/src/serve.ts
  - tests/e2e/fixtures/process.ts
  - tests/e2e/startup.e2e.ts
---

# Supervised runtime startup: own cancellation through settlement, not just spawn

## Context

A production runner is not a promise around `spawn`. It owns an interpreter, an executable, bounded stdio, a deadline, an abort signal, a process group and the filesystem evidence left by an incomplete install. Startup adds a second lifetime: the Hub must finish runtime preparation and composition validation before it opens the lease DB, binds a listener or publishes a token.

Leader exit, tree exit, abort observation and cleanup are different facts. A child can outlive its leader, an inherited pipe can hold collection open, a cancelled guard can start another profile, and a test fixture can kill the very tree whose survival it is supposed to report. The safe design makes each lifetime explicit and keeps the primary outcome separate from cleanup evidence.

## Guidance

1. **Use one spawn and collection path.** The runner, guard and installer consume the same `launchTree`/`collectTree` primitives. Pass the interpreter and executable explicitly, merge only the allowlisted environment, bound stdout/stderr, and treat incomplete stdin writes or forced stdio as failures. A second supervisor drifts in deadline, signal and descendant behavior.
2. **Own abort through complete collection and reclaim.** Refuse a pre-aborted signal before mutation or spawn. Keep the abort listener until the active tree is collected and reclaimed, and remove it in `finally`. Forced settlement destroys owned stdin so an inherited-pipe descendant cannot defeat the deadline. Recheck the live signal after each await and before publication, cleanup or a satisfied return.
3. **Preserve pre-reclaim survivor evidence.** Sample the tree in the leader's exit event and retain that snapshot in the collected result. A descendant that outlived the leader remains a failure even when reclaim later kills it. `CANCELLED` and `TIMEOUT` take precedence over `DESCENDANTS_ALIVE`, while the descendant field still records the survivor. Signal only a current non-gone group.
4. **Make startup cancellation a named outcome.** `serveMain` owns SIGINT/SIGTERM before runtime preparation, passes one signal through install and guard, removes the validation home unless `retainHome` or recovery evidence forbids disposal, closes the managed-home handle and exits through `HUB_STARTUP_CANCELLED`. Release startup handlers on every return path and transfer them to `installShutdown` only after the listener is ready.
5. **Stop guard progression after cancellation and join the materializer.** A `CANCELLED` dump ends the profile loop; it does not fall through to the next profile. Check the signal before each stage and before console materialization. The materializer uses the shared supervisor, but forced I/O settlement is not reap proof: destructive cleanup requires observed exit and post-reclaim quiescence. A random owner token binds the lock and run-specific temp directory to this invocation; after join, the parent removes only artifacts whose ownership witness matches. If quiescence is unconfirmed, the home and artifacts are retained and structured recovery reaches the guard, `hub serve` and `hub dsh assert` beside the primary failure. A `retainHome` veto survives descriptor-close failure and is honored by Phase 0 and every recursive disposer; a regular final lock with another owner's token and every caller-level identity mismatch produce the same veto. Owner records are classified against the expected token before close, so a foreign-token mismatch survives a simultaneous close failure; close detail then appends to the selected witness reason and flows through temp retention diagnostics without echoing token contents.
6. **Keep primary outcome and residue diagnostics separate.** Managed-home cleanup, installer cleanup and installer recovery are redacted structured diagnostics beside the primary result. A cleanup failure never replaces the original refusal or cancellation; child-side cleanup failures are emitted as structured secondary diagnostics rather than replacing the refusal before the parent sees it. Inner witness and identity descriptor closes follow the same precedence. Render one physical line per violation and escape control characters at the output boundary.
7. **Quarantine unconfirmed writers exclusively.** A staged candidate whose post-reclaim tree is not confirmed gone is marked `.mstar-unconfirmed-tree` and retained across calls. Create the marker with `wx` and mode `0600`; an existing link, file, directory or FIFO is a marker-write failure, not permission to truncate or follow it. If the marker cannot be written after a child ran, retain the owner lease so retry is busy. An unconfirmed active-runtime probe is recovery evidence, never disposable cleanup.
8. **Prove effect boundaries in e2e.** Capture positive leader and same-group child PIDs, observe the child independently, and prove group cleanup before any per-child fallback. Publish a complete nonce-bound identity atomically, capture it before signalling, and use the same record for readiness and teardown. A guard-failure case records `net.Server.listen` attempts and proves no bind was attempted. First-install cancellation uses an isolated fake npm path or spawn preload, never the live registry. Readiness failure joins the Hub and its detached tree; a force-killed Hub falls back to direct group reclaim while preserving the readiness error.
9. **Do not let fixture cleanup manufacture a pass.** Every completed-CLI path joins the run-specific tree, including success, refusal and premature close. Read identity only from a bounded, no-follow, newline-terminated regular-file record; FIFO, symlink, stale, foreign, truncated, malformed and reserved-selector values are unconfirmed and never reach a probe or signal. Probe the PGID as well as the leader/child, keep one settlement owner, and distinguish cumulative fixture dispatch from the one-group-signal budget. Prior notes and dispatch evidence flow through every fallback; a member-only kill is `reclaimed`, never `joined`. Fixture custody begins immediately after spawn, before any custody read: a direct launch-owned group stop and finite self-release cover publication failure without depending on the settlement code under test. Every raw stand-in, including a separately detached member, stays inside that containment with its own launch-owned handle. Failed acquisition has one cleanup owner: no-pair tails do not redispatch after a real strike, and composed errors escape before success-path assertions. Snapshot receipt content before recomposition so identity and unchanged fields are checked independently. The actual `Settlement` receipt remains inspectable on the final error or its intact causal chain, including after a second composition. Shared diagnostic and re-entry helpers make fault regressions exercise the real caller path. Rescue failure is composed with the captured primary and cause, never thrown alone when a primary exists. Spawn-only teardown is proven without either published identity; an identity-free readiness witness establishes the live member first, and a monotonic pre-release deadline prevents self-exit from being credited as cleanup. A valid pair may observe the member but never becomes teardown authority. Group-only proofs observe members without dispatching, and a later fallback cannot repair the failed proof. Reuse the cached identity for readiness, teardown and assertions; direct reclaim after completed CLI is a separate failure or disposition, and secondary probe/cleanup failures are composed with the primary cause. Bound readiness polls and abort/join pending work in `finally`. Custody begins before the next launch, not merely before the first read; probe and stop helpers return diagnostics, and every acquired child is stopped independently. The grouped member writes the readiness witness itself; a second live process in the leader's group and `ENOENT`-only path absence exclude leader-only and invalid-publication proofs. A missing intended diagnostic is composed from captured inputs, never from the result under inspection. Validate the actual tail escape's message, cause and receipt and return that object only when it matches; share the inspection/append path with the real caller. Own asynchronous leader launch errors in the same custody boundary used by raw cases. Sample the non-zombie member and both `ENOENT` paths after the acquisition wait immediately before stop, and sample monotonic time after the final independent absence observation. Both raw callers and the refused-second-launch regression share one launch-in-custody boundary that owns the first member spawn/error and every acquired child's independent stop. Classify the refused-probe outcome only after independent proof and accept exactly the injected diagnostic. Record every premise failure by name, including non-ENOENT path errors and simultaneous failures, and keep failure-path containment out of the passing proof.

## Why This Matters

Process identity, process lifetime, filesystem ownership and startup ordering are separate proofs. Preserving only one can accept a surviving descendant, start a listener after a failed guard, delete the only recovery copy, truncate a path the installer does not own, or report a cancellation test green because the fixture killed the evidence. The safe acceptance point is after the last relevant await and immediately before bind, publication or cleanup, with the live signal and every owned identity revalidated.

## When to Apply

- Supervising a CLI or server whose children can outlive the leader or inherit stdio.
- Adding cancellation to a multi-step startup sequence with filesystem and listener side effects.
- Retaining staged install candidates after an unconfirmed process outcome.
- Building e2e proofs for cancellation, timeout, forced teardown or no-bind guarantees.

## Examples

### Before

```ts
const child = spawn(node, [executable, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
child.on("exit", (code) => resolve(code === 0 ? ok : failed));
signal.addEventListener("abort", () => child.kill("SIGKILL"), { once: true });
```

The promise resolves on leader exit, the abort listener outlives collection, an inherited pipe can hold the run open, and a descendant can survive after the leader is reaped.

### After

```ts
if (signal?.aborted) return cancelledBeforeSpawn();
const collected = await collectTree(child, { signal, deadlineMs, stdin });
const survivors = collected.descendantsBeforeReclaim;
if (collected.aborted) return cancelled(collected, survivors);
if (collected.timedOut) return timedOut(collected, survivors);
if (survivors !== "gone") return descendantsAlive(collected, survivors);
return completed(collected);
```

The result preserves why the run stopped and what survived before reclaim. Startup then removes validation residue and closes owned handles before invoking a non-returning exit, while e2e teardown joins the same tree without turning a failed cancellation proof into a pass.

## Edit history

| Time (ISO-8601) | Seat | Model | Iteration | Scope |
| --- | --- | --- | --- | --- |
| 2026-12-02T16:26:31Z | fullstack-dev | unknown | iter-4 / 12-supervised-dsh-runner | runner, shared supervision, startup move, `serveMain`, local process proof |
| 2026-12-02T16:53:37Z | fullstack-dev | unknown | iter-4 / 12-supervised-dsh-runner | cleanup/recovery rendering, stdin completion, descendant evidence, guard e2e port observation |
| 2026-12-02T17:40:44Z | fullstack-dev | unknown | iter-4 / 12-supervised-dsh-runner | installer cancellation/quarantine, marker outcome, active-runtime recovery classification |
| 2026-12-02T18:13:18Z | fullstack-dev | unknown | iter-4 / 12-supervised-dsh-runner | startup signal ownership, forced-Hub teardown, detached-tree identity and leader-only group proof |
| 2026-12-02T19:23:29Z | fullstack-dev | opencode-go/deepseek-v4.1-flash:high | iter-4 / 12-supervised-dsh-runner | materializer join, owner-token artifacts, nonce-bound marker identity, group-aware settlement, timeout disposition and knowledge attribution |
| 2026-12-02T19:30:40Z | project-manager | stepfun-cn/step-5 | iter-4 / 12-supervised-dsh-runner | compound draft and shared contract alignment |
| 2026-12-02T20:03:50Z | fullstack-dev | opencode-go/deepseek-v4.1-flash:high | iter-4 / 12-supervised-dsh-runner | quiescence-gated cleanup, acquisition witnesses, structured recovery, complete marker framing, unified settlement and cached identity |
| 2026-12-02T20:38:26Z | fullstack-dev | opencode-go/deepseek-v4.1-flash:high | iter-4 / 12-supervised-dsh-runner | retainHome through descriptor-close and Phase 0, independent child cleanup diagnostics, cumulative dispatch and secondary-error composition |
| 2026-12-02T21:03:44Z | fullstack-dev | opencode-go/deepseek-v4.1-flash:high | iter-4 / 12-supervised-dsh-runner | foreign final-lock and caller-identity vetoes, inner-close precedence, launch-time fixture custody and non-repairing group-only proof |
| 2026-12-02T21:28:23Z | fullstack-dev | opencode-go/deepseek-v4.1-flash:high | iter-4 / 12-supervised-dsh-runner | witness close-detail composition, one acquisition settlement owner with carried receipt, composed-error escape and fail-safe acquisition proof |
| 2026-12-02T21:47:23Z | fullstack-dev | opencode-go/deepseek-v4.1-flash:high | iter-4 / 12-supervised-dsh-runner | ownership classification before close, shared diagnostic/re-entry caller paths and launch-owned failure-safe teardown |
| 2026-12-02T22:04:12Z | fullstack-dev | opencode-go/deepseek-v4.1-flash:high | iter-4 / 12-supervised-dsh-runner | spawn-time cleanup scope, custody-before-pair, finite self-release, unmocked group-stop proof and primary-preserving rescue composition |
| 2026-12-02T22:29:32Z | fullstack-dev | opencode-go/deepseek-v4.1-flash:high | iter-4 / 12-supervised-dsh-runner | receipt-preserving composition, spawn-only teardown, grouped member-only fault injection and raw stand-in launch containment |
| 2026-12-02T22:49:08Z | fullstack-dev | opencode-go/deepseek-v4.1-flash:high | iter-4 / 12-supervised-dsh-runner | independent receipt snapshots, composed-error escape before matchers, launch-owned detached-member join and identity-free pre-release spawn-only proof |
| 2026-12-02T23:09:24Z | fullstack-dev | unknown | iter-4 / 12-supervised-dsh-runner | captured-input diagnostic fallback, first-spawn custody through leader launch, total independent cleanup, member-written readiness, second-live-process and ENOENT path-absence proof, pre-release bounds |
| 2026-12-02T23:40:45Z | fullstack-dev | opencode-go/deepseek-v4.1-flash:high | iter-4 / 12-supervised-dsh-runner | actual-tail message/cause/receipt validation, shared inspection, total synchronous/asynchronous probes, shared async launch custody, post-acquisition non-zombie/path boundary proof, clocks after final absence |
| 2026-12-02T23:58:12Z | fullstack-dev | opencode-go/deepseek-v4.1-flash:high | iter-4 / 12-supervised-dsh-runner | one raw launch/custody boundary, exact post-proof refused-probe gate, named simultaneous premise diagnostics and failure-path-only containment |
