# Architecture: Foreman, agents-hub, HC and Mindcore boundaries

## Scope

Fixes the current boundary between the resident Hub chief assistant (`hub_chief`), its external Harness runtime, the single-process Factory state writer, the external `hc`/Herdr worker control plane, the Hub and Pet surfaces, and the independent Mindcore memory layer.

Covers role ownership, worker lifecycle, event flow, interaction surfaces, persistence, memory and retired designs. It does not define the external Harness wire format, the Mindcore API, or an external bot transport. The filename is historical; `dsh` is not a current runtime dependency.

Governing records: [Foreman boundary](../../adr/implemented/architecture/2026-12-12-foreman-dsh-hc-boundary.md), [external brain runtime](../../adr/implemented/architecture/2026-12-24-agents-hub-external-brain-runtime.md), [single-process Factory](../../adr/implemented/architecture/2026-12-08-single-process-factory-runtime.md) and [Attention Hub](../../adr/implemented/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md).

## Current state

### Runtime and ownership

| Role | Owns | Must not |
| --- | --- | --- |
| Factory | Business SQLite through `mstar-store`, orders, cells, dispatch intents, approvals, gates, alarms, Archive and deterministic orchestration | Run a model loop, spawn/supervise worker terminals, open a second SQLite writer or expose a Hub gateway |
| `hub_chief` | The single resident owner-facing assistant persona and timeline across factories | Become one assistant per factory, hold credentials or write business state directly |
| `agents-hub-nshm` | External Harness discovery, model sessions, streaming turns, cancellation and reclamation proof | Own worker terminals, host a generic sandbox or write business SQLite |
| Hub and Pet | In-process conversation, Canvas/List/Templates/Settings, decisions, alarms and Pet presence over Factory state | Hold a model client or second store |
| `hc` / Herdr | Worker terminals, process groups, PTYs, labels, settlement and the owner's takeover window | Carry Factory task/gate semantics or host the chief-assistant loop |
| Worker | One task in an `hc` terminal/worktree, its artifacts and structured evidence | Write the Factory ledger, address peer workers or claim merge authority |
| Mindcore | Per-factory tenant memory, candidate capture, recall, review/absorb, ingestion and adoption | Serve as Factory's business store or spawn its own Harness child |

The desktop links `updater-native`, `mstar-store`, `agents-hub-nshm`, `factory-exec` and `mindcore-nshm`; versions are owned by `apps/desktop/nsh.json` and `apps/desktop/nsh.lock`. The pure-domain Hub core runs in-process through `apps/desktop/src/single-process-hub.ts`. `App.tsx` supplies `dataDir` and `mstarView: {}`, mounts the production Hub, and connects the Pet to scene events and snapshots. The shared scene contract is `packages/hub/src/scene-ir.ts`, re-exported by `apps/desktop/src/components/scene-ir-contract.ts`.

### Worker and takeover path

1. The chief assistant produces an intent; Factory persists the intent before any worktree or worker effect.
2. `factory-exec` verifies the repository, creates or reopens the locked namespaced worktree and records the base HEAD.
3. The worker runs in an `hc` terminal carrying the closed seven-key label set. Interactive Foreman lines use `hc --keep orche` through `runSession`; the one-shot `runWorker` API and `WorkerPanel` are retired.
4. `hc events --json` and atomic per-factory `workspace/outbox/` drops feed `hub_inbox` through `hcEvents` and `outboxIngestor`. Factory records observed evidence, never a worker's narrative as state.
5. Human takeover calls `herdr-app do agent.focus`. `TAKING_OVER` suppresses automatic sends and automatic scene progression; hand-back clears the suppression after the current terminal state is observed.
6. `hc` owns process settlement. Brain sessions close through `agents-hub` with `ReclaimProofView` mapped to `ExternalBrainReclaimProof`.

`factory-exec` enforces canonical path fencing, closed parameters, bounded output, external-call timeouts and enriched executable paths. It rechecks live labels before send/read/kill and exposes read-only `list_all_hc_terminals`, `herdr_focus` and `list_herdr_templates`. It exposes no general shell.

### Event and attention path

`hub_inbox` and `hub_outbox` persist in `mstar-store`. A zero-LLM gate removes title/spinner churn and classifies accepted events as L0 silent Canvas state, L1 assistant-feed material or L2 owner decisions. L2 cards are conclusion-first and have no preselected option. `handoffCompact` performs asynchronous `0.6E` handoff-header compaction; durable constraints remain in Archive/Identity and Mindcore.

The production console renders `SceneRenderer` with `factory-soft-dashboard` and `plain-list`, plus Canvas, List, Templates and Settings views. `HubAssistantPanel` presents the single assistant timeline and OpenUI dynamic summary cards. There is no new-chat surface.

### Memory path

`mindcore-nshm` opens a Hub Mind under `${dataDir}/hub/mind/` and a Factory Mind under `${dataDir}/factories/<id>/mind/`. The Hub performs serial candidate `review`, `absorb`, `ingestStep` and cross-Mind `adopt`. Concurrent `hc orche`/`pm` terminals use upstream `mindcore-mcp` over stdio or `mindcore-cli` for least-privilege recall/read/capture against the multi-process-safe store.

