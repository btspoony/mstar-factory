# Architecture: Foreman event timeline

## Scope

Covers the current event path from `hc` and per-factory outbox files into `hub_inbox`/`hub_outbox`, deterministic attention gating, scene projection, Pet cues, the assistant timeline and the Archive/episode records behind them.

The older per-factory wake producer and its read-view contract are historical context, not the primary production path. Hotline routing, cell session continuity, model-callable tool carriers, distribution and live-provider/device validation are outside this page.

Governing records: [Attention Hub](../../adr/implemented/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md), [single-process Factory](../../adr/implemented/architecture/2026-12-08-single-process-factory-runtime.md), [external brain runtime](../../adr/implemented/architecture/2026-12-24-agents-hub-external-brain-runtime.md), [continuous timeline proposal](../../adr/proposed/architecture/2026-12-03-foreman-continuous-timeline-and-cache-episodes.md) and [multi-foreman collab and alias routing](../../adr/implemented/architecture/2026-12-28-multi-foreman-collab-and-alias-routing.md).

## Current state

### Production event path

1. `factory-exec` consumes `hc events --json --label owner_app=mstar-factory` through `hcEvents`. Title/spinner churn is removed before it reaches the attention gate; foreground and restarted events remain meaningful.
2. Each factory has an `outboxIngestor` over `factory-exec` watch/scan/ack primitives. Atomic JSON envelopes support `report`, `milestone`, `blocked`, `decision`, `completed` and `pr_update`, including optional `bundleId`, `prRef`, tier and decision options. A file is acknowledged only after durable ingest succeeds.
3. Accepted events enter persistent `hub_inbox` in `mstar-store`; owner notifications advance through `hub_outbox`. Event ids and dedupe keys make redelivery idempotent.
4. The zero-LLM `AttentionGate` batches, deduplicates and applies cooldown policy. L0 updates scene state silently, L1 appends assistant-feed material, and L2 creates an owner decision with no preselected option.
5. `single-process-hub.ts` projects Factory state into `FactorySceneIR` and emits `SceneEventIR`. `ForemanConsole` consumes the same IR through `factory-soft-dashboard` or `plain-list`; `HubAssistantPanel` renders the corresponding timeline entries and OpenUI snapshot cards.
6. `App.tsx` subscribes the Pet to `hub.subscribeSceneEvents` and initializes its cue from `hub.getSceneSnapshot()`. `petCueFromSceneEvent` maps events into `PetCue`; `PetDock` renders the cue through the `PetSkinRenderer` extension point.
7. A second, independent read-only subscription (`externalHcEvents`, `start_hc_events` with `unfiltered: true`) observes all `hc` events without the `owner_app` filter and without an `AttentionGate`. It never feeds `hub_inbox`, L1/L2 or a model session: only `turn`/`status` activity events carrying an address trigger controlled `read_hc_terminal_tail` (at most 200 lines; the Hub requests 120) for terminals that are not Factory-managed. The returned text passes the strict `<hc from="...">` parser; each accepted envelope is redacted, classified, deduplicated by `(to_addr, from_addr, normalized_body_hash)` and inserted into `actor_exchanges` with protocol `hc_envelope` and source `hc_read`. Only a newly inserted row emits `exchange_observed`; per-address in-flight guarding prevents reentrant reads and failed reads are reported without an owner-visible error card. This capture performs zero model calls.
8. Track 1 records every Factory-mediated exchange. An accepted `sendToAlias` delivery writes an `actor_exchanges` row (`protocol: "chief_route"`, `source: "chief_route"`), a confirmed `steerActor` delivery writes `protocol: "steer"`/`source: "steer"`, and an outbox envelope accepted by the Factory outbox ingestor is recorded in its pre-ack `onEnvelope` callback with `protocol: "outbox"`/`source: "outbox"`. Each emits `exchange_observed` only when a new row is inserted; failed routing paths (unknown/ambiguous alias, unadopted external, takeover, refused send, unconfirmed steer) write zero rows and emit nothing.

### Attention and takeover

