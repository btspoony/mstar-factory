# ADR: Task Leader has no `.git` write permission; commit ownership sits with the gate

Status: proposed — decided and measured on 2026-12-25: the Codex `.git` read-only behaviour holds only under a sandbox that cannot escalate, and the host default `approval_policy="on-request"` with `approvals_reviewer="auto_review"` commits under both `workspace-write` and `DenyAll`, so Factory enforces the rule itself by base HEAD; that check is implemented, while the deterministic commit, push and PR steps and full `dispatch_id` fencing are still unbuilt
Date: 2026-12-01
Constrains: `archived/process/2026-12-01-inspector-position-in-pipeline.md` (A-17)
Related: `implemented/architecture/2026-12-25-factory-exec-opaque-native-boundary.md` — the module Factory reads a worktree's HEAD through

## Problem

The PRD never says who commits a cell's work. The three CLI hosts answer the question differently. Codex was expected to make `.git` read-only under `workspace-write`, including the pointer target under `.git/worktrees/<id>` for a linked worktree, so that `git add` and `git commit` would fail; the 2026-12-25 measurement replaced that inference with two facts. Under a pure `workspace-write` sandbox with `approval_policy="never"` the inference holds: `git add` fails creating `index.lock` with `Operation not permitted` (exit 128) and no commit exists. Under the host default `approval_policy="on-request"` with `approvals_reviewer="auto_review"` it does not: Codex retries the refused command with elevated permissions and commits, and both a direct `codex exec` and an `agents-hub` session under `PermissionMode::DenyAll` were measured committing. OMP and OpenCode do not block `.git` writes at all. Left undecided, the production line has a different audit object per host and per host configuration — the working tree where a sandbox holds, the commit history wherever the agent can reach it — and an agent that can commit can shape that history so unfinished work looks finished.

Deterministic state must come from a process exit code, not from an agent's account of what it did; an agent-authored commit history is exactly an agent's account.

## Proposal

- The agent never commits. No cell process runs `git add` or `git commit`; no cell holds `git` write credentials.
- After the agent process exits, deterministic code commits: either the gate-session, after it has captured its before/after evidence, or the Foreman's side. The commit is `git add -A && git commit` over the working tree the agent left, with the user's configured identity as author.
- The audit object is therefore the working tree the agent left, identical on all three hosts. The gate captures `git status --porcelain=v2` before and after the agent run; that pair is the record of what the cell changed.
- Committing is not editing business code, so the Foreman prohibition on file writes and shell (see `proposed/architecture/2026-12-01-foreman-no-shell-boundary.md`, A-10) stands: the Foreman-side commit runs as deterministic code, not as an LLM turn.
- Sandbox and permission mode are never the commit barrier. The 2026-12-25 measurement replaces the earlier inference: under `workspace-write` with `approval_policy="never"`, `git add` fails with `Operation not permitted` (exit 128, no commit); under the host default `approval_policy="on-request"` with `approvals_reviewer="auto_review"`, both a direct `codex exec` and an `agents-hub` session under `PermissionMode::DenyAll` auto-escalate and commit successfully. The host's reviewer approves the escalation without a request reaching the `agents-hub` approval callback, so `DenyAll` has nothing to decline.
- The factory enforces this record deterministically instead. Before a worker is dispatched, Factory records the base HEAD of the cell's worktree through `factory-exec`; when the worker exits, deterministic code reads the HEAD again. An unchanged HEAD is the only accepted state. A changed HEAD means the agent committed: it raises `ESCALATE_ALARM` with code `BASE_HEAD_CHANGED`, and the gate rejects or flags the delta, so no commit an agent authored is taken as the cell's work or sealed by the deterministic commit.
- Disabling the auto-escalation is an optional hardening, never assumed: fixing the Codex approval policy (`approval_policy="never"`, or turning off `approvals_reviewer` auto-escalation), or pinning it on the `agents-hub` side, narrows the window and does not replace the base-HEAD check.
- The commit carries the `dispatch_id` of the dispatch attempt it seals — a `Factory-Dispatch-Id` trailer in the commit message, in the form `proposed/architecture/2026-12-02-work-order-dispatch-reliability.md` defines. In Phase 0 the trailer is written and nothing compares it, as that record assigns; from Phase 1 the commit step also refuses to run when the id is not the open attempt of its cell: the open attempt is read from the factory's dispatch record, never from the agent's report, and an expired id leaves the worktree uncommitted with a named refusal.
- The worker terminal that runs the cell carries the closed seven-key label set — `factory_id`, `order_id`, `cell_id`, `dispatch_id`, `session_role`, `attempt_no`, `owner_app` — at creation, as `implemented/architecture/2026-12-01-hc-session-isolation-model.md` defines it: `dispatch_id` is `<order_id>/<cell_id>/<attempt_no>`; `session_role` is one of `worker`, `gate`, `inspector`; `attempt_no` is a decimal integer that matches the `dispatch_id` suffix; `owner_app` is injected as `"mstar-factory"` and never taken from caller input. Its `dispatch_id` is the id the trailer carries, so the terminal that did the work and the commit that seals it name the same attempt. `factory-exec` writes the set and, because `hc` does not enforce the prefix rule, rejects every `herdr.`-prefixed or unknown key in Rust, with `LABEL_INVALID`, before it calls `hc`.

