# ADR: Foreman owns the line, agents-hub runs its brain, HC runs the workers, and Mindcore remembers

Status: proposed — the role split and ownership boundaries are decided and updated for v0.3 Attention Hub; the single-process NSH cutover landed with PR #108/#109/#112/#118/#119 (`apps/desktop/nsh.json` ships `updater-native`, `mstar-store`, `agents-hub-nshm` `0.3.0`, and `factory-exec`). Under v0.3 (`2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md`), Hub owns the single resident chief assistant persona (`agents-hub-nshm`, unified with the `64×64` Pet overlay), and Mindcore moves to cross-platform multi-process direct access (in-process `mindcore-nshm` + upstream `mindcore-mcp`/`mindcore-cli`).
Date: 2026-12-12
Supersedes: P42 `mstar-proc`, its fd-3 private channel, the P43 app-to-MCP escalation callback and custom process supervision
Related: [v0.3 Attention Hub and multi-process Mindcore](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) — v0.3 master record lifting the Hub resident-assistant restriction and defining `hub_inbox`/`hub_outbox`, unified persona, Layout 3a, and multi-process Mindcore; [Use agents-hub as the external brain runtime inside single-process NSH](../../proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md) — Owner-locked target for the external Harness runtime

## Cutover status

**Landed with PR #108/#109/#112/#118/#119:** the role split below is the current single-process NSH architecture: `apps/desktop/nsh.json` lists four dependencies (`updater-native`, `mstar-store`, `agents-hub-nshm` `0.3.0` with feature `all-drivers`, and `factory-exec`); `agents-hub-nshm` drives external Harness sessions in-process; the pure-domain Hub core (`packages/hub/src/{bus,store,external-brain-port,foreman-*}.ts`) is mounted by `apps/desktop/src/single-process-hub.ts`; `mstar-store` is the sole application SQLite writer; the standalone Node Hub, its HTTP/WS gateway, DSH compatibility layer (`packages/hub/src/dsh/`), `apps/desktop/ext/runtime-probe`, `mstar-proc` and `factory-mcp` are retired and deleted. Session teardown reports `ExternalBrainReclaimProof` (`packages/hub/src/external-brain-port.ts`, mapped from `ReclaimProofView` in `apps/desktop/src/agents-hub-brain.ts`).

**v0.3 Direction Update (2026-12-25):** See [2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md). Hub now owns the **single resident chief assistant** (default customizable name `Xiao Xing`, unified with the `64×64` Pet overlay) driven via `agents-hub-nshm` over persistent `hub_inbox`/`hub_outbox` and L0/L1/L2 attention gating. Under v0.3, `Foreman = mstar-harness orche` runs inside an interactive `hc` terminal coordinating `pm`/`mgr`/`drt`, while `agents-hub-nshm` drives the single resident Hub chief assistant (`Xiao Xing`). Mindcore evolves to cross-platform multi-process access (in-process `mindcore-nshm` for Hub admin/serial convergence, upstream `mindcore-mcp` stdio / `mindcore-cli` least-privilege access for concurrent `hc` `orche`/`pm` terminals, zero Unix socket / daemon / TCP). Per v0.3 terminology rules, new UI and specs avoid organ metaphors ("brain") and never label an engine `"Agents Hub"`.

**Still pending:** interactive `hc` `orche` session orchestration + `hc events` / `outbox/` ingestion, `hub_inbox`/`hub_outbox` kernel and zero-LLM gate, Canvas + resident assistant feed UI wiring, and `mindcore-nshm` co-link (Track V1, gated by the 5-point `.agents/AGENTS.md` filesystem boundary record in the v0.3 master ADR and Spike F1).

## Problem

The records and the merged code drifted into a different model from the one the owner holds.