- **L0 — silent:** routine terminal/title/spinner churn and state reflected directly on scene nodes. No feed entry and no interrupt.
- **L1 — feed:** noteworthy completion, milestone or non-blocking update in the resident assistant feed.
- **L2 — decision:** actionable blocker, policy escalation or owner choice. Cards are conclusion-first, bounded and never preselect an option.
- **Takeover:** `herdr-app do agent.focus` focuses the worker terminal and sets `TAKING_OVER`. Automatic sends and automatic scene progression are suppressed until hand-back; the owner's terminal actions remain visible as observed state. Alias routing returns `TAKING_OVER` with zero sends and zero exchange writes.
- **Compaction:** `handoffCompact` runs asynchronous `0.6E` handoff-header compaction. Durable constraints stay in Archive/Identity and Mindcore; a compacted header is not the only copy of a fact.

### Archive and episode records

`packages/node/src/workspace/foreman-archive.ts` owns the append-only Archive/Identity schema. `packages/hub/src/foreman-episode.ts` and `foreman-resident.ts` own bounded episode admission, deferral, sealing and reclaim behavior. The current assistant path is resident across human turns; event work is isolated and deferred behind an open resident episode rather than opening a competing session.

| Record | Identity | Mutability |
| --- | --- | --- |
| Wake claim | `factory_id`, `wake_id` | Insert once; redelivery/restart deduplication |
| Identity version | `factory_id`, `version` | Immutable frozen baseline |
| Episode transition | `factory_id`, `wake_id`, `attempt`, `step` | Append-only open/admit/seal/reclaim history |
| Archive entry | `factory_id`, `sequence` | Append-only `event`, `reply`, `outcome` or `human` row |
| Turn claim | `factory_id`, `turn_id` | Insert once with the human row |
| Model call | `factory_id`, `episode_id`, `turn_id`, `call_index` | Append-only reported usage; absent counts stay NULL |
| Episode process record | `factory_id`, `episode_id` | Legacy-compatible record; never reclaim proof by itself |
| Working Set | episode id | Disposable measured request projection; never a record |

A session's clean outcome requires both a successful turn/session result and `ExternalBrainReclaimProof` with `treeState === "gone"`. An unproven reclaim writes no `reclaimed` row, records an unsuccessful outcome, raises one deduplicated alarm and prevents later launches until restart.

### Projection and read behavior

`projectSceneIr` and the `packages/hub/src/scene-ir.ts` contract project observed Factory state into actors, machines, decisions, alarms and memories. `ForemanConsole` prefers `hub.getSceneSnapshot()` and falls back to the local projection when no snapshot exists. The fallback never fabricates `bundleId` or `prRef`; real snapshot values appear in Layer 2 expert detail.

The projection adds the multi-foreman collaboration fields: actors carry optional `alias`, `duty`, `adoptionMode`, `isShellNoise`, `agentKind`, `workspaceLabel` and `hcLabelSynced`, and `FactorySceneIR` carries optional `exchanges` (aggregated `SceneExchangePairIR` pairs over up to 200 records), `recentExchanges` (latest 50 `SceneExchangeRecordIR` records, newest first), `collapsedShellCount` (external `hc` actors recognized as shell noise) and `hcLabelSyncEnabled`. These fields are emitted only when present so older snapshot consumers and `toEqual` assertions keep their shape. `SceneEventKind` adds `exchange_observed` with optional `fromActorId`, `toActorId`, `exchangeId`, `exchangeKind` and `protocol`; the console maps that event to a null Pet cue. The chief prompt injects a `### Live Foremen & Aliases` roster (`- @alias | state | adoptionMode | duty`, sorted by alias, at most 20 entries, `(none)` when empty).

The assistant timeline is a controlled presentation over observed entries, not a second Archive. It preserves event order, redacts secrets and never renders raw `mstar-intent` control blocks. Scene and timeline updates do not create a second state store.

## Invariants

