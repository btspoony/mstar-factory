# Architecture: Foreman, agents-hub, HC and Mindcore boundaries

## Scope

This specification fixes the target boundary between the factory head (Foreman), its external brain runtime (`agents-hub`), the sole worker orchestration and terminal control plane (`hc` / `herdr-core`), the single SQLite business-state writer (Factory in single-process Native Shell on `mstar-store`), the interaction surfaces the owner uses (Hub and pet), and the independent memory layer (Mindcore).

It covers role ownership, authority and data-writer boundaries, worker lifecycle, interaction surfaces, memory boundaries, configuration and persistence, and the retired designs that must not return. It does not define the wire format of a worker report, the Mindcore API, or the transport of an external bot.

The decision record is [ADR: Foreman owns the line, agents-hub runs its brain, HC runs the workers, and Mindcore remembers](../../adr/proposed/architecture/2026-12-12-foreman-dsh-hc-boundary.md); the external Harness runtime and cutover decisions are owned by [ADR: Use agents-hub as the external brain runtime inside single-process NSH](../../adr/proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md); and the v0.3 Attention Hub direction (unified resident chief assistant, `hub_inbox`/`hub_outbox`, Layout 3a, 4-card work templates, and cross-platform multi-process Mindcore) is owned by [ADR: v0.3 Attention Hub, unified assistant persona, 4-card work templates, and cross-platform multi-process Mindcore](../../adr/proposed/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md). This page and the governing ADRs must agree on every role and boundary.

## Current state

> **Cutover status:** The single-process NSH cutover has landed: `apps/desktop/nsh.json` ships four dependencies (`updater-native`, `mstar-store`, `agents-hub-nshm` `0.3.0` with feature `all-drivers`, and `factory-exec`), the in-process `agents-hub-nshm` runtime, single-process `mstar-store` business writes and the pure-domain Hub core mounted by `apps/desktop/src/single-process-hub.ts` are current. Session teardown maps `ReclaimProofView` to `ExternalBrainReclaimProof` (`packages/hub/src/external-brain-port.ts`). The standalone Node Hub, its HTTP/WS gateway, the DSH compatibility layer, `runtime-probe` and `factory-mcp` are deleted. Under v0.3 (`2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md`), Hub owns the single resident chief assistant persona (`Xiao Xing`, unified with the `64×64` Pet overlay), and Mindcore moves to cross-platform multi-process access (in-process `mindcore-nshm` plus upstream `mindcore-mcp` stdio / `mindcore-cli`, zero Unix socket / daemon / TCP). The `hub_inbox`/`hub_outbox` kernel, interactive `hc` `orche` orchestration, Canvas UI wiring, and `mindcore-nshm` co-link remain pending Tracks V1–V3. The file name is historical and is kept unchanged to avoid breaking external references.

### Implementation status and migration overlap

- The role split, zero-credential hosting, single-writer ledger and retirement list below are the normative boundary. The in-process `agents-hub-nshm` brain runtime, the `mstar-store` single-writer store and the pure-domain Hub core mounted by `apps/desktop/src/single-process-hub.ts` have landed; the version-gated `hc` write surface (`terminal.run`/`send`/`kill`) remains pending. Mindcore is currently a port with a fake adapter (`packages/node/src/ports/mindcore.ts`); its `Reasoner` model calls are specified to route through `agents-hub`.
- The legacy standalone Node Hub (server, DSH compatibility layer, owned Node bootstrap, `bin/hub`, local HTTP/WS gateway, DSH-bound `foreman-resident.ts`/`foreman-episode.ts`), `apps/desktop/ext/runtime-probe`, and `factory-mcp` / `factory-carrier-plugin` are deleted. The pure-domain Hub core in `packages/hub/src` (`bus`, `store`, `external-brain-port`, `foreman-*`) is mounted in-process by `apps/desktop/src/single-process-hub.ts` over `mstar-store` and `agents-hub-nshm`.
- `agents-hub` sessions are drained and closed with `ReclaimProof` on switch or shutdown, and the updater's active-work gate drains the in-process Hub before an install. At most one writer (`mstar-store` in the single NSH process) writes the application SQLite file at any instant.

### Role table