- The factory positioned itself against orchestrators, then built a process supervisor of its own: `mstar-proc` manages process groups, capture bounds and tree settlement, and exposes a private per-child descriptor channel (`apps/desktop/ext/mstar-proc/src/lib.rs`, `src/channel.rs`). That is a second control plane beside HC.
- P43 planned to cut every caller over to that supervisor and to route a dsh-hosted MCP server back into the application over descriptor 3 as an escalation callback. Both make the Factory responsible for process supervision and for a private protocol.
- A standalone Node `packages/hub` service plus `apps/desktop/ext/runtime-probe` grew into a second brain-hosting and runtime-supervision layer: deep dsh profile/Cordis compatibility, owned Node bootstrap, `bin/hub` HTTP/WS gateway and a Node stdio `factory-mcp` carrier with dual-file `hrtime` readiness receipts. That retired and deleted stack coupled brain reasoning to Node process supervision and a second SQLite writer (`node:sqlite`) beside the single-process application.
- The Foreman, the brain runtime it thinks in, the workers and the surfaces the owner uses were described in one vocabulary. A reader could conclude that a Harness is the worker runtime, that the Hub is a second brain or model host, or that Mindcore is the business store.
- HC already exists as the owner's worker control plane. Its terminals outlive the application, carry labels, support the owner's takeover window and already supervise the processes the factory would otherwise duplicate.

Without a decision, every new feature can justify another supervisor, another channel or another state store, and the production line ends up with two owners for process truth and two for task truth.

## Proposal

Replace the drifted model with the boundary below: the Foreman heads the line, `agents-hub` is its brain runtime (Foreman model loop plus Mindcore reasoning over user-owned external Harnesses), Hub and pet are interaction surfaces inside the single-process Native Shell, HC is the sole worker control plane, Factory (`mstar-store` inside the single NSH process) is the single writer of production SQLite state, and Mindcore is an independent memory layer. The P42/P43 supervision, fd-3 channel and app-to-MCP escalation callback are closed; the standalone Node `packages/hub` DSH compatibility layer (`packages/hub/src/dsh/`), owned Node bootstrap, `bin/hub`, local HTTP/WS gateway, `runtime-probe` and `factory-mcp` are retired and deleted; HC is reused instead of supervising or channel-building in the Factory.

## Decision

The factory is one production line with one head. Its layers are fixed as follows.

| Role | Kind | Owns | Must not |
| --- | --- | --- | --- |
| Factory (single-process NSH + `mstar-store`) | Production line and sole SQLite business-state writer | Orders, cells, dispatch attempts, intent ledger, approvals, gates, alarms, conversation archive and pure-domain orchestration moved from `packages/hub` | Run a model loop itself; spawn or supervise worker terminals; open a second SQLite writer; expose a `bin/hub` HTTP/WS gateway |
| Foreman | The factory head, the orchestrator, externally a bot | Planning, decomposition, dispatch decisions, evidence triage, repair and relay decisions, owner-facing escalation intent | Write the SQLite ledger directly; own worker terminals; merge `main` itself; become a second state store |
| `agents-hub` (`agents-hub-nshm` in-process) | External brain runtime: Foreman model loop and Mindcore reasoning (`pure_reasoning`, `structured_shot`) | Multi-driver external Harness sessions (`discover`, `probeFor`/`openSession`, streaming turns, `cancel`, `close`), zero-credential hosting, session-tree reclamation with `ReclaimProof` (`class == Reclaimed`, `tree_exit` `gone` or `zombies_only`) | Hold or persist model-provider credentials; hold production state or write SQLite; spawn or own worker terminals; act as worker control plane or generic cell sandbox |
| Hub and pet (v0.3 updated) | Unified resident chief assistant surface and interaction layers in the same NSH process | Single resident Hub chief assistant persona (default customizable name `Xiao Xing`, driven via `agents-hub-nshm`, never recreated per Factory), unified with the `64×64` Pet overlay; Canvas, L0/L1/L2 feed, approvals, gates, alarms, and live Pet status bubbles reading Factory state | Spawn a second assistant instance per Factory; hold a second SQLite state store; expose a `bin/hub` HTTP/WS gateway; hold provider credentials |
| HC / `herdr-core` | Sole worker orchestration and terminal control plane | Worker terminals and process groups, PTYs and pipes, labels, settlement, `hc` supervision and the owner's human takeover window | Carry Factory task/gate semantics; write the Factory ledger; host the Foreman brain loop |
| Worker | An HC agent or another compatible agent in an HC terminal | One task in its terminal and worktree: execution, artifacts, structured evidence and exit codes | Write the Factory ledger; address other workers directly; require a factory-private channel |
| Mindcore | Independent memory layer (tenant per factory) and consumer of `agents-hub` reasoning | Durable knowledge and memory under its own store root; model calls for reasoning go through `agents-hub` (`pure_reasoning` / `structured_shot`) | Serve as Factory's business store; hold task state, approvals or gates; spawn its own Harness child |

