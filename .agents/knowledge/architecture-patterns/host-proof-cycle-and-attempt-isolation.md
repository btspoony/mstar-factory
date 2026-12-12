---
module: apps/desktop/src/onboarding-flow, apps/desktop/src/host-proof
date: 2026-12-13
problem_type: architecture_pattern
category: architecture-patterns
severity: high
applies_when:
  - A multi-stage desktop flow orchestrates independent async controllers over a shared verification cycle
  - Native cancellation targets attempts by token while holding cycle-scoped native runtime state
  - A user can stop, retry, or restart verification after an earlier stage failed or was refused
  - Deterministic UI fixtures stand in for host controllers during visual or component verification
plan_id: 57-desktop-onboarding
tags:
  - desktop
  - host-proof
  - onboarding
  - state-machine
  - concurrency
  - cancellation
  - cycle-isolation
related_components:
  - apps/desktop/src/host-proof.ts
  - apps/desktop/src/host-proof-adapter.ts
  - apps/desktop/src/dsh-brain.ts
  - apps/desktop/src/node-check-controller.ts
  - apps/desktop/src/dsh-check-controller.ts
  - apps/desktop/src/account-check-controller.ts
  - apps/desktop/src/onboarding-flow.ts
  - apps/desktop/App.tsx
---

# HostProof multi-stage orchestration: cycle-bound snapshots, per-stage native tokens, and superseding refusals

## Context

Desktop onboarding chains three independent single-flight controllers — external Node (`node-check-controller.ts`), external DSH (`dsh-check-controller.ts`), and brain account (`account-check-controller.ts`) — over one `HostProof` verification cycle (`cycleId`). Each controller owns its own `HostProofRunner` whose local `attemptId` starts at `1`, while the native `runtime-probe` holds one cycle-scoped `runtimeId` bound to the `node` discovery attempt. When retries, cancellations, or prerequisite refusals cross stage or cycle boundaries, implicit sharing between controllers causes deadlocks, state masking, and accidental `runtimeId` invalidation.

## Guidance

1. **Namespace native attempt tokens by stage (`n` / `d` / `a`).**
   When each stage controller creates its own `HostProofRunner`, the first attempt of `node`, `dsh`, and `account` in a cycle all have `attemptId === 1`. Derive the native attempt token with a stage prefix (`nativeAttemptToken(check, attemptId, cycleId)` → `n1-<cycleId>`, `d1-<cycleId>`, `a1-<cycleId>`) and share that single helper across both `host-proof-adapter.ts` and `dsh-brain.ts`. Cancelling or timing out a `dsh` or `account` probe can then never match the `node` attempt that registered `runtimeId` and accidentally clear native identity.

2. **Gate every non-`verified` downstream snapshot on the current `cycleId`.**
   Checking `cycleId` only on completion (`sameCycleCompletion`) leaves failure, busy, and stopped branches reading stale snapshots from an earlier cycle. Compute `dshCurrent = dshSnap.cycleId !== null && dshSnap.cycleId === nodeSnap.cycleId` and `accountCurrent = envVerified && accountSnap.cycleId === nodeSnap.cycleId`, and guard every `dshSnap` and `accountSnap` branch (including `checking`, `stopped`, `missing`, `incompatible`, `unverified`, `expired`, `profile-mismatch`, `unauthenticated`, and action labels) with those flags. When a new verification cycle begins, stop the previous cycle-scoped account controller before replacing it (`createCycleBoundAccountController`).

3. **Clear `active` on settlement and make `refuse()` supersede in-flight work.**
   Every single-flight controller must clear `active = null` when its active promise settles so a subsequent `stop()` is a no-op and never overwrites a terminal snapshot or carries `verifiedTarget` into a `stopped` state. Likewise, synchronous prerequisite refusal (`refuse(...)`) must increment the controller's `generation`, clear `active = null`, and call `bound.runner.stop()` so a delayed `verified` response to a superseded attempt cannot overwrite the refusal.

