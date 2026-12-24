# Factory alarm and escalation result

## Scope

This page covers the durable `ESCALATE_ALARM` contract, the `escalateToHuman` result envelope, operator-only acknowledgement, controlled carrier/brain-unavailable failure outcomes, and partial/aborted archive recovery. Escalation reaches the ledger through Factory's own controlled entry points, not through a mandatory MCP server.

It leaves out external Harness session management, Harness tool rosters, desktop alarm UI, and live-provider behavior.

## Current state

- **Pure-domain ledger core retained in `packages/node`:** the `ESCALATE_ALARM` alarm type (`packages/node/src/workspace/alarm-log.ts`) and `escalateToHuman` (`packages/node/src/workspace/factory-tools.ts`, re-exported from `packages/node/src/index.ts`) are Factory's escalation ledger core. In the single-process NSH runtime they write through Factory's `mstar-store` binding (the sole SQLite business-state writer) and keep their pure-domain semantics. Escalation calls originate from Factory-controlled entry points — operator actions, worker/gate evidence handling, `hc` supervision failure hooks and explicit Factory commands — never from an untrusted tool argument alone.

- **Alarm identity and closed reason codes:** the alarm identity is `(factoryId, "ESCALATE_ALARM", code, occurrenceId)`. Action alarms use the intent id, carrier/brain-failure alarms use the episode attempt or failure occurrence id, and pending-intent alarms use the pending intent id. The persisted descriptive detail is a closed `reasonCode`; operator `message` is derived from fixed copy and is never accepted from a caller or persisted as free text.

  Caller-selectable reason codes are `ACTION_REQUIRED`, `CLARIFICATION_REQUIRED`, `REVIEW_REQUIRED`, `BLOCKED`, and `OTHER`. System-only reason codes are `CARRIER_UNAVAILABLE` and `RECONCILIATION_REQUIRED`; alarm codes are `HUMAN_ACTION_REQUIRED`, `CARRIER_UNAVAILABLE`, and `PENDING_TOOL_CALL`. Invalid tokens, aliases, case variants, legacy free-text fields, and unknown fields are rejected before any intent or alarm write.

- **Operator-only acknowledgement:** Factory's acknowledgement entry point reads `MSTAR_OPERATOR_ID` at startup, validates it against `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`, and refuses acknowledgement when the identity is missing or invalid. Request-body actors and fallback identities are refused. The first actor and time are preserved, and acknowledgement never resolves an intent, unblocks sleep, or replays an action.

- **Result envelope and projections:** `escalateToHuman` returns one logical `escalated | duplicate | refused | reconciliation_required | failed` envelope. Factory-controlled operator/authenticated reads and the CLI surface retain the full audit projection; any model-safe projection sets the private `acknowledgedBy` actor to `null`. Status, ids, alarm state and fixed copy remain identical across projections of the same record. Because `factory-mcp` is retired, there is no required `mcp__factory__escalate_to_human` model-visible tool, no MCP protocol handshake gate and no MCP server process to keep alive; a future model-callable multi-tool carrier requires a separate ADR.

- **Retirement of dual receipts and carrier plugin:** the Node stdio `factory-mcp` server, `factory-carrier-plugin`, `mcp-factory` profile row, and the dual-file monotonic `hrtime` readiness receipts (`mcp-ready.json`, `dsh-ready.json`, `dsh-closed.json`) are retired and are not producers or evidence for this contract. Neither escalation persistence nor pre-admission gating reads or writes receipt files.

- **Pre-provider carrier/brain-unavailable outcome:** when the selected external brain or action carrier is unavailable before any model request is sent — for example `agents-hub` discovery finds no compatible driver/binding, an `agents-hub` session fails to open, or the driver reports an incompatible model catalog/binding — Factory records a controlled unavailable outcome with `actionTaken: false`, `providerRequested: false` and the fixed no-request copy. The outcome claims one `CARRIER_UNAVAILABLE` alarm only when persistence is confirmed. If persistence cannot be confirmed, `alarm` is `null` and the fixed fallback states that the operator alarm could not be durably recorded. First-prompt pre-write refusal uses this path; cancellation and post-provider loss remain distinct and never reuse the no-request copy.

