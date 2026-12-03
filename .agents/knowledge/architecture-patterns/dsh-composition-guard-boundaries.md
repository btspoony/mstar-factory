---
module: packages/hub/src/dsh
date: 2026-12-01
problem_type: architecture_pattern
category: architecture-patterns
severity: high
applies_when:
  - a local tool validates an externally supplied executable or configuration
  - guard-owned writes must stay inside an approved filesystem identity
  - publication and evidence reset must be atomic and owner-safe
plan_id: 08-dsh-composition-guard
tags:
  - dsh
  - guard
  - phase0
  - isolation
  - process-supervision
  - redaction
last_updated: 2026-12-03
related_components:
  - packages/hub/src/dsh/guard.ts
  - packages/hub/src/dsh/phase0.ts
  - packages/hub/src/dsh/snapshot.ts
  - packages/hub/src/dsh/process.ts
---

# dsh composition guard: bind every side effect to an approved identity

## Context

The guard accepts an explicit dsh executable and an isolated `DSH_HOME`, then validates profiles and publishes a four-file snapshot generation. The dangerous failures were not parser bugs: they were identity and ownership leaks. A symlink could redirect a guard-owned write, a stale descriptor could retain a credential, a child could outlive its stage, and a valid output prefix could hide a truncated stream.

## Guidance