| Role | Kind | Owns | Must not |
| --- | --- | --- | --- |
| Factory (single-process NSH + `mstar-store`) | Production line and sole SQLite business-state writer | Orders, cells, dispatch attempts, intent ledger, approvals, gates, alarms, conversation archive and pure-domain orchestration moved from `packages/hub` | Run a model loop itself; spawn or supervise worker terminals; open a second SQLite writer; expose a `bin/hub` HTTP/WS gateway |
| Foreman | The factory head, the orchestrator, externally a bot | Planning, decomposition, dispatch decisions, evidence triage, repair and relay decisions, owner-facing escalation intent | Write the SQLite ledger directly; own worker terminals; merge `main` itself; become a second state store |
| `agents-hub` (`agents-hub-nshm` in-process) | External brain runtime: Foreman model loop and Mindcore reasoning (`pure_reasoning`, `structured_shot`) | Multi-driver external Harness sessions (`discover`, `probeFor`/`openSession`, streaming turns, `cancel`, `close`), zero-credential hosting, session-tree reclamation with `ReclaimProof` (`tree_exit == Gone`) | Hold or persist model-provider credentials; hold production state or write SQLite; spawn or own worker terminals; act as worker control plane or generic cell sandbox |
| Hub and pet | Interaction surfaces in the same NSH process | Conversation, task projections, approvals, gates, alarms; pet presence and quick actions reading Factory state | Hold a model of their own, a second brain or a second state store; talk to a Node Hub gateway |
| HC / `herdr-core` | Sole worker orchestration and terminal control plane | Worker terminals and process groups, PTYs and pipes, labels, settlement, `hc` supervision and the owner's human takeover window | Carry Factory task/gate semantics; write the Factory ledger; host the Foreman brain loop |
| Worker | An HC agent or another compatible agent in an HC terminal | One task in its terminal and worktree: execution, artifacts, structured evidence and exit codes | Write the Factory ledger; address other workers directly; require a factory-private channel |
| Mindcore | Independent memory layer (tenant per factory) and consumer of `agents-hub` reasoning | Durable knowledge and memory under its own store root; model calls for reasoning go through `agents-hub` (`pure_reasoning` / `structured_shot`) | Serve as Factory's business store; hold task state, approvals or gates; spawn its own Harness child |

A higher-level manager may later sit above the Foreman. No role, interface or state is assigned to it here; it is reserved space, not a current actor.

### Authority and data writers

| Data / capability | Sole owner or writer | Readers / users |
| --- | --- | --- |
| Orders, cells, dispatch attempts, intent ledger, approvals, gates, alarms | Factory via `mstar-store` in-process | Hub, pet, Foreman (through controlled Factory reads) |
| Conversation timeline, episodes and model-call accounting | Factory (pure-domain Archive core on `mstar-store`) | Hub, pet, Foreman |
| Worker evidence (exit code, structured report, before/after worktree state) | Worker produces; Factory records after observation | Foreman, deterministic gate |
| Worker terminal and process truth (address, labels, state) | `hc` (`herdr-core`) only | Factory (intent reconciliation), humans |
| Brain model loop and external Harness session lifecycle | `agents-hub` driving the selected external Harness | Factory's thin brain adapter, Mindcore reasoning adapter |
| Model credentials and login state | The external Harness's own credential store only | The external Harness only — never Factory, Hub, pet, `agents-hub` or `hc` |
| Long-term memory and knowledge | Mindcore (tenant store root) | Foreman and workers through bounded read paths |

Rules that follow from the tables:

- **Zero-credential hosting:** Factory, Desktop, Hub, pet and `agents-hub` never read, hold, map or persist provider API keys or login state. Each external Harness manages its own credentials; if a Harness cannot authenticate, the brain session reports unavailable and Factory raises `ESCALATE_ALARM` rather than borrowing credentials.
- **Zero-extra-friction sessions:** `agents-hub` drives external Harnesses with no Cordis patch, no stripping or disabling of built-in Harness tools and no injected custom host plugin. `agents-hub` holds no worker terminals and its sessions never serve as worker sandboxes.
- **`ReclaimProof` reclamation:** closing a brain session through `agents-hub` session `close()` must return `ReclaimProof` with `tree_exit == Gone` for that session's process tree, on success, deadline, cancellation and shutdown paths alike.
- **Intent-first single-writer ledger:** an intent is persisted to the Factory ledger by Factory before any business effect is claimed from it. Orders, cells, intents, approvals, gates, alarms and archives are written only by Factory through `mstar-store`. Merges and releases pass external deterministic merge gates, never model narration or a model-driven merge of `main`.
- **Escalation without `factory-mcp`:** `ESCALATE_ALARM` and `escalateToHuman` in `packages/node` remain the pure-domain escalation ledger core, invoked through Factory's own controlled entry points and recorded in `mstar-store` (see [factory-alarm-and-escalation-result.md](factory-alarm-and-escalation-result.md)). No Node stdio MCP carrier, dual-file monotonic `hrtime` receipt files (`mcp-ready.json`, `dsh-ready.json`, `dsh-closed.json`), `factory-carrier-plugin` or model-side app-to-Factory callback is reintroduced. Real-time model-callable tool carriers are deferred to a separate future ADR only when a concrete multi-tool requirement preserves multi-Harness compatibility and the single-Mach-O constraint.
- **Deterministic state:** state comes from an exit code, an observed worktree/artifact check or a protocol message, never from an agent's narrative.

