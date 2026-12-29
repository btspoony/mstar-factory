# ADR: Charter lands in `.mstar/runtime/charter.md` and stays out of the diff through the harness gitignore

Status: proposed — decided, but the `!.mstar/factory.yaml` exception is not yet written into any mounted repository and the Phase 1 `clarifications[]` exchange is unbuilt. The single-process NSH cutover landed with PR #108/#109/#112 (`mstar-store` sole application SQLite writer, `agents-hub-nshm` in-process, Rust crates `updater-native` and `mstar-store`, generic `intent-log.ts` landed); the retired `factory-mcp` stdio carrier is deleted, so no model-callable tool carrier exists in the current runtime. v0.8 status note: the responsibility boundary is carried by `HC + mstar-harness` (HC: multi-machine terminals, parent-child attachment, labels, message channel; mstar-harness: task books, plan breakdown, worktree, checkpoints, pm/mgr/drt dispatch, commits and PRs); commit gating belongs to mstar-harness. The original decision text below is preserved for lineage.
Date: 2026-12-01

## Cutover status

**Landed with PR #108/#109/#112:** the single-process NSH runtime with `mstar-store` as sole application SQLite writer, `agents-hub-nshm` linked in-process, `updater-native` and `mstar-store` as the application's Rust nshm crates, the pure-domain Hub core mounted by `apps/desktop/src/single-process-hub.ts`, and the generic `packages/node/src/workspace/intent-log.ts` primitive. The retired `factory-mcp` stdio carrier and `factory-carrier-plugin` are deleted; real-time model-callable tools are deferred to a separate future carrier ADR.

**Still pending:** the `!.mstar/factory.yaml` exception in mounted repositories, the provisioner pre-cell gitignore check and setup evidence, and the Phase 1 `clarifications[]` section plus its factory-controlled `charter_upsert_and_lock` upsert path.

## Problem

The PRD writes the charter into a "worktree-specific `$GIT_DIR/info/exclude`". That file does not exist: in a linked worktree `$GIT_DIR` is `.git/worktrees/<id>`, and git reads `$GIT_COMMON_DIR/info/exclude` — the main worktree's file, shared by every worktree (verified). The charter must be readable by the Task Leader, must not appear in the diff, and must sit inside the readable workspace of a Codex `workspace-write` sandbox. Without a decision every newly mounted repository reopens the question and someone retries the exclude file.

The PRD stated a property (worktree-local ignore) as if git provided the mechanism; it provides only a repository-wide one. The property survives; the mechanism is the factory's.

## Proposal

- The charter, and the frozen hand-over package with it, land in the worktree at `.mstar/runtime/charter.md`.
- The mechanism that keeps it out of the diff is the harness gitignore the repository already adopted: `.mstar/**`. The provisioner checks that the repository's `.gitignore` covers `.mstar/` before running any `setup_commands`, and refuses to open a cell otherwise. No exclude file is written.
- The "worktree-specific `$GIT_DIR/info/exclude`" wording is removed from the PRD.
- `.mstar/factory.yaml`, the repository-level provisioning protocol, is tracked. The repository's `.gitignore` carries an explicit `!.mstar/factory.yaml` exception under the `.mstar/**` rule. Once that exception exists the harness treats the `.gitignore` as author-owned and stops appending its own `.mstar` rule.
- Provisioning is resolved repository-level first, factory-level override second: `.mstar/factory.yaml` is the protocol every factory mounting the repository shares, and a factory's own configuration may override individual keys, never replace the file.
- The discipline that carries "the charter never enters the diff" is the provisioner's pre-cell gitignore check, recorded in the cell's setup evidence.
- Phase 0 has no cell-to-foreman question path. A cell that meets an ambiguity in the charter decides it, records the decision in its own output and proceeds; a wrong decision is refused by the gate, and the repair order that follows is the correction. The gate's refusal is the loop, and its price — one spent round — is accepted because a `quick-fix` charter is small enough to make the case rare.
- From Phase 1, with the `standard-feature` line, the charter carries a `clarifications[]` section. The cell writes an entry into `.mstar/runtime/charter.md` inside the checkout — the question, whether it blocks the cell, and the turn that asked it — and ends its turn when the question blocks. The foreman never reads or writes that file: the factory reads the section when it assembles the foreman's next turn input and presents the unanswered entries there, and the foreman's answer reaches the file through Factory's own controlled entry point — the factory code path behind `charter_upsert_and_lock`, called with the entry id and the answer; the upsert updates that entry and leaves the charter's lock state unchanged. No model-callable tool carrier exists in the current runtime: the former `factory-mcp` stdio carrier is retired and deleted, and exposing any model-callable upsert tool requires a separate future carrier ADR preserving multi-Harness compatibility and the single-Mach-O bundle. The cell reads the answer on its next turn. The exchange is asynchronous through the file: no synchronous call, no live channel, and the foreman is not a relay between a cell and anything else — it answers as the orchestrator through Factory-controlled interfaces, or not at all.

