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
last_updated: 2026-12-02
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
3. **Approve a filesystem tuple, not a pathname.** A console home is approved by canonical path, device, inode and creation time (`birthtimeMs`), all read-only. Recheck the tuple before copy and before generated writes: a same-inode rename can otherwise move the approved directory while the old pathname becomes an alias, and a filesystem that reuses a freed inode still hands its replacement a later creation time. Never write a marker into the home to prove approval — the write can be redirected by the very replacement it is meant to detect, replaces unrelated files, and collides with concurrent runs.
4. **Own named artifacts only.** Evidence reset removes the declared output names and nothing else. An incompatible owned entry type is a refusal, not a cleanup opportunity.
5. **Validate before consuming.** Parse and baseline-check the exact candidate bytes before moving the evidence pair or replacing `snapshots/`. Publication must not reread unvalidated bytes after the gate.
6. **Supervise process trees and fail closed on incomplete output.** Bound every probe and stage, terminate the process group, await exit and verify the group. If stdio must be force-closed, mark the output incomplete and reject it; never approve a valid prefix.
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
const current = homeIdentity(dshHome);
if (
  current.path !== approved.path ||
  current.dev !== approved.dev ||
  current.ino !== approved.ino ||
  current.birthtimeMs !== approved.birthtimeMs
) {
  throw new TargetInvalidError("HOME_CHANGED");
}
const result = await productionRun(...);
if (result.outputForced) throw new DshRunError("BAD_OUTPUT", "output closed before EOF");
const json = JSON.stringify(redactReport(report));
```