**HC is reused, not reimplemented.** Factory-side worker supervision would duplicate process-group creation, PTY handling, pipe bounds, signal escalation, descendant settlement and platform-specific termination, and would create a second owner of process truth beside the owner's core. One shared `hc` core keeps one owner takeover window over every factory, lets a worker terminal outlive an application restart, and keeps process-tree termination behind a label-scoped API.

### Worker lifecycle

1. **Plan.** The Foreman decides a dispatch. Factory commits the state transition and the dispatch intents in one SQLite transaction before any side effect.
2. **Provision.** Factory ensures the worktree and asks `hc` for a terminal through `hc`'s public API (`terminal.run` with the full label set at creation: `factory_id`, `order_id`, `cell_id`, `dispatch_id` and `session_role`). No terminal is observable without `factory_id`.
3. **Work.** The agent named by the charter runs in that `hc` terminal. It reads input and writes output; it does not acquire git commit authority (the deterministic gate commits) and does not open a peer channel.
4. **Report.** Worker evidence is the process exit code, the structured runner report and the before/after `git status --porcelain=v2` pair captured by the gate. Factory records observed evidence; a worker never writes a ledger row.
5. **Accept or repair.** The gate decides acceptance. The Foreman may request a sticky repair in the same terminal or a relay in a new one through Factory intents; both consume the repair budget Factory owns. A crash is bounded by time, not by a repair round.
6. **Takeover.** A human takes over through `hc`'s own window and label, not through a Factory terminal proxy. Factory observes terminal state and does not fight the owner for it.
7. **Teardown.** Factory asks `hc` to kill only the subtree its intent log addresses, and reports a label/intent symmetric difference as an alarm rather than acting on it. `hc` owns worker process settlement; `agents-hub` brain sessions are closed and reclaimed through `agents-hub` `close()` + `ReclaimProof`, never killed as `hc` worker terminals.

Every factory-created terminal carries its full label set at creation. Reconciliation compares the Factory intent log with `hc` labels as a set comparison and reports the symmetric difference; a mismatch raises an alarm instead of a kill.

### Interaction surfaces

| Surface | What happens there | What it is not |
| --- | --- | --- |
| Hub | Conversation, task and gate views, approvals, alarms, owner input inside the single NSH process | A separate Node backend, a brain, a model host or a second state store |
| Pet | The same Factory state as a desktop presence, plus quick actions | A second state authority or a direct model client |
| External bot | The Foreman's owner-facing channel through a transport adapter over Factory interfaces | A separate agent runtime or a second conversation store |
| `hc` window / herdr-app | The owner watches and takes over a worker terminal | A Factory-owned terminal multiplexer |
| Repository and PR surfaces | The result of accepted work after the external merge gate | A worker-to-worker channel |

The external bot identity is a transport concern: one Foreman, one timeline, one state. A second adapter never creates a second Foreman.

### Memory boundary

- **Business state** lives in Factory's application SQLite store on `mstar-store`: orders, cells, dispatch attempts, intents, approvals, gates, alarms and the conversation archive. It is transactional and single-writer.
- **Working memory** lives in the open `agents-hub` session on the selected external Harness and is bounded by episode rules ([foreman-event-timeline.md](foreman-event-timeline.md)); it is not durable knowledge and is never read as business state.
- **Worker context** lives in the worker host's native session inside its `hc` terminal. Factory receives evidence, not the worker transcript.
- **Long-term memory** belongs to Mindcore under its own per-factory tenant store root (`mind_id = "factory:<factory_id>"`), accessed through one Mindcore adapter module. Mindcore model reasoning (`pure_reasoning` / `structured_shot` or an explicit `agents-hub` session turn) runs through `agents-hub` with deadlines, cancellation and `ReclaimProof` teardown — Mindcore never spawns its own Harness child. Mindcore is not Factory's business store, and the two are never merged into one database. A Mindcore outage degrades memory, not order, gate or approval operations.

