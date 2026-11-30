# ADR: Charter lands in `.mstar/runtime/charter.md` and stays out of the diff through the harness gitignore

Status: proposed — decided, but the provisioner check and the `!.mstar/factory.yaml` exception are not yet written into any mounted repository
Date: 2026-12-01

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

## Alternatives considered

- **Write the charter to `$GIT_DIR/info/exclude` (the PRD's text).** Rejected because the file is shared by every worktree of the repository, so one cell's exclude would hide the charter in every other worktree too, and because it is a write into the main worktree's `.git` from inside a cell — which Codex `workspace-write` makes read-only.
- **Factory directory plus a symlink into the worktree.** Keeps the charter physically outside the repository; rejected because Codex sandbox behaviour on reading through a symlink that leaves the workspace is unverified, and an unreadable charter is a cell that cannot start.
- **`extensions.worktreeConfig` plus a per-worktree `core.excludesFile`.** Genuinely worktree-specific, which is what the PRD wanted. Rejected because it changes repository-global config from inside a cell and only affects git commands — the file would still show up in any tool that is not git.
- **Leave `.mstar/factory.yaml` untracked.** Rejected because it is the provisioning protocol that every factory mounting the same repository must share; an untracked file would be recreated per worktree and drift between them.

## Acceptance criteria

- `git status --porcelain` in the cell shows no charter lines on a harness-gitignored repository.
- The provisioner refuses to open a cell on a repository whose `.gitignore` does not cover `.mstar/`; the refusal is recorded before any `setup_commands` run.
- The charter is readable by the agent under Codex `workspace-write`.
- `.mstar/factory.yaml` is tracked in every mounted repository and its `.gitignore` carries `!.mstar/factory.yaml`.

## Risks

- Repositories that have not adopted the harness gitignore cannot host cells. Accepted: the refusal is explicit and names the missing rule, so the fix is one `.gitignore` line.
- Adding `!.mstar/factory.yaml` makes the `.gitignore` author-owned to the harness, which then stops maintaining the `.mstar` rule; a future harness change to that rule must be applied by hand in each mounted repository.
- Two factories overriding the same key in `.mstar/factory.yaml` resolve per factory and never touch the file, so the tracked file is the protocol and each factory's override is its own configuration — a reader of the repository alone does not see the effective values.
