# Architecture: Foreman, DSH, Hub, HC and Mindcore boundaries

## Scope

This specification fixes the target boundary between the factory head, the harness it thinks with, the workers that execute work, the surfaces the owner uses, and the memory layer. It covers role ownership, the authority and data boundary, the worker lifecycle, the interaction surfaces, the memory boundary and the invariants that keep those layers apart.

It does not define the wire format of a worker report, the Mindcore API, the transport of an external bot, or the implementation sequence that removes the superseded modules named below.

## Current state

- The Hub runs as a Node service owning the factory state store and the Foreman conversation routes (`packages/hub/src/foreman-conversation.ts`, `foreman-resident.ts`, `foreman-episode.ts`; `packages/node/src/workspace/foreman-archive.ts`). The single-process record decides that the Hub and the factory tasks move into the application process; that migration is not delivered.
- DSH runs as a managed child of the Hub under a pinned profile, and the Foreman's turns use the resident `sdk` episode or the single-turn `headless` channel (`packages/hub/src/dsh/`, `.agents/specs/architecture/managed-dsh-runtime.md`).
- The cleanup change removes the in-repo read-only HC port and `mstar-proc` residue; HC remains the external herdr-core program, and no in-repo adapter is part of the target.
- Mindcore exists only as a port with a fake adapter (`packages/node/src/ports/mindcore.ts`); the readiness console reports it as not migrated.
- The role split below is owned by this page and the ADR `proposed/architecture/2026-12-12-foreman-dsh-hc-boundary.md`; the records it replaces remain readable but their process-plane assumptions do not hold.

## Target model

### Role table

| Role | Kind | Owns | Must not |
| --- | --- | --- | --- |
| Factory | Production line, one per factory, hosted by the application | Orders, cells, dispatch attempts, the intent ledger, approvals, gates, alarms, the conversation archive | Run a model; supervise worker processes; implement a private channel to a worker or a tool host |
| Foreman | The factory head, the orchestrator, and externally a bot | Planning, decomposition, dispatch decisions, evidence triage, repair and relay decisions, owner-facing escalation | Write the ledger directly; hold shell or subagent tools; own worker terminals; become a second state store |
| DSH | Harness — the Foreman's brain, workbench and execution computer | The model loop, prompt assembly, session lifecycle, tool execution for the Foreman's turn | Act as a worker; own production state; supervise HC terminals; serve as a general-purpose sandbox for workers |
| Hub | Interaction surface and its service API | The owner's conversation, task projections, approval and gate surfaces, alarm surfaces | Hold a model, a second brain or a second backend; own state the Factory does not write |
| Pet | Interaction surface in the same application | Presence, quick actions, and the same projections the Hub exposes | Hold state authority; call a model directly; bypass the Factory API |
| HC / herdr-core | Existing external program, the worker control plane | Terminal and process-group lifecycle, worker carriage, labels, the owner's takeover window | Carry task semantics; write the ledger; decide gates |
| Worker | An HC agent or another compatible agent | One task in its terminal and worktree: execution, artifacts, structured evidence | Write the ledger; message another worker; require a factory-private channel |
| Mindcore | Independent memory layer, still TBD | Durable knowledge and memory under its own tenant boundary | Serve as the Hub's business store; hold task state, approvals or gates |

A higher-level manager may later sit above the Foreman. No role, interface or state is assigned to it here; it is reserved space, not a current actor.

### Authority and data boundaries

| Data | Sole writer | Readers |
| --- | --- | --- |
| Order, cell and dispatch state | Factory | Hub, Foreman, pet |
| Intent ledger and dispatch attempts | Factory | Foreman, reconciliation, humans |
| Approvals, gates, alarm records | Factory | Hub, Foreman, pet, humans |
| Conversation timeline and model-call accounting | Factory | Hub, pet, Foreman |
| Worker evidence (exit code, reports, before/after worktree state) | Worker produces; Factory records | Foreman, gate |
| Terminal and process truth (address, labels, state) | HC | Factory, Hub, humans |
| Long-term memory and knowledge | Mindcore | Foreman and workers through a read path, not through the business store |
| Model credentials | DSH's own credential store | DSH only |