### Configuration and persistence

- **Persistence is settled:** one application-owned SQLite file with one writer (`mstar-store`) inside the single-process NSH runtime. It holds business state and the ledger, not Mindcore and not user configuration. The isolated Node `node:sqlite` adapter (`packages/node/src/workspace/store-runtime.ts`) serves the standalone developer CLI and tests only; production NSH code imports no `node:sqlite`. Shared store consumers depend only on the Node-free store contract (`packages/node/src/workspace/store-contract.ts`).
- **Configuration carrier is not settled:** no tracked file is named here as the configuration authority. Existing proposed ADRs mention a repository-level provisioning file, but owner confirmation and the exact carrier are open.
- The per-work-order charter is gitignored runtime input read by the cell, not configuration. Roles, skills and evaluation definitions are tracked declarative definitions, read-only to the runtime. App-level preferences are app-local, not Factory configuration. Runtime state (claims, leases, plans, iterations, reviews, scores and runs) is runtime-owned and never written back into a tracked definition.
- Runtime paths resolve from the app-data root plus explicit `stateDir` and `lockDir` host inputs. There is no `dshHome` input requirement and no application-graph dependence on `dshHome` or scattered path environment variables; only a standalone developer CLI resolves flags or environment variables into host inputs.

### Retired and superseded designs

The following designs are closed. They must not be reintroduced, extended, or used to justify a new caller.

| Retired design | Why it is closed | Disposition |
| --- | --- | --- |
| P42 `mstar-proc` native process supervision | Duplicates `hc` as a worker supervisor and creates two answers to whether a terminal is alive | Removed by the cleanup change; no new caller, no new capability |
| P42 fd-3 private per-child channel | No bespoke descriptor protocol between Factory and workers or tool hosts | No new channel, frame codec or reader |
| P43 app-to-MCP escalation callback over fd-3 | Escalation is Factory ledger state written via `escalateToHuman` / `ESCALATE_ALARM`, not a model-side callback | Callback is never built; escalation uses Factory-controlled entry points |
| P43 custom process supervision on `mstar-proc` | Duplicates `hc` and makes Factory a worker process supervisor | Dropped; in-process NSH hosting remains governed by [single-process factory runtime ADR](../../adr/proposed/architecture/2026-12-08-single-process-factory-runtime.md) |
| Standalone Node `packages/hub` service, DSH compatibility layer, owned Node bootstrap, `bin/hub` and local HTTP/WS gateway | Second runtime process, bearer-token gateway and competing `node:sqlite` writer beside `mstar-store` | Retired and deleted; pure-domain Archive, alarm and intent semantics live in `packages/node`, Episode semantics live in `packages/hub/src`, and the service is mounted in-process by `apps/desktop/src/single-process-hub.ts` on `mstar-store` |
| `apps/desktop/ext/runtime-probe` and its `nsh.json` `dependencies["runtime-probe"]` entry | Bespoke shell-scraping and Node/DSH version/composition probe superseded by `agents-hub-nshm` discovery | Retired and deleted; see [onboarding](onboarding.md) |
| `factory-mcp` stdio server, `factory-carrier-plugin` and dual `hrtime` readiness receipts | DSH-specific single-tool over-engineering that blocks non-MCP Harness bindings and ties Factory to Node | Retired and deleted; `ESCALATE_ALARM` and `escalateToHuman` pure-domain ledger core retained in `packages/node` |
| Managed dsh home/installation, exact dsh version/composition pinning and Factory dsh account-sign-in bridge | Factory no longer installs, manages or signs in to a private Harness runtime; external Harnesses own their own install and credentials | Retired and deleted from current specs; safety invariants live in the [external brain ADR](../../adr/proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md) and this page |
| Using an `agents-hub` brain session as a worker runtime or subagent sandbox | Brain sessions share the Foreman's context, lack `hc` labels/takeover windows, and tie worker lifetime to `ReclaimProof` session teardown | Forbidden; workers run only in `hc` terminals |

### Open questions

