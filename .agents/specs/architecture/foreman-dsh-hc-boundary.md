# Architecture: Foreman, agents-hub, HC and Mindcore boundaries

## Scope

Fixes the current boundary between the resident Hub chief assistant (`hub_chief`), its external Harness runtime, the single-process Factory state writer, the external `hc`/Herdr worker control plane, the Hub and Pet surfaces, and the independent Mindcore memory layer.

Covers role ownership, worker lifecycle, event flow, interaction surfaces, persistence, memory and retired designs. It does not define the external Harness wire format, the Mindcore API, or an external bot transport. The filename is historical; `dsh` is not a current runtime dependency.

Governing records: [Foreman boundary](../../adr/implemented/architecture/2026-12-12-foreman-dsh-hc-boundary.md), [external brain runtime](../../adr/implemented/architecture/2026-12-24-agents-hub-external-brain-runtime.md), [single-process Factory](../../adr/implemented/architecture/2026-12-08-single-process-factory-runtime.md), [Attention Hub](../../adr/implemented/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) and [multi-foreman collab and alias routing](../../adr/implemented/architecture/2026-12-28-multi-foreman-collab-and-alias-routing.md).

## Current state

### Runtime and ownership

| Role | Owns | Must not |
| --- | --- | --- |
| Factory | Business SQLite through `mstar-store`, orders, cells, dispatch intents, approvals, gates, alarms, Archive, deterministic orchestration and the collaboration records `actor_identities`/`actor_exchanges` | Run a model loop, spawn/supervise worker terminals, open a second SQLite writer or expose a Hub gateway |
| `hub_chief` | The single resident owner-facing assistant persona and timeline across factories | Become one assistant per factory, hold credentials or write business state directly |
| `agents-hub-nshm` | External Harness discovery, model sessions, streaming turns, cancellation and reclamation proof | Own worker terminals, host a generic sandbox or write business SQLite |
| Hub and Pet | In-process conversation, Canvas/Repos/Memory/Team/List/Settings, decisions, alarms and Pet presence over Factory state | Hold a model client or second store |
| `hc` / Herdr | Worker terminals, process groups, PTYs, labels, settlement and the owner's takeover window | Carry Factory task/gate semantics or host the chief-assistant loop |
| Worker | One task in an `hc` terminal/worktree, its artifacts and structured evidence | Write the Factory ledger, address peer workers or claim merge authority |
| Mindcore | Per-factory tenant memory, candidate capture, recall, review/absorb, ingestion and adoption | Serve as Factory's business store or spawn its own Harness child |

The desktop links `updater-native`, `mstar-store`, `agents-hub-nshm`, `factory-exec` and `mindcore-nshm`; versions are owned by `apps/desktop/nsh.json` and `apps/desktop/nsh.lock`. The pure-domain Hub core runs in-process through `apps/desktop/src/single-process-hub.ts`. `App.tsx` supplies `dataDir` and `mstarView: {}`, mounts the production Hub, and connects the Pet to scene events and snapshots. The shared scene contract is `packages/hub/src/scene-ir.ts`, re-exported by `apps/desktop/src/components/scene-ir-contract.ts`.

`packages/hub/src/actor-collab.ts` defines the alias registry and exchange records. External `hc` terminals default to `readonly_external`; an explicit claim through `adoptExternalActor` records `adopted_external` for an unmanaged terminal, and Factory-managed terminals stay `managed`. Setting or claiming an identity writes `mstar.alias` and `mstar.duty` back to the terminal through `hc label` by default only for `managed` or `adopted_external` actors, and never during `TAKING_OVER`; `readonly_external` upserts persist locally with zero terminal writes. `preferences.syncHcLabels` (absent means enabled) turns that write-back off, and a failed label write never blocks identity persistence. `displayName`, `duty` and scene alias/duty/workspace/agent text are redacted before persistence, projection and chief-roster rendering.

### Worker and takeover path

1. The chief assistant produces an intent; Factory persists the intent before any worktree or worker effect.
2. `factory-exec` verifies the repository, creates or reopens the locked namespaced worktree and records the base HEAD.
3. The worker runs in an `hc` terminal carrying the closed seven-key label set. Interactive Foreman lines use `hc --keep orche` through `runSession`; the one-shot `runWorker` API and `WorkerPanel` are retired.
4. `hc events --json` and atomic per-factory `workspace/outbox/` drops feed `hub_inbox` through `hcEvents` and `outboxIngestor`. Factory records observed evidence, never a worker's narrative as state.
5. Human takeover calls `herdr-app do agent.focus`. `TAKING_OVER` suppresses automatic sends and automatic scene progression; hand-back clears the suppression after the current terminal state is observed.
6. `hc` owns process settlement. Brain sessions close through `agents-hub` with `ReclaimProofView` mapped to `ExternalBrainReclaimProof`.