Rules that follow from the table:

- A worker reports evidence; it never writes the ledger. The Factory records evidence only after it observes the artifact, the exit code or a protocol message, never from an agent's narrative.
- The Foreman acts through the Factory's controlled tools. A decision becomes state only when the Factory persists it.
- The Hub and the pet read Factory state through the Factory API. They hold no copy that can diverge and no model that can answer in the Factory's place. The Hub API is the Factory's public surface; it carries no authority of its own.
- HC is the only authority on whether a terminal exists and who owns it. The Factory's intent log records what it asked for; reconciliation compares the two and reports the difference.
- Mindcore is reached through its port. The Hub's business store is not a Mindcore tenant, and a Mindcore outage degrades memory, not the production line.

### Worker lifecycle

1. **Plan.** The Foreman decides a dispatch. The Factory commits the state transition and the dispatch intents in one transaction before any side effect.
2. **Provision.** The Factory ensures the worktree and asks HC for a terminal through HC's public API: `terminal.run` with the full label set at creation, including `factory_id`, `order_id`, `cell_id`, `dispatch_id` and `session_role`. No terminal is observable without `factory_id`.
3. **Work.** The agent named by the charter runs in that terminal. It reads input and writes output; it does not acquire git write permission (the gate commits) and does not open a peer channel.
4. **Report.** The worker's evidence is the process exit code, the structured runner report and the before/after `git status --porcelain=v2` pair captured by the gate. The Factory records it.
5. **Accept or repair.** The gate decides. The Foreman may ask for a sticky repair in the same terminal or a relay in a new one; both consume the repair budget the Factory owns. A crash is bounded by time, not by a repair round.
6. **Takeover.** A human takes over through HC's own window and label, not through a Factory terminal proxy. The Factory observes the terminal state and does not fight the owner for it.
7. **Teardown.** The Factory asks HC to kill only the subtree its intent log addresses, and reports a label/intent symmetric difference as an alarm rather than acting on it. HC owns the actual process settlement.

The lifecycle has one supervisor (HC), one state writer (Factory) and one decision-maker (Foreman). No step adds a second of any of them.

### Interaction surfaces

| Surface | What happens there | What it is not |
| --- | --- | --- |
| Hub | Conversation, task and gate views, approvals, alarms, owner input | A backend, a brain or a model host |
| Pet | The same state as a desktop presence, plus quick actions | A second state authority |
| External bot | The Foreman's owner-facing channel through a transport adapter over the Hub API | A separate agent runtime or a second conversation store |
| HC window / herdr-app | The owner watches and takes over a worker terminal | A Factory-owned terminal multiplexer |
| Repository and PR surfaces | The result of accepted work after the gate | A worker-to-worker channel |

The external bot identity is a transport concern: one Foreman, one timeline, one state. A second adapter never creates a second Foreman.

### Memory boundary

- **Business state** lives in the Factory store: orders, cells, dispatch attempts, intents, approvals, gates, alarms and the conversation archive. It is transactional and single-writer.
- **Working memory** lives in the DSH session and is bounded by the episode rules; it is not durable knowledge and is never read as state.
- **Worker context** lives in the worker host's native session. The Factory receives evidence, not the transcript.
- **Long-term memory** belongs to Mindcore, whose tenant layout is per factory and whose API is still TBD. Mindcore is not the Hub business store, and the two are never merged into one database.
- **Repository knowledge** under the tracked corpus is documentation for humans and agents; it is not runtime memory.

### Configuration and persistence

**Current state.**

