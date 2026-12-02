# ADR: Work-order dispatch reliability — the intent log as transactional outbox, dispatch attempts fenced by id

Status: proposed — decided; the outbox half awaits the intent log's first implementation in Phase 0, and the fencing half lands in Phase 1 with Fresh-Context Relay
Date: 2026-12-02
Depends on: proposed/architecture/2026-12-01-foreman-tool-carrier.md (A-7), proposed/architecture/2026-12-01-hc-session-isolation-model.md (A-8), proposed/architecture/2026-12-01-factory-sleep-semantics.md (A-18)
Constrains: proposed/architecture/2026-12-01-task-leader-git-write-and-commit-ownership.md (A-13), proposed/process/2026-12-01-inspector-position-in-pipeline.md (A-17), proposed/architecture/2026-12-02-cell-session-continuity.md

## Problem

`factory_intent_log` is the factory's write-ahead record. An intent row is committed before the side effect it names (A-7); it is the address book reconciliation checks against (A-8); it proves the foreman sent nothing during a takeover (`proposed/process/2026-12-01-human-takeover-as-factory-state.md`, A-9) and that no foreman turn wrote a merge or push intent (`proposed/architecture/2026-12-01-foreman-no-shell-boundary.md`, A-10); it is part of the gate evidence the factory consumes (`proposed/architecture/2026-12-01-factory-and-harness-lifecycle-authority.md`, A-12) and the audit record of every foreman turn (`proposed/architecture/2026-12-01-foreman-dsh-embedding-channel.md`, A-6); and a factory may sleep only while it holds no pending intent (A-18). Seven records lean on it. None says who advances a pending intent after a crash.

The PRD defines the table — `intent_type` in `create_worktree | spawn_hc_session | mindcore_settle | teardown_cell`, `state` in `pending | committed | rolled_back` — and one recovery sentence: before opening a cell or starting a session write the intent log, and after a restart reconcile only the resources carrying this factory's label. Reconciliation is a set comparison, not a re-execution. A factory that crashes after committing `spawn_hc_session` and before `terminal.run` restarts with a work order in `DELIVERING`, a pending row, no cell process, and no record that says whether that row may run. The PRD writes crash recovery as if the table provided it; a table provides storage.

The fencing that exists is resource-level, not task-level. A-23 gives every slot and port-slice lease a monotonic `epoch`, and A-22 has the node check its epoch before any side effect a lease protects (`proposed/architecture/2026-12-01-slot-and-port-lease-carrier.md`, `proposed/architecture/2026-12-01-node-lifecycle-without-hub.md`). Neither knows about a work order: no identifier names one dispatch of a cell, so when a cell is re-dispatched — a timed-out leader replaced, a relay, several cells racing in `compete-and-pick` — the gate cannot tell which leader's evidence belongs to the current attempt. The branch namespace and worktree lock of `proposed/architecture/2026-12-01-repo-mount-exclusivity.md` (A-24) isolate directories; they do not answer "which attempt".

Two records pull against the replay a fix needs. A-8 rules that the reconciliation symmetric difference "is reported, never acted on"; A-18 makes a pending intent block sleep. Until a line says which pending intents may run after a restart and which only raise an alarm, a replay loop either violates A-8 or leaves A-18's precondition unreachable.

Deterministic state comes only from a protocol message or a process exit code: whether a dispatch happened is read from `git worktree list --porcelain` and from `terminal.list{labels:{cell_id}}`, never from the foreman's account of it.

## Proposal

**The intent log is the transactional outbox for cell dispatch.** `cell_provision_and_dispatch` commits, in one `notepad.sqlite` transaction, the state change the dispatch causes — the order's `OrderLifecycleStatus`, the new `cell_lineage` entry with `outcome: "active"`, the `active_cells` entry — and the dispatch intents: one `create_worktree` row and one `spawn_hc_session` row, both `pending`, each with its own `idempotency_key`. Side effects run only after that commit. A background replay loop, part of the reflex arc the PRD already runs without a model, scans for `pending` dispatch intents and executes them, and runs once at every factory start before the reconciliation pass of A-18's wake level L2.

**One line between replay and report.** An intent is replayable when its side effect is a creation the factory can test for over a protocol — the resource either exists, and the row becomes `committed`, or it does not, and the factory creates it. That holds for the two dispatch intents only. Every other pending intent — `mindcore_settle`, `teardown_cell`, the `TAKING_OVER` enter and leave entries of A-9 — is reported with `ESCALATE_ALARM` and blocks sleep; the loop never executes it. Reconciliation is unchanged: the symmetric difference of A-8 is still reported, never acted on, and a dispatch replay never touches a resource the intent log does not address.

