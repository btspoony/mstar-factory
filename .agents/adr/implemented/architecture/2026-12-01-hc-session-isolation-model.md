# ADR: hc isolation between factories — shared core plus `factory_id` labels

Status: implemented — factory-exec enforces one shared hc core, atomic labels and live label checks

Date: 2026-12-01
Depends on: `proposed/process/2026-12-01-human-takeover-as-factory-state.md` (A-9), `proposed/architecture/2026-12-01-factory-sleep-semantics.md` (A-18)
Related: [v0.3 Attention Hub and multi-process Mindcore](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md), [mstar-intent v1 cross-engine dispatch](../../proposed/architecture/2026-12-25-mstar-intent-v1-cross-engine-dispatch.md), [factory-exec opaque native boundary](2026-12-25-factory-exec-opaque-native-boundary.md)

## Problem



## Decision

All factories share the owner's default `hc` core. Production sets neither `HC_SESSION` nor `HC_SOCKET`; only Rust `#[cfg(test)]` integration tests point `HC_SOCKET` at a short scratch-core path. Factory terminals and herdr-app panes therefore belong to the same core and the owner keeps one takeover window.

Every factory-created terminal receives the closed seven-key label set atomically in `terminal.run`: `factory_id`, `order_id`, `cell_id`, `dispatch_id`, `session_role`, `attempt_no` and `owner_app`. Rust injects `owner_app = "mstar-factory"`, derives the worktree path from an opaque handle, rejects unknown or `herdr.*` keys with `LABEL_INVALID`, and accepts only the closed worker-profile whitelist.

`factory-exec` re-reads live labels before acting: `send` checks `factory_id` and `dispatch_id`, `read` checks `factory_id`, and `kill` checks `factory_id`, `cell_id` and `dispatch_id`. A mismatch returns `LABEL_MISMATCH` without sending, reading or killing. Read-only `list_all_hc_terminals`, `herdr_focus` and `list_herdr_templates` expose observation, takeover and template data without granting a general shell.

`hc` is the user's external installation and is never bundled or updated by Factory. The minimum supported schema is owned by `MIN_HC_VERSION` in `apps/desktop/ext/factory-exec/src/hc.rs` and reported by `probeHcVersion`; onboarding and startup fail closed when the required methods are absent. Interactive line supervision uses `runSession` with `hc --keep orche`; the one-shot worker path is retired.

## Alternatives considered



## Consequences

Labels are free text and a same-UID process can rewrite them, so zero collateral kill remains a discipline rather than a security boundary. The intent-log intersection, Rust refusal and live-label rechecks bound the damage; reconciliation reports the symmetric difference as an alarm instead of killing.

A shared core is one availability dependency. Terminals survive a core restart, but operations wait for the API and reconcile afterward. A factory-id collision remains a registry error the core cannot detect.

Reconciliation sweep automation, residue-cleanup UI and full dispatch-attempt fencing across gate/commit/push remain separate work.
