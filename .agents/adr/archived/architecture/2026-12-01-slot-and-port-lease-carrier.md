# ADR: Arbitration carrier for slots and port slices

Status: implemented — retired/absorbed by mstar-harness
Archived: 2026-12-27 — event-driven hc scheduling and mstar-store replace the legacy slot/port arbiter model
Date: 2026-12-01
Related: [v0.3 Attention Hub and multi-process Mindcore](../../implemented/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) — event-driven `hub_inbox` batching and session-scheduler-first execution

## Problem



## Decision

The legacy slot, port-slice and node-process lease model is retired. Current concurrency follows observed hc events, persistent hub_inbox batching and the shared mstar-store runtime state; no local socket or daemon arbiter exists.

## Alternatives considered



## Consequences

Old lease schemas, static port slices and PID/epoch recovery rules must not be reintroduced as a parallel scheduler.
