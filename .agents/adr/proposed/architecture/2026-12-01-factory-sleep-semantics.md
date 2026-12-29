# ADR: A factory sleeps only on explicit request, with zero active cells

Status: proposed — v0.4 keeps explicit Factory sleep distinct from automatic idle assistant-session reclaim; the application and `hub_inbox` stay alive, while a Factory sleep transition requires no active cells and no pending intent. The former `requestSleep` implementation path was removed with the dead node pipeline, so the pending-intent gate remains proposed rather than claimed as current code. v0.8 status note: the responsibility boundary is carried by `HC + mstar-harness` (HC: multi-machine terminals, parent-child attachment, labels, message channel; mstar-harness: task books, plan breakdown, worktree, checkpoints, pm/mgr/drt dispatch, commits and PRs); commit gating belongs to mstar-harness. The original decision text below is preserved for lineage.
Date: 2026-12-01
Related: [v0.3 Attention Hub and multi-process Mindcore](../../implemented/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) — automatic idle session reclaim with 0-token Inbox listening; [Use agents-hub as the external brain runtime inside single-process NSH](../../implemented/architecture/2026-12-24-agents-hub-external-brain-runtime.md) (owns external Harness session teardown via `ExternalBrainReclaimProof`) and [single-process factory runtime](../../implemented/architecture/2026-12-08-single-process-factory-runtime.md) (sleep as in-process scheduling while `hc` workers stay external)

## v0.3 Direction Update (2026-12-25)

Under [2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md](../../implemented/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md), distinguish **explicit Factory sleep** from **automatic idle session reclamation**:

- **Automatic idle session reclaim (allowed in v0.3):** When no turn is in flight and the idle bound expires, the Hub may automatically close idle `agents-hub-nshm` external Harness sessions (verifying `ExternalBrainReclaimProof` with `treeState === "gone"`) to free memory and compute while keeping the **single-process NSH application alive** and **0-token `hub_inbox` / `hc events` / `workspace/outbox/` listening active**.
- **Explicit Factory sleep (unchanged precondition):** Transitioning a Factory itself to `sleeping` (halting its line supervision) still requires empty `active_cells` and zero pending intents.
- **No OSC 7501 dependence:** Wake and status transitions continue to rely on explicit user intent, `hc events --json`, and atomic `workspace/outbox/` drops — never OSC 7501 parsing.

The original 2026-12-01 decision text below is preserved for lineage.

## Problem

"Sleep = graceful process exit" and "a 7×24 reflex arc inside the same process that holds the `hc` subscription, watches preview ports and runs timeout timers" cannot both be true. `hc` terminals live in the core, not in the factory process (herdr-app README: "The window arranges terminals. The core runs them. Closing the window leaves them running"), so a factory that exits with live cells leaves terminals, ports and token burn unsupervised, and nobody is left to push `PROTOTYPE_READY`. Phase 1's exit criterion "sleep does not affect the other factory" has no correct definition of sleep to test.

The wake side has the same shape of problem. The PRD writes wake-up through OSC 7501 as if the terminal produced a state the factory could key on, but `unknown` is not an OSC 7501 status, and a sleeping factory has no running terminals, so there is no OSC producer to listen to.

With the Foreman brain running in `agents-hub` external Harness sessions rather than a dsh child owned by a Node Hub, "brain is asleep" has a precise meaning independent of process exit: no live `agents-hub` Foreman session process tree remains for the sleeping factory, and no external Harness child is left running while its timers and worker supervision are paused or stopped.

## Proposal

Sleep is **explicit only** and has one precondition.

