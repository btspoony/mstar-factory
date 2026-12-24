---
module: apps/desktop/src/onboarding-flow, apps/desktop/src/host-proof
date: 2026-12-13
last_updated: 2026-12-24
problem_type: architecture_pattern
category: architecture-patterns
severity: high
applies_when:
  - A multi-stage desktop flow orchestrates independent async controllers over a shared verification cycle
  - Cancellation targets attempts by token across controllers sharing a native or adapter session boundary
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
  - apps/desktop/src/brain-check.ts
  - apps/desktop/src/onboarding-flow.ts
  - apps/desktop/src/components/OnboardingView.tsx
  - apps/desktop/src/components/ReadinessHull.tsx
  - apps/desktop/App.tsx
---

# HostProof multi-stage orchestration: cycle-bound snapshots, per-stage native tokens, and superseding refusals

## Context

Desktop onboarding chains independent single-flight verification controllers over one `HostProof` cycle (`cycleId`) and combines their snapshots into one stage decision. When this pattern was learned, those controllers checked external Node, dsh, and a dsh account over a shared native `runtime-probe` `runtimeId` handle; each controller had its own runner whose local `attemptId` started at `1`.

With the `agents-hub` external brain cutover, `runtime-probe`, the Node-version check controller, and the dsh composition/sign-in controllers are legacy components pending retirement. Discovery and brain readiness now run through `agents-hub-nshm` inside NSH (`discover()` with built-in `PathEnrichment`, `probeFor` / session probes, and `close()` with `ReclaimProof`), orchestrated by a thin adapter and the surviving `onboarding-flow.ts` / `host-proof.ts` cycle model. The concurrency lesson is unchanged: when retries, cancellations, or prerequisite refusals cross stage or cycle boundaries, implicit sharing between controllers causes deadlocks, stale-state masking, accidental cancellation of another stage's work, and leaked probe sessions.

## Guidance

1. **Namespace attempt tokens by stage, and never let one stage's cancel touch another stage's session.**
   When each stage controller creates its own runner, the first attempt of environment discovery, brain/binding check, and account/readiness check in a cycle can all have `attemptId === 1`. Derive the cancellation token with a stage prefix (for example `e1-<cycleId>` for environment discovery, `b1-<cycleId>` for brain/binding, `a1-<cycleId>` for account readiness — or equivalent distinct stage letters via one shared `nativeAttemptToken(check, attemptId, cycleId)` helper). Cancelling or timing out an account probe can then never match the environment discovery attempt, and vice versa. Every opened `agents-hub` session used for a stage probe is owned by that attempt and closed with `ReclaimProof` (`tree_exit == Gone`) when its own attempt settles, times out, or is cancelled — never left open to be closed by an unrelated stage.

2. **Gate every non-verified downstream snapshot on the current `cycleId`.**
   Checking `cycleId` only on completion leaves failure, busy, and stopped branches reading stale snapshots from an earlier cycle. Compute explicit currency flags — for example `brainCurrent = brainSnap.cycleId !== null && brainSnap.cycleId === envSnap.cycleId` and `accountCurrent = envVerified && accountSnap.cycleId === envSnap.cycleId` — and guard every downstream branch (including `checking`, `stopped`, `missing`, `incompatible`, `unverified`, `expired`, and action labels) with those flags. When a new verification cycle begins, stop and dispose the previous cycle's downstream controllers (closing any probe session they still hold) before replacing them.

3. **Clear `active` on settlement and make `refuse()` supersede in-flight work.**
   Every single-flight controller must clear `active = null` when its active promise settles so a subsequent `stop()` is a no-op and never overwrites a terminal snapshot. Likewise, synchronous prerequisite refusal (`refuse(...)`) must increment the controller's `generation`, clear `active = null`, and call `runner.stop()` so a delayed `verified` response to a superseded attempt cannot overwrite the refusal.

4. **Keep history (`previouslyVerified`), refusal codes, and completion boundaries truthful.**
   - Read the sticky prior-pass flag before setting `everVerified = true` on `verified`, so a first pass reports `previouslyVerified: false` rather than treating itself as history.
   - Do not duplicate external Harness discovery rules or driver compatibility checks in TypeScript mirrors; validate opaque target/session identities and cycle ids, preserve upstream or adapter refusal codes across the boundary (`missing`, `incompatible`, timeout/reclaim codes), and keep `conversationReady: false` and `dispatchReady: false` on onboarding completion. Account readiness is observed only from a fresh user-triggered probe/session result after the Harness's own credential store reports readiness — never from cached files, Factory-held credentials, or a Factory sign-in bridge.