1. **Separate the account home from process environment.** Use `os.userInfo().homedir` for the stable account identity. `HOME` is process-local and can move the refusal boundary. Keep the one deliberate lock-root write under the account home explicit and redirectable through an absolute `MSTAR_LOCK_DIR`.
2. **Canonicalize once, then reuse the result.** Evidence validation, locking, marker writes, cleanup and reporting must use the same resolved directory. Refuse relative paths, parent components, final symlinks and existing entries that cannot resolve before any mutation.
3. **Bind writes to the approved object under its approved name.** Approve a home by canonical path and directory identity, then open it once and hold the descriptor for the whole run: a held directory cannot be freed, so no replacement can inherit its device and inode, and no timestamp is part of the guarantee. Make every guard-owned write from a child whose cwd is that directory, and have the child verify two separate facts: `fstat(".")` must report the approved device and inode, and the approved **path** must still name that directory — `statSync(approvedPath)` reporting the approved device and inode, and `realpathSync(approvedPath)` still equal to the approved canonical path. Do not use `realpath(".")` as the name check: on APFS the cwd of a renamed directory can keep reporting its old name, so that check misses the replacement it is meant to catch. A rename that keeps the inode is `HOME_CHANGED` because the approved name no longer resolves to it, as is a replacement at the name. Recheck identity and name after the copy. Portable Node has no `openat`/`renameat`: the held root and the child's bound cwd are verified, but each descendant component (`profiles`, `factory-console`, `signin`) is checked by name and then opened or renamed through that name, so an external mutation between the check and the use can replace a descendant with a symlink and redirect that write outside the home. The root cannot be redirected by a rename; a descendant can. Cooperating runs on one home are serialized by the owner lock, but the supported home is per-run and isolated, and a non-cooperating writer is outside the guarantee. Serialize the copy with an exclusive owner lock (a second run is `HOME_BUSY`) and sync idempotently — leave identical entries alone, and refuse differing or unrelated destination content instead of overwriting or deleting it. Give every run an owner token: put it in the lock before the lock name exists (stage the file, hard-link it into place) and name the run's temp directory after it, so a forced kill can never strand an ownerless lock and the parent can reclaim exactly its own artifacts.
4. **Own named artifacts only.** Evidence reset removes the declared output names and nothing else. An incompatible owned entry type is a refusal, not a cleanup opportunity.
5. **Validate before consuming.** Parse and baseline-check the exact candidate bytes before moving the evidence pair or replacing `snapshots/`. Publication must not reread unvalidated bytes after the gate.
6. **Supervise process trees and fail closed on incomplete output.** Bound every probe, stage and materialization child; terminate the process group, await exit and verify the group. A cancellation is a request to terminate, never permission to release the home: the materializer runs under the same tree owner as the stages, so its verdict is reported only after the copy child's close and descendant reclaim, and only then may its owner-token lock and run-specific temp directory be removed. After a stage reports `CANCELLED`, stop profile progression: no later profile may start a child or a copy. If stdio must be force-closed, mark the output incomplete and reject it; never approve a valid prefix.
   - Separate the reap fact from the stdio bound. Only the child's own `exit` event proves the leader was reaped; a forced pipe settlement settles output, not ownership. Destructive cleanup and downstream home disposal require an observed exit plus a post-reclaim `gone` group. When that proof is missing, retain the home and the run's artifacts and report them as structured recovery evidence beside the primary cancellation, deadline or refusal — never delete first and report later.
   - Deletion authority follows acquisition, not spelling. A temp directory, staging lock or final lock is removable only with the token witness this run wrote (an `.owner` inside the directory, the token as the lock record) read through a bounded no-follow regular-file open. An `EEXIST` at a token-named path is a refusal: leave that entry exactly as it is and report it as retained.
   - Treat every observed foreign entry as retained evidence, including the ordinary case. A regular final lock whose bounded record carries another run's token is a live foreign lock, not an absent one: retain its path and an ownership-mismatch reason without echoing the token, so the refusal produces the retention veto for its enclosing owner. The same rule covers a mismatched staging record and a temp directory without this run's witness.
   - Carry that evidence across every boundary. The direct caller, the guard report, `hub serve` and `hub dsh assert` all render cleanup and recovery beside the verdict without changing it, and a validation home with recovery evidence is retained rather than removed. Mark non-disposable ownership or identity evidence with an explicit retention veto (`retainHome`) that also survives a failed descriptor close, and honor it in every enclosing root owner, including Phase 0. The caller's own post-copy revalidation emits the same veto, so a replacement the guard itself detected is never deleted by the owner of the enclosing root.
   - Keep every inner close secondary. The child's bound-directory descriptor and the parent's owner-record descriptor are both closed through a collector: a close that refuses becomes a cleanup diagnostic beside the primary refusal and leaves ownership unproven, which retains the entries it could not re-verify. The bounded record is classified against this run's token before the close outcome is known: a readable foreign token keeps its ownership-mismatch reason with the close appended to it, a matching record whose close fails becomes foreign as well, and a foreign temp `.owner` witness reports its own reason under the retained temp path, so none of them is reduced to a generic missing witness. No close may escape as the verdict or skip the remaining artifact checks. A child's own cleanup failure is a separate stderr diagnostic that never replaces its primary refusal.
   - Give a failed acquisition exactly one cleanup owner. The helper that fails to acquire a pair settles its launch-owned leader and group before the marker error escapes, and it carries that real settlement receipt on the escaped failure; a caller fallback re-enters with the receipt as its prior and therefore never opens a second group budget against a group it already struck. A premise that failed before acquisition began owns no such receipt and still owes its own leader-only cleanup. The shared diagnostic caller and the fault regressions re-enter through one helper. Both raw cases and the missing-executable regression share one launch-in-custody boundary that spawns the first detached member, owns its asynchronous spawn error, opens custody before the next launch, launches the raw leader inside the same scope, samples the teardown-boundary premise, and stops and proves every acquired child in `finally`; an omitted or refused publication or a refused second launch therefore escapes only after that stop, the fixture signals the spawn-owned group directly through the unmocked kill, skips a group already proven gone, and proves group and leader absence within its own bound — a published member pid is additional proof, never a signal target sourced from a foreign record. A failed total-stop path under test triggers fixture-owned backup containment that runs on that failure path only, rethrows the original failure, and never runs on the passing path. The boundary's member launch, the raw leader launch and the refusal regression all own the child's asynchronous spawn error from the spawn call, so a refused executable composes its real refusal (`ENOENT` code, syscall and path) as the primary rather than a fabricated undefined-pid error. Custody is published before the pair and both stand-in programs release themselves after a finite bound longer than any proof budget. A captured diagnostic or acquisition error keeps its text and cause: a failed verification and/or launch-owned stop is composed beside it, and a standalone teardown error is thrown only when no primary was captured, so an expected refusal stays green when proof and teardown both succeed. Every composition copies the real settlement receipt onto the emitted error, so composing an already-wrapped primary again still exposes the same receipt instead of reconstructing it. Every inline stand-in, not only the shared launcher, arms the same unmocked group stop at spawn before any spy or await; an independently detached member is spawned by the fixture itself, so its pid is held before any publication or spy can fail and its own protected finalizer stops and proves it gone after the case's dispatch assertions, leaving the finite self-release as a backstop only. A member-observation failure is injected only through a narrow probe seam while the group kill and its absence proof stay real. A spawn-only proof also requires an identity-free readiness witness written by the grouped member itself once its long-lived program runs, a teardown-boundary premise sampled after the acquisition wait that the leader's group holds a second live non-zombie process, actual pathname absence (only `ENOENT` counts; any other `lstatSync` failure is collected with its path and cause) of every omitted identity at that same boundary, every failed observation recorded by name inside that collector (group liveness, non-zombie member, marker path, custody path) so two simultaneous failures survive together beside the acquisition and stop evidence, and proven absence inside a launch-to-absence bound sampled after the last independent observation rather than on a helper's return; a receipt is snapshotted (disposition, dispatch flags and a copy of the notes) before it is composed again, so the composed object is compared with those independent values rather than with itself. A caller composes from its captured inputs, then validates the actual tail escape against that composition: a launch-owned stop that reports no expected diagnostic becomes a verification failure beside the acquisition and its receipt, an absent or structurally different escape (text, cause or receipt identity) becomes an explicit tail-mismatch diagnostic on that same composition, only the validated actual escape is returned, a probe refusal — thrown before its promise exists or delivered as a rejection — and a failed stop are both diagnostics on the returned error so every acquired child is still stopped independently, and an inspection failure is appended to that actual escape through the same shared path. The refused-probe outcome is classified only after that premise, independent absence and clock proof: only the exact injected member diagnostic is accepted, and any additional or missing stop evidence escapes beside the captured primary with the actual stop evidence and the complete diagnostic.
