# ADR: `factory-exec`, an opaque native boundary for repository mounts, worktrees and `hc` workers

Status: implemented — factory-exec is the closed native boundary for repository, worktree, interactive hc and Herdr operations

Date: 2026-12-25
Depends on: `architecture/2026-12-01-hc-session-isolation-model.md` (A-8), `architecture/2026-12-01-repo-mount-exclusivity.md` (A-24), `rejected/feature/2026-12-01-charter-location-and-ignore-mechanism.md`, `architecture/2026-12-12-foreman-dsh-hc-boundary.md`
Related: [v0.3 Attention Hub and multi-process Mindcore](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) — interactive `hc` `orche` direction and 5-point FS boundary record for future `mindcore-nshm`; `implemented/architecture/2026-12-25-mstar-intent-v1-cross-engine-dispatch.md` — the receiver whose `dispatch` intent reaches a worktree or a worker only through this module

## Problem



## Decision

`apps/desktop/ext/factory-exec` is a pure-Rust native module statically linked into the single Mach-O. It runs blocking work off the main thread, accepts opaque `repoHandle`, `worktreeHandle` and `workerAddr` values, and returns closed error codes without host paths, PIDs or raw stderr. It exposes no general `exec`, arbitrary file I/O or `sh -c` path.

Repository and worktree paths are canonicalized and fenced to the anchor derived from the handle. `attachRepo` verifies the Git root and `.mstar/` ignore rule; `rehydrateRepos` marks missing or invalid entries stale without blocking startup. Worktree creation records identity and lock, checks the base HEAD, and refuses destructive removal on any identity, registration or branch mismatch.

Worker operations go through `hc`. `runSession` launches interactive `hc --keep orche` supervision; the one-shot `runWorker` API is retired. The closed profile whitelist, atomic seven-key labels, Rust `herdr.*` refusal and live-label checks before send/read/kill remain mandatory. `probeHcVersion` fails closed on an absent, unsupported or schema-incomplete `hc`; its floor is owned by `MIN_HC_VERSION` in Rust.

External `git` and `hc` calls receive enriched paths and bounded timeouts, run in their own process groups, and clean up descendants on timeout or parent exit. Output bounds report `OUTPUT_TRUNCATED` rather than presenting partial output as complete. Read-only `list_all_hc_terminals`, `herdr_focus` and `list_herdr_templates` support observation, takeover and template loading. JavaScript capabilities do not widen: filesystem access stays under `${dataDir}`, with no `HC_SESSION`/`HC_SOCKET` script input and no credential reads.

## Alternatives considered



## Consequences

The module gives the script runtime narrowly scoped access to repositories and `hc` without granting a shell or widening filesystem roots. Closed validation, path fencing, bounded output and process-group cleanup make failures explicit and limit collateral damage.

`hc` remains a hard external dependency. Label trust is still a same-UID discipline, and canonicalization must be repeated at each call to bound symlink races.

Worktree removal is destructive by design and therefore requires identity, registration and branch checks. Reconciliation automation, residue-cleanup UI, commit/push/PR automation and full dispatch-attempt fencing remain outside this boundary's delivered scope.