## Alternatives considered

- **The agent commits inside the cell.** Works on OMP and OpenCode today; Codex would need elevation that widens the sandbox. Rejected because it makes the audit object host-dependent and lets the agent decide what the history looks like; the gate would then audit a history the auditee wrote.
- **The human commits after reviewing the cell.** Keeps the agent out of `.git` but puts a mandatory human step on every cell, which contradicts the production-line premise that cells complete without a human in the loop between `READY_TO_SHIP` and the inspector.

## Acceptance criteria

- No cell process holds `git` write credentials; the gate captures `git status --porcelain=v2` before and after the agent run on every host.
- The commit's author is the user's configured identity, never the agent's.
- Every dispatch records the worker's base HEAD before the worker starts, and a HEAD that differs after the worker exits raises `BASE_HEAD_CHANGED`: the gate rejects or flags the delta and the deterministic commit does not seal it. This holds on a host whose Codex uses `approval_policy="on-request"` with `approvals_reviewer="auto_review"` as well as on one that does not; no criterion relies on `workspace-write` or `DenyAll` preventing a commit.
- The commit is created only after the agent process has exited; no commit exists whose timestamp precedes the agent's exit.
- From Phase 0 every deterministic commit carries a `Factory-Dispatch-Id` trailer. From Phase 1 that trailer equals the open attempt of its cell at commit time, and a commit whose attempt has been superseded is refused with a named refusal and the worktree is left intact (see `proposed/architecture/2026-12-02-work-order-dispatch-reliability.md`).
- Every worker terminal carries the closed seven-key label set — `factory_id`, `order_id`, `cell_id`, `dispatch_id`, `session_role`, `attempt_no`, `owner_app` — at creation, and its `dispatch_id` equals the `Factory-Dispatch-Id` of the deterministic commit; a `herdr.`-prefixed or unknown key handed to `factory-exec` is refused with `LABEL_INVALID` before `hc` is called.

## Risks

- One commit per cell loses granular history. Accepted: the gate's before/after `--porcelain=v2` pair is the record; the commit is a checkpoint, not a narrative.
- If the deterministic commit fails (hooks, identity not configured), the cell's work sits uncommitted in the worktree. The failure is a gate failure with the working tree preserved, not a retry by the agent.
- The host approval policy is not the factory's to set. On a host whose Codex uses `on-request` with `auto_review`, a sandbox refusal is retried with elevated permissions and succeeds under `workspace-write` and `DenyAll` alike; the base-HEAD check is what catches the commit, and the optional policy fix only narrows the window.
- A-17 (`archived/process/2026-12-01-inspector-position-in-pipeline.md`) depends on this record: push and PR creation happen after `READY_TO_SHIP` from the commit this record creates.
