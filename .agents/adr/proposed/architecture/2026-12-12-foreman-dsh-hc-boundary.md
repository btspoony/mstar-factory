# ADR: Foreman owns the line, DSH is its harness, HC runs the workers, and Mindcore remembers

Status: proposed — decided; the full boundary is not implemented: the cleanup change removes the merged `mstar-proc` module and its fd-3 channel, the HC write surface does not exist, and Mindcore is a port with a fake adapter
Date: 2026-12-12
Supersedes: P42 `mstar-proc`, its fd-3 private channel, and the P43 app-to-MCP escalation callback and custom process supervision

## Problem

The records and the merged code drifted into a different model from the one the owner holds.

- The factory positioned itself against orchestrators, then built a process supervisor of its own: `mstar-proc` manages process groups, capture bounds and tree settlement, and exposes a private per-child descriptor channel (`apps/desktop/ext/mstar-proc/src/lib.rs`, `src/channel.rs`). That is a second control plane beside HC.
- P43 planned to cut every caller over to that supervisor and to route a dsh-hosted MCP server back into the application over descriptor 3 as an escalation callback. Both make the Factory responsible for process supervision and for a private protocol.
- The Foreman, the harness it thinks in, the workers and the surfaces the owner uses were described in one vocabulary. A reader could conclude that DSH is the worker runtime, that the Hub is a backend or a second brain, or that Mindcore is the Hub's business store.
- HC already exists as the owner's worker control plane. Its terminals outlive the application, carry labels, support the owner's takeover window and already supervise the processes the factory would otherwise duplicate.

Without a decision, every new feature can justify another supervisor, another channel or another state store, and the production line ends up with two owners for process truth and two for task truth.

## Proposal

Replace the drifted model with the boundary below: the Foreman heads the line, DSH is its harness, Hub and pet are interaction surfaces, HC is the worker control plane, the Factory is the single writer of production state, and Mindcore is an independent memory layer. Close the P42/P43 supervision, fd-3 channel and app-to-MCP escalation callback; reuse HC instead of supervising or channel-building in the Factory.

## Decision

The factory is one production line with one head. Its layers are fixed as follows.

- **Foreman — the factory head, the orchestrator, externally a bot.** It plans, decomposes, dispatches, triages evidence, decides repair and relay, and speaks to the owner. It owns the production line's decisions and nothing else. A higher-level manager may later be added above it; no interface or state is assigned to that layer now.
- **DSH — the Foreman's harness: brain, workbench and execution computer.** It runs the Foreman's model loop, assembles prompts, owns its sessions and executes the Foreman's controlled tool calls. It is not a worker, owns no production state, supervises no HC terminal, and does not become a general sandbox for cells.
- **Hub and pet — interaction surfaces.** The owner and the Foreman meet there: conversation, task projections, approvals, gates and alarms. Neither holds a model, a second conversation store or a second backend. The pet reads the same Factory state as the Hub.
- **HC / herdr-core — the worker control plane.** It is the existing program the owner already runs. Workers are HC agents or other compatible agents carried in HC terminals. HC owns terminal and process lifecycle, labels, settlement and the human takeover window.
- **Factory / Hub authority — one writer for production state.** Orders, cells, dispatch attempts, the intent ledger, approvals, gates and alarms are written only by the Factory. Workers report evidence; they never write the ledger. The Foreman's decisions become state only through the Factory.
- **Mindcore — independent memory layer, still TBD.** It is not the Hub business store and not a second state store. Its tenant layout is per factory; its runtime API and read/write paths are open.

**HC is reused, not reimplemented.** A factory-side supervisor would duplicate process-group creation, PTY handling, pipe bounds, signal escalation, descendant settlement and platform-specific termination — all of which HC already provides, and which the owner's other work already depends on. It would also create a second owner of process truth: the factory would believe a terminal is gone while the owner's core still shows it, or the reverse. Reusing HC keeps one takeover window over every factory, lets a cell's terminal outlive an application restart, and keeps the dangerous operation (killing a process tree) behind a label-scoped API instead of a new privilege. The earlier HC record already decided the shape: one shared core, full labels at terminal creation, reconciliation as a set comparison, and a symmetric difference that is reported rather than killed. This record adds no second core, no factory-private channel and no factory-owned supervision.

