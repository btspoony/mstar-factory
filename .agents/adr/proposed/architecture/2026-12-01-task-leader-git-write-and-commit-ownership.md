# ADR: Task Leader has no `.git` write permission; commit ownership sits with the gate

Status: proposed — decided, but the Codex `.git` read-only behaviour is a documentation inference until the Phase 0 measurement runs
Date: 2026-12-01
Constrains: `proposed/process/2026-12-01-inspector-position-in-pipeline.md` (A-17)

## Problem

The PRD never says who commits a cell's work. The three CLI hosts answer the question differently: Codex `workspace-write` makes `.git` read-only, including the pointer target under `.git/worktrees/<id>` for a linked worktree, so `git add` and `git commit` are expected to fail; OMP and OpenCode do not block `.git` writes at all. Left undecided, the production line has two different audit objects depending on the host — the working tree on Codex, the commit history elsewhere — and an agent that can commit can shape that history so unfinished work looks finished.

Deterministic state must come from a process exit code, not from an agent's account of what it did; an agent-authored commit history is exactly an agent's account.

## Proposal

- The agent never commits. No cell process runs `git add` or `git commit`; no cell holds `git` write credentials.
- After the agent process exits, deterministic code commits: either the gate-session, after it has captured its before/after evidence, or the Foreman's side. The commit is `git add -A && git commit` over the working tree the agent left, with the user's configured identity as author.
- The audit object is therefore the working tree the agent left, identical on all three hosts. The gate captures `git status --porcelain=v2` before and after the agent run; that pair is the record of what the cell changed.
- Committing is not editing business code, so the Foreman prohibition on file writes and shell (see `proposed/architecture/2026-12-01-foreman-no-shell-boundary.md`, A-10) stands: the Foreman-side commit runs as deterministic code, not as an LLM turn.
- Codex `.git` read-only is treated as the expected failure and verified in Phase 0; if it turns out not to hold, the agent still does not commit — the rule is the factory's, not the sandbox's.
- The commit carries the `dispatch_id` of the dispatch attempt it seals — a `Factory-Dispatch-Id` trailer in the commit message, in the form `proposed/architecture/2026-12-02-work-order-dispatch-reliability.md` defines. In Phase 0 the trailer is written and nothing compares it, as that record assigns; from Phase 1 the commit step also refuses to run when the id is not the open attempt of its cell: the open attempt is read from the factory's dispatch record, never from the agent's report, and an expired id leaves the worktree uncommitted with a named refusal.

## Alternatives considered

- **The agent commits inside the cell.** Works on OMP and OpenCode today; Codex would need elevation that widens the sandbox. Rejected because it makes the audit object host-dependent and lets the agent decide what the history looks like; the gate would then audit a history the auditee wrote.
- **The human commits after reviewing the cell.** Keeps the agent out of `.git` but puts a mandatory human step on every cell, which contradicts the production-line premise that cells complete without a human in the loop between `READY_TO_SHIP` and the inspector.

## Acceptance criteria

- No cell process holds `git` write credentials; the gate captures `git status --porcelain=v2` before and after the agent run on every host.
- The commit's author is the user's configured identity, never the agent's.
- On Codex the agent run completes end to end without any `.git` write; the Phase 0 measurement records the observed behaviour of `git add` / `git commit` under `workspace-write`.
- The commit is created only after the agent process has exited; no commit exists whose timestamp precedes the agent's exit.
- From Phase 0 every deterministic commit carries a `Factory-Dispatch-Id` trailer. From Phase 1 that trailer equals the open attempt of its cell at commit time, and a commit whose attempt has been superseded is refused with a named refusal and the worktree is left intact (see `proposed/architecture/2026-12-02-work-order-dispatch-reliability.md`).

## Risks

- One commit per cell loses granular history. Accepted: the gate's before/after `--porcelain=v2` pair is the record; the commit is a checkpoint, not a narrative.
- If the deterministic commit fails (hooks, identity not configured), the cell's work sits uncommitted in the worktree. The failure is a gate failure with the working tree preserved, not a retry by the agent.
- A-17 (`proposed/process/2026-12-01-inspector-position-in-pipeline.md`) depends on this record: push and PR creation happen after `READY_TO_SHIP` from the commit this record creates.