- Factory identity lives in `<app-data>/hub-state/hub-state.sqlite`, table `factories` (`factory_id`, `name`, `charter_path`, `run_state`). `charterPath` records where the per-work-order charter lives; the charter itself is runtime input, not configuration.
- Per-factory business state lives in `<factoryDir>/notepad.sqlite`: the intent log, alarms, the Foreman archive and the other factory-owned tables. `<factoryDir>` is `<stateDir>/factories/<factoryId>`.
- Runtime and bootstrap values come from the app-data root plus explicit `stateDir`, `dshHome` and `lockDir` inputs passed by the host. Only the standalone CLI resolves flags or environment variables into those values; the application graph does not scatter path environment variables.
- The current Hub store code uses Node's built-in `node:sqlite` `DatabaseSync` in `packages/node/src/workspace/{lease,intent-log,factory-registry,foreman-archive}.ts` and, through the node package, in `packages/hub/src/store.ts`. NSH does not expose `node:sqlite`, so this code cannot run in the NSH application runtime; it is legacy and must be removed. SQLite is the decided store, and NSH runtime access is via the Rust native binding (`mstar-store`, `apps/desktop/ext/mstar-store/`).

**Target rules.**

- Factory configuration has one authority only: `.mstar/factory.yaml`, the tracked repository-level provisioning protocol. Factory-level overrides are runtime records, never a second tracked configuration file.
- The per-work-order charter (`.mstar/runtime/charter.md`) is work-order input, not Factory configuration. It is gitignored runtime input, read by the cell, and never a configuration source.
- Roles, skills and evaluation definitions are tracked declarative definitions, read-only to the runtime. They are not Factory configuration.
- Runtime state is one application-owned SQLite file with one writer, reached through the Rust binding (`mstar-store`); the Node `node:sqlite` code is legacy and must be removed. It holds business state and the ledger, not Mindcore and not user configuration.
- App-level preferences are app-local, not Factory configuration.

### Superseded assumptions

The following designs are superseded by this model. They must not be reintroduced, extended, or used to justify a new caller.

| Superseded design | Why it is superseded | Disposition |
| --- | --- | --- |
| P42 `mstar-proc` native process supervision | HC is the worker control plane; a second supervisor splits process ownership, duplicates OS-specific tree handling and competes with the owner's core | Removed by the cleanup change. No new caller, no new capability. |
| P42 fd-3 private per-child channel | The Factory and its tool hosts do not need a bespoke descriptor protocol; a tool host reaches the Factory through the Hub API and its own admission rule | No new channel, frame, or reader; no worker uses it. |
| P43 app-to-MCP escalation callback over that channel | Escalation is Factory state, recorded by the alarm service; it is not owned by a model-side callback | Escalation goes through the Factory's alarm path; the callback is not built. |
| P43 custom process supervision and task isolation built on the above | It duplicates HC and makes the Factory a process supervisor | The supervision half is dropped. The in-process hosting half remains governed by `proposed/architecture/2026-12-08-single-process-factory-runtime.md`, not by P43. |

## Invariants

- One supervisor: only HC creates, watches and settles worker processes.
- One state writer: only the Factory writes task state, the ledger, approvals and gates.
- One decision-maker: only the Foreman decides dispatch, repair and relay; its decisions become state through the Factory.
- DSH is never a worker, and a worker never runs inside the Foreman's DSH session.
- The Hub and the pet never hold a model, a second state store or a second conversation.
- A worker writes no ledger row and opens no peer channel.
- A factory-created terminal carries its full label set at creation; a kill is scoped by the intent log, and a mismatch is reported, not acted on.
- Deterministic state comes from an exit code or a protocol message, never from an agent's account.
- The Foreman's tool surface is the controlled factory tool set; it includes no shell and no subagent tool.
- Mindcore and the Hub business store remain separate stores with separate boundaries.
- Runtime paths come from the app-data root and explicit host inputs; the application graph reads no path environment variable.
- Factory configuration has one tracked authority; the charter and app-level preferences are runtime inputs, not configuration.
- Tracked roles, skills and evaluation definitions are read-only to the runtime; runtime state is never written back into a definition.
- The application graph does not reach SQLite through Node; NSH access goes through the Rust native binding (`mstar-store`).

## Non-goals

- Reimplementing terminal multiplexing, process supervision, PTY handling or worker carriage inside the Factory.
- A private factory-to-worker or Factory-to-tool-host channel.
- A worker-to-worker mailbox or a cross-cell collaboration channel; collaboration is deferred to PR merge.
- A per-factory HC core; all factories share the owner's core.
- A Hub or pet-hosted model, or a Hub that owns task state independently of the Factory.
- Mindcore as the Hub's business store, or a merged Factory/Mindcore database.
- The higher-level manager above the Foreman, until it has an owner-approved role and interface.

