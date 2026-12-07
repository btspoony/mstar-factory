---
module: factory-runtime
date: 2026-12-07
problem_type: architecture_pattern
category: architecture-patterns
severity: high
plan_id: 32-factory-tools-core-and-context
tags:
  - sqlite
  - factory-runtime
  - claims
  - fencing
  - deadlines
  - idempotency
  - startup-reconciliation
related_components:
  - packages/node/src/workspace/intent-log.ts
  - packages/node/src/workspace/factory-tools.ts
  - packages/node/src/workspace/alarm-log.ts
  - packages/node/src/workspace/factory-notepad.ts
  - packages/node/src/workspace/factory-runtime-context.ts
  - packages/node/src/workspace/factory-registry.ts
  - packages/node/src/cli/factory-tools.ts
  - packages/hub/src/serve.ts
applies_when:
  - A model or operator can request a durable factory action through more than one transport.
  - The same request id can be redelivered concurrently or after a crash.
  - A side effect and its audit record must agree across process boundaries.
  - Startup must reconcile persisted work before admitting new work.
---

# Durable action claims fence effects, duplicates, and recovery

## Context

A controlled factory action is not a single function call. It crosses a transport adapter, a factory-owned SQLite database, an intent record, an effect record, and process lifetime. The same request can be delivered twice, a winner can pause between writes, and a restarted Hub can find work that has no confirmed outcome.

The durable intent is necessary but not sufficient. If a duplicate treats every pending intent as abandoned, it can create a reconciliation alarm while the original winner is still alive. If the winner can write its effect after another process has taken over, the database contains an effect that no current owner may commit. If a duplicate deadline is checked only before a read or a lock wait, it can return a late success or start recovery after its budget is gone.

The factory notepad therefore owns a claim lifecycle, not just an idempotency key. The claim binds the pending intent, the current owner, the allowed effect, and the recovery boundary.

## Guidance

1. **Bind trusted context before the operation.** Factory identity and directory come from the canonical resolver or guarded launcher environment, never from tool arguments or cwd inference. One process owns one notepad handle per canonical factory path. The resolver refuses unsafe roots and symlinks before opening the database.

2. **Acquire the claim with the pending intent.** Insert the pending `tool_call` intent, opaque claim token, exact operation identity, and finite expiry in one `BEGIN IMMEDIATE` transaction. A second caller must never observe a claim-less pending row. The claim expiry must exceed the longest SQLite busy timeout of the transactions it protects, with margin; a live owner must not be fenced merely because it waited for the writer lock.

3. **Fence the effect, not only the final commit.** The action-effect transaction re-checks pending state, current token, expiry, and the expected resource identity before inserting the effect. The final commit verifies the same token and consumes the claim. A stale owner can therefore neither create the action effect nor return success after recovery has moved ownership.

4. **Make duplicate settlement read-only and deadline-bounded.** A same-key duplicate probes live or settled state without taking a writer lock. It resamples fresh time after every read, before interpreting a settled result, calculating sleep, or budgeting takeover. Every poll sleep is capped by the remaining budget. A result first observed at or after the deadline is a controlled failure, not a duplicate success.

5. **Bound every duplicate-capable writer acquisition.** The first-read-miss insert, takeover, marker write, and startup recovery use `min(configured busy timeout, remaining budget)`. A first-read miss checks the absolute deadline before entering the writer lock and again after acquiring it. An expired transaction rolls back without inserting an intent, consuming a claim, or returning a duplicate.

6. **Recover atomically.** Only an absent or expired claim may be taken over. Expired-claim takeover and `PENDING_TOOL_CALL` marker insertion share one transaction with a fresh under-lock deadline check. The marker consumes the recovery token in the same commit. A live owner is never reconciled as abandoned, and a deadline that expires under the lock leaves no claim change, marker, or recovery token.

7. **Reconcile before readiness.** Hub startup opens every registered factory and reconciles pending escalations before binding the listener or publishing readiness. Reconciliation uses bounded keyset batches, validates each batch, and retains only cursor/count state. A stored marker is accepted only when its intent id and reason code exactly match the pending intent. Any open, read, mismatch, write, conflict, or unconfirmed result keeps admission closed. Factories registered later pass the same gate before their first claim.

8. **Keep adapters thin.** The CLI and a future MCP adapter validate transport shape, resolve the same trusted context, open the same owner, and call the same core. The CLI checks factory registration read-only before the resolver can create state. Adapters own no operation semantics, and the model receives no shell or CLI surface.

9. **Keep the alarm boundary closed and structured.** Alarm identity is unique on factory, alarm code, and occurrence id. Persist only a closed reason code; derive operator copy from a fixed table and never accept or persist free text. Acknowledgement is authenticated, factory-scoped, idempotent, and changes no intent, sleep, replay, or resolution state.

## Why This Matters