- **Timeline correlation:** the operator timeline carries that structured result on the outcome row as `carrierOutcome` (see [foreman-event-timeline.md](foreman-event-timeline.md)), including the correlated alarm or an explicit `null`. A failed alarm correlation read returns controlled `503 TIMELINE_UNAVAILABLE`; it never fabricates absence.

- **Pending intents and crash recovery:** pending intents survive restart as `reconciliation_required`, block sleep, and are never replayed. Legacy pre-claim pending rows receive a normal claim grace period during migration. Claim expiry, takeover, marker recovery, and final commit remain fenced by the current unexpired claim token. A non-empty partial reply and its aborted outcome are persisted as one recoverable archive unit in a single transaction; recovery cannot mistake the partial row for a completed answer.

## Invariants

- No free-text alarm detail, raw diagnostic, path, credential, or provider body crosses a public boundary or is persisted as `reasonCode`.
- The private operator identity (`MSTAR_OPERATOR_ID`) never reaches `agents-hub`, the external Harness, MCP or the model, and never enters `ConversationEntry`/timeline public summaries or `acknowledgedBy` in model-safe projections.
- Identical redelivery with the same `requestId` and `reasonCode` returns the original ids and no second effect; a changed reason under that id returns `INTENT_IDEMPOTENCY_CONFLICT`.
- Acknowledgement is operator-only, keeps the first actor and timestamp, and never resolves or replays an intent or unblocks sleep.
- A live same-key winner is never reconciled as abandoned, and claim/token fencing guards expiry, takeover and final commit.
- Escalation ledger functions succeed against Factory SQLite (`mstar-store`) with no MCP server process, no `factory-carrier-plugin` and no `mcp-ready.json` / `dsh-ready.json` / `dsh-closed.json` receipt files present or written.
- No pre-provider outcome claims an unconfirmed alarm or a provider request (`providerRequested: false` is paired with an alarm only when alarm persistence is confirmed).
- No post-provider failure and no cancellation reuses the pre-provider no-request copy.
- Pending intents are never replayed, and partial reply evidence plus its aborted outcome cannot be lost independently by a crash between two writes.

## Where it lives

- `packages/node/src/workspace/alarm-log.ts` — `ESCALATE_ALARM` types, alarm persistence and acknowledgement rules
- `packages/node/src/workspace/factory-tools.ts` and `packages/node/src/index.ts` — `escalateToHuman` implementation and export
- `packages/node/src/workspace/intent-log.ts` — intent claim fencing, pending-intent state and idempotency
- `packages/node/src/workspace/foreman-archive.ts` — atomic partial reply plus aborted outcome persistence
- Pure-domain timeline projection `foreman-timeline.ts` (currently `packages/hub/src/foreman-timeline.ts`, migrating into `apps/desktop`) — `carrierOutcome` correlation and timeline read failure mapping
- `apps/desktop/src/store-nsh.ts` and `apps/desktop/ext/mstar-store/` — `mstar-store` SQLite single-writer binding in single-process NSH (store contract: `packages/node/src/workspace/store-contract.ts`)
- Related records: [external brain ADR](../../adr/proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md) (decision 3 retires `factory-mcp` and retains this ledger core), [boundary spec](foreman-dsh-hc-boundary.md), [timeline spec](foreman-event-timeline.md)

## Change obligations

- Changes to reason codes, fixed copy, alarm identity, operator-only acknowledgement, result envelopes, alarm correlation, or partial/aborted recovery update this page and the focused pure-domain tests in `packages/node` in the same change.
- Adding or adopting any real-time model-callable escalation/tool carrier, reintroducing an MCP server, host plugin or receipt-file readiness gate, or routing escalation outside Factory's `mstar-store` single-writer ledger requires a new or superseding ADR before implementation, and updates [foreman-dsh-hc-boundary.md](foreman-dsh-hc-boundary.md).
- Moving `foreman-timeline.ts` or the escalation call sites into the single-process NSH runtime must keep the `packages/node` pure-domain ledger tests passing against `mstar-store` and update the path table above in the same change.
