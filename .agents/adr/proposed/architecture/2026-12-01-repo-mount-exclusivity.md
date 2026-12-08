# ADR: Repo mount exclusivity

Status: proposed — the shared mount is built and replaces the PRD's exclusive lock: one `mounts` row per factory and repository with no exclusivity column, a second factory landing on the same repository without waiting, and a locked worktree per cell on a derived `factory/<factory_id>/<cell-id>` branch under `../<repo>.worktrees/factory/`; not built are the declared-path conflict warning (nothing compares two factories' `declared_paths`), the standalone `unmanaged` log, and an evidenced `mstar worktree cleanup` report on the factory subtree, and the namespace is enforced by deriving the branch rather than by the refusal this record describes; the harness-side coordinator rule this record leans on is tracked with mstar-harness; the standalone `unmanaged` log it lists as unbuilt has no Hub-less process to run in under `proposed/architecture/2026-12-08-single-process-factory-runtime.md`, so it is dropped rather than built.
Date: 2026-12-01
Depends on: proposed/architecture/2026-12-01-factory-and-harness-lifecycle-authority.md

## Problem

The PRD justifies a repository-level exclusive lock — "the same local Git repository admits one active factory mount at a time" (§2.3.3) — by "`.git/index.lock` contention" from concurrent `git worktree add`. The premise is wrong. `git-worktree` documents that a linked worktree shares "everything except per-worktree files such as HEAD, index, etc."; `index` is per-worktree, so two worktrees never contend on `.git/index.lock`. The lock is a property written as if git needed it, and it costs the PRD its own headline scenario: §2.2's example of a front-end factory and a Rust factory is, in most repositories, one monorepo.

What is real: `git worktree prune` — "you can run git worktree prune in the main or any linked worktree" — and automatic gc can remove another factory's worktree. And worktrees carry no label carrier at all: labels attach only to `hc` terminals, and `hc` / herdr-app have no worktree concept, so multi-factory reconciliation has no ownership record to read. The PRD also places factory worktrees under its own `../.mstar-worktrees` root while the harness convention is `../<repo>.worktrees/<plan-id>-<slug>`; `mstar worktree cleanup` does not know the factory tree exists.

Finally, nothing in git refuses a branch named outside a namespace; enforcement is the factory's own discipline.

## Proposal

**Shared mount, no exclusive lock.** Any number of factories mount the same repository concurrently. Each mount adds a row to the mount registry in `hub-state.sqlite` (`proposed/architecture/2026-12-01-slot-and-port-lease-carrier.md`): `{factory_id, repo_path, worktree_root, declared_paths[]}`. The registry has no exclusivity column.

**Namespace, enforced by the provisioner.** Every branch a factory creates is `factory/<factory_id>/<cell-id>`; every worktree directory name carries the `factory_id`. The provisioner refuses to run `git worktree add` for a branch without the prefix — the refusal is the enforcement, not a later audit.

**Worktree lock.** Worktrees are created with `git worktree add --lock --reason "mstar-factory:<factory_id>/<cell-id>"`. The lock is atomic ("equivalent to git worktree lock after git worktree add, but without a race condition"), protects the worktree from `git worktree prune`, manual and automatic, and the `locked` file doubles as the worktree's ownership carrier — the label git worktrees otherwise lack. Only the factory's own GC removes a factory worktree, and it releases the lock itself.

**One worktree root.** Factory worktrees live under the harness convention, `../<repo>.worktrees/factory/<factory_id>/<cell-id>`, replacing the PRD's `../.mstar-worktrees`, so `mstar worktree cleanup` and the factory's GC see the same tree and neither orphans the other's.

**Path ownership is advisory.** `declared_paths[]` sets each factory's audit scope and drives a conflict warning when two mounted factories declare the same path; it never blocks a mount or a worktree. Overlaps surface as merge conflicts at PR time, where the human merge gate sits (`proposed/process/2026-12-01-inspector-position-in-pipeline.md`).

**Harness root unchanged.** The harness root stays `<git main worktree root>/.mstar`. Each cell's session chooses `lead` or `direct` and registers itself; the factory neither reads nor writes `.mstar/store.db` (`proposed/architecture/2026-12-01-factory-and-harness-lifecycle-authority.md`). The mount registry does not elect a harness coordinator.

**Standalone.** With no Hub there is no registry; under the single-process runtime there is no Hub-less process, so the `unmanaged` log is not built and namespace and lock are the whole rule (`proposed/architecture/2026-12-08-single-process-factory-runtime.md`).

## Alternatives considered

- **Repository-level exclusive lock (PRD as written).** Blocks two factories on one monorepo for a risk that does not exist, and still leaves `prune` / gc unguarded — the lock is released long before a later gc runs. Rejected.
- **A lock held only around `git worktree add`.** The add is already safe: per-worktree `index` and per-ref locks make concurrent adds correct. A narrow lock would add a coordination point protecting nothing. Rejected.
- **Keep `../.mstar-worktrees` and document the coexistence.** Two cleanup regimes that do not know about each other orphan worktrees in both directions. Rejected for one root.
- **The mount registry elects one harness primary PM per repository; other factories dispatch through it.** Would make the factory aware of harness work mode and route every factory's charters through one coordinator. Rejected by `proposed/architecture/2026-12-01-factory-and-harness-lifecycle-authority.md`: the factory is harness-mode-agnostic, and the multi-lead `store.db` risk is handed to mstar-harness.
- **Hard path ownership (a lock per declared path).** Would block a second factory from touching a shared directory in a monorepo — the normal case — for a conflict git already reports at merge time. Rejected; declarations stay advisory.

## Acceptance criteria

- Two factories create worktrees in the same repository concurrently; both succeed; `git worktree list --porcelain` shows both locked with the factory's reason.
- `git worktree prune` run from any worktree removes no factory worktree; `git gc --auto` run from the main worktree removes none either.
- No factory worktree branch lacks the `factory/<factory_id>/` prefix: the provisioner's test shows a request for `feature/x` refused before `git` runs. *(Discipline: namespace enforcement — git does not enforce it; the provisioner is the carrier.)*
- Every factory worktree lives under `../<repo>.worktrees/factory/<factory_id>/`, and `mstar worktree cleanup` run on the repository reports the factory subtree rather than ignoring it.
- A second factory mounting the same repository succeeds without waiting, and the registry row count equals the number of mounts.
- Two factories declaring the same path both receive a conflict warning and both proceed.
- A standalone node creates a locked, namespaced worktree without a registry and logs `unmanaged`.

## Risks

- Shared mount plus harness: several cells each running as `lead` write one control-root `store.db`. This record does not resolve it; it is a recorded risk handed to mstar-harness alongside the dependency named in `proposed/architecture/2026-12-01-factory-and-harness-lifecycle-authority.md`.
- Aligning on the harness root puts factory worktrees where harness cleanup can see them; the factory's GC must be the only remover of its own worktrees and must own the unlock, or the two cleaners race on the same directory.
- Path ownership being advisory means two factories can edit the same file; the cost is a merge conflict at PR time rather than a blocked mount, which is the intended trade.
