# ADR: Mode B transport and the factory SPOKE endpoint are deferred until `mstar-orchestrator` has a named consumer

Status: implemented — retired/absorbed by mstar-harness
Archived: 2026-12-27 — the deferred SPOKE endpoint has no named consumer and direct multi-process Mindcore access replaces the assumed transport need
Date: 2026-12-01
Depends on: architecture/2026-12-08-mindcore-delivery-as-an-nshm.md

## Problem



## Decision

Mode B and a Factory SPOKE endpoint remain unbuilt. A future endpoint requires a named consumer and a Mindcore-owned serving host; Factory holds no SPOKE client or WebSocket bridge.

## Alternatives considered



## Consequences

Deferral leaves the old endpoint exit criterion unmet and moves transport compatibility work to the consumer that eventually needs it.
