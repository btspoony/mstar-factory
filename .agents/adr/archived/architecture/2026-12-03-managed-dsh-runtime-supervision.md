# ADR: Supervise the managed dsh runtime as an owned process tree

Status: implemented — the Hub owns install, startup, cancellation and teardown across an application-owned home
Archived: 2026-12-24 — superseded by implemented/architecture/2026-12-24-agents-hub-external-brain-runtime.md
Date: 2026-12-03
Superseded by: implemented/architecture/2026-12-24-agents-hub-external-brain-runtime.md

## Problem

The Hub must run a pinned dsh runtime without touching user credential files. A naïve `spawn` per request cannot guarantee that a runtime is the exact pin, that a cancelled startup leaves no listener or process group, or that a failed install does not replace a working runtime. Shelling out to whatever dsh is on `PATH` makes those guarantees impossible and makes failures environment-dependent.

## Decision

The Hub owns a managed home, an exact-version installer and one supervised process-tree path. Installation stages a pinned npm package, validates containment and the version probe, and publishes by atomic rename behind an owner lease. The runtime is launched with an explicit interpreter/executable, allowlisted environment, bounded stdio and a process group; leader exit, tree settlement and cleanup are separate facts. `hub serve` completes runtime preparation and guard validation before opening the lease DB, binding or publishing a token, and owns SIGINT/SIGTERM through cancellation and residue cleanup. Unconfirmed writers and process records are retained as recovery evidence rather than silently deleted.

## Alternatives considered

- **Spawn `dsh` from `PATH` per call.** Rejected: the version and environment are not owned, and no startup gate or teardown proof is possible.
- **Reuse dsh's own supervisor.** Rejected: the Hub still needs to own the listener/token ordering and the application-owned home; two supervisors drift in deadline, signal and descendant behavior.
- **Best-effort cleanup after failures.** Rejected: it can mask the primary failure, delete an unconfirmed writer's tree, or leave a listener or process group alive after cancellation.
- **Treat probe timeout as a version mismatch and reinstall.** Rejected after review: it turns a transient hang into a silent full reinstall; timeout now has a distinct failure code, signal/nonzero deaths are failures rather than a version mismatch, and only a genuine mismatch replaces the runtime.

## Consequences

- Every startup pays a validation and probe cost; a hung runtime is refused and requires operator removal/reinstall rather than automatic replacement.
- The installer carries lease, quarantine and recovery state; an unconfirmed writer stays on disk until an operator resolves it.
- Tests must prove positive leader/child identity, independent absence, no-bind ordering and primary-preserving cleanup; the fixture therefore contains explicit stand-ins and failure-path containment.
- The design is portable across POSIX process groups; Windows process-tree behavior and real pinned runtime/provider behavior remain rollout checks rather than local acceptance evidence.