7. **Redact at structured boundaries.** Preserve key context through scalar drift paths, arrays and nested objects. Redact before JSON serialization, and redact early no-go/global-fingerprint diagnostics as well as the final report.

## Why This Matters

Path strings are not security identities. Symlinked parents, trailing separators, renamed directories and stale descriptors all defeat checks that compare only spelling or inode. Process exit is not pipe closure, and a bounded wait is not proof that accepted output is complete. These failures are silent when each layer looks correct alone.

## When to Apply

- A guard or validator accepts paths, executables or configuration from an operator.
- A tool writes inside a user-selected home or publishes a generation transaction.
- Child output influences a pass/fail gate or retained evidence.

## Examples

### Before

```ts
if (realpathSync(dshHome) === realpathSync(approvedPath)) copyFixture(dshHome);
await child.exited; // exit does not prove stdout/stderr drained
const report = JSON.stringify(redact(JSON.stringify(value)));
```

### After

```ts
const home = openHome(approved); // the fd pins the approved directory for the whole run
try {
  // The signal bounds the copy child as well as the dump; a cancelled profile ends the loop.
  await materializeConsoleProfile(home, options.signal); // child cwd = home; re-opens `.` and verifies it
} finally {
  home.close();
}
const result = await productionRun(...);
if (result.outputForced) throw new DshRunError("BAD_OUTPUT", "output closed before EOF");
const json = JSON.stringify(redactReport(report));
```

## Edit history