Mindcore reasoning routes through `agents-hub`; it opens no direct Harness child and holds no provider credential. Memory failure degrades memory operations without stopping order, gate or approval operations. No Unix socket, daemon or local TCP/HTTP listener is introduced.

### Persistence and retired surfaces

`mstar-store` is the sole application SQLite writer. `packages/node` retains the shared domain and store contract plus the still-referenced alarm, intent, registry, archive and escalation modules. The isolated Node `store-runtime.ts` serves the developer CLI and tests only; production NSH code imports no `node:sqlite`.

The standalone Node Hub, HTTP/WS gateway, DSH compatibility layer, owned Node bootstrap, `runtime-probe`, `mstar-proc`, fd-3 channel, `factory-mcp` and dual-file readiness receipts remain deleted. App preferences and the gitignored work-order charter are runtime inputs, not a settled tracked Factory configuration carrier.

## Invariants

- Only Factory writes business SQLite, and only through `mstar-store` in the single NSH process. Workers, Hub, Pet, `agents-hub` and Mindcore write zero business rows.
- Only `hc` creates, observes and settles worker terminals. Factory contains no worker PTY, process-group supervisor or general `exec` boundary.
- `agents-hub-nshm` drives external Harness sessions without Cordis patches, stripped built-in tools, custom host plugins or Factory credential custody.
- Every opened brain session closes with verified reclamation proof; an unproven reclaim never reports a clean rotation.
- Every factory-created terminal carries `factory_id`, `order_id`, `cell_id`, `dispatch_id`, `session_role`, `attempt_no` and `owner_app` at creation. A live-label mismatch refuses the operation instead of guessing.
- `TAKING_OVER` permits no automatic send or automatic scene progression until hand-back.
- Archive rows are append-only; turn claims and event ids deduplicate redelivery; model usage absent from a driver remains absent rather than zero.
- Mindcore has its own tenant root and authority model. It is never imported as a business-table authority, and its failure does not stop the production line.
- The macOS package remains one Mach-O and bundles no Node, dsh, `git` or `hc`. JavaScript `process` and `network` remain ungranted; filesystem access remains `${dataDir}`.
- Packaged LaunchServices cold-start and live multi-factory/Mindcore behavior are not reported as verified without the separate external E2E evidence.

## Where it lives

| Concern | Authoritative path |
| --- | --- |
| Production assembly | `apps/desktop/App.tsx`, `apps/desktop/src/single-process-hub.ts`, `apps/desktop/src/console-state-ports.ts` |
| Shared scene contract | `packages/hub/src/scene-ir.ts`, `apps/desktop/src/components/scene-ir-contract.ts` |
| External Harness adapter | `apps/desktop/src/agents-hub-brain.ts`, `apps/desktop/src/agents-hub-engine.ts`, linked `agents-hub-nshm` |
| Worker/native boundary | `apps/desktop/src/factory-exec.ts`, `apps/desktop/ext/factory-exec/src/` |
| Event ingestion and attention | `apps/desktop/src/hc-events.ts`, `apps/desktop/src/outbox-ingest.ts`, `packages/hub/src/hub-events.ts`, `packages/hub/src/hub-store.ts` |
| Console and Pet surfaces | `apps/desktop/src/components/ForemanConsole.tsx`, `HubAssistantPanel.tsx`, `SceneRenderer.tsx`, `PetDock.tsx`, `pet-skin.ts` |
| Store binding | `apps/desktop/src/store-nsh.ts`, `apps/desktop/ext/mstar-store/`, `packages/node/src/workspace/store-contract.ts` |
| Retained Node domain modules | `packages/node/src/domain/{ids,errors,factory,cell}.ts`, `packages/node/src/workspace/{lease,store-contract,store-runtime,alarm-log,factory-notepad,factory-runtime-context,intent-log,factory-tools,factory-registry,foreman-archive}.ts` |
| Mindcore | `packages/hub/src/mindcore-port.ts`, linked `mindcore-nshm`, `apps/desktop/src/single-process-hub.ts` |
| Related specs | [foreman-event-timeline.md](foreman-event-timeline.md), [foreman-conversation.md](foreman-conversation.md), [factory-alarm-and-escalation-result.md](factory-alarm-and-escalation-result.md), [factory-soft.md](factory-soft.md) |

## Change obligations

- Changing a role, data writer, event owner, worker operation, takeover rule or memory boundary updates this page and the corresponding implemented ADR in the same change.
- Changing the native dependency set or capability ceiling updates `apps/desktop/nsh.json`, `apps/desktop/nsh.lock` and this page; a wider privilege requires explicit Owner approval and a superseding ADR.
- Adding a worker carrier, terminal operation or label key keeps the operation behind `factory-exec` and `hc`; a direct script shell or second supervisor is not an incremental change.
- Moving Archive, Episode, alarm or intent code updates the timeline, conversation and escalation specs together and preserves the single-writer store contract.
- Reintroducing a Node Hub, gateway, private descriptor channel, MCP/receipt carrier, Harness profile patch, credential custody or worker mailbox requires a superseding ADR before implementation.
- Adding an external bot transport or manager role assigns it a separate adapter and admission rule without creating a second Foreman, timeline or state store.