`factory-exec` enforces canonical path fencing, closed parameters, bounded output, external-call timeouts and enriched executable paths. It rechecks live labels before send/read/kill and exposes read-only `list_all_hc_terminals`, `herdr_focus` and `list_herdr_templates`. It exposes no general shell.

The collaboration kernel extends `factory-exec` only inside that boundary: `read_hc_terminal_tail` reads at most 200 lines (`lines` defaults to 120) without requiring factory labels; `set_hc_terminal_labels` accepts only `mstar.alias` (up to 64 characters) and `mstar.duty` (up to 200 characters), non-empty and free of control characters; `send_to_adopted_terminal(address, text, onlyIfStatus?, expectedAlias?, expectedCwd?)` requires live state plus at least one of `expectedAlias` (exact `mstar.alias` match when `hc` label sync is on) or `expectedCwd` (exact live `cwd` match), refuses a missing identity with `INVALID_INPUT`, refuses non-live terminals with `WORKER_NOT_FOUND`, and refuses mismatches with `LABEL_MISMATCH`, all with zero sends; `start_hc_events` accepts `unfiltered: true` for read-only observation without the `owner_app` filter and bounds event lines at 4 MiB. The closed twenty-code error set is unchanged, and the existing seven-label `send_to_worker` semantics are unchanged.

### Event and attention path

`hub_inbox` and `hub_outbox` persist in `mstar-store`. A zero-LLM gate removes title/spinner churn and classifies accepted events as L0 silent Canvas state, L1 assistant-feed material or L2 owner decisions. L2 cards are conclusion-first and have no preselected option. `handoffCompact` performs asynchronous `0.6E` handoff-header compaction; durable constraints remain in Archive/Identity and Mindcore.

Multi-foreman exchanges use two zero-LLM tracks. Track 1 is Factory-mediated traffic (chief routing, steer, outbox): every accepted message is persisted to `actor_exchanges` before success is reported — `sendToAlias` after a confirmed send (`chief_route`), `steerActor` after a confirmed steer delivery (`steer`), and outbox ingestion through a durable `onEnvelope` record before ack (`outbox`). Track 2 is an unfiltered read-only `hc events` observation subscription, independent of the attention gate; only `turn`/`status` activity events for non-managed terminals trigger a controlled `read_hc_terminal_tail` whose output passes the strict `<hc from="...">` parser before deduplicated insertion.

The production console renders `SceneRenderer` with `factory-soft-dashboard` and `plain-list`, plus Canvas, Repos, Memory, Team (Work Templates), List and Settings views in the `WorkbenchRail`. `HubAssistantPanel` presents the single assistant timeline and OpenUI dynamic summary cards. There is no new-chat surface.

### Memory path

`mindcore-nshm` opens a Hub Mind under `${dataDir}/hub/mind/` and a Factory Mind under `${dataDir}/factories/<id>/mind/`. The Hub performs serial candidate `review`, `absorb`, `ingestStep` and cross-Mind `adopt`. Concurrent `hc orche`/`pm` terminals use upstream `mindcore-mcp` over stdio or `mindcore-cli` for least-privilege recall/read/capture against the multi-process-safe store.

Mindcore reasoning routes through `agents-hub`; it opens no direct Harness child and holds no provider credential. Memory failure degrades memory operations without stopping order, gate or approval operations. No Unix socket, daemon or local TCP/HTTP listener is introduced.

### Persistence and retired surfaces

`mstar-store` is the sole application SQLite writer. `packages/node` retains the shared domain and store contract plus the still-referenced alarm, intent, registry, archive and escalation modules. The isolated Node `store-runtime.ts` serves the developer CLI and tests only; production NSH code imports no `node:sqlite`.

