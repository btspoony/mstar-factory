# Architecture: Natural Foreman conversation

## Scope

Covers the resident `hub_chief` assistant, the single owner-facing timeline, Factory's Archive/episode persistence, intent-block rendering, bounded handoff compaction and the console composer. The removed Tauri IPC and DOM conversation panel are not current contracts.

Live result cards, attachments, voice, screen sharing, multi-chat, feedback/regeneration, task mode, token streaming and a model-callable tool carrier are outside this page. Dynamic OpenUI summary cards are covered only as the assistant timeline's current surface.

Governing records: [Attention Hub](../../adr/implemented/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md), [external brain runtime](../../adr/implemented/architecture/2026-12-24-agents-hub-external-brain-runtime.md) and [continuous timeline proposal](../../adr/proposed/architecture/2026-12-03-foreman-continuous-timeline-and-cache-episodes.md).

## Current state

- **One resident assistant.** `hub_chief` is the single resident chief-assistant persona across factories, driven through `agents-hub-nshm`. `HubAssistantPanel` renders the one persistent owner-facing timeline; there is no per-factory assistant instance and no new-chat action.
- **Production console wiring is complete.** `App.tsx` mounts the in-process Hub with `dataDir` and `mstarView: {}`. `ForemanConsole` supplies the composer, L1 briefs, L2 cards and scene actions to `HubAssistantPanel`; the Pet shares the same assistant identity and scene state.
- **The timeline is event-backed.** User messages, L1 briefs, L2 decisions and dynamic OpenUI snapshot cards are ordered by observed timestamps with stable insertion order for ties. `hub_inbox`/`hub_outbox` supply runtime updates; a snapshot card reports current counts without inventing progress.
- **Intent blocks are stripped before display.** `console-state-copy.ts` removes `mstar-intent` control blocks from assistant and user text. The structured dispatch receipt is shown instead; `.safe-note-tag` and mechanical repetition labels are absent.
- **Archive and episode state remain Factory-owned.** `packages/node/src/workspace/foreman-archive.ts` stores append-only human, reply, outcome and model-call rows. `packages/hub/src/foreman-episode.ts` and `foreman-resident.ts` provide bounded resident and one-shot episodes over `ExternalBrainPort`, mounted by `single-process-hub.ts`.
- **Turn admission is durable and deduplicated.** `turnId` claims precede model execution. Duplicate delivery returns the original claim; a second turn while one is in flight is refused as busy. Restart accounting settles orphaned episode state without replaying prompts.
- **Session lifetime is bounded.** A resident episode carries consecutive human turns; event wakes use isolated episodes and defer behind an open resident episode. Growth, idle, deferral, driver-health and restart triggers seal at turn boundaries. `handoffCompact` performs asynchronous `0.6E` header compaction while active turns remain unblocked.
- **Reclamation is evidence-based.** Closing or cancelling an `agents-hub` session yields `ReclaimProofView`, mapped to `ExternalBrainReclaimProof`. A clean outcome requires `treeState === "gone"`; an unproven close records an unsuccessful outcome, raises an alarm and latches further launches.
- **Memory is optional to the turn.** Mindcore recall and candidate capture run through the real `mindcore-nshm` adapter. Memory failure degrades recall/capture, not conversation admission or Factory state.
- **Read behavior is a pure projection.** `projectConversation` maps Archive rows to controlled entries with closed role/outcome allow-lists, secret redaction, valid timestamps and ascending sequence order. The first malformed row fails the read; stored rows are never partially rewritten.

## Invariants

- One resident assistant identity and one owner-facing timeline exist across all factories. No surface creates a second assistant, a second conversation store or a new-chat workflow.
- Archive order is authoritative. Human, reply and outcome rows are append-only and protected by storage triggers; the Working Set is disposable and never stored as an Archive table.
- Duplicate or out-of-order delivery cannot create duplicate history or a second model turn for a claimed `turnId`. The durable claim precedes session prompt execution.
- Stored human and reply text is secret-screened and marker-neutralized. Raw driver stderr, internal errors and credential shapes never enter public conversation summaries.
- `mstar-intent` blocks and `.safe-note-tag` never appear as raw assistant text. L2 cards have zero preselected options.
- Closing, rotating or cancelling a session goes through `agents-hub` and records `reclaimed` only after a proven clean process-tree result.
- Factory is the sole writer of Archive and episode state through `mstar-store`. Conversation projection writes no row except idempotent restart accounting.
- `0.6E` compaction never blocks an active turn and never replaces durable Archive/Identity or Mindcore evidence.
- Development evidence uses isolated fixtures and the local ACP mock. Live-provider, installed-`.app` and cross-machine behavior is not implied.

## Where it lives

| Concern | Authoritative path |
| --- | --- |
| Resident assistant surface | `apps/desktop/src/components/HubAssistantPanel.tsx`, `L2DecisionCard.tsx` |
| Production conversation wiring | `apps/desktop/App.tsx`, `apps/desktop/src/components/ForemanConsole.tsx`, `apps/desktop/src/single-process-hub.ts` |
| Intent stripping and copy | `apps/desktop/src/console-state-copy.ts` |
| Archive schema and append rules | `packages/node/src/workspace/foreman-archive.ts` |
| Episode and resident lifecycle | `packages/hub/src/foreman-episode.ts`, `foreman-resident.ts`, `foreman-working-set.ts` |
| Conversation projection | `packages/hub/src/foreman-conversation.ts` |
| External Harness sessions | `apps/desktop/src/agents-hub-brain.ts`, linked `agents-hub-nshm` |
| Handoff compaction | `apps/desktop/src/agents-hub-brain.ts`, `apps/desktop/src/single-process-hub.ts` |
| Store binding | `apps/desktop/src/store-nsh.ts`, `apps/desktop/ext/mstar-store/` |
| Related specs | [foreman-event-timeline.md](foreman-event-timeline.md), [foreman-dsh-hc-boundary.md](foreman-dsh-hc-boundary.md) |

## Change obligations

- Changing assistant identity, timeline composition, composer behavior, intent stripping, L2 defaults or OpenUI snapshot rendering updates this page and the focused console/assistant tests in the same change.
- Changing session open/turn/cancel/close, usage normalization, handoff compaction or reclamation handling updates this page and [foreman-event-timeline.md](foreman-event-timeline.md) together.
- Changing turn admission, Archive schema or projection updates the projection/admission tests and preserves deduplication, append-only storage and secret redaction.
- Adding multi-chat, streaming passthrough, voice, attachments or a model-callable tool carrier requires a new or superseding ADR; this page records only the resulting current state.
- Conversation changes never reintroduce DSH profile pinning, a Node stdio tool carrier, credential custody or a second state writer.