**The superseded designs are closed.** P42 `mstar-proc`, the P42 fd-3 private channel, the P43 app-to-MCP escalation callback over that channel, and P43's custom process supervision are not the target and must not be reintroduced. The cleanup change removes the merged `mstar-proc` module and its channel: no new caller, no new capability. P43's in-process hosting decision is unaffected and remains governed by the single-process record; only its supervision and channel halves are dropped. A tool process that DSH starts reaches the Factory through the Hub API and its own admission rule, never through a factory-private descriptor.

**Configuration and persistence.** Persistence is settled by `proposed/architecture/2026-12-08-single-process-factory-runtime.md`: one application-owned SQLite file with one writer, reached through the Rust native binding (`mstar-store`); the isolated Node `node:sqlite` compatibility adapter is legacy and is removed once the remaining Node runtime migration finishes. It holds business state and the ledger, not Mindcore and not user configuration. The configuration carrier is not settled: existing proposed ADRs mention a tracked repository-level provisioning file, but owner confirmation and the exact carrier are open, and this record names no file as the authority. The per-work-order charter is gitignored runtime input read by the cell, not configuration. Roles, skills and evaluation definitions are tracked declarative definitions, read-only to the runtime, and not configuration. App-level preferences are app-local. Shared store consumers depend only on the Node-free store contract (`packages/node/src/workspace/store-contract.ts`) and no longer import `node:sqlite`; each host binds its engine statically. Node hosts still serve factory identity in `<app-data>/hub-state/hub-state.sqlite` (`factories`: `factory_id`, `name`, `charter_path`, `run_state`) and per-factory business state in `<factoryDir>/notepad.sqlite` through the isolated `node:sqlite` compatibility adapter (`packages/node/src/workspace/store-runtime.ts`), while the NSH desktop statically imports `mstar-store` through `apps/desktop/src/store-nsh.ts` and opens the existing `<app-data>/hub-state/hub-state.sqlite` read-only with a 5 s timeout so the Node Hub remains the sole writer while the remaining Node runtime, filesystem, process and gateway migration is pending. Runtime paths come from the app-data root plus explicit `stateDir`, `dshHome` and `lockDir` host inputs; only the standalone CLI resolves flags or environment variables. Runtime state — claims, leases, plans, iterations, reviews, scores and runs — is runtime-owned, and no definition is written back.

## Alternatives considered

- **Keep the P42/P43 model: Factory supervises processes and owns a private channel.** It gives the Factory exact control of capture, deadlines and child settlement. Lost because HC already owns those facts, the owner already runs it, and two supervisors produce two answers to "is this terminal alive?" — the factory would either duplicate HC's OS-specific work or fight it. The channel adds a second protocol to maintain for a path the Hub API can serve.
- **Make DSH the worker runtime: the Foreman dispatches subagents inside its own DSH session.** One runtime, one process model, no HC. Lost because the DSH session is the Foreman's brain, not an isolation boundary: workers would share its context and credentials, its SDK wire has no per-session close or prompt cancel, a resident session grows until process exit, and the Foreman's tool surface would have to gain the subagent and shell tools the no-shell record removed.
- **Make the Hub the backend and the brain: it owns models, conversation and task state.** Simplest for the UI. Lost because it puts a model behind every surface, makes the pet a second client of a second brain, and leaves the Foreman as a library inside the Hub rather than the head of the line. It also contradicts the credential rule: the Hub never holds a provider key.
- **Treat Mindcore as the Hub's business store.** One store to operate. Lost because Mindcore is a memory layer with its own tenant boundary and no task semantics; task state, approvals and gates in it would turn every memory migration into a production-line migration, and every line incident into a memory incident.
- **One HC core per factory.** Real core-level isolation. Lost because the owner's single takeover window is the point; per-factory cores make the aggregate view each factory's own work and add a core lifecycle per factory.
- **Build a new, smaller supervisor instead of HC.** Avoids HC's free-text labels and same-UID trust model. Lost because it re-creates the hardest platform code and still leaves the owner with two windows. Label trust is already handled by the double check: only addresses the Factory recorded are killable.
- **Adopt orchestrator vocabulary: mailboxes, worker-to-worker channels, a coordinator relay.** Familiar to readers of orchestration tools. Lost because the records already refuse it: cells never address each other, path conflicts are deferred to PR merge, and the gate — not the end of a conversation — accepts work.

