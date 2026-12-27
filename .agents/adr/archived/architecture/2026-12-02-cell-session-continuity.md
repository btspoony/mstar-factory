# ADR: Cell session continuity — repair modes, the dispatch-keyed session map and the Relay Handoff

Status: implemented — retired/absorbed by mstar-harness
Archived: 2026-12-27 — interactive hc terminals replace the unbuilt cell relay, fork and crash-resume protocol
Date: 2026-12-02
Depends on: proposed/architecture/2026-12-02-work-order-dispatch-reliability.md, rejected/architecture/2026-12-01-foreman-dsh-embedding-channel.md (A-6)

## Problem



## Decision

The legacy cell session map, fork_relay, crash_resume and Relay Handoff protocol is retired. Workers remain in interactive hc terminals, and context or recovery work is handled by the harness session rather than a Factory-owned native-session map.

## Alternatives considered



## Consequences

Host-specific resume/fork behavior and token-cache continuity are no longer Factory contracts; the old relay tools and budget modes must not return without a new decision.