| Time (ISO-8601) | Seat | Model | Iteration | Scope |
| --- | --- | --- | --- | --- |
| 2026-12-02T19:23:29Z | fullstack-dev | unknown | iter-4 / 12-supervised-dsh-runner | materializer supervision and join; owner-token lock and run temp recovery; marker identity bounds |
| 2026-12-02T20:05:00Z | fullstack-dev | unknown | iter-4 / 12-supervised-dsh-runner | confirmed-quiescence gate; acquisition-witnessed cleanup; cleanup/recovery through guard, serve and assert (observed attribution time; the exact edit time was not observed) |
| 2026-12-02T20:30:54Z | fullstack-dev | unknown | iter-4 / 12-supervised-dsh-runner | retention veto through descriptor-close and Phase 0; independent child cleanup diagnostics; cumulative dispatch vs the one group signal (observed attribution time; the exact edit time was not observed) |
| 2026-12-02T21:00:41Z | fullstack-dev | unknown | iter-4 / 12-supervised-dsh-runner | regular foreign final lock retention; caller-level identity veto; secondary child and owner-record closes (observed attribution time; the exact edit time was not observed) |
| 2026-12-02T21:28:23Z | fullstack-dev | unknown | iter-4 / 12-supervised-dsh-runner | composed owner-record close reasons through the temp witness; one acquisition settlement owner with a carried receipt (observed attribution time; the exact edit time was not observed) |
| 2026-12-02T21:47:23Z | fullstack-dev | unknown | iter-4 / 12-supervised-dsh-runner | ownership classification before the close outcome; composed mismatch and close reasons; one shared diagnostic and re-entry tail; launch-owned failure-safe teardown (observed attribution time; the exact edit time was not observed) |
| 2026-12-02T22:04:12Z | fullstack-dev | unknown | iter-4 / 12-supervised-dsh-runner | custody scope from successful spawn before any read; custody-before-pair publication; finite stand-in self-release; direct unmocked group stop with group/leader proof; primary-preserving rescue composition (observed attribution time; the exact edit time was not observed) |
| 2026-12-02T22:29:32Z | fullstack-dev | unknown | iter-4 / 12-supervised-dsh-runner | receipt-preserving composition across every tail; spawn-only leader teardown with the pair as observer; narrow member-observation seam with real group kill; launch containment and finite self-release for every inline stand-in (observed attribution time; the exact edit time was not observed) |
| 2026-12-02T22:45:30Z | fullstack-dev | unknown | iter-4 / 12-supervised-dsh-runner | pre-composition receipt snapshot; composed failures escape before pass-path matchers; launch-owned detached member joined by the raw fixture; spawn-only readiness witness and pre-release absence bound (observed attribution time; the exact edit time was not observed) |
| 2026-12-02T23:09:24Z | fullstack-dev | unknown | iter-4 / 12-supervised-dsh-runner | refused-stop composition from captured inputs with the missing diagnostic as verification; custody from each spawn through the next launch, probes and stops; member-authored readiness with live-group premise and pathname absence; pre-release bounds on the detached joins (observed attribution time; the exact edit time was not observed) |
| 2026-12-02T23:34:01Z | fullstack-dev | unknown | iter-4 / 12-supervised-dsh-runner | actual-tail validation (text, cause, receipt) with a captured-input mismatch fallback and one shared inspection path; total probe invocation/await for both refusal forms; one raw launch helper owning the asynchronous `ENOENT`; non-zombie member and pathname premises at the post-acquisition teardown boundary; launch-to-absence bounds sampled after the last independent proof (observed attribution time; the exact edit time was not observed) |
| 2026-12-02T23:58:12Z | fullstack-dev | unknown | iter-4 / 12-supervised-dsh-runner | one launch-in-custody boundary for both raw launches, first-member custody and the refused-second-launch regression; refused-probe classification only after the independent proof with an exact injected diagnostic; named neither-record observation failures with non-`ENOENT` path causes; fixture-owned failure-path backup containment (observed attribution time; the exact edit time was not observed) |