## Consequences

Positive:

- One supervisor, one state writer and one decision-maker. Each fact has one owner and one place to look.
- Workers can outlive the application and remain visible to the owner; the Factory does not need PTY, process-group or signal code.
- The Foreman's brain can be replaced, pinned or degraded (resident SDK, headless, deterministic fallback) without changing the worker plane.
- The Hub and the pet stay thin surfaces; a new interaction surface is an adapter, not a new backend.
- Mindcore can evolve on its own schedule without blocking the line.
- The settled persistence boundary and the open configuration carrier are stated separately, so no file becomes an accidental second authority.
- One SQLite file remains the durable store with one writer; NSH reaches it through the thin Rust binding (`mstar-store`).

Migration obligations:

- Shared store consumers target the Node-free contract (`packages/node/src/workspace/store-contract.ts`) with static host adapters (`apps/desktop/src/store-nsh.ts` for NSH `mstar-store`, `packages/node/src/workspace/store-runtime.ts` for Node); the isolated Node `node:sqlite` compatibility adapter is removed once the remaining Node runtime, filesystem, process and gateway migration completes, with no second writer and no second database.
- The cleanup change removes `mstar-proc` and its fd-3 channel; no caller is cut over to it.
- No new frame codec, descriptor protocol or escalation callback is added.
- Any code that spawns, watches or kills a worker must go through the external HC program (`hc`); the Factory owns no adapter.
- Any new store must be justified against the single-writer rule and, if it is memory, against Mindcore's boundary.

## Risks

- **HC becomes a hard dependency of dispatch.** Its version, socket and label behaviour are now on the production path; an HC outage stops new cells even though state remains readable. The existing version assertion and the alarm path carry this.
- **Label trust is a discipline, not a guarantee.** A same-UID process can rewrite labels. The intent-log intersection and the report-only symmetric difference are the mitigation, not a security boundary.
- **The Foreman's tool-host route is undecided.** Until the Hub adapter is chosen, a dsh-started tool process has no sanctioned route to the Factory; the fallback is a reduced tool surface, not a new private channel.
- **Residue invites regression.** Until the cleanup change merges, `mstar-proc` and its channel remain in the tree and may attract callers; the cleanup removes them, and the acceptance criteria guard the interval.
- **Mindcore's read path is unowned.** A Foreman turn that reads memory creates a runtime dependency; the boundary says memory may degrade independently, but the exact read path is still open.
- **The isolated Node SQLite compatibility adapter stays live while the remaining Node runtime migration is pending.** Shared store consumers no longer import `node:sqlite` and NSH already statically binds `mstar-store`, opening the existing `<app-data>/hub-state/hub-state.sqlite` read-only with a 5 s timeout; until the remaining Node runtime, filesystem, process and gateway migration finishes, the Node Hub remains the sole writer and the store must not grow a second writer.
- **The declarative/runtime seam can drift.** Treating a proposed provisioning file as settled, promoting the charter or app preferences into configuration, or adding a second config file would create an authority this record has not decided; tracked definitions stay read-only to the runtime.

