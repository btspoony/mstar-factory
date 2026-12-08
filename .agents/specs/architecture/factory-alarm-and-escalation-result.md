# Factory alarm and escalation result

## Scope

This page covers the durable `ESCALATE_ALARM` contract, the `escalate_to_human` result envelope, operator acknowledgement, carrier-unavailable outcomes, and partial/aborted archive recovery. It leaves out factory context transport, MCP profile/readiness, the full tool roster, desktop alarm UI, and live-provider behavior.

## Current state

The alarm identity is `(factoryId, "ESCALATE_ALARM", code, occurrenceId)`. Action alarms use the intent id, carrier-failure alarms use the episode attempt id, and pending-intent alarms use the pending intent id. The persisted descriptive detail is a closed `reasonCode`; operator `message` is derived from fixed copy and is never accepted from a caller or persisted.

Caller-selectable reason codes are `ACTION_REQUIRED`, `CLARIFICATION_REQUIRED`, `REVIEW_REQUIRED`, `BLOCKED`, and `OTHER`. System-only reason codes are `CARRIER_UNAVAILABLE` and `RECONCILIATION_REQUIRED`; alarm codes are `HUMAN_ACTION_REQUIRED`, `CARRIER_UNAVAILABLE`, and `PENDING_TOOL_CALL`. Invalid tokens, aliases, case variants, legacy free-text fields, and unknown fields are rejected before any intent or alarm write.

Acknowledgement is operator-only. The Hub reads `MSTAR_OPERATOR_ID` at startup, validates it against `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`, and refuses acknowledgement when the identity is missing or invalid. Request-body actors and fallback identities are refused. The first actor and time are preserved, and acknowledgement never resolves an intent, unblocks sleep, or replays an action.

`escalate_to_human` returns one logical `escalated | duplicate | refused | reconciliation_required | failed` envelope through MCP and CLI. MCP uses a model-safe alarm projection that sets the private `acknowledgedBy` actor to `null`; CLI and authenticated operator reads retain the full audit projection. Status, ids, alarm state, and fixed copy remain identical.

A pre-provider carrier failure returns `carrier-unavailable` with `actionTaken: false`, `providerRequested: false`, and the fixed no-request copy. The outcome claims one `CARRIER_UNAVAILABLE` alarm only when persistence is confirmed. If persistence cannot be confirmed, `alarm` is `null` and the fixed fallback states that the operator alarm could not be durably recorded. First-prompt pre-write refusal uses this path; cancellation and post-provider loss remain distinct and never reuse the no-request copy.

The authenticated operator timeline carries the structured result as `carrierOutcome`, including the correlated alarm or explicit `null`. A failed alarm correlation read returns controlled `503 TIMELINE_UNAVAILABLE`; it does not fabricate absence.

Pending intents survive restart as `reconciliation_required`, block sleep, and are never replayed. Legacy pre-claim pending rows receive a normal claim grace period during migration. Claim expiry, takeover, marker recovery, and final commit remain fenced by the current unexpired claim token.

A non-empty partial reply and its aborted outcome are persisted as one recoverable archive unit. Recovery cannot mistake the partial row for a completed answer.

## Invariants

- No free-text alarm detail, raw diagnostic, path, credential, or provider body crosses a public boundary.
- The private operator identity never reaches MCP, dsh, or the model.
- Identical redelivery with the same `requestId` and `reasonCode` returns the original ids and no second effect; a changed reason under that id returns `INTENT_IDEMPOTENCY_CONFLICT`.
- A live same-key winner is never reconciled as abandoned.
- No pre-provider outcome claims an unconfirmed alarm or a provider request.
- No post-provider failure reuses the no-request copy.
- Pending intents are never replayed and acknowledgement never changes their state.
- Partial reply evidence and aborted outcome cannot be lost independently by a crash between two writes.

## Where it lives

- `packages/node/src/workspace/alarm-log.ts`
- `packages/node/src/workspace/factory-tools.ts`
- `packages/node/src/workspace/intent-log.ts`
- `packages/node/src/workspace/foreman-archive.ts`
- `packages/hub/src/factory-mcp/server.ts`
- `packages/hub/src/factory-carrier.ts`
- `packages/hub/src/foreman-timeline.ts`
- `packages/hub/src/server.ts`
- `packages/hub/src/dsh/wire-evidence/stage-2a-carrier-0.2.3-alpha.3.json`

## Change obligations

Changes to reason codes, fixed copy, alarm identity, acknowledgement, result envelopes, carrier outcomes, alarm correlation, or partial recovery must update this page and the focused tests/evidence in the same change.

Source draft: `stage-2a-alarm-and-result-contract.md` in the Stage-2A iteration package.
