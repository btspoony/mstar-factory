# ADR: Cell session continuity — repair modes, the dispatch-keyed session map and the Relay Handoff

Status: proposed — decided; the resume and fork capability of the three CLI hosts is unmeasured, and no relay enters a phase before this record is implemented. The single-process NSH cutover landed with PR #108/#109/#112 (`mstar-store` sole application SQLite writer, `agents-hub-nshm` in-process, pure-domain Hub core mounted by `apps/desktop/src/single-process-hub.ts`, generic `intent-log.ts` landed); the session map, `fork_relay`, `crash_resume`, Relay Handoff and the `dispatch_id` fence remain pending.
Date: 2026-12-02
Depends on: proposed/architecture/2026-12-02-work-order-dispatch-reliability.md, rejected/architecture/2026-12-01-foreman-dsh-embedding-channel.md (A-6)

## Cutover status

**Landed with PR #108/#109/#112:** the single-process NSH runtime with `mstar-store` as sole application SQLite writer, `agents-hub-nshm` in-process, the pure-domain Hub core mounted by `apps/desktop/src/single-process-hub.ts`, the generic `packages/node/src/workspace/intent-log.ts` primitive, and `hub.registerAcpAgent()` in the mock-ACP probe (`apps/desktop/src/agents-hub-nshm.probe.test.ts`). The retired `factory-mcp` stdio carrier and standalone Node Hub are deleted; any model-callable `cell_send_repair_order` / `cell_relay_leader` tool requires a future carrier ADR.

**Still pending:** this record in full — `fork_relay`, `crash_resume`, the dispatch-keyed session map in the factory-owned `notepad.sqlite` (`notepad.sqlite` remains a separate factory-owned database, not the application `hub-state.sqlite`), the Relay Handoff file, the `dispatch_id` fence, the host resume/fork capability table, and the version-gated `hc` write surface (`terminal.send`/`terminal.list`).

## Problem

The PRD gives a cell two in-cabin recovery mechanisms and a budget, and nothing else. §6.3 promises "same-cabin same-session rework (Sticky Session Repair)" and "same-cabin leader relay when context degrades (Fresh-Context Relay)", both "under the hard constraint of the factory's `RepairBudgetLineage` two-phase atomic reservation". §7.3 makes the reservation a table whose `mode` is one of `prototype_iter | sticky_repair | fresh_relay`, with `status` in `reserved | consumed | released`, unique on `(order_id, cell_id, round_no)`. §7.5 names the two tools that trigger them, `cell_send_repair_order` and `cell_relay_leader`, and the stage primitive `LEADER_RELAYING`. What the PRD does not say is which event selects which mode, what a crash counts as, where a new leader gets the old one's context, or which native session belongs to which dispatch.

The last two questions have a PRD-shaped hole. `WorkOrderCharter` records cells, not sessions: `cell_lineage[]` carries `cell_id`, `kind`, `parent_cell_id` and `outcome`, and the `hc` labels carry `session_role`. No table maps a cell to the native session a CLI host opened for it, so after a restart the factory can list its terminals but cannot say which one ran the current attempt of `WO-20261130-001`. And the PRD defines no relay hand-off: §7.2 has `prototype_handoff_bundle_path` and §7.5 has `prototype_freeze_handoff`, both for the PROTOTYPE → PRODUCTION step, while a relay — a new leader in the same worktree — is handed the charter and nothing else.