Without a durable claim, a pending intent cannot distinguish a live winner from a crashed one. Without effect fencing, recovery can authorize a marker while the old owner still writes the action. Without fresh-time checks, a duplicate can spend its budget in a read or lock wait and still return success. Without startup reconciliation, a Hub can advertise readiness while persisted work has no confirmed marker.

These failures are reachable through normal retry and restart behavior. They do not require corrupted data or a hypothetical caller. The claim lifecycle makes ownership explicit at every durable boundary, so a retry either observes the current owner, waits for its settled result, or recovers an actually orphaned claim.

Local regex redaction and separate best-effort cleanup are not substitutes for this lifecycle. Redaction cannot reliably distinguish arbitrary prose from paths, and cleanup that runs after a failed deadline can leave a replacement token that makes abandoned work look live.

## When to Apply

- Adding a controlled action that can be invoked by a model, CLI, or future transport.
- Supporting concurrent redelivery of a stable request id.
- Writing an effect and its audit record in separate transactions.
- Reconciling persisted work after restart or before readiness.
- Sharing one operation implementation across multiple adapters.
- Reviewing a change that touches intent, effect, claim, deadline, or startup admission code.

## Examples

Both blocks are schematic: every symbol is a real export of the modules named above and the
argument shapes match those exports, but validation, error mapping, and the surrounding envelope
construction are elided.

### Before

```ts
// The intent is durable, but ownership is not: no write is fenced by a claim.
recordIntent(db, { cellId: null, intentType: "tool_call", resourceRef, idempotencyKey });
// A resumed stale owner can still write this alarm.
recordAlarm(db, { factoryId, source: { code: "HUMAN_ACTION_REQUIRED", intentId, reasonCode } });
// A different transaction can fail after the effect exists.
markIntentCommitted(db, intentId, claimToken);

// A duplicate sees pending and assumes the winner is gone.
if (readIntentByKey(db, idempotencyKey)?.state === "pending") {
  // A live winner can commit immediately afterward.
  recordRecoveryMarker(db, { factoryId, intentId, deadlineMs });
}
```

### After

```ts
// Claim and pending intent publish together; the returned row carries the claim token.
const recorded = recordIntent(db, {
  cellId: null,
  intentType: "tool_call",
  resourceRef,
  idempotencyKey,
  deadline: { at: deadline, now: clock.now },
});
// Not `recorded` (a duplicate or a refused insertion) settles from the existing row.
if (!recorded.ok || recorded.value.outcome !== "recorded") return settleDuplicate(recorded);
const claimToken = recorded.value.claimToken;

// The alarm transaction re-checks pending state, current token, and expected resource.
const alarm = recordAlarm(db, {
  factoryId,
  source: { code: "HUMAN_ACTION_REQUIRED", intentId, reasonCode },
  claim: { intentId, claimToken, resourceRef },
});

// The final commit consumes the claim only while it is still current.
markIntentCommitted(db, intentId, claimToken);

// A duplicate probes without a writer lock and resamples the clock after the read.
const probe = probePendingIntent(db, intentId);
const fresh = clock.now();
if (fresh >= deadline) return failed();
if (!probe.ok) return unconfirmed();
if (probe.value.intent.state === "committed") return duplicate(probe.value);

// Recovery takeover and marker insertion share one deadline-checked transaction.
withBusyTimeout(db, deadline - fresh, () =>
  recordRecoveryMarker(db, { factoryId, intentId, deadlineMs: deadline }, clock.now),
);
```

`settleDuplicate`, `failed`, `unconfirmed`, and `duplicate` stand for the adapter's own result
mapping; they are not exports.

## Evidence and Limits

The implementation is exercised by real two-process interleavings, injected-clock deadline boundaries, held-writer lock tests, crash/reopen fixtures, marker-mismatch cases, and CLI/core parity tests. Process isolation and teardown discipline follow `.agents/knowledge/testing-patterns/process-e2e-isolation.md`.

This pattern does not provide a production sleep route, an MCP transport, or live-provider validation. Existing notepads are upgraded in place: `openFactoryNotepadDb` checks the schema on every open, but `upgradeIntentClaims` adds the `claim_token` / `claim_expires_at` columns and backfills a fresh claim onto pre-claim `pending` rows only when it finds those columns missing; an open that already sees the current schema changes nothing, so a claim released after migration is never re-backfilled and stays for the normal recovery path. No notepad needs discarding. Notepads already discarded from pre-release releases are not restored. The same-user file-replacement window in `factory-notepad.ts` and the registry filename mirror in `factory-registry.ts` remain documented shortcuts; they are not claim-lifecycle guarantees.

## Edit history

| Time (ISO-8601) | Seat | Model | Iteration | Scope |
| --- | --- | --- | --- | --- |
| 2026-12-07T04:49:10+08:00 | project-manager | stepfun-cn/step-5 | iter-8 / 32-factory-tools-core-and-context | initial capture of durable action claims, fenced effects, duplicate deadlines, atomic recovery, startup reconciliation, and thin adapters |