5. **Test cross-cycle integration with real controllers and deterministic `agents-hub` fakes, and keep fixture UI evidence scoped.**
   UI fixtures that manually reset downstream snapshots on a new environment check hide real controller retention across cycles. Integration tests for the onboarding flow must wire the real stage controllers and advance a failed or mismatched cycle into a full retry cycle. Keep downstream CI independent of global dsh installs or serial Node-lease suites: fast unit/UI tests use a thin TypeScript adapter fake (`Pick<AgentsHub, ...>` plus a fake `Session`), while native-boundary integration tests point `hub.registerAcpAgent()` at a trusted local stdio ACP JSON-RPC mock script (zero LLM calls, zero billing) to prove `openSession`, streaming `turn`, `cancel`, and `close` → `ReclaimProof`. Local `visual-e2e` captures over deterministic fake `HostProof` controllers verify layout and copy only — they never prove real external Harness discovery or live account authentication.

## Why This Matters

- Without `accountCurrent`, an `unverified` account result in cycle `c1` permanently traps the user after retrying environment discovery in cycle `c2`: `envVerified` becomes true, `account.check()` has not run for `c2`, and `derive()` keeps reading `c1`'s failure instead of advancing.
- Without a `brainCurrent` guard, a `missing` or `stopped` brain snapshot from `c1` hijacks a `c2` environment result and misreports it, breaking fail-closed semantics.
- Without stage-prefixed attempt tokens, a late `cancel("a1-<cycleId>")` after a fast account settlement matches another stage's registration token and aborts healthy work — or cancels a shared native session another stage still needs.
- Without clearing `active` on settlement or superseding on `refuse()`, a post-settlement `stop()` or late `verified` reply corrupts terminal state.

## When to Apply

- Coordinating two or more single-flight async controllers inside one UI flow or state reducer.
- Passing attempt identifiers from multiple TypeScript runners into a shared native module or `agents-hub` adapter with cancellation or cycle-scoped handles.
- Writing or reviewing retry, timeout, stop, and hide/reopen tests for onboarding or preflight verification flows.
- Evaluating whether deterministic `visual-e2e` screenshots satisfy functional versus runtime acceptance criteria.

## Examples

### Before

```ts
// Shared token across stages: cancelling account can match environment discovery's attempt.
const attempt = `a${request.attemptId}-${request.cycleId}`;

// Missing cycle guards on failure branches: stale c1 account/brain states override c2.
if (brainSnap.status === "missing") return scene("missing");
if (accountSnap.status === "unverified") return scene("unavailable");

// Refusal overwrites snapshot without stopping or invalidating the in-flight attempt.
const refuse = (cycleId: string | null, summary: string) => {
  snapshot = { status: "unverified", cycleId, attemptId: null, summary };
  return snapshot;
};
```

### After

```ts
// Per-stage token prefix prevents cross-stage cancel collisions.
const ATTEMPT_PREFIX = { env: "e", brain: "b", account: "a" } as const;
export function attemptToken(stage: keyof typeof ATTEMPT_PREFIX, attemptId: number, cycleId: string) {
  const token = `${ATTEMPT_PREFIX[stage]}${attemptId}-${cycleId}`;
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(token) ? token : null;
}

// Every downstream snapshot branch is gated on the active environment cycle.
const brainCurrent = brainSnap.cycleId !== null && brainSnap.cycleId === envSnap.cycleId;
const accountCurrent = envVerified && accountSnap.cycleId === envSnap.cycleId;
if (brainCurrent && brainSnap.status === "missing") return scene("missing");
if (accountCurrent && accountSnap.status === "unverified") return scene("unavailable");

// Refusal advances generation, clears active wait, and stops the superseded runner.
const refuse = (cycleId: string | null, retiredCycle: boolean, summary: string) => {
  generation += 1;
  active = null;
  if (bound !== null) {
    bound.runner.stop();
    if (retiredCycle && bound.cycleId === cycleId) bound = null;
  }
  snapshot = { status: "unverified", cycleId, attemptId: null, summary };
  return snapshot;
};
```