- **Mindcore read path inside a turn:** which bounded memory reads may happen inside a Foreman turn without making Mindcore an availability dependency of the production line; the default rule is that memory failure degrades memory only.
- **Worker evidence schema:** the structured report shape and storage location for compatible non-`hc`-agent workers are not frozen.
- **`hc` write surface rollout:** the version-gated `terminal.run`/`send`/`kill` surface and its label assertion failure modes remain pending.
- **External bot transports and manager layer:** which external bot transports ship, and whether a manager above the Foreman ever gets an owner-approved role, are undecided.
- **Configuration carrier and definition locations:** which tracked file (if any) carries Factory configuration, and where roles, skills and evaluation definitions live without becoming a second configuration authority.

## Invariants

> All invariants below hold in the current single-process NSH runtime; the `hc` write surface (`terminal.run`/`send`/`kill`) and Mindcore reasoning remain pending implementation.

- **One worker control plane:** only `hc` (`herdr-core`) creates, watches and settles worker terminals and worker processes. Factory contains no worker PTY, process-group or worker-spawn supervisor and reintroduces no `mstar-proc` or fd-3 channel.
- **One SQLite writer:** only Factory writes business state (orders, cells, dispatch attempts, intent ledger, approvals, gates, alarms, conversation archive) through `mstar-store` in the single NSH process. `agents-hub`, workers, Hub-as-surface, pet and Mindcore write zero business SQLite rows; production NSH code imports no `node:sqlite`.
- **One brain runtime, brain-only scope:** `agents-hub-nshm` runs in-process in `apps/desktop` and drives the Foreman model loop through external Harness sessions; Mindcore `pure_reasoning` / `structured_shot` reasoning is specified to route through `agents-hub` once Mindcore lands. `agents-hub` opens no worker terminal and writes no SQLite file.
- **Zero-credential hosting:** Factory, Desktop, Hub, pet and `agents-hub` adapter code read, hold, map and persist no provider API keys or login state. External Harnesses authenticate in their own credential stores. When a Harness cannot authenticate, Factory raises `ESCALATE_ALARM` rather than borrowing credentials.
- **Zero-extra-friction boundary:** `agents-hub` sessions apply no Cordis patch, strip or disable no built-in Harness tools, and load no Factory host plugin. At least the supported multi-driver set works without per-Harness Factory code branches.
- **`ReclaimProof` on teardown:** closing or cancelling a brain session returns `ReclaimProof` with `tree_exit == Gone` in 100% of teardown checks, leaving no orphan model or Harness child process.
- **No retired runtime surfaces in the shipped application path:** the standalone Node `packages/hub` server, owned Node bootstrap, `bin/hub`, local HTTP/WS Hub gateway, `apps/desktop/ext/runtime-probe` (and its former `nsh.json` dependency entry), `factory-mcp` stdio carrier, `factory-carrier-plugin`, and dual-file `hrtime` readiness receipt files are deleted and must not return.
- **Escalation ledger without MCP:** escalation writes go through `escalateToHuman` / `ESCALATE_ALARM` in `packages/node` against Factory SQLite with deduplicated alarms, request-id idempotency and operator-only acknowledgement, and work with no MCP server and no receipt files.
- **Intent-first and gate-owned merges:** a Foreman decision writes no state directly; it becomes state only through a Factory-persisted intent transition, persisted before side effects. Merge/push belongs to external deterministic gates, never to the Foreman or `agents-hub`.
- **Thin interaction surfaces:** Hub and pet live in the same NSH process, import no model client and no second store, talk to no Node Hub gateway, and read Factory state in-process through Factory interfaces.
- **Workers isolated from brain sessions and ledger:** `agents-hub` is never a worker; a worker never runs inside the Foreman's brain session. A worker writes no ledger row and opens no peer channel. Every factory-created worker terminal carries `factory_id`, `order_id`, `cell_id`, `dispatch_id` and `session_role` at creation; a kill is scoped by the intent log and a mismatch raises an alarm instead of killing.
- **Deterministic state:** an agent's narrative is never recorded as state; Factory records only exit codes, observed worktree/artifact checks or protocol messages.
- **Restart survival and single `hc` core:** all factories share the owner's one `hc` core. Restarting the application leaves worker terminals alive in `hc`; Factory re-attaches by `cell_id` and creates no duplicate terminal. A worker report is stored as observed evidence, never as a ledger transition row.
- **Mindcore isolation:** Mindcore has its own tenant store root and is never imported by Factory's business store as a business table authority. A Mindcore failure or reasoning outage leaves order, gate and approval operations working. Mindcore reasoning routes through `agents-hub` and spawns no direct Harness child process.
- **Packaging and permission ceiling:** the macOS `.app` stays one Mach-O binary and bundles no Node, dsh or `hc`. `apps/desktop/nsh.json` grants no JS `process` or `network` capabilities, and any new native filesystem boundary requires explicit Owner approval.
- **Configuration and runtime paths:** runtime paths come from the app-data root and explicit host inputs (`stateDir`, `lockDir`), with no `dshHome` requirement and no production NSH `node:sqlite` import. No file is named as the settled configuration carrier; the charter and app-level preferences remain runtime inputs or read-only preferences, and tracked roles, skills and evaluation definitions are never written by runtime state.