4. **Keep history (`previouslyVerified`), refusal codes, and completion boundaries truthful.**
   - Read the sticky prior-pass flag before setting `everVerified = true` on `verified`, so a first pass reports `previouslyVerified: false` rather than treating itself as history.
   - Do not duplicate native composition or directory checks in TypeScript mirrors (`effectiveRows`, `isDedicated*`); instead, validate opaque target identities (`runtimeId`, `profileId`, `dshHome`, `workspaceDir`, `cycleId`), preserve native refusal codes across adapter boundaries (`FOREMAN_TARGET_*`, `*_VERSION_MISMATCH`, `CANDIDATE_*`), and hard-lock `conversationReady: false` and `dispatchReady: false` on onboarding completion.

5. **Test cross-cycle integration with real controllers and keep fixture UI evidence scoped.**
   UI fixtures that manually reset downstream snapshots on `node.check()` hide real controller retention across cycles. Integration tests for `createOnboardingFlow` must wire real `node`/`dsh`/`account` controllers and advance a failed or mismatched cycle into a full retry cycle through `login` and completion. Local `visual-e2e` captures backed by deterministic fake `HostProof` controllers verify native layout, copy, and single-primary-action presentation only — they never prove real external tool discovery or live account authentication.

## Why This Matters

- Without `accountCurrent`, an `unverified` or `profile-mismatch` account result in cycle `c1` permanently traps the user after retrying environment discovery in cycle `c2`: `envVerified` becomes true, `account.check()` has not run for `c2`, and `derive()` keeps reading `c1`'s failure instead of advancing to `login`.
- Without `dshCurrent`, a `missing` or `stopped` DSH snapshot from `c1` hijacks a `c2` Node `unverified` result and misreports it as `missing` or `stopped`, breaking fail-closed semantics.
- Without stage-prefixed attempt tokens, a late `cancel("a1-<cycleId>")` after a fast DSH/account settlement matches the `node` registration attempt and wipes `runtimeId`, causing subsequent retries to fail with `RUNTIME_STALE`.
- Without clearing `active` on settlement or superseding on `refuse()`, a post-settlement `stop()` or late `verified` reply corrupts terminal state.

## When to Apply

- Coordinating two or more single-flight async controllers inside one UI flow or state reducer.
- Passing attempt identifiers from multiple TypeScript runners into a shared native module with cancellation or cycle-scoped handles.
- Writing or reviewing retry, timeout, stop, and hide/reopen tests for onboarding or preflight verification flows.
- Evaluating whether deterministic `visual-e2e` screenshots satisfy functional versus runtime acceptance criteria.

## Examples

### Before

```ts
// Shared token across stages: cancelling dsh/account can match node's registered attempt.
const attempt = `a${request.attemptId}-${request.cycleId}`;

// Missing cycle guards on failure branches: stale c1 account/DSH states override c2.
if (dshSnap.status === "missing") return scene("missing");
if (accountSnap.status === "unverified") return scene("unavailable");

// Refusal overwrites snapshot without stopping or invalidating the in-flight attempt.
const refuse = (cycleId: string | null, summary: string) => {
  snapshot = { status: "unverified", cycleId, attemptId: null, summary, /* ... */ };
  return snapshot;
};
```

### After

```ts
// Per-stage native attempt token prevents cross-stage cancel collisions.
const NATIVE_ATTEMPT_PREFIX = { node: "n", dsh: "d", account: "a" } as const;
export function nativeAttemptToken(check: HostProofCheck, attemptId: number, cycleId: string) {
  const attempt = `${NATIVE_ATTEMPT_PREFIX[check]}${attemptId}-${cycleId}`;
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(attempt) ? attempt : null;
}

// Every downstream snapshot branch is gated on the active node cycle.
const dshCurrent = dshSnap.cycleId !== null && dshSnap.cycleId === nodeSnap.cycleId;
const accountCurrent = envVerified && accountSnap.cycleId === nodeSnap.cycleId;
if (dshCurrent && dshSnap.status === "missing") return scene("missing");
if (accountCurrent && accountSnap.status === "unverified") return scene("unavailable");

// Refusal advances generation, clears active wait, and stops the superseded runner.
const refuse = (cycleId: string | null, retiredCycle: boolean, summary: string) => {
  generation += 1;
  active = null;
  if (bound !== null) {
    bound.runner.stop();
    if (retiredCycle && bound.cycleId === cycleId) bound = null;
  }
  snapshot = { status: "unverified", cycleId, attemptId: null, summary, /* ... */ };
  return snapshot;
};
```
