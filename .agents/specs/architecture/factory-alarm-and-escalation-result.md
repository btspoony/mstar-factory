# Factory alarm and escalation result

## Scope

Covers the durable `ESCALATE_ALARM` contract, the `escalateToHuman` result envelope, operator-only acknowledgement, controlled carrier/brain-unavailable outcomes, and partial/aborted archive recovery. It also covers the current L2 decision-card path from `hub_outbox` to the assistant timeline and expert detail.

External Harness session management, Harness tool rosters and live-provider behavior are outside this page. Escalation reaches the ledger through Factory-controlled entry points, not through a mandatory MCP server.

## Current state

- **Pure-domain ledger core.** `packages/node/src/workspace/alarm-log.ts` owns `ESCALATE_ALARM` persistence and acknowledgement. `packages/node/src/workspace/factory-tools.ts` owns `escalateToHuman`, re-exported through `packages/node/src/index.ts`. In production these write through Factory's `mstar-store` binding, the sole application SQLite writer.
- **Closed identity and reasons.** Alarm identity is `(factoryId, "ESCALATE_ALARM", code, occurrenceId)`. Caller-selectable reasons are `ACTION_REQUIRED`, `CLARIFICATION_REQUIRED`, `REVIEW_REQUIRED`, `BLOCKED` and `OTHER`; system-only reasons are `CARRIER_UNAVAILABLE` and `RECONCILIATION_REQUIRED`. Alarm codes are `HUMAN_ACTION_REQUIRED`, `CARRIER_UNAVAILABLE` and `PENDING_TOOL_CALL`. Invalid tokens, aliases, legacy free text and unknown fields are rejected before a write.
- **Operator-only acknowledgement.** Factory reads `MSTAR_OPERATOR_ID` at startup, validates it against `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`, and refuses acknowledgement when it is absent or invalid. Request-body actors and fallback identities are refused. The first actor and timestamp are preserved; acknowledgement never resolves an intent, unblocks sleep or replays an action.
- **Stable result envelope.** `escalateToHuman` returns one logical `escalated | duplicate | refused | reconciliation_required | failed` envelope. Factory-controlled reads retain the audit projection; model-safe projections replace the private `acknowledgedBy` actor with `null` without changing ids, alarm state or fixed copy.
- **Controlled unavailable outcome.** When the selected external brain or action carrier is unavailable before a model request, Factory records `actionTaken: false`, `providerRequested: false` and fixed no-request copy. A `CARRIER_UNAVAILABLE` alarm is claimed only when persistence is confirmed; otherwise `alarm` is `null` and the copy states that the alarm could not be durably recorded. Cancellation and post-provider failure never reuse this copy.
- **Current L2 decision path.** `outbox-ingest.ts` accepts `bundleId`, `prRef`, tier and decision options from atomic outbox envelopes. `hub_outbox` persists the resulting L2 card. `HubAssistantPanel` renders it with zero preselection; an explicit owner click records the decision through the controlled port. `ForemanConsole` obtains real `bundleId`/`prRef` from `hub.getSceneSnapshot()` and shows them in Layer 2 expert detail. The fallback scene projection leaves those fields absent rather than fabricating values.
- **Pending intents and recovery.** Pending intents survive restart as `reconciliation_required`, block sleep and are never replayed automatically. Claim expiry, takeover and final commit remain fenced by the current unexpired claim token. A non-empty partial reply and its aborted outcome persist as one recoverable archive unit in a single transaction.
- **Retired carriers.** The Node stdio `factory-mcp`, `factory-carrier-plugin`, `mcp-factory` profile row and dual-file `hrtime` receipts (`mcp-ready.json`, `dsh-ready.json`, `dsh-closed.json`) are not producers or evidence for this contract.

## Invariants

- No free-text alarm detail, raw diagnostic, host path, credential or provider body crosses a public boundary or is persisted as `reasonCode`.
- The private operator identity never reaches `agents-hub`, an external Harness, MCP, the model, public conversation/timeline summaries or model-safe `acknowledgedBy`.
- Identical redelivery with the same `requestId` and `reasonCode` returns the original ids and no second effect; a changed reason under that id returns `INTENT_IDEMPOTENCY_CONFLICT`.
- Acknowledgement is operator-only, preserves the first actor/timestamp and never resolves or replays an intent.
- A live same-key winner is never reconciled as abandoned; claim/token fencing guards expiry, takeover and final commit.
- Escalation succeeds against Factory SQLite with no MCP server, carrier plugin or readiness receipt files.
- A pre-provider outcome pairs `providerRequested: false` with an alarm only when alarm persistence is confirmed.
- L2 decisions are never preselected, and expert `bundleId`/`prRef` values come only from real snapshot/outbox data.
- Pending intents are never replayed, and partial reply evidence plus its aborted outcome cannot be lost independently by a crash between writes.

## Where it lives

- `packages/node/src/workspace/alarm-log.ts` — alarm types, persistence and acknowledgement.
- `packages/node/src/workspace/factory-tools.ts`, `packages/node/src/index.ts` — `escalateToHuman` implementation and export.
- `packages/node/src/workspace/intent-log.ts` — claim fencing, pending-intent state and idempotency.
- `packages/node/src/workspace/foreman-archive.ts` — atomic partial reply plus aborted outcome persistence.
- `packages/hub/src/hub-events.ts`, `packages/hub/src/hub-store.ts` — L2 decision state and `hub_outbox`.
- `apps/desktop/src/outbox-ingest.ts` — outbox envelope validation and `bundleId`/`prRef` propagation.
- `apps/desktop/src/components/HubAssistantPanel.tsx`, `L2DecisionCard.tsx`, `ForemanConsole.tsx`, `SceneRenderer.tsx` — decision card and expert detail.
- `apps/desktop/src/store-nsh.ts`, `apps/desktop/ext/mstar-store/` — single-writer SQLite binding.
- Related records: [external brain runtime](../../adr/implemented/architecture/2026-12-24-agents-hub-external-brain-runtime.md), [boundary spec](foreman-dsh-hc-boundary.md), [timeline spec](foreman-event-timeline.md).

## Change obligations

- Changing reason codes, fixed copy, alarm identity, acknowledgement, result envelopes, L2 fields or partial/aborted recovery updates this page and the focused pure-domain/ingest/UI tests in the same change.
- Adding a model-callable escalation/tool carrier, reintroducing MCP or receipt files, or routing escalation outside the `mstar-store` single-writer ledger requires a new or superseding ADR and a boundary-spec update.
- Moving timeline or escalation code updates the path table and preserves the retained `packages/node` module tests against the production store binding.
- Adding decision metadata requires a real producer and an explicit unavailable state; no UI-only placeholder value may be presented as evidence.
