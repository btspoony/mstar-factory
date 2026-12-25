---
module: Foreman brain session lease and deferral queue
date: 2026-12-06
last_updated: 2026-12-25
problem_type: architecture_pattern
category: architecture-patterns
severity: high
status: current; pre-cutover dsh/ChildLease carrier Historical / Retired
applies_when:
  - a deferred event must preempt a reusable resident brain episode
  - multiple factories or work sources share one FIFO brain-session lease
  - a human admission can wait across session close and replacement
  - a deadline must survive queue handoff until its own claim settles
plan_id: 22-foreman-resident-episode
tags:
  - foreman
  - c1-deferral
  - session-lease
  - agents-hub
  - admission
  - reclaim
  - deadline
related_components:
  - packages/hub/src/foreman-resident.ts
  - packages/hub/src/foreman-episode.ts
  - packages/node/src/workspace/foreman-archive.ts
  - packages/node/src/workspace/factory-registry.ts
  - apps/desktop/src/single-process-hub.ts
  - apps/desktop/src/agents-hub-brain.ts
  - apps/desktop/src/store-nsh.ts
  - apps/desktop/ext/mstar-store/src/lib.rs
---

# Keep deferred-wake preemption claim-scoped until the claim settles

**Status: current claim-scoped rule; the original dsh/`ChildLease` carrier is Historical / Retired (deleted).** The rule now lives in the pure-domain resident/episode service (`packages/hub/src/foreman-resident.ts`, `foreman-episode.ts`) mounted in-process by `apps/desktop/src/single-process-hub.ts` over `ExternalBrainPort` (`apps/desktop/src/agents-hub-brain.ts`) on `agents-hub-nshm` sessions, with `mstar-store` as the sole application SQLite writer (landed with PR #108/#109/#112). The retired `packages/hub/src/foreman-child-lease.ts` (`ChildLease`) and standalone Node/dsh Hub are deleted and must not be reintroduced.

## Context

The Foreman service lets event wakes wait behind an open resident brain session. The wait is bounded: when the oldest deferred wake reaches its deferral bound, it must preempt the resident at a safe turn boundary. Human turns have priority only before that bound. Resident episodes and event wakes share a FIFO session-lease discipline, so queue order and lease order are related but not identical. (Historical note: originally captured when the resident episode was a dsh SDK session and the shared lease was `ChildLease` in the deleted `packages/hub/src/foreman-child-lease.ts`; those retired Node/dsh modules were deleted by the single-process NSH cutover, PR #108/#109/#112. The claim-scoped preemption rule is independent of the session carrier and now runs on in-process `agents-hub` sessions over `mstar-store`.)

A factory-wide expiry flag is not sufficient. A factory can have an older wake already in the global headless drain and a younger wake deferred behind its resident. If the younger wake expires while the older wake is waiting for the resident's lease, the older wake's acquisition can clear the younger wake's preemption. The replacement human episode then keeps the lease after its first turn, while the younger wake has neither a timer nor a marker. The same loss occurs when admission cleanup clears the marker at the first replacement session close before the marked wake has acquired or been refused.

The durable invariant is claim-owned: an expired wake keeps its preemption until that exact wake acquires the lease or reaches a terminal refusal. Sealing an episode, releasing a deferred queue, or settling a different wake is not claim settlement.

## Guidance

1. **Key retained expiry by wake claim identity, not by factory.** Store the `wakeId` that owns the deadline. A factory may have several deferred claims, and activity on one must not consume another's right to preempt.
2. **Clear the marker only in the claim's terminal paths.** `play()` clears it when that same wake acquires the lease; `refuse()` clears it when that same wake is refused. `stop()` settles each queued claim through `refuse()`, so terminal cleanup remains claim-scoped.
3. **Do not treat queue release as lease reservation.** When the shared drain is busy, appending a wake to the global queue does not register its lease wait. A replacement human admission can otherwise obtain the next hold first.
4. **Retain the claim while the drain is occupied.** Close the old resident `agents-hub` session at expiry (cancel if needed, verify `ReclaimProof` before treating it as closed), but keep the overdue wake deferred and marked until the drain can give it a lease position. If a human already owns the next position, let that first turn finish and seal the replacement with `deferral-expired` at its first boundary.
5. **Keep the marker across replacement closes.** Admission cleanup may arm the first-boundary seal, but it must not delete the marker. A rival wake can receive the lease at that session close, and a later human can queue before the overdue wake reaches the drain.
6. **Test the handoff, not only the timer.** Use a real lease implementation and a gated `agents-hub` session fake (or a `hub.registerAcpAgent()` local ACP mock for integration). Cover an older same-factory wake in the drain, a younger overdue wake, a rival factory wake at the first session replacement, and a later human admission. Assert the overdue wake settles without a manual seal and without a reusable replacement retaining the lease.
7. **Keep unexpired human priority explicit.** The claim-scoped marker is created only when the deferral bound expires. Before expiry, the existing session-preemption guard gives a waiting human the first position and leaves the wake deferred.

This marker governs queue preemption, not durable action execution. Action claim ownership, effect fencing, duplicate deadlines, and atomic recovery follow [factory-action-claim-and-fenced-effect.md](factory-action-claim-and-fenced-effect.md).

## Why This Matters

A timer that disappears while its claim is still pending converts a bounded deferral into an unbounded wait. The failure is visible only under contention: one factory's drain, another factory's lease handoff, and a replacement human admission interleave so that no single-component test reproduces it. The shared lease prevents two concurrent sessions, but it does not by itself preserve the overdue wake's priority.

Claim-scoped lifetime makes the guarantee local and auditable. The marker has one producer (expiry) and two consumers (matching lease acquisition or terminal refusal). Every other lifecycle event — session close, queue release, or an unrelated wake's settlement — leaves it intact, so a later human turn cannot silently inherit a reusable episode while the overdue wake waits for an unrelated close.

## When to Apply

- A deferred task has a deadline and shares a FIFO resource with interactive work.
- Queue insertion and resource acquisition are separate steps.
- A replacement operation can start while the original deadline is still pending.
- Multiple factories, sessions or tenants share the same resource.
- Tests use fake clocks but must prove real ordering across promise and lease handoffs.

## Examples

### Before

```ts
// Wrong: another wake from the same factory consumes the overdue wake's priority.
expiredAdmissions.delete(factoryId);

// Wrong: the first replacement reclaim spends a marker whose claim has not settled.
if (expiredAdmissions.delete(factoryId)) {
  void current.seal("deferral-expired");
}
```

### After

```ts
// The marker belongs to the exact overdue claim.
expiredClaims.set(factoryId, overdueWake.wakeId);

// Admission cleanup arms preemption but leaves claim settlement to play/refuse.
if (expiredClaims.has(factoryId)) {
  void current.seal("deferral-expired");
}

// A different wake cannot clear it.
if (expiredClaims.get(item.input.factoryId) === item.claim.wakeId) {
  expiredClaims.delete(item.input.factoryId);
}
```

## Edit history

| Time (ISO-8601) | Seat | Model | Iteration | Scope |
| --- | --- | --- | --- | --- |
| 2026-12-06T06:40:13+08:00 | project-manager | stepfun-cn/step-5 | iter-7 / 22-foreman-resident-episode | initial capture of claim-scoped C1 expiry lifetime and contention regression discipline |
| 2026-12-07T04:49:10+08:00 | project-manager | stepfun-cn/step-5 | iter-8 / 32-factory-tools-core-and-context | distinguish queue-preemption markers from durable action claims and cross-link the action-claim pattern |