## Alternatives considered

- **Write the charter to `$GIT_DIR/info/exclude` (the PRD's text).** Rejected because the file is shared by every worktree of the repository, so one cell's exclude would hide the charter in every other worktree too, and because it is a write into the main worktree's `.git` from inside a cell — which Codex `workspace-write` makes read-only.
- **Factory directory plus a symlink into the worktree.** Keeps the charter physically outside the repository; rejected because Codex sandbox behaviour on reading through a symlink that leaves the workspace is unverified, and an unreadable charter is a cell that cannot start.
- **`extensions.worktreeConfig` plus a per-worktree `core.excludesFile`.** Genuinely worktree-specific, which is what the PRD wanted. Rejected because it changes repository-global config from inside a cell and only affects git commands — the file would still show up in any tool that is not git.
- **Leave `.mstar/factory.yaml` untracked.** Rejected because it is the provisioning protocol that every factory mounting the same repository must share; an untracked file would be recreated per worktree and drift between them.
- **A synchronous question round-trip through the foreman (Phase 0).** The cell asks, the foreman answers, the cell continues — the shortest latency. Rejected for Phase 0: it needs a live channel from a cell process to the foreman session that no record defines; it puts the foreman in the cell's critical path as a relay; and each question would cost a foreman turn, which is an LLM call, against a `quick-fix` charter that is small by design. The gate's refusal already exists and is the loop.
- **A persistent mailbox between cells.** Every cell an addressable recipient with a durable inbox. Rejected: cells are one-charter units that never address each other (`implemented/architecture/2026-12-01-repo-mount-exclusivity.md` defers collaboration to PR merge), so the inbox has no confirmed sender, and the factory would own routing, queueing and wake-up lifecycle for it. A section in the charter answers the one real question — cell to foreman — at the cost of a file write.

## Acceptance criteria

- `git status --porcelain` in the cell shows no charter lines on a harness-gitignored repository.
- The provisioner refuses to open a cell on a repository whose `.gitignore` does not cover `.mstar/`; the refusal is recorded before any `setup_commands` run.
- The charter is readable by the agent under Codex `workspace-write`.
- `.mstar/factory.yaml` is tracked in every mounted repository and its `.gitignore` carries `!.mstar/factory.yaml`.
- From Phase 1 a `standard-feature` charter carries a `clarifications[]` section inside `.mstar/runtime/charter.md`: a cell entry appears in the file with no `terminal.send` from the foreman; the unanswered entries are present in the foreman's next turn input; an answer appears in its entry only after a Factory-controlled `charter_upsert_and_lock` path, and no model-callable tool carrier exists in the current runtime (the retired `factory-mcp` stdio carrier is deleted) or holds a tool that reads or writes the file; the section never enters the diff. In Phase 0 no code path delivers a cell question to the foreman.

## Risks

- Repositories that have not adopted the harness gitignore cannot host cells. Accepted: the refusal is explicit and names the missing rule, so the fix is one `.gitignore` line.
- Adding `!.mstar/factory.yaml` makes the `.gitignore` author-owned to the harness, which then stops maintaining the `.mstar` rule; a future harness change to that rule must be applied by hand in each mounted repository.
- Two factories overriding the same key in `.mstar/factory.yaml` resolve per factory and never touch the file, so the tracked file is the protocol and each factory's override is its own configuration — a reader of the repository alone does not see the effective values.