- **Precondition**: `active_cells` is empty **and** the intent log holds no pending intent. A sleep request that fails the precondition is refused and logged (it may be downgraded to standby); it is never queued to fire later.
- **Sequence**: drain in-flight turns → cancel and close any remaining `agents-hub` Foreman brain session (awaiting `ReclaimProof` with `tree_exit == Gone`) → checkpoint (SQLite WAL via `mstar-store`) → transition the factory's runtime instance to sleeping. No `agents-hub` brain session or external Harness child process tree remains for that factory, no `hc` terminal labelled with that `factory_id` is left running as a live cell worker, and the other factory's sessions and tasks are unaffected. (In single-process NSH this exits the factory's active runtime tasks and brain residency rather than killing the shared shell process that hosts other factories.)
- **Idle standby** is a separate state: the process stays alive, the `hc` subscription is held, timers run slowed, the reasoning brain is not woken. Standby is where the reflex arc lives; sleep is where it does not.
- **No idle auto-sleep.** The factory never decides on its own to transition to `sleeping`; idle episode reclaim is a separate action that leaves the Factory running.
- **Wake** = a human action (hotline message, pet click) or a timer. Factory/Hub does **not** subscribe to OSC 7501 and does not relay terminal events to sleeping factories; waking is driven by explicit user/timer intent through Factory's state machine, not by terminal output heuristics.
- Factory/Hub records **desired state** (`running` / `sleeping`) and **observed state** separately; a mismatch is reported, never reconciled by guessing.

Wake is layered and measured, not assumed: L0 pet visible (Hub cache) → L1 Notepad readable (one row under WAL via `mstar-store`) → L2 reflex arc ready (`hc` socket, `events.subscribe`, intent reconciliation) → L3 reasoning brain opened on demand through `agents-hub` (`openSession` on the factory's selected external Harness).

## Alternatives considered

- **Sleep at any time; the Hub supervises subscriptions and timeouts on the factory's behalf.** Requires the Hub to interpret cell status, which violates the "Hub has no business state machine" rule. Rejected.
- **Never sleep, only throttle.** Keeps the reflex arc simple but gives up the "OS reclaims 100%" residency reclamation property the PRD promises. Rejected as the only mode; kept as the standby state. Closing `agents-hub` sessions on sleep reclaims the external Harness child memory even though the shell stays alive.
- **Hub subscribes OSC 7501 and forwards wake-ups to sleeping factories.** Under explicit sleep a sleeping factory has no cells and so no OSC events; the subscription would only re-open the door to "sleep with live cells" and touch the Hub rule. Rejected.
- **Idle auto-sleep after N minutes.** Convenient, but an idle moment mid-conversation or mid-patrol is indistinguishable from a finished one, and a wrong auto-sleep loses the resident state the user expected. Rejected.

## Acceptance criteria

- A sleep request with non-empty `active_cells` or with a pending intent is refused and logged; a sleep request meeting the precondition results in `ReclaimProof` (`tree_exit == Gone`) for every `agents-hub` brain session of that factory, no live external Harness brain child process for it, and no live `hc` terminals labelled with that `factory_id`, while other factories keep running.
- No code path transitions a factory to `sleeping` without an explicit request (static check: the sleep transition has exactly one caller, the request handler).
- In standby the `hc` subscription stays established and timer frequency is observably lower than in `running`, and no `agents-hub` brain session is opened by timers.
- Wake L1 (Notepad readable) completes in under 50 ms on the target machine; L2 (`hc` subscription re-established plus one reconciliation pass) and L3 (`agents-hub` session open) are measured and recorded.
- Factory/Hub exposes desired and observed state as two fields; a factory killed without a sleep request shows `running` desired, `absent` observed (and any orphaned brain session discovered after restart is closed with `ReclaimProof` and alarmed, never adopted as a live sleeping state).
- Discipline carrier: the precondition check is a Factory discipline over its own intent log; non-reading of OSC 7501 is a design absence with no code to test, verified by the application having no OSC parser.

## Risks

- Standby still keeps the factory's runtime tasks and timers resident in memory; residency is fully reclaimed (including external Harness processes) only when the user explicitly sleeps. Accepted in exchange for never losing live state.
- A user who expects auto-sleep finds idle factories in standby; the pet shows standby so the state is visible.
- Wake-path readiness beyond L1 is unmeasured; the L2 reconciliation cost on a factory with many historical terminals and L3 `agents-hub` cold session-open latency are measurements of the implementing phase.
- **Sleep leaks external Harness children if only the session handle is dropped.** Reclaiming a Foreman session on sleep must await `close` and verify `ReclaimProof` (`tree_exit == Gone`), and an in-flight turn must be cancelled through `agents-hub` `cancel` before close so no orphaned model child survives sleep. An interrupted session's later continuity is handled by the episode rotation/replay rules of [the timeline ADR](2026-12-03-foreman-continuous-timeline-and-cache-episodes.md) rather than by relying on dsh `--session-id` flags, and sleep drain includes the full `agents-hub` session close budget.
