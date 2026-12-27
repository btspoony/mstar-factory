# ADR: Repo mount exclusivity

Status: implemented — factories share mounts and use locked namespaced worktrees instead of a repository mutex

Date: 2026-12-01
Depends on: architecture/2026-12-01-factory-and-harness-lifecycle-authority.md

## Problem



## Decision

Any number of factories mount the same local Git repository concurrently. Each mount is a registry row keyed by factory and repository with `declared_paths`; there is no exclusivity column. Per-worktree Git indexes and ref locks make concurrent `git worktree add` safe without a repository mutex.

The native provisioner creates each cell worktree under `../<repo>.worktrees/factory/<factory_id>/<cell_id>` on branch `factory/<factory_id>/<cell_id>`. The branch prefix is derived by the provisioner rather than accepted from caller input. `git worktree add --lock --reason "mstar-factory:<factory_id>/<cell-id>"` protects the worktree from prune and carries ownership; the provisioner records the `(dev, ino, birthtimeMs)` identity and refuses removal when identity, registration or branch does not match.

`factory-exec` canonicalizes and fences every path to the anchor derived from `repoHandle`. It checks that the repository ignores `.mstar/`, writes the gitignored charter only after that check, and reopens existing worktrees by recorded identity after restart. Path declarations remain advisory; conflicts surface at the human merge gate instead of blocking a mount.

The single-process application has no Hub-less mode or separate `unmanaged` log. Factory worktrees remain outside the application's `${dataDir}` filesystem grant and are reachable only through the opaque native boundary.

## Alternatives considered



## Consequences

Shared mounts avoid serializing unrelated factories on one monorepo. Locked namespaced worktrees prevent prune and cross-factory branch collisions, while the native identity checks make destructive removal narrowly scoped.

Path ownership remains advisory, so two factories can edit the same file and pay a merge conflict. That is the accepted trade against hard path locks.

Declared-path conflict warnings and an evidenced `mstar worktree cleanup` report for the factory subtree remain unfinished. The harness-side coordinator rule is owned by `mstar-harness`; Factory does not read or write its store.
