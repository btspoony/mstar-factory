# ADR: hc isolation between factories — shared core plus `factory_id` labels

Status: proposed — decided, but no factory has yet run two cells under one `hc` core and the reconciliation sweep is not implemented
Date: 2026-12-01
Depends on: `proposed/process/2026-12-01-human-takeover-as-factory-state.md` (A-9), `proposed/architecture/2026-12-01-factory-sleep-semantics.md` (A-18)

## Problem

The PRD wants two properties at once: one takeover window sees every factory, and "zero collateral kill" when a factory cleans up its terminals. `hc` labels are free text any same-UID process can rewrite, there is no per-client authentication, and `terminal.kill` cascades down the sub-agent tree. The PRD writes both properties as if `hc` enforced them; it enforces neither.

Without a decision, the Phase 1 exit criterion "two factories in parallel" has no reconciliation contract, and one mislabelled terminal is one `kill` away from another factory's cell. Worktrees carry no label carrier either, so the only thing tying a terminal to a factory is the label the factory itself wrote — which is why isolation here is a discipline, not a guarantee.

## Proposal

- All factories share one default `hc` core — the user's own core, the one their herdr-app window is attached to. There is no per-factory `HC_SESSION`, and the application sets no `HC_SESSION` or `HC_SOCKET` at all, so a factory terminal and a herdr-app pane are terminals of the same core (`proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md`).
- Every factory-created terminal carries the full label set at creation time inside the `terminal.run` call, so there is no create-then-label window in which an unlabelled terminal exists. One of the keys is `factory_id`.
- Factory-owned label keys never use the `herdr.` prefix. `herdr.space` is written only by the takeover path described in `proposed/process/2026-12-01-human-takeover-as-factory-state.md`.
- Reconciliation is a double check: `terminal.list{labels:{factory_id}}` intersected with the addresses recorded in the factory's intent log. A terminal is the factory's only if both agree.
- The symmetric difference is reported, never acted on: a terminal that carries the label but is absent from the intent log, or that is in the intent log but no longer carries the label, raises `ESCALATE_ALARM`. The factory does not kill it.
- Opening a cell records the parent/child relationship explicitly (which pane spawned which terminals) so that a cascade from `terminal.kill` is bounded to the factory's own subtree.
- A sleeping factory (per `proposed/architecture/2026-12-01-factory-sleep-semantics.md`) has no running terminals to reconcile; its reconciliation set is empty and that is the expected state, not an alarm.
- `hc` is the user's install, not bundled. Onboarding checks that `hc` is present and at least the minimum version (`0.1.22`, the release whose schema carries every method and `labels` parameter this record names) and guides the owner to the official installer when it is not; the Hub repeats the version check at every start and creates no terminal until it passes (`proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md`).

## Alternatives considered

- **One `HC_SESSION` per factory.** Real core-level isolation; a factory physically cannot reach another factory's terminals. Rejected because the takeover window would have to switch sessions (`hc connect --session`) and the aggregated "every factory in one view" becomes each factory's own work to build. The single-window property is a Phase 0 requirement (PRD §5.2).
- **Shared core for read-only monitoring, per-factory cores for execution.** Isolates the dangerous half while keeping the aggregated view. Rejected as the heaviest to operate — two core lifecycles per host — and as transitional by construction: it would be replaced once the labelling discipline is trusted, so it is a stopgap rather than a decision.

## Acceptance criteria

- Every factory-created terminal carries all seven label keys at creation; no terminal is observable without `factory_id`.
- Reconciliation is `terminal.list{labels:{factory_id}}` ∩ intent-log addresses; the symmetric difference raises `ESCALATE_ALARM` and is never auto-killed.
- Factory keys never use the `herdr.` prefix; `herdr.space` appears only on terminals the takeover path wrote.
- A `terminal.kill` issued by one factory is provably scoped to the subtree recorded at cell open; the scope is read from the intent log, not inferred from the terminal tree.

## Risks

- "Zero collateral kill" is a discipline, not a guarantee: a same-UID process can rewrite labels. Borne by the double check — only addresses the factory itself recorded are killable — and by the report-only rule for the symmetric difference.
- A shared core is a single API point; terminals survive a core restart but the API is unavailable during it. Factories queue intent-log writes and reconcile after the core returns.
- Closing a pane ends its terminals; the factory must treat `finished` after takeover as a normal event (see `proposed/process/2026-12-01-human-takeover-as-factory-state.md`).
- Labels are free text, so a factory_id collision between two factories is a configuration error `hc` will not catch; the Hub's factory registry is the only guard.