## Where it lives

| Concern | Authoritative path |
| --- | --- |
| Boundary decision records | [v0.3 master ADR](../../adr/proposed/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md), [Boundary ADR](../../adr/proposed/architecture/2026-12-12-foreman-dsh-hc-boundary.md), [external brain ADR](../../adr/proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md), [this spec](foreman-dsh-hc-boundary.md) |
| Node-free store contract and pure-domain ledger | `packages/node/src/workspace/store-contract.ts`, `intent-log.ts`, `alarm-log.ts`, `factory-tools.ts`, `factory-notepad.ts`, `factory-registry.ts`, `foreman-archive.ts` |
| Store binding in NSH | `apps/desktop/src/store-nsh.ts` and `apps/desktop/ext/mstar-store/` (static `mstar-store` Rust binding); `packages/node/src/workspace/store-runtime.ts` (isolated Node `node:sqlite` adapter for the standalone developer CLI and tests only) |
| `agents-hub-nshm` brain adapter | in-process inside `apps/desktop` via the linked `agents-hub-nshm` module (versions owned by `apps/desktop/nsh.json` and `apps/desktop/nsh.lock`); `apps/desktop/src/agents-hub-brain.ts` adapts it to `ExternalBrainPort`, and `apps/desktop/src/single-process-hub.ts` mounts the pure-domain core in `packages/hub/src` |
| Retired Node Hub and DSH runtime (deleted) | `packages/hub/src/serve.ts`, `server.ts`, `packages/hub/src/dsh/`, `packages/hub/src/factory-mcp/`, `apps/desktop/ext/runtime-probe/` (all removed); current pure-domain core: `packages/hub/src/{bus,store,external-brain-port,foreman-*}.ts` |
| Pure-domain Archive, episode and conversation specs | [foreman-event-timeline.md](foreman-event-timeline.md), [foreman-conversation.md](foreman-conversation.md) |
| Escalation ledger spec | [factory-alarm-and-escalation-result.md](factory-alarm-and-escalation-result.md) |
| Mindcore port and delivery record | `packages/node/src/ports/mindcore.ts`; [Mindcore delivery ADR](../../adr/proposed/architecture/2026-12-08-mindcore-delivery-as-an-nshm.md) |
| Worker control plane | the external `hc` (`herdr-core`) program; no in-repo worker supervisor |
| Runtime paths | `apps/desktop/src/app-data.ts` plus explicit host `stateDir` and `lockDir` inputs |
| Single-process NSH hosting decision | [Single-process factory runtime ADR](../../adr/proposed/architecture/2026-12-08-single-process-factory-runtime.md), [NSH shell and runtime ownership ADR](../../adr/proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md) |

## Change obligations

- Any change to a role, authority, data writer, reclamation rule or the chief-assistant/Foreman/worker/state boundary updates this page and [ADR `2026-12-12-foreman-dsh-hc-boundary`](../../adr/proposed/architecture/2026-12-12-foreman-dsh-hc-boundary.md) (and [ADR `2026-12-25-v03-attention-hub-and-multiprocess-mindcore`](../../adr/proposed/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) for v0.3 Hub/Mindcore contracts) in the same change; a change to the cutover scope also updates the external brain ADR.
- A new worker carrier, terminal operation or label key updates this page and the `hc` boundary records; worker operations must remain behind `hc`.
- Moving pure-domain Archive/Episode/alarm code out of `packages/hub` updates [foreman-event-timeline.md](foreman-event-timeline.md) and [foreman-conversation.md](foreman-conversation.md) in the same change and must preserve `mstar-store` single-writer ownership.
- A new business store, a second SQLite writer, or routing Mindcore model calls outside `agents-hub` requires a superseding ADR before code changes.
- Reintroducing process supervision, a private descriptor channel, `factory-mcp`/receipt carriers, a Harness profile/Cordis patch, credential custody, or a worker mailbox requires a superseding ADR, never an implementation detail.