A higher-level manager may later sit above the Foreman. No role, interface or state is assigned to it here; it is reserved space, not a current actor.

**Authority boundaries and data writers.**

| Data / capability | Sole owner or writer | Readers / users |
| --- | --- | --- |
| Orders, cells, dispatch attempts, intent ledger, approvals, gates, alarms | Factory via `mstar-store` in-process | Hub, pet, Foreman (through controlled Factory reads) |
| Conversation timeline, episodes and model-call accounting | Factory (pure-domain Archive core on `mstar-store`) | Hub, pet, Foreman |
| Worker evidence (exit code, structured report, before/after worktree state) | Worker produces; Factory records after observation | Foreman, deterministic gate |
| Worker terminal and process truth (address, labels, state) | `hc` (`herdr-core`) only | Factory (intent reconciliation), humans |
| Brain model loop and external Harness session lifecycle | `agents-hub` driving the selected external Harness | Factory's thin brain adapter, Mindcore reasoning adapter |
| Model credentials and login state | The external Harness's own credential store only | The external Harness only — never Factory, Hub, pet, `agents-hub` or `hc` |
| Long-term memory and knowledge | Mindcore (tenant store root) | Foreman and workers through bounded read paths |

Rules that follow from these tables:

- Zero-credential hosting: Factory, Desktop and `agents-hub` never read, map or persist provider API keys. Each external Harness manages its own credentials; if a Harness cannot authenticate, the brain session reports unavailable and Factory raises `ESCALATE_ALARM` rather than borrowing credentials.
- Zero-extra-friction sessions: `agents-hub` drives external Harnesses with no Cordis patch, no stripping of built-in tools and no custom host plugin. `agents-hub` holds no worker terminals and its sessions never serve as worker sandboxes. Session teardown must return `ReclaimProof` whose `class` is `Reclaimed`, with `tree_exit` `gone` or `zombies_only` — a tree `agents-hub` counts as gone — and never `Alive`.
- Escalation without the retired and deleted `factory-mcp` carrier: `ESCALATE_ALARM` and `escalateToHuman` in `packages/node` remain the pure-domain escalation ledger core, invoked through Factory's own controlled entry points and recorded in `mstar-store`. No Node stdio MCP carrier, dual-file `hrtime` receipts or model-side app-to-Factory callback is reintroduced.
- Deterministic state comes from an exit code, an observed worktree/artifact check or a protocol message, never from an agent's narrative.

**HC is reused, not reimplemented.** A factory-side supervisor would duplicate process-group creation, PTY handling, pipe bounds, signal escalation, descendant settlement and platform-specific termination — all of which HC already provides, and which the owner's other work already depends on. It would also create a second owner of process truth: the factory would believe a terminal is gone while the owner's core still shows it, or the reverse. Reusing HC keeps one takeover window over every factory, lets a cell's terminal outlive an application restart, and keeps the dangerous operation (killing a process tree) behind a label-scoped API instead of a new privilege. The earlier HC record already decided the shape: one shared core, full labels at terminal creation, reconciliation as a set comparison, and a symmetric difference that is reported rather than killed. This record adds no second core, no factory-private channel and no factory-owned supervision.

**The superseded designs are closed.** P42 `mstar-proc`, the P42 fd-3 private channel, the P43 app-to-MCP escalation callback over that channel, and P43's custom process supervision are not the target and must not be reintroduced. The cleanup change removed the merged `mstar-proc` module and its channel: no new caller, no new capability. P43's in-process hosting decision remains governed by the single-process record; only its supervision and channel halves are dropped. In the same direction, the standalone Node `packages/hub` DSH compatibility layer (`packages/hub/src/dsh/`), owned Node bootstrap, `bin/hub`, local HTTP/WS gateway, `apps/desktop/ext/runtime-probe` and `factory-mcp` stdio carrier are retired and deleted; `packages/hub`'s pure-domain orchestration (Archive, Episode and alarm semantics, intent handling and deterministic state transitions) runs in `apps/desktop` beside `mstar-store` and `agents-hub-nshm`, mounted by `apps/desktop/src/single-process-hub.ts`, as decided in [Use agents-hub as the external brain runtime inside single-process NSH](../../proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md).

