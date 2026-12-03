---
module: packages/hub/src/dsh
date: 2026-12-02
problem_type: architecture_pattern
category: architecture-patterns
severity: high
applies_when:
  - an application installs or updates a pinned runtime inside an owned home
  - a version probe or install script can write into the candidate it verifies
  - publication uses renames and must preserve a previous usable runtime
plan_id: 11-exact-dsh-install
tags:
  - dsh
  - installer
  - filesystem-identity
  - process-supervision
  - atomic-publication
  - supply-chain
related_components:
  - packages/hub/src/dsh/installer.ts
  - packages/hub/src/dsh/process.ts
  - packages/hub/src/dsh/guard.ts
  - packages/hub/src/dsh/managed-home.ts
  - packages/hub/src/dsh/snapshot.ts
---

# Exact installs: preserve ownership and executable integrity across every await

## Context

An exact-version installer is not a single filesystem operation. It acquires coordination, removes residue, runs npm, executes the candidate, copies distribution artifacts and publishes a rename pair. Each await lets the candidate or the published runtime mutate its own filesystem tree. A check performed only before the child cannot prove the tree that is finally accepted.

The managed-home marker proves who owns the home; it does not prove that `runtime/`, the npm cache, the staged entrypoint or the notice files still point into the installer's owned trees. Process exit zero proves only that the leader exited zero, not that its stdio closed naturally or that its descendants are gone.

## Guidance

1. **Make installation a per-home transaction.** Acquire an exclusive token lock before the first residue scan and hold it through staging, publication and cleanup. A contender returns a busy refusal without touching the active candidate. Track the inode created by exclusive open so a failed token write removes only this call's entry. Report unreadable or unremovable owner locks as residue on success or beside the primary refusal; never delete a foreign lock.
2. **Pin both the home and the candidate root across awaits.** Revalidate the managed home after npm and after the version probe, before any pathname access or cleanup. Pin the staging directory's device/inode at creation and recheck it after child completion. If the bound identity changes, report unresolved residue and do not traverse the stale spelling.
3. **Enforce containment at two levels.** The runtime and cache roots must be non-symlink directories inside the managed home. The executable must be a regular file inside the runtime root, with no symbolic-link component between the root and the entrypoint. A canonical path alone is insufficient: an absolute link into the old staging directory can pass containment before rename and dangle after publication.
4. **Verify the probed bytes, not only the path.** Capture the executable's device/inode and a streaming SHA-256 digest immediately before the probe. After a successful probe, recheck root identity, every path component, file identity and digest before accepting the candidate or deleting recovery copies. The published `runtime/` root itself must remain the same non-symlink directory; a probe can otherwise move it behind `runtime.old-*` and leave an alias that cleanup later deletes.
5. **Copy required artifacts after the final child.** A staged `--version` probe can rewrite or remove notice destinations. Re-establish source containment at copy time, reject linked or multi-link destinations, create destinations exclusively, then run the final allowlist. The accepted candidate must contain the copies the distribution contract requires.
6. **Keep process and output proof fail closed.** An unconfirmed descendant tree, forced stdio or stdout overflow is a failure even when the leader exits zero. Preserve the pre-reclaim tree state sampled in the leader's exit event: a group that outlived its leader remains a failure even after the reclaim killed it, so the verdict never depends on the kill succeeding and a finite-lived or inherited-pipe descendant cannot be sampled away. Signal only a currently non-gone group, and keep a deadline's timeout classification when the reclaim confirmed the tree gone: survivor evidence forbids accepting the result, not reporting why the leader stopped. npm stdout can be counted without retention; capture consumers should decode only when they read the result, so refusal paths do not allocate unused strings.
7. **Publish one atomic unit and preserve recovery data.** Move the previous `runtime/` aside, rename the verified candidate into place and roll back on failure. Never treat `runtime.old-*` as disposable residue. When an active runtime already matches the pin, probe it before judging leftovers so a healthy installation can recover without npm.
8. **Test effect boundaries, not host accidents.** Inject lock reads, directory listings, probes, child runs, renames and removals. Permission bits and short real-child deadlines make regressions depend on UID or scheduler load; a deterministic seam should fail only when the behavior under test regresses.

## Why This Matters

Path identity, directory identity, file content and process lifetime are separate facts. Preserving only one can accept a symlinked runtime root, publish a dangling entrypoint, delete the only usable recovery copy or report success after a child escaped supervision. The safe acceptance point is after the last await and immediately before publication or recovery cleanup, with every owned root and the probed bytes revalidated.

## When to Apply

- Installing or updating a pinned CLI, server or native runtime inside an application-owned directory.
- Running a version or health probe whose child can write into the tree being verified.
- Publishing with rename pairs while preserving a previous runtime for rollback.
- Coordinating multiple application processes that can target the same home.

## Examples

### Before

```ts
const identity = statSync(executable);
await probe(executable);
if (version === PIN) {
  removeSync(oldRuntime);
  return satisfied(executable);
}
```

The probe can move the runtime root, replace a path component or rewrite the file in place while preserving the facts checked above.

### After

```ts
const root = ownedDirectoryIdentity(runtimeRoot);
const file = ownedFileIdentity(executable); // regular file, no link components, SHA-256
const version = await probe(executable);
assertSameRoot(runtimeRoot, root);
assertSameFile(executable, file);
copyNoticesAfterProbe();
publishVerifiedCandidate();
```

The same pattern applies to staging: pin the candidate root and entrypoint before the probe, revalidate both after it, then copy notices and publish. Lock cleanup and refusal reporting remain independent of the primary result, so an I/O failure cannot silently strand the next startup.

## Edit history

| Time (ISO-8601) | Seat | Model | Iteration | Scope |
| --- | --- | --- | --- | --- |
| 2026-12-02T16:54:00Z | fullstack-dev | unknown | iter-4 / 12-supervised-dsh-runner | cancellation propagation through process/guard/installer; bounded unverified polling; runner launch and stdin validation |