## Open questions

- **Mindcore integration.** The tenant layout is decided; the runtime API, the write path for confirmed knowledge, and the read path the Foreman uses are not. Which reads may happen inside a Foreman turn without making Mindcore a dependency of the production line?
- **Tool-host carrier.** Which existing surface a dsh-started tool process uses to reach the Factory API (a Hub transport adapter, a loopback route, or a reduced tool surface) is undecided. The constraint is fixed: no fd-3 private channel.
- **Worker evidence schema.** The structured report shape, its storage location and how a compatible non-HC agent produces it are not frozen.
- **HC write surface.** The read-only port exists; the version-gated `terminal.run`/`send`/`kill` surface, its label assertion and its failure modes are not implemented.
- **Manager layer.** What the layer above the Foreman owns, and whether it is a role or only an interface, is undefined.
- **Bot adapters.** Which external transports ship, and how one owner identity maps across them, is undecided.
- **Factory-level overrides.** Which `.mstar/factory.yaml` keys a factory may override at runtime, and where that override is recorded as a runtime record without becoming a second configuration source?
- **Declarative definition locations.** Where roles, skills and evaluation definitions are tracked, reconciled with the role registry and `.mstar/factory.yaml`, without creating a second configuration authority.

## Where it lives

| Concern | Authoritative path |
| --- | --- |
| This boundary | `.agents/specs/architecture/foreman-dsh-hc-boundary.md`; ADR `2026-12-12-foreman-dsh-hc-boundary.md` |
| Foreman conversation and timeline | `packages/hub/src/foreman-conversation.ts`, `foreman-timeline.ts`, `foreman-projection.ts`, `packages/node/src/workspace/foreman-archive.ts` |
| Resident episode and wake routing | `packages/hub/src/foreman-resident.ts`, `foreman-episode.ts`, `foreman-child-lease.ts` |
| DSH runtime and channels | `packages/hub/src/dsh/`; `.agents/specs/architecture/managed-dsh-runtime.md`, `foreman-conversation.md` |
| HC | the external herdr-core program (`hc`); no in-repo adapter remains after the cleanup change |
| Task state, ledger, alarms | `packages/node/src/workspace/intent-log.ts`, `alarm-log.ts`, `factory-notepad.ts`, `factory-registry.ts` |
| Mindcore port | `packages/node/src/ports/mindcore.ts` |
| Factory registry and hub state | `<app-data>/hub-state/hub-state.sqlite`, `packages/node/src/workspace/factory-registry.ts`, `packages/hub/src/store.ts` (legacy Node implementation; to remove) |
| Per-factory business state | `<factoryDir>/notepad.sqlite`, `packages/node/src/workspace/{lease,intent-log,alarm-log,foreman-archive}.ts` (legacy Node implementation; to remove) |
| Factory configuration | `.mstar/factory.yaml`; `proposed/feature/2026-12-01-charter-location-and-ignore-mechanism.md` |
| Work-order charter | `.mstar/runtime/charter.md` (gitignored runtime input) |
| Roles, skills, evaluation definitions | tracked declarative definitions; read-only to the runtime |
| SQLite runtime state | one application-owned file, one writer; `apps/desktop/ext/mstar-store/` is the NSH binding |
| Runtime paths | `apps/desktop/src/app-data.ts`, `packages/hub/src/state-dir.ts`, `packages/node/src/workspace/factory-runtime-context.ts` |
| Interaction surfaces | `packages/hub/src/server.ts`, `apps/desktop/App.tsx`, pet components under `apps/desktop/src/components/` |

## Change obligations

- A role, authority or data-boundary change updates this page and the ADR in the same change.
- A new worker carrier, terminal operation or label key updates this page and the HC boundary records.
- A new store or a Mindcore read path updates this page; adding a second business store requires a new ADR.
- A reintroduction of process supervision, a private channel or a worker mailbox requires a superseding ADR, not an implementation detail.