`actor_identities` stores one row per actor (`actor_id` primary key, unique normalized `alias`, `adoption_mode` constrained to `managed`/`adopted_external`/`readonly_external`, binding columns `repo_key`/`cwd`/`role`/`binding_key`, `last_address`, `hc_label_synced`). `actor_exchanges` stores redacted records with a unique `dedupe_hash` derived from `(to_addr, from_addr, normalized_body_hash)`. Both tables live in the same store and are written only by the single process through `mstar-store`; the alias registry survives restarts and rebinds by `repo/cwd/role` binding key. `actor_identities` defines no delete API; its lifecycle is `upsertActorIdentity` / identity lookups / `listActorIdentityRows` / binding rebind plus `adoptExternalActor` (no delete interface).

The standalone Node Hub, HTTP/WS gateway, DSH compatibility layer, owned Node bootstrap, `runtime-probe`, `mstar-proc`, fd-3 channel, `factory-mcp` and dual-file readiness receipts remain deleted. App preferences and the gitignored work-order charter are runtime inputs, not a settled tracked Factory configuration carrier.

## Invariants

- Only Factory writes business SQLite, and only through `mstar-store` in the single NSH process. Workers, Hub, Pet, `agents-hub` and Mindcore write zero business rows. `actor_identities` and `actor_exchanges` have the same single writer.
- Only `hc` creates, observes and settles worker terminals. Factory contains no worker PTY, process-group supervisor or general `exec` boundary.
- `agents-hub-nshm` drives external Harness sessions without Cordis patches, stripped built-in tools, custom host plugins or Factory credential custody.
- Every opened brain session closes with verified reclamation proof; an unproven reclaim never reports a clean rotation.
- Every factory-created terminal carries `factory_id`, `order_id`, `cell_id`, `dispatch_id`, `session_role`, `attempt_no` and `owner_app` at creation. A live-label mismatch refuses the operation instead of guessing.
- `TAKING_OVER` permits no automatic send or automatic scene progression until hand-back. Alias routing refuses with `TAKING_OVER` and performs zero writes and zero sends; unadopted external terminals receive zero writes.
- Archive rows are append-only; turn claims and event ids deduplicate redelivery; model usage absent from a driver remains absent rather than zero.
- Mindcore has its own tenant root and authority model. It is never imported as a business-table authority, and its failure does not stop the production line.
- Envelope parsing, classification, dedupe, pair aggregation, projection and track-2 capture perform zero model calls. `hc` label sync stays a best-effort default-on write-back with an explicit off switch; the seven-label `send_to_worker` contract is unchanged.
- The macOS package remains one Mach-O and bundles no Node, dsh, `git` or `hc`. JavaScript `process` and `network` remain ungranted; filesystem access remains `${dataDir}`.
- Packaged LaunchServices cold-start and live multi-factory/Mindcore behavior are not reported as verified without the separate external E2E evidence.

## Where it lives

| Concern | Authoritative path |
| --- | --- |
| Production assembly | `apps/desktop/App.tsx`, `apps/desktop/src/single-process-hub.ts`, `apps/desktop/src/console-state-ports.ts` |
| Shared scene contract | `packages/hub/src/scene-ir.ts`, `apps/desktop/src/components/scene-ir-contract.ts` |
| Collab kernel (alias registry, exchanges, `<hc>` parser) | `packages/hub/src/actor-collab.ts`, `packages/hub/src/scene-ir.ts` |
| Preferences (label-sync toggle) | `apps/desktop/src/preferences.ts` |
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
- Changing the adoption model, alias/exchange schema, `hc` label write-back or `factory-exec` collaboration operations updates this page, [foreman-event-timeline.md](foreman-event-timeline.md) and the implemented ADR together; the seven-label `send_to_worker` contract and the single Mach-O / `${dataDir}` ceiling stay unchanged.
- Changing the native dependency set or capability ceiling updates `apps/desktop/nsh.json`, `apps/desktop/nsh.lock` and this page; a wider privilege requires explicit Owner approval and a superseding ADR.
- Adding a worker carrier, terminal operation or label key keeps the operation behind `factory-exec` and `hc`; a direct script shell or second supervisor is not an incremental change. `set_hc_terminal_labels` admits only `mstar.alias`/`mstar.duty`; it never widens the seven factory labels.
- Moving Archive, Episode, alarm or intent code updates the timeline, conversation and escalation specs together and preserves the single-writer store contract.
- Reintroducing a Node Hub, gateway, private descriptor channel, MCP/receipt carrier, Harness profile patch, credential custody or worker mailbox requires a superseding ADR before implementation.
- Adding an external bot transport or manager role assigns it a separate adapter and admission rule without creating a second Foreman, timeline or state store.
