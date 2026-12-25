# ADR: The factory is agnostic to the mstar-harness working mode

Status: proposed — updated for v0.3 Attention Hub (`OD-002`): **establishes `Foreman = mstar-harness orche` while strictly preserving the hard rule that the Factory desktop never directly reads or writes `.mstar/store.db`**. Note that [`2026-12-11-advisory-scorers-and-benchmarks.md`](../../archived/architecture/2026-12-11-advisory-scorers-and-benchmarks.md) was archived on 2026-12-25 because it conflicted with that prohibition.
Date: 2026-12-01
Change request: https://github.com/btspoony/mstar-harness/issues/897
Related: [v0.3 Attention Hub and multi-process Mindcore](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) — establishes `Foreman = mstar-harness orche`, 4-card Work Arrangement Templates, and upstream `t2kj` collaboration requests; [Advisory scorers and benchmarks (archived)](../../archived/architecture/2026-12-11-advisory-scorers-and-benchmarks.md) — archived conflict

## v0.3 Direction Update (2026-12-25)

Under [2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md):

- **`Foreman = mstar-harness orche`.** For interactive production lines configured through the 4-card Work Arrangement Template, the Foreman runs inside an `hc` terminal with the MStar Harness plugin as `orche`, coordinating `pm` (R&D), `mgr` (Management), and `drt` (Specialist) using plugin-default orchestration.
- **Hard boundary preserved: Factory desktop never reads or writes `.mstar/store.db`.** All harness lifecycle reads/writes happen solely inside the `hc` Harness session using its own plugin/CLI tools. Factory observes structured outputs via `hc events --json`, atomic `workspace/outbox/` drops, and the agreed upstream `mstar-harness` (`t2kj`) contracts (compact node summaries, shared append-only `owner-decisions.md` via `mstar view decide`, and single-instance `mstar view serve` deep-linking).
- **Conflict archived.** [`2026-12-11-advisory-scorers-and-benchmarks.md`](../../archived/architecture/2026-12-11-advisory-scorers-and-benchmarks.md) proposed writing evaluation run records into `.mstar/store.db` and was archived before implementation on 2026-12-25 to keep this boundary unambiguous.

The original 2026-12-01 record below is preserved for decision history.

## Problem

The PRD's Task Leader must "natively call mstar-harness", but every mechanism the PRD leans on belongs to someone else. The harness keeps its state authority in `<git main worktree root>/.mstar/store.db`; a linked worktree has no `.mstar/`; the harness requires a plan row before the first implement on the `lead` route; on Codex the harness has no runtime gate and no invoke tool; and the installed omp plugin (5.0.0) does not yet ship the `drt` entry that harness main (v5.0.1) has. The PRD assigns no one to be the harness primary PM, and the earlier recommendation — the Foreman's coordinator session acts as that PM — would couple every factory's scheduling to the harness state machine while sharing one `store.db` across factories.

Without a decision every charter is either unregistered (who runs QC and acceptance?) or the Task Leader is asked to be a PM, which the harness refuses on the `lead` route.

## Proposal

The factory does not know or care which harness working mode a cell uses.

- **The session inside the cell chooses its own route** and completes its own harness registration. On harness main the two routes are `lead` (PM orchestration: a coordinator session registers the plan row and owns Done) entered via `pm` / `/iteration-*`, and `direct` (no orchestrator: one View completes a bounded unit with no plan row, no Done, no QC, no PM Acceptance) entered via `drt` / `/amazing-*` / `/codebase-*`. The charter states that either is allowed; the factory never inspects which was taken.
- **The factory neither reads nor writes `.mstar/store.db` and runs no harness command** — no coordinator verb, no capture verb (`mstar plan issue-add`, `mstar issue add`), no validator. It consumes only its own gate evidence — process exit codes, structured runner reports and the intent log — and that evidence is its acceptance input. Harness use happens only inside the cell's own session.
- **The harness root stays where it is**: `<git main worktree root>/.mstar`, unchanged. Cells in linked worktrees reach it through the harness's own resolution; the factory adds no second root and no per-worktree store.

Consequences the factory accepts: the harness's Done discipline is not the factory's discipline. A cell on `direct` records no plan row, so the factory's charter and gate report are the only record of that unit's acceptance. The charter and hand-off package continue to land in `.mstar/runtime/` under the harness's `.mstar/**` gitignore, which is a path convention, not a lifecycle claim.

Deterministic state comes from the gate process's own spawn exit code and from protocol messages; never from a Task Leader's report that "the harness accepted it".

## Alternatives considered

- **The Foreman's coordinator session is the harness primary PM**, resident at the control root; each `WorkOrderCharter` a plan row; the Task Leader a dispatched leaf; gate evidence feeds PM Acceptance. Tight integration with the harness gates, but it couples line speed to QC tri-review and acceptance latency, adds a resident LLM session per factory against the thin-Hub goal, and cannot be done from inside a cell on the `lead` route. Rejected.
- **harness-as-library: the factory borrows the skills text and the read-only validators and keeps the repository in no-plan mode.** Honest about the boundary, but it forbids the `lead` route even where a repository wants it, and leaves QC and acceptance unassigned for every cell. Superseded by "the session chooses": the factory side of this option (no store writes, gate evidence as acceptance) is kept, the prohibition is not.
- **One independent PM process per factory.** Another resident LLM session, contrary to the thin-Hub, few-LLM-call goal. Rejected.
- **Move or replicate the harness root into each cell.** Breaks the harness's own "coordinator verbs belong to main-worktree residency" rule and creates N stores to reconcile. Rejected; the root stays put.

## Acceptance criteria

- No factory process opens `.mstar/store.db` for reading or writing, shown by a process-level file-open audit across one full order lifecycle (provision → dispatch → gate → ship).
- A charter written by the factory names both routes as permitted and contains no field that selects one.
- A cell whose session runs `lead` and a cell whose session runs `direct` both complete an order with the factory's gate report as the sole acceptance artifact; the factory's output is byte-identical in shape for both.
- The harness root resolves to `<main worktree>/.mstar` for a cell in a linked worktree, with no factory-side configuration.
- Phase 0 records whether the harness plugin's skills and commands are loaded under a headless `omp` host (`omp -p '/extensions'`), since a headless host that silently loads nothing turns the "natively call harness" requirement into a no-op.
- Discipline carrier: the no-store-access rule is a factory discipline, carried by the file-open audit; the write-safety of concurrent `lead` cells is a harness obligation, raised as a change request to mstar-harness and not worked around in the factory.

## Risks

- Several cells may each run `lead` concurrently against one repository and therefore one `store.db`. The write safety of that concurrency and the coordinator-seat rule are unverified in the harness. Recorded here as a risk and handed to mstar-harness; the factory does not serialize cells to hide it.
- `direct` cells lose the harness's QC and acceptance record; the factory's gate evidence is thinner than a plan row with QC. Accepted: the factory's acceptance is the gate, by design.
- Harness skills are installed under the host plugin directory, not the repository; a headless host may load nothing, and a load failure is silent.
- The installed host plugin may lag harness main (5.0.0 lacks `drt`); a cell that expects `direct` on such a host cannot enter it.
- On Codex the harness has no runtime gate on either route.