**Idempotency key (Phase 0).** Every dispatch intent carries an `idempotency_key`, unique over `factory_intent_log`, composed of two parts: the dispatch request and the row's `intent_type` — `idempotency_key = (dispatch request, intent_type)`. One dispatch therefore writes two distinct keys, one per intent row, and both rows insert inside the mandated transaction. A redelivered `wakeId` (A-6), a foreman retry or a double hotline click is the same dispatch request, so it recomputes the same two keys: the unique constraint refuses each second insert, and the state of the first rows decides whether anything runs. Execution is check-before-do: the loop reads the worktree list and the terminal list by `cell_id` label first, and a resource that already exists turns the row `committed` without a second side effect. This is the second half of at-least-once delivery — a crash between `terminal.run` and the `committed` write is corrected by the check, not by a duplicate cell.

**Outbox states.** A replayed intent ends `committed` on success. A permanent failure (`git worktree add` refused, the namespace check of A-24 failing) ends `rolled_back` with `ESCALATE_ALARM`; in Phase 0 a human re-dispatches, from Phase 1 the order is re-dispatched as a new attempt. A transient failure (the `hc` core unavailable, for which A-8 already queues) leaves the row `pending` for the next tick under a bounded backoff.

**Dispatch attempts (Phase 0 mints the id; Phase 1 fences).** A logical work order is separated from its dispatch attempts. `dispatch_attempt` holds one row per attempt — `{dispatch_id, order_id, cell_id, attempt_no, state, minted_at}`, unique on `(order_id, cell_id, attempt_no)` — and `dispatch_id` is `<order_id>/<cell_id>/<attempt_no>`. Every re-dispatch mints the next `attempt_no` and marks the previous attempt `expired` before the new leader session starts; the open attempt of a cell is its highest `attempt_no`. Phase 0 mints exactly one attempt per cell — `quick-fix` is one cell, one leader, one dispatch, so nothing is ever superseded — and the id already travels with every later artefact: a `Factory-Dispatch-Id` trailer on the deterministic commit (A-13), a `dispatch_id` field in the gate evidence, and through the head commit into the PR (A-17). Phase 1 adds the comparison: the gate, the commit step and `push_branch` / `open_pr` refuse any artefact whose `dispatch_id` is not the open attempt of its cell. A leader that wakes after its attempt expired can still write into the worktree; what it cannot do is have its evidence accepted, its tree committed or a PR opened. The first real case is Fresh-Context Relay (`proposed/architecture/2026-12-02-cell-session-continuity.md`). The second is `compete-and-pick`: every racing cell's dispatch is open until the owner picks, the pick expires the others, and only the picked dispatch's evidence advances the order, is committed and gets a PR.

No dependency enforces any of this: SQLite provides the transaction, git and `hc` provide the existence checks, and the ordering, the key, the line and the refusal are factory code. The carriers are named in the acceptance criteria.

## Alternatives considered

- **Audit-only intent log; recovery by human reconciliation through the hotline (the PRD as written).** No code beyond the log. But every crash between the intent and its side effect leaves a work order with no cell until a human reads the alarm and re-dispatches by hand, and without a replay loop a pending intent makes A-18's sleep precondition unreachable until that human acts. Phase 0's single factory can absorb this; Phase 1's exit criterion — one factory's crash leaves the other running — cannot. Lost.
- **An external queue as the dispatch outbox: a broker, or the Hub's `hub-state.sqlite`.** A durable queue with delivery semantics the factory would not have to write. But the pending rows already are the queue; a second store adds a second writer and a second thing to reconcile; and it makes the factory's own recovery depend on the Hub, which A-12 forbids — the factory consumes only its own evidence — and which A-22 makes unavailable exactly when the Hub is down. Lost.
- **Replay every pending intent, not only the two dispatch intents.** One rule and no line to defend. But `teardown_cell` replayed after a relay kills the cell the new leader now owns; `mindcore_settle` is idempotent only if Mindcore says so, which is not the factory's to assert; a replayed `TAKING_OVER` entry corrupts the per-cell state machine of A-9. Each of the three lacks the create-or-exists property the line is built on. Lost.
- **Let reconciliation act: auto-create the missing side of A-8's symmetric difference.** No second loop. But the difference has two sides, and the other side — a labelled terminal absent from the log — is exactly the auto-kill A-8 forbids, because a same-UID process can rewrite labels. A set comparison carries neither an idempotency key nor an attempt order. Lost: two opposite policies do not fit one rule.
- **No task-level fence; rely on the branch namespace and worktree lock of A-24.** No new identifier. But those isolate directories, not attempts: a relay puts two leaders in one worktree, and `compete-and-pick` yields one branch and one gate result per racing cell with no field that says which the owner picked. Lost: structural isolation answers "which directory", fencing answers "which attempt".
- **Land the fencing comparison in Phase 0 together with the outbox.** One batch, one promotion. But the comparison, the expiry rule and their tests exercise a re-dispatch that `quick-fix` cannot produce; the id is minted in Phase 0 so the schema is written once and the commit already carries it, and the comparison arrives with the first mechanism that supersedes an attempt. Lost on sequencing, not on design.