**Configuration and persistence.** Persistence is settled by `proposed/architecture/2026-12-08-single-process-factory-runtime.md` and the external brain cutover: one application-owned SQLite file with one writer (`mstar-store`) inside the single-process NSH runtime. It holds business state and the ledger, not Mindcore and not user configuration. The isolated Node `node:sqlite` adapter (`packages/node/src/workspace/store-runtime.ts`) now serves only the standalone developer CLI and tests; production NSH code imports no `node:sqlite`, and with the standalone Node Hub deleted there is no cutover overlap or second writer. The configuration carrier is not settled: existing proposed ADRs mention a tracked repository-level provisioning file, but owner confirmation and the exact carrier are open, and this record names no file as the authority. The per-work-order charter is gitignored runtime input read by the cell, not configuration. Roles, skills and evaluation definitions are tracked declarative definitions, read-only to the runtime, and not configuration. App-level preferences are app-local. Runtime paths come from the app-data root plus explicit `stateDir` and `lockDir` host inputs (no `dshHome` requirement); only a standalone developer CLI resolves flags or environment variables. Runtime state — claims, leases, plans, iterations, reviews, scores and runs — is runtime-owned, and no definition is written back.

## Alternatives considered

- **Keep the P42/P43 model: Factory supervises processes and owns a private channel.** It gives the Factory exact control of capture, deadlines and child settlement. Lost because HC already owns those facts, the owner already runs it, and two supervisors produce two answers to "is this terminal alive?" The channel adds a second protocol to maintain for a path the Factory API can serve.
- **Keep the standalone Node `packages/hub` service and call it from NSH over HTTP/WS.** Preserves the owned Node bootstrap, bearer-token gateway and two-runtime supervision. Lost: duplicates `mstar-store` write authority and leaves two process models for one application.
- **Make `agents-hub` or the Foreman's external Harness session the worker runtime: Foreman dispatches subagents inside its own brain session.** One runtime, no HC. Lost because the brain session is the Foreman's context, not an isolation boundary: workers would share its context and credentials, lack HC terminal labels and human takeover windows, and tie worker lifetime to `ReclaimProof` brain-session teardown.
- **Make the Hub the backend and the brain: it owns models, conversation and task state.** Simplest for the UI. Lost because it puts a model behind every surface, makes the pet a second client of a second brain, and leaves the Foreman as a library inside the Hub rather than the head of the line. It also contradicts zero-credential hosting.
- **Treat Mindcore as the Factory's business store.** One store to operate. Lost because Mindcore is a memory layer with its own tenant boundary and no task semantics; task state, approvals and gates in it would turn every memory migration into a production-line migration.
- **One HC core per factory.** Real core-level isolation. Lost because the owner's single takeover window is the point; per-factory cores fragment that view and add a core lifecycle per factory.
- **Build a new, smaller supervisor instead of HC.** Avoids HC's free-text labels and same-UID trust model. Lost because it re-creates the hardest platform code and still leaves the owner with two windows. Label trust is already handled by reconciliation and intent-scoped kill checks.
- **Adopt orchestrator vocabulary: mailboxes, worker-to-worker channels, a coordinator relay.** Familiar to readers of orchestration tools. Lost because cells never address each other, path conflicts are deferred to PR merge, and the gate — not the end of a conversation — accepts work.

## Consequences

Positive:

- One worker supervisor (`hc`), one SQLite state writer (Factory on `mstar-store`) and one decision-maker (Foreman). Each fact has one owner and one place to look.
- Workers can outlive the application and remain visible to the owner; the Factory does not need PTY, process-group or signal code.
- The Foreman's brain can be replaced, switched or degraded across external Harnesses through `agents-hub` multi-driver sessions without changing the worker plane.
- `agents-hub` and Mindcore reasoning share one external brain runtime and one zero-credential boundary, with `ReclaimProof` on teardown instead of bespoke process-tree supervision.
- The Hub and the pet stay thin surfaces in the same NSH process; a new interaction surface is an adapter, not a new backend or gateway.
- Mindcore can evolve on its own schedule without blocking the line, and memory outages degrade memory rather than task state.
- The settled persistence boundary and the open configuration carrier are stated separately, so no file becomes an accidental second authority.

Migration obligations:

