---
module: apps/desktop/src/engine-flow, apps/desktop/src/agents-hub-engine
date: 2026-12-13
last_updated: 2026-12-25
problem_type: architecture_pattern
category: architecture-patterns
severity: high
carrier_status: pre-cutover HostProof carrier retired and deleted; cycle/attempt isolation lesson current in engine-flow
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
  - historical
related_components:
  - apps/desktop/src/engine-flow.ts
  - apps/desktop/src/agents-hub-engine.ts
  - apps/desktop/src/agents-hub-catalog.ts
  - apps/desktop/src/agents-hub-nshm.probe.test.ts
  - apps/desktop/src/components/OnboardingView.tsx
  - apps/desktop/src/components/ReadinessHull.tsx
  - apps/desktop/App.tsx
---

# HostProof multi-stage orchestration: cycle-bound snapshots, per-stage native tokens, and superseding refusals

**Status: Historical / Retired carrier; the cycle-isolation lesson is current.** The `HostProof` controllers, `apps/desktop/src/onboarding-flow.ts`, `host-proof.ts`, `host-proof-adapter.ts`, `brain-check.ts`, `dsh-brain.ts`, `probes/host-proof/` and the `runtime-probe` native extension this pattern was first learned on are retired and deleted in the single-process NSH cutover (PR #108/#109/#112). Current onboarding is the discovery-first two-step driving-engine journey (`1 选择驱动引擎` → `2 就绪`) in `apps/desktop/src/engine-flow.ts` with the shipped `agents-hub` adapter (`apps/desktop/src/agents-hub-engine.ts`, `agents-hub-catalog.ts`), discovery and probing through in-process `agents-hub-nshm`, and the pure-domain Hub core mounted in-process by `apps/desktop/src/single-process-hub.ts` over `mstar-store`. The concurrency lesson below still applies: when retries, cancellations, or prerequisite refusals cross stage or cycle boundaries, implicit sharing between controllers causes stale-state masking, accidental cancellation of another stage's work, and leaked sessions.

## Context

Desktop onboarding chains independent single-flight verification controllers over one verification cycle (`cycleId`) and combines their snapshots into one stage decision. When this pattern was learned, those controllers checked external Node, dsh, and a dsh account over a shared native `runtime-probe` `runtimeId` handle (the retired and deleted pre-cutover carrier); each controller had its own runner whose local `attemptId` started at `1`.

With the `agents-hub` external brain cutover (PR #108/#109/#112), the retired `runtime-probe` extension, the Node-version check controller, and the dsh composition/sign-in controllers are deleted. Discovery and readiness now run through `agents-hub-nshm` inside the single-process NSH shell (`discover()` with built-in `PathEnrichment`, `probeFor(runtime, "agentic")`, and session `close()` with `ReclaimProof`), orchestrated by the engine-agnostic `engine-flow.ts` and the thin `agents-hub-engine.ts` adapter. The retired multi-controller HostProof cycle is historical; the current flow still has one active engine journey per selection, replaces and disposes the previous journey on engine switch, drops superseded replies, and treats an application-level return (`setFocused`) as the one automatic rescan trigger.

## Guidance

1. **Namespace attempt tokens by stage, and never let one stage's cancel touch another stage's session.**
   When each stage controller creates its own runner, the first attempt of environment discovery, brain/binding check, and account/readiness check in a cycle can all have `attemptId === 1`. Derive the cancellation token with a stage prefix (for example `e1-<cycleId>` for environment discovery, `b1-<cycleId>` for brain/binding, `a1-<cycleId>` for account readiness — or equivalent distinct stage letters via one shared `nativeAttemptToken(check, attemptId, cycleId)` helper). Cancelling or timing out an account probe can then never match the environment discovery attempt, and vice versa. Every opened `agents-hub` session used for a stage probe is owned by that attempt and closed with `ReclaimProof` (`tree_exit == Gone`) when its own attempt settles, times out, or is cancelled — never left open to be closed by an unrelated stage.
2. **Gate every non-verified downstream snapshot on the current cycle (or current engine selection).**
   Checking `cycleId` only on completion leaves failure, busy, and stopped branches reading stale snapshots from an earlier cycle. Compute explicit currency flags — for example `brainCurrent = brainSnap.cycleId !== null && brainSnap.cycleId === envSnap.cycleId` and `accountCurrent = envVerified && accountSnap.cycleId === envSnap.cycleId` — and guard every downstream branch (including `checking`, `stopped`, `missing`, `incompatible`, `unverified`, `expired`, and action labels) with those flags. In the current `engine-flow.ts`, `select(engineId)` unsubscribes and disposes the previous `FactoryJourney` before opening and starting the next one, and `restart()` resets the active journey before restarting it, so a superseded journey cannot notify or tick a row.
3. **Clear `active` on settlement and make `refuse()` supersede in-flight work.**
   Every single-flight controller must clear `active = null` when its active promise settles so a subsequent `stop()` is a no-op and never overwrites a terminal snapshot. Likewise, synchronous prerequisite refusal (`refuse(...)`) must increment the controller's `generation`, clear `active = null`, and call `runner.stop()` so a delayed `verified` response to a superseded attempt cannot overwrite the refusal.
4. **Keep history (`previouslyVerified`), refusal codes, and completion boundaries truthful.**
   - Read the sticky prior-pass flag before setting `everVerified = true` on `verified`, so a first pass reports `previouslyVerified: false` rather than treating itself as history.
   - Do not duplicate external Harness discovery rules or driver compatibility checks in TypeScript mirrors; validate opaque target/session identities and cycle ids, preserve upstream or adapter refusal codes across the boundary (`missing`, `incompatible`, `auth_unavailable`, `untrusted`, `probe_failed`, timeout/reclaim codes), and keep `conversationReady: false` and `dispatchReady: false` on onboarding completion. Account readiness is observed only from a fresh user-triggered `agents-hub` discovery/probe result after the Harness's own credential store reports readiness — never from cached files, Factory-held credentials, or a Factory sign-in bridge.
5. **Test cross-cycle integration with real controllers and deterministic `agents-hub` fakes, and keep fixture UI evidence scoped.**
   UI fixtures that manually reset downstream snapshots on a new environment check hide real controller retention across cycles. Integration tests for the onboarding flow must wire the real stage controllers and advance a failed or mismatched cycle into a full retry cycle. Keep downstream CI independent of global dsh installs or serial Node-lease suites: fast unit/UI tests use a thin TypeScript adapter fake (`AgentsHubEngineClient` in `agents-hub-engine.test.ts` / `engine-flow.test.ts`), while native-boundary integration tests point `hub.registerAcpAgent()` at a trusted local stdio ACP JSON-RPC mock script (`apps/desktop/tests/mock-acp.mjs` in `apps/desktop/src/agents-hub-nshm.probe.test.ts`, zero LLM calls, zero billing) to prove `probeFor`, `openSession`, streaming `turn`, `cancel`, and `close` → `ReclaimProof`. Local `visual-e2e` captures over deterministic fixtures verify layout and copy only — they never prove real external Harness discovery or live account authentication. The in-process Hub runtime and `mstar-store` single-writer store are exercised by `single-process-hub.test.ts` and `store-nsh.test.ts`.

## Why This Matters

- Without `accountCurrent`, an `unverified` account result in cycle `c1` permanently traps the user after retrying environment discovery in cycle `c2`: `envVerified` becomes true, `account.check()` has not run for `c2`, and `derive()` keeps reading `c1`'s failure instead of advancing.
- Without a `brainCurrent` guard, a `missing` or `stopped` brain snapshot from `c1` hijacks a `c2` environment result and misreports it, breaking fail-closed semantics.
- Without stage-prefixed attempt tokens, a late `cancel("a1-<cycleId>")` after a fast account settlement matches another stage's registration token and aborts healthy work — or cancels a shared native session another stage still needs.
- Without clearing `active` on settlement or superseding on `refuse()`, a post-settlement `stop()` or late `verified` reply corrupts terminal state.
- In the current engine flow, replacing an engine without disposing the previous journey lets a superseded discovery or probe completion light a row for the wrong engine.

## When to Apply

- Coordinating two or more single-flight async controllers inside one UI flow or state reducer.
- Passing attempt identifiers from multiple TypeScript runners into a shared native module or `agents-hub` adapter with cancellation or cycle-scoped handles.
- Writing or reviewing retry, timeout, stop, and hide/reopen tests for onboarding or preflight verification flows.
- Evaluating whether deterministic `visual-e2e` screenshots satisfy functional versus runtime acceptance criteria.

## Examples

### Before (Historical / Retired HostProof controllers)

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

### After (Historical HostProof lesson; retained for any future multi-controller cycle)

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

### Current engine-flow equivalent

```ts
// apps/desktop/src/engine-flow.ts — replacing an engine disposes the previous journey first,
// so a late discovery/probe completion cannot tick a row for the new selection.
select(engineId) {
  if (engineId === active.engine.descriptor.id) return;
  active.unsubscribe();
  active.journey.dispose();
  active = open(next);
  active.journey.start();
  notify();
}
```