## Acceptance criteria

**Phase 0 — the outbox and the key**

- `cell_provision_and_dispatch` commits the `OrderLifecycleStatus` change, the `cell_lineage` entry, the `active_cells` entry and both dispatch intents in one `notepad.sqlite` transaction; a crash injected between the commit and the first side effect leaves the two rows `pending` and no half-written Notepad.
- On the next factory start the replay loop executes the pending dispatch intents; the outcome is one worktree and one `hc` session carrying the `cell_id` label — not two — and both rows read `committed`.
- The same dispatch requested twice (a redelivered `wakeId`, a foreman retry, a double hotline click) writes two rows per dispatch and one row per `idempotency_key`: the repeated request recomputes both `(dispatch request, intent_type)` keys, each second insert is refused by the unique constraint, and nothing runs twice.
- A crash injected between `terminal.run` and the `committed` write is corrected on restart by the existence check: no second session is spawned and the row becomes `committed`.
- A permanent execution failure ends `rolled_back` with `ESCALATE_ALARM`; a transient one stays `pending` and is retried on the next tick under the bounded backoff.
- A pending `mindcore_settle`, `teardown_cell` or `TAKING_OVER` entry is never executed by the loop; it raises `ESCALATE_ALARM` and a sleep request is refused.
- Reconciliation is A-8's unchanged: the symmetric difference raises `ESCALATE_ALARM` and nothing is killed.
- Every Phase 0 cell has one `dispatch_attempt` row and one `dispatch_id`; the gate evidence carries it as a `dispatch_id` field and the deterministic commit carries it as a `Factory-Dispatch-Id` trailer.

**Phase 1 — the fence**

- `cell_relay_leader` mints a new attempt and marks the previous one `expired` before the new leader session starts; the session map of `proposed/architecture/2026-12-02-cell-session-continuity.md` keys the new session by the new `dispatch_id`.
- Gate evidence, a deterministic commit and a `push_branch` / `open_pr` step whose `dispatch_id` is not the open attempt of its cell are refused with a named refusal: the gate exits non-zero, no commit is created, no PR is opened.
- A leader that wakes after its attempt expired cannot advance `OrderLifecycleStatus`, whatever it reports.
- In `compete-and-pick` only the picked cell's `dispatch_id` advances the order, is committed and gets a PR; the other cells' gate results are stored as comparison input.

**Discipline carriers**

- Transactional ordering — no dependency enforces it; the carrier is the single transaction in `cell_provision_and_dispatch`, tested by the crash injection above.
- Idempotency — carried by the unique constraint on `idempotency_key` plus the protocol existence check before each side effect.
- The replay/report line — carried by the loop's `intent_type` allow-list (`create_worktree`, `spawn_hc_session`), asserted by the pending-non-dispatch test.
- The fence — carried by the open-attempt comparison at the three points that produce artefacts (gate, commit, push), each with its own refusal test.

## Risks

- Delivery is at-least-once: the loop may run a side effect that already happened. Borne by check-before-do over the two protocols; a resource the factory cannot test for over a protocol is not replayable, which is why the line sits where it does.
- A pending intent left by a transient failure blocks sleep until the dependency returns. Intended: a factory with an unfinished dispatch has something to lose.
- Phase 0 carries `dispatch_id` on every artefact with no code that compares it, so a reader may take its presence for fencing. The status line and this record say which half lands when; the comparison is Phase 1 code.
- Between Phase 0 and the Phase 1 half no attempt is ever superseded, so no gap is open. From the first relay on, an unfenced artefact path would accept an expired leader's evidence, which is why the relay waits for both halves (see the continuity record).
- Non-dispatch pending intents still need a human. Accepted: they are few, each is an alarm that names its intent row, and acting on them automatically is what A-8 forbids.
- The loop runs in the reflex arc with no model in the path, so a bug dispatches without a decision. Borne by the rule that only a `pending` row of an allow-listed type ever runs, and by the transaction test — a row that was never committed cannot be scanned.
- Measurement (Phase 1, beside A-18's L2 wake path): replay-pass duration on a factory that restarts with pending dispatch intents.