- Pure-domain code retained from `packages/hub` runs in `apps/desktop` behind the Node-free store contract (`packages/node/src/workspace/store-contract.ts`) bound statically to `mstar-store` (`apps/desktop/src/store-nsh.ts` and `apps/desktop/ext/mstar-store/`), mounted by `apps/desktop/src/single-process-hub.ts` (landed with PR #108/#109/#112). The isolated Node `node:sqlite` adapter (`packages/node/src/workspace/store-runtime.ts`) now serves only the standalone developer CLI and tests; the `packages/hub` server/gateway files are deleted with the standalone Node runtime; no second writer and no second database.
- The cleanup change removed `mstar-proc` and its fd-3 channel; no caller is cut over to it. `apps/desktop/ext/runtime-probe` and its `nsh.json` dependency entry are retired and deleted.
- `factory-mcp` and `factory-carrier-plugin` are retired and deleted, not migrated: escalation uses Factory-controlled entry points over `escalateToHuman` / `ESCALATE_ALARM`.
- No new frame codec, descriptor protocol or escalation callback is added.
- Any code that spawns, watches or kills a worker must go through the external HC program (`hc`); brain session processes are closed through `agents-hub` session `close()` and verified with `ReclaimProof`, never treated as `hc` worker terminals.
- Downstream CI tests the brain boundary with a thin TypeScript adapter fake plus `hub.registerAcpAgent()` pointed at a trusted local stdio ACP mock script, not with global dsh installs or Node-lease tests.

## Risks

- **HC becomes a hard dependency of dispatch.** Its version, socket and label behaviour are now on the production path; an HC outage stops new cells even though state remains readable. Version bounds come from the owning manifest/configuration and the alarm path carries outages.
- **Label trust is a discipline, not a guarantee.** A same-UID process can rewrite labels. The intent-log intersection and report-only symmetric difference are the mitigation, not a security boundary.
- **Escalation tool-surface gap.** Without the retired and deleted `factory-mcp` carrier, a model turn has no guaranteed built-in `escalate_to_human` tool unless a future carrier ADR adds one. Factory exposes escalation through controlled entry points and the retained `escalateToHuman` ledger core; unconfirmed tool demand never justifies re-adding a Node MCP sidecar.
- **Cutover overlap could create a transient second writer.** Running the legacy Node Hub and the in-process `mstar-store` writer against the same file simultaneously would violate single-writer SQLite. The cutover (PR #108/#109/#112) retired and deleted the Node Hub writer before enabling in-process business writes and drains/closes `agents-hub` sessions with `ReclaimProof` on switch or shutdown.
- **Residue invites regression.** The cleanup and cutover changes have merged; the retired `mstar-proc` and legacy Node Hub/DSH files are deleted from the tree. Future changes must not reintroduce them; acceptance checks guard the boundary.
- **Mindcore's read path is unowned.** A Foreman turn that reads memory creates a runtime dependency; memory degrades independently and Mindcore model calls route through `agents-hub` with deadlines and cancellation.
- **The declarative/runtime seam can drift.** Treating a proposed provisioning file as settled or promoting charters/preferences into configuration would create an undecided authority; tracked definitions stay read-only to the runtime.

## Acceptance criteria

- A worker is created, observed and settled only through `hc`; the Factory's source contains no PTY, process-group or worker-spawn implementation for workers.
- No factory process writes a descriptor-3 frame; a search finds no `escalation-channel` and no `mstar-proc` caller.
- The intent ledger, orders, cells, gates and alarms are written only by Factory through `mstar-store` in the single NSH process; a worker report is stored as evidence and never as a ledger row, and `node:sqlite` is not imported in production NSH code.
- `agents-hub-nshm` runs in-process in `apps/desktop` and drives the Foreman model loop and Mindcore `pure_reasoning` / `structured_shot` calls through external Harness sessions; `agents-hub` opens no worker terminal and writes no SQLite file.
- Zero-credential hosting: Factory, Hub, pet and `agents-hub` adapter code contain no provider API-key reads or credential-file mappings; external Harnesses authenticate in their own stores.
- `agents-hub` sessions apply no Cordis patch, strip no built-in Harness tools and load no Factory host plugin; closing a session returns `ReclaimProofView` mapped to `ExternalBrainReclaimProof` (`packages/hub/src/external-brain-port.ts`) with `treeState === "gone"` (from `tree_exit` `gone` or `zombies_only` in `apps/desktop/src/agents-hub-brain.ts`), and `isReclaimedProof` (`packages/hub/src/foreman-intent.ts`) encodes acceptance (calling it at every session close path completes in follow-up tracks).
- The standalone Node `packages/hub` server, owned Node bootstrap, `bin/hub`, `127.0.0.1:4270` listener, `apps/desktop/ext/runtime-probe` and `factory-mcp` stdio carrier are retired and deleted, absent from the shipped application path.
- Escalation writes go through `escalateToHuman` / `ESCALATE_ALARM` in `packages/node` against Factory SQLite: deduplicated alarms, request-id idempotency and operator-only acknowledgement pass without any MCP server or receipt file.
- The Hub and the pet import no model client and no second store; both read Factory state in-process through Factory interfaces.
- A Foreman decision never writes state directly; it becomes state only through a Factory-persisted intent transition, and merge/push belongs to the deterministic gate.
- Every factory-created worker terminal carries the closed seven-key label set — `factory_id`, `order_id`, `cell_id`, `dispatch_id`, `session_role`, `attempt_no`, `owner_app` — at creation, as `proposed/architecture/2026-12-01-hc-session-isolation-model.md` defines it and `proposed/architecture/2026-12-25-factory-exec-opaque-native-boundary.md` writes it; a kill is scoped by the intent log, and a mismatch raises an alarm instead of a kill.
- Mindcore is not imported by Factory's business store, and a Mindcore failure or reasoning outage leaves order, gate and approval operations working.
- A restart of the application leaves worker terminals alive in the owner's `hc` core; Factory re-attaches by `cell_id` and creates no duplicate terminal.
- Runtime paths resolve from the app-data root and explicit host inputs (no `dshHome` requirement), and the application graph has no production `node:sqlite` import.
- No file is named as the settled configuration carrier; the work-order charter and app-level preferences remain inputs or read-only preferences, and tracked definitions are never written by runtime state.
- The spec [foreman-dsh-hc-boundary.md](../../../specs/architecture/foreman-dsh-hc-boundary.md) and this record agree on every role and boundary; a change to one updates the other.

## References

- `proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md` — the external brain runtime, zero-friction boundary, `factory-mcp` retirement and role locks (supersedes `rejected/architecture/2026-12-01-foreman-dsh-embedding-channel.md`).
- [The factory is positioned as a third layer](../../proposed/feature/2026-12-02-factory-positioning-layers.md) — neither harness nor only orchestrator.
- `proposed/architecture/2026-12-01-factory-and-harness-lifecycle-authority.md` — the factory reads and writes no harness store; gate evidence is acceptance. Its P42/P43 process-plane reading is superseded here.
- [HC session isolation model](../../proposed/architecture/2026-12-01-hc-session-isolation-model.md) — one shared core, labels at creation, reconciliation and report-only symmetric difference.
- [Single-process factory runtime](../../proposed/architecture/2026-12-08-single-process-factory-runtime.md) — the application owns Hub services and factory tasks in one process; a transport adapter is optional, a private channel is not.
- `proposed/architecture/2026-12-01-factory-as-mindcore-tenant.md` — one factory, one tenant; Mindcore is a memory boundary, not the business store.
- `proposed/architecture/2026-12-01-task-leader-git-write-and-commit-ownership.md` — the agent never commits; the gate owns the commit.
- [Work-order dispatch reliability](../../proposed/architecture/2026-12-02-work-order-dispatch-reliability.md) — the intent log as the outbox and the dispatch fence.
- [Foreman merge boundary (three layers)](../../proposed/architecture/2026-12-01-foreman-no-shell-boundary.md) — zero-extra-friction Harness boundary backed by single-writer ledger and external merge gates.
- `proposed/architecture/2026-12-01-repo-mount-exclusivity.md` — cells never address each other; conflicts are deferred to PR merge.
- [Advisory scorers and benchmarks (archived)](../../archived/architecture/2026-12-11-advisory-scorers-and-benchmarks.md) — archived before implementation due to direct conflict with `2026-12-01-factory-and-harness-lifecycle-authority.md` over `.mstar/store.db` access.
- `proposed/feature/2026-12-01-charter-location-and-ignore-mechanism.md` — proposes a tracked repository-level provisioning file; owner confirmation and the exact carrier are open, and the charter is gitignored runtime input.