- Every accepted runtime event has a stable identity and is persisted idempotently before owner-visible effects are claimed. Factory-mediated exchanges are persisted to `actor_exchanges` before delivery success is reported.
- Title/spinner churn never reaches L1/L2 or opens a model session. Quiet monitoring performs zero model calls. Envelope parsing, classification, dedupe, pair aggregation, projection and track-2 capture also perform zero model calls (`modelCalls === 0`).
- L0/L1/L2 remain distinct; L2 has zero preselection and no fabricated progress, ETA, cost or percentage.
- `TAKING_OVER` suppresses automatic sends and automatic scene progression until hand-back. Unadopted external terminals receive zero writes, and `TAKING_OVER` produces zero automatic writes.
- The strict `<hc from="...">` parser rejects prose false positives: inline backticks, fenced code blocks, prefixed text, placeholder or unknown attributes, non-address sender values, self-addressed envelopes and unclosed blocks never become exchange records.
- Archive rows are append-only; duplicate wake/turn ids create no second episode or model turn.
- At most one active assistant brain session exists per factory; workers never run inside that session.
- No cache or usage counter controls routing, sealing, admission, acceptance or escalation. Missing usage remains NULL.
- Scene and Pet cues derive from observed state. A fallback projection does not invent `bundleId`, `prRef`, memory or terminal facts.
- Raw driver diagnostics, credential shapes and `mstar-intent` control blocks never reach public scene, Pet or assistant summaries.
- Packaged `.app`, live-provider and multi-factory Mindcore behavior is not claimed as verified without separate external evidence.

## Where it lives

| Concern | Authoritative path |
| --- | --- |
| `hc` event consumer | `apps/desktop/src/hc-events.ts`, `apps/desktop/src/factory-exec.ts` |
| Outbox file ingest | `apps/desktop/src/outbox-ingest.ts` |
| Attention gate and persistent event kernel | `packages/hub/src/hub-events.ts`, `packages/hub/src/hub-store.ts` |
| Production assembly | `apps/desktop/src/single-process-hub.ts`, `apps/desktop/App.tsx` |
| Scene contract and projection | `packages/hub/src/scene-ir.ts`, `apps/desktop/src/console-state-scene.ts`, `apps/desktop/src/components/scene-ir-contract.ts` |
| Collab kernel (`actor_exchanges`, `<hc>` parser) | `packages/hub/src/actor-collab.ts` |
| Label-sync preference | `apps/desktop/src/preferences.ts` |
| Scene renderers | `apps/desktop/src/components/SceneRenderer.tsx`, `ForemanConsole.tsx` |
| Assistant timeline | `apps/desktop/src/components/HubAssistantPanel.tsx`, `apps/desktop/src/console-state-copy.ts` |
| Pet cue and skin | `apps/desktop/src/console-state-scene.ts`, `apps/desktop/src/components/PetDock.tsx`, `pet-skin.ts` |
| Archive/Identity | `packages/node/src/workspace/foreman-archive.ts` |
| Episode lifecycle | `packages/hub/src/foreman-episode.ts`, `foreman-resident.ts`, `foreman-working-set.ts` |
| External sessions and compaction | `apps/desktop/src/agents-hub-brain.ts`, linked `agents-hub-nshm` |
| Related specs | [foreman-conversation.md](foreman-conversation.md), [foreman-dsh-hc-boundary.md](foreman-dsh-hc-boundary.md), [factory-soft.md](factory-soft.md) |

## Change obligations

- Changing event sources, envelope fields, acknowledgement order, deduplication or tier policy updates this page and the focused `hc-events`/`outbox-ingest`/Hub tests in the same change. Adding an exchange protocol, event source or capture trigger also updates [foreman-dsh-hc-boundary.md](foreman-dsh-hc-boundary.md) and the multi-foreman collab ADR.
- Changing `FactorySceneIR`, `SceneEventIR`, `PetCue` or renderer behavior updates the shared contract, console, Pet and this page together.
- Changing takeover/hand-back behavior updates `console-state-ports.ts`, `ForemanConsole.tsx`, scene rendering and the boundary spec; automatic paths must remain suppressed while `TAKING_OVER`.
- Changing Archive schema, episode admission, compaction or reclamation updates this page, [foreman-conversation.md](foreman-conversation.md) and the episode tests together.
- Adding a factory picker, cross-factory aggregation, timeline push transport or a new event carrier requires an explicit design decision; it must not create a second state authority.
