# ADR: The factory is agnostic to the mstar-harness working mode

Status: implemented — Factory stays agnostic to harness working mode and never directly accesses the harness store

Date: 2026-12-01
Change request: https://github.com/btspoony/mstar-harness/issues/897
Related: [v0.3 Attention Hub and multi-process Mindcore](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) — establishes `Foreman = mstar-harness orche`, 4-card Work Arrangement Templates, and upstream `t2kj` collaboration requests; [Advisory scorers and benchmarks (archived)](../../archived/architecture/2026-12-11-advisory-scorers-and-benchmarks.md) — archived conflict

## Problem



## Decision

The session inside each cell chooses its own harness route. On the `lead` route the cell's coordinator registers the plan and owns Done; on the `direct` route one leaf completes a bounded unit without a plan row, Done, QC or PM Acceptance. The charter permits both and carries no mode selector inspected by Factory.

The Factory desktop neither reads nor writes `.mstar/store.db` and runs no harness coordinator, capture or validator command. Harness lifecycle work happens only inside the `hc` session through the installed plugin or CLI. Factory consumes its own deterministic evidence — process exit codes, structured reports, observed worktree state and intent records — as acceptance input.

The harness root remains `<git main worktree root>/.mstar`. Linked cells resolve it through the harness itself; Factory creates no second root or per-worktree store. Interactive Foreman lines run as `mstar-harness orche` in `hc`, coordinating `pm`, `mgr` and `drt` through plugin defaults. Structured reports reach Factory through `hc events --json`, atomic outbox drops and the agreed summary/decision/deep-link contracts.

The conflicting advisory-scorer record remains archived because it proposed direct harness-store access. Scorer or benchmark state never becomes a back door into the harness lifecycle store.

## Alternatives considered



## Consequences

The boundary keeps Factory usable across harness modes, but a `direct` cell has no harness QC or PM Acceptance record; Factory's gate evidence is deliberately thinner and is the accepted trade.

Concurrent `lead` cells share one harness control root. Write safety and coordinator-seat enforcement belong to `mstar-harness`; Factory does not serialize cells to hide that risk.

Headless hosts that silently load no plugin can make a nominal harness invocation a no-op. Plugin loading is verified inside the host session, while Factory continues to rely on deterministic evidence rather than the agent's claim that harness acceptance occurred.
