---
kind: "autonomy"
sync_commit: "5ad4eb8a26cae209d5b3898dc58e8eefe8307010"
covered_paths:
  - ".agents/AGENTS.md"
  - "apps/desktop/nsh.json"
  - "design-system/ux-contract.json"
---

# Autonomy Tiers & Revocation

## L0 — Mandatory stop (ask Owner first)

- Capabilities or filesystem expansion (`apps/desktop/nsh.json`, new native FS modules, `capabilities.fs` roots, or path overrides).
- PR merge without explicit owner sign-off naming the exact PR# and HEAD SHA.
- Deleting or downgrading core product features (OpenUI dynamic canvas, Work Templates / 团队分工, Per-Factory Foreman, canvas arcs/sub-canvas).
- Knowledge document writes without explicit owner confirmation.
- Security, authentication, credentials, signing keys, billing, or irreversible data/API contract changes.
- Unresolved principle conflicts (`P#` vs `P#`) or guardrail breaches in `goals.md`.

## L1 — Opt-in reversible autonomy

Active only when explicitly delegated and logged in the Decision Log with the governing `P#`, check/probe result, and rollback path:

- Iteration layer size exceptions under `.agents/adr/implemented/process/2026-12-04-iteration-layer-size-exception-preauthorization.md` (requires per-layer measurement, split-first effort, PR stack row entry, PR body disclosure, and all quality gates intact).
- Pre-1.0 `crates.io` dependency refresh cadence within existing native crate boundaries (zero new capabilities or Mach-O binaries).
- Routine dead-code pruning (confirmed zero-caller legacy code only), lint fixes, and documentation hygiene strictly inside owned paths.

## Single-Override Revocation Ledger

Any single Owner override in an `L1` class immediately demotes that class back to `L0` ask-first until a counter-example is added to `principles.md` and recalibrated.

| Date | Ruling / Precedent | Reason | Reverted To | Owner |
| --- | --- | --- | --- | --- |
| — | — | None active | — | — |