## Acceptance criteria

- A worker is created, observed and settled only through HC; the Factory's source contains no PTY, process-group or worker-spawn implementation.
- No factory process writes a descriptor-3 frame; a search finds no new channel endpoint, no `escalation-channel` and no `mstar-proc` caller.
- The intent ledger is written only by Factory workspace modules; a worker report is stored as evidence and never as a ledger row.
- The Hub and the pet import no model client and no second store; both read Factory state through the Factory API.
- The Foreman's controlled tool surface contains no shell and no subagent tool; DSH executes those tools inside the Foreman's turn, and a cell never runs in that session.
- Every factory-created terminal carries `factory_id`, `order_id`, `cell_id`, `dispatch_id` and `session_role` at creation; a kill is scoped by the intent log, and a mismatch raises an alarm instead of a kill.
- A dsh-started tool process reaches the Factory through the Hub API; no factory-private descriptor path exists, and an unreachable API reduces the tool surface rather than opening a channel.
- Mindcore is not imported by the Factory business store, and a Mindcore failure leaves order, gate and approval operations working.
- A restart of the application leaves worker terminals alive in the owner's HC core; the Factory re-attaches by `cell_id` and creates no duplicate terminal.
- The application graph resolves runtime paths from app data and explicit host inputs, reads no path environment variable, and has no production `node:sqlite` import under NSH; SQLite access goes through the Rust native binding (`mstar-store`).
- No file is named as the settled configuration carrier; persistence is fixed while the carrier remains open.
- A proposed provisioning file remains a proposal, not a runtime authority; no second tracked config file is introduced.
- The work-order charter and app-level preferences are read-only to the runtime and are never treated as configuration; no runtime state is written into a definition.
- The spec `.agents/specs/architecture/foreman-dsh-hc-boundary.md` and this record agree on every role and boundary; a change to one updates the other.

## References

- `proposed/feature/2026-12-02-factory-positioning-layers.md` — the factory as the third layer, neither harness nor only orchestrator.
- `proposed/architecture/2026-12-01-factory-and-harness-lifecycle-authority.md` — the factory reads and writes no harness store; gate evidence is acceptance. Its P42/P43 process-plane reading is superseded here.
- `proposed/architecture/2026-12-01-foreman-dsh-embedding-channel.md` — the Foreman's DSH channels and per-turn routing; its tool-host carrier is superseded here.
- `proposed/architecture/2026-12-01-hc-session-isolation-model.md` — one shared core, labels at creation, reconciliation and report-only symmetric difference.
- `proposed/architecture/2026-12-08-single-process-factory-runtime.md` — the application owns the Hub and factory tasks; a transport adapter is allowed, a private channel is not required.
- `proposed/architecture/2026-12-01-factory-as-mindcore-tenant.md` — one factory, one tenant; Mindcore is a memory boundary, not the business store.
- `proposed/architecture/2026-12-01-task-leader-git-write-and-commit-ownership.md` — the agent never commits; the gate owns the commit.
- `proposed/architecture/2026-12-02-work-order-dispatch-reliability.md` — the intent log as the outbox and the dispatch fence.
- `proposed/architecture/2026-12-01-foreman-no-shell-boundary.md` — the Foreman's tool surface excludes shell and subagent tools.
- `proposed/architecture/2026-12-01-repo-mount-exclusivity.md` — cells never address each other; conflicts are deferred to PR merge.
- `proposed/architecture/2026-12-11-advisory-scorers-and-benchmarks.md` — adopts the Open Factory declarative/runtime split; its YAML and evaluation artifacts are definitions, not a runtime authority.
- `proposed/feature/2026-12-01-charter-location-and-ignore-mechanism.md` — proposes a tracked repository-level provisioning file; owner confirmation and the exact carrier are open, and the charter is gitignored runtime input.
- `.agents/specs/architecture/foreman-dsh-hc-boundary.md` — the current-state and target boundary this record decides.