The foreman side is deliberately the opposite. The tracked PRD §5.1 baseline is an ephemeral Short Session per call; `proposed/architecture/2026-12-03-foreman-continuous-timeline-and-cache-episodes.md` proposes instead one continuous append-only timeline owned by the factory, with the reasoning brain in bounded execution episodes whose first input carries a frozen baseline ahead of the turn's own input (replacing PRD §5.1, §6.1). That direction awaits user approval; the pure-domain Archive/Working Set modules and bounded episode service already run in-process over `ExternalBrainPort` on `agents-hub` sessions (PR #108/#109/#112), while write-ahead offloading, cache-hit share and full admitted-history composition remain unbuilt. The timeline direction would work because the Notepad is the foreman's context. A cell's context is not in the Notepad: the files its leader read, the commands it ran and why it made each choice live in the host's native session and nowhere the factory reads (`proposed/architecture/2026-12-01-factory-and-harness-lifecycle-authority.md`, A-12, keeps harness use inside the cell's own session). A-6 decides the foreman's session lifecycle and says nothing about a cell's.

A fresh-context relay gives up two things a native session holds: the provider's prompt cache over the conversation, and every file the leader inspected through tool calls. The PRD prices neither and routes on neither. The hosts do not provide what the PRD's mechanism names assume: the three CLI hosts (`omp`, `opencode`, `codex` in `factory.toml [hosts]`) differ in whether they can resume or fork a native session, no host imports another host's session, and none of this has been measured. The properties survive; the mode rule, the map, the hand-off and the measurement are the factory's.

Deterministic state comes only from a protocol message or a process exit code: which mode runs is decided by a gate exit code, a timer, a human hotline action or a process exit — never by a leader's message that its context has degraded, which would let the agent that spends the budget also decide when it is spent.

## Proposal

**Four modes, selected by events.** `repair_budget_lineage.mode` gains `fork_relay`. `crash_resume` is a session-continuity mode that is not a budget mode: it writes no row in that table.

| Mode | Selecting event | Native session | Budget |
| --- | --- | --- | --- |
| `sticky_repair` | the gate exits non-zero or the cell reports `blocked`; the foreman issues `cell_send_repair_order` | the same session continues — one more `terminal.send` into a live leader | one row, `mode = 'sticky_repair'` |
| `fork_relay` | `cell_relay_leader`, and the capability table says the host can fork into the target | a fork of the old session, opened for the new leader | one row, `mode = 'fork_relay'` |
| `fresh_relay` | `cell_relay_leader`, and no fork path exists | a new session seeded with the charter and the Relay Handoff | one row, `mode = 'fresh_relay'` |
| `crash_resume` | the leader process exits without a gate result, or a factory restart finds a session with no process | resume by `native_session_id` where the host can, otherwise a new session with the Relay Handoff | no row; bounded by `max_cell_minutes` |

No row is written on a leader's request. A relay costs exactly one of the order's repair rounds (`repair_budget_max`, PRD §7.2), and that round is where the token cost of a lost prompt cache is paid.

**Why `crash_resume` is not a budget row.** `repair_budget_lineage` records rounds the factory decided to rework. A crash is not a decision: charging it to the order would let a flapping host exhaust `repair_budget_max` without one repair, and would break the PRD's own promise that the budget survives a restart with nothing lost. What a crash needs is a bound in time, not in rounds: the cell's `max_cell_minutes` clock keeps counting, and a cell that keeps crashing expires its dispatch under `proposed/architecture/2026-12-02-work-order-dispatch-reliability.md` and raises `ESCALATE_ALARM`.

**The session map.** One row per dispatch attempt, keyed by `dispatch_id`, in the factory's `notepad.sqlite`:

| Column | Meaning | Written from |
| --- | --- | --- |
| `dispatch_id` | the attempt this session serves (`<order_id>/<cell_id>/<attempt_no>`) | the dispatch record |
| `order_id` | the charter's `WorkOrderCharter.order_id` | the charter |
| `host` | `omp`, `opencode` or `codex` — the `leader_priority` choice this attempt used | the dispatch |
| `native_session_id` | the host's own identifier for the session | the host's start receipt |
| `last_synced_turn` | the `hc` `turn` counter after the last `terminal.send` this session acknowledged | the `terminal.send` receipt, and nothing else |

`last_synced_turn` is the replay cursor of `crash_resume`. On restart the factory reads the terminal's current `turn` — the counter the hand-back rescan of `proposed/process/2026-12-01-human-takeover-as-factory-state.md` (A-9) already reads — re-sends only the foreman instructions recorded after `last_synced_turn` that carry no acknowledgement, and treats a higher `turn` as "someone ran something", exactly as A-9 does. Every relay mints a new `dispatch_id` first, so a session left behind by an expired attempt is never resumed.

**The Relay Handoff.** `cell_relay_leader` runs as a bounded sequence. The factory sends the old leader one instruction — write `.mstar/runtime/relay-handoff.md` and exit — waits for the process to exit, marks the attempt `expired`, mints the next one, then starts the new leader with the charter and that file. A leader that has not exited at the bound is killed on its own subtree (A-8) and the hand-off is recorded as absent; the factory never writes that file on the leader's behalf. The file sits beside the charter under the harness gitignore of `proposed/feature/2026-12-01-charter-location-and-ignore-mechanism.md` and carries:

- the departing `dispatch_id`, `order_id` and `cell_id`;
- **the already-read file index** — every path the leader read and whether it modified that file, so the new leader re-reads the files that matter instead of the repository;
- **a tool-call summary** — the commands run and their outcome class (passed, failed, abandoned), so no failed experiment is repeated;
- the charter's acceptance criteria marked done, in progress or untouched;
- the decisions taken and the reason for each, and the known obstacles.

The hand-off is the departing leader's account and is treated as input to the next leader, never as evidence: the gate judges the worktree and the exit codes, and a wrong index costs a re-read, not a false accept.

**Prompt cache: measured, never a routing input.** The two halves of a context loss are handled by two mechanisms that need no cache number: the file index covers what the old leader read, and the repair round absorbs the invalidated tokens. Each relay records in the gate evidence the token usage the host reports. No code path that selects a mode reads a token count, a cache hit rate or an estimate of either.

**Sequencing.** Fresh-Context Relay enters no phase before this record is implemented: `cell_relay_leader` is not mounted on the foreman profiles until then, and the hotline's "relay the leader" entry (PRD §5.1, third listed use) ships with it. The outbox half of the dispatch record is Phase 0; the relay, its fence and this record's map are Phase 1 together. The retired and deleted `factory-mcp` stdio carrier is not a route for these tools; any model-callable carrier requires a separate ADR preserving multi-Harness compatibility and the single-Mach-O bundle.

## Alternatives considered

- **Always fresh: every repair, relay and crash starts a new session from the charter.** One code path, nothing to measure, host-independent. But Sticky Session Repair is a property the owner chose (PRD §6.3), every gate failure would cost a full re-read of the codebase, and a crash would charge the order a round for an infrastructure fault. Lost.
- **Always resume: every event re-enters the one native session.** The best cache and tool-memory retention. But it cannot relay to another host, since no host imports another host's session; it cannot repair a context that is itself the problem, which is the case the PRD names; and it leans on a per-host resume capability that is unmeasured. Lost.
- **A factory-owned turn ledger with delta replay into whichever session resumes.** A record of every turn in a factory format, replayed into the resumed native session so nothing is lost across hosts. The heaviest option: a transcript format for three hosts, a replay protocol for each, and replayed tool calls whose recorded results must be trusted or re-executed. It serves a switch-back case — relaying back to the original host — that the PRD does not ask for; relay is forward-only. What survives is the map row, without replay. Lost.
- **`crash_resume` as a fourth budget mode.** One CHECK value and no new rule. But a crash then spends a repair round, so a flapping host drains `repair_budget_max` with no repair decision, and the budget stops meaning "rounds the factory chose to rework". Lost; the bound a crash needs is `max_cell_minutes`.
- **Route on prompt-cache cost: pick `fork_relay` or `fresh_relay` by which is cheaper in cached tokens.** Saves tokens where the cache is warm. But no host exposes cache hits over a protocol, so the router would read an unobservable signal, and each half of the loss is already covered by a mechanism that needs no number. Lost.
- **A live hand-off: the old leader streams its context to the new one, or the foreman carries it.** No file to write. But the foreman mounts no subagent or shell tool (A-10) and stays out of session contents (A-12), and two live leaders in one worktree is the state the dispatch fence exists to prevent. Lost; the hand-off is a file written before the old leader exits.
- **The leader asks for a relay when it judges its own context degraded.** No selector code at all. But the mode and its budget charge would then be triggered by the agent's account of itself — the input the deterministic-state rule excludes — and a leader that wants a fresh round can claim degradation. Lost; events select, the leader never does.

## Acceptance criteria

- `repair_budget_lineage.mode` accepts `fork_relay` beside `prototype_iter`, `sticky_repair` and `fresh_relay`; the CHECK list has no `crash_resume`, and a crash-resume test finds no new row in the table.
- Mode selection is a function of the event and the capability table only: a leader message saying its context is degraded changes nothing (test); a gate non-zero exit selects `sticky_repair`; a `cell_relay_leader` call selects `fork_relay` or `fresh_relay` by the table; a process exit without a gate result selects `crash_resume`.
- Every dispatch attempt has exactly one session-map row; `last_synced_turn` changes only on a `terminal.send` receipt (static check: the column has one writer).
- A relay mints the new `dispatch_id` and marks the old attempt `expired` before the new session starts; the expired attempt's session is never resumed afterwards.
- `cell_relay_leader` yields `.mstar/runtime/relay-handoff.md`, under the harness gitignore, carrying the five parts listed above; a leader killed at the bound yields an absent hand-off, and no factory code path writes that file.
- A crash resume re-sends only the unacknowledged instructions recorded after `last_synced_turn`, writes no budget row, and leaves the cell's `max_cell_minutes` clock unreset.
- Token usage per relay is recorded in the gate evidence where the host reports it; the mode selector's input type contains no token field (static check).
- `cell_relay_leader` is absent from the Phase 0 tool surface and present from the first phase in which this record is implemented; no earlier phase's exit criterion names Fresh-Context Relay.
- Discipline carriers: mode selection is a factory discipline over gate exit codes, timers, hotline actions and process exits; the map and the hand-off path are factory-owned schema and file conventions, carried by the session-map single-writer check and by the gitignore check of the charter record.

## Risks

- **Unmeasured host capability.** For each of `omp`, `opencode` and `codex`: whether a native session can be resumed by identifier; whether it can be forked; whether a resume or fork can land on another host in `leader_priority`; whether the provider's prompt cache survives a resume or fork. Measurement: one scripted session per host, resume and fork attempts recorded with exit codes, and the token usage of the first turn after each. Until the table is filled every entry is `false`: `fork_relay` is unreachable, and `crash_resume` degrades to a new session with the Relay Handoff where one exists and the charter alone where none does. `sticky_repair` is unaffected — it continues a live session.
- The hand-off is a model's account of its own work. Borne by treating it as input only; the gate remains the judge.
- A relay under a hung leader loses the hand-off. Accepted: the bound protects the worktree from two live leaders, and a cold new leader costs tokens, not correctness.
- A fresh relay pays full price for its context. Borne by the repair round it is charged as.
- `last_synced_turn` relies on the meaning of the `hc` `turn` counter, which A-9 already depends on; if a host does not surface it, the column keeps its last written value and a crash resume falls back to re-sending the last repair order, which is idempotent because that order's budget row already exists.
- Phase 0 mounts nine tools, not ten; the schema-cost measurement in `rejected/architecture/2026-12-01-foreman-tool-carrier.md` is taken on that surface.
