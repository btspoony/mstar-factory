# ADR: hc isolation between factories — shared core plus `factory_id` labels

Status: proposed — decided, implemented through `factory-exec` at `05e97d98`, and aligned with v0.3 Attention Hub (`OD-002`): the closed seven-key label set, Rust-side `herdr.*` refusal, per-operation label re-check before send, read, and kill, and test-only socket rule are built and tested. Still unbuilt: multi-cell runs under one `hc` core, reconciliation sweep, residue cleanup UI, full open-attempt `dispatch_id` fencing, commit/push/PR automation, takeover polish, and v0.3 interactive `hc` `orche` sessions.
Date: 2026-12-01
Depends on: `proposed/process/2026-12-01-human-takeover-as-factory-state.md` (A-9), `proposed/architecture/2026-12-01-factory-sleep-semantics.md` (A-18)
Related: [v0.3 Attention Hub and multi-process Mindcore](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md), [mstar-intent v1 cross-engine dispatch](2026-12-25-mstar-intent-v1-cross-engine-dispatch.md), [factory-exec opaque native boundary](2026-12-25-factory-exec-opaque-native-boundary.md)

## v0.3 Direction Update (2026-12-25)

Under [2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md):

- **Interactive `hc` `orche` direction vs shipped `-p` workers:** at `05e97d98`, `apps/desktop/ext/factory-exec/src/hc.rs` supports optional `keep: bool` (`--keep`) while `profile_argv` launches one-shot print-mode workers (`claude -p`, `pi -p`, `omp -p`). Proposed v0.3 launches persistent interactive `hc` `orche` line supervisors automatically with `--keep`, Codex `--no-daemon`, and `first_message.sent` confirmation (no raw `hc --keep` toggle or CLI string exposed in product UI), reporting uplink state via `hc events --json --label owner_app=mstar-factory` and atomic `${dataDir}/factories/<id>/workspace/outbox/` drops ingested into `mstar-store` `hub_inbox`.
- **`dispatch_id` consistency:** the receiver always owns `dispatch_id` (`mstar-intent/v1` has no `dispatch_id` field). Currently `packages/hub/src/foreman-intent.ts` receives `context.dispatchId` as input (`admitIntent`, `intentIdFor`), while `apps/desktop/src/single-process-hub.ts` (`nextIntentContext`) sets `orderId = factoryIdValue` and synthesizes `${orderId}/${cellId}/${attemptNo}`; the full `dispatch_attempt` schema specified in this ADR and `2026-12-02-work-order-dispatch-reliability.md` uses `<order_id>/<cell_id>/<attempt_no>`, and full open-attempt `dispatch_id` fencing across gate, commit, and push remains unbuilt.
- **Native boundary unchanged:** production never sets `HC_SESSION` or `HC_SOCKET`, `owner_app` stays `"mstar-factory"`, `herdr.*` keys stay refused in Rust, and `apps/desktop/nsh.json` keeps JS `process`/`network` empty across its four shipped dependencies (`updater-native`, `mstar-store`, `agents-hub-nshm` `0.3.0`, `factory-exec`).

The original 2026-12-01 decision text below is preserved for lineage.

## Problem

The PRD wants two properties at once: one takeover window sees every factory, and "zero collateral kill" when a factory cleans up its terminals. `hc` labels are free text any same-UID process can rewrite, there is no per-client authentication, and `terminal.kill` cascades down the sub-agent tree. The PRD writes both properties as if `hc` enforced them; it enforces neither.

Without a decision, the Phase 1 exit criterion "two factories in parallel" has no reconciliation contract, and one mislabelled terminal is one `kill` away from another factory's cell. Worktrees carry no label carrier either, so the only thing tying a terminal to a factory is the label the factory itself wrote — which is why isolation here is a discipline, not a guarantee.

## Proposal

- All factories share one default `hc` core — the user's own core, the one their herdr-app window is attached to. There is no per-factory `HC_SESSION`, and the application sets no `HC_SESSION` or `HC_SOCKET` at all, so a factory terminal and a herdr-app pane are terminals of the same core (`proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md`). Production never sets either variable, and neither is exposed to the application's script runtime; the only place either is set is the Rust `#[cfg(test)]` integration tests of `factory-exec`, which point `HC_SOCKET` at a short `/tmp/.../core.sock` path of a scratch core. The path is short because the operating system limits a Unix socket path's length, which a named `HC_SESSION` exceeds, and the core is a scratch one so the tests never touch the owner's live core.
- Every factory-created terminal carries the closed seven-key label set — `factory_id`, `order_id`, `cell_id`, `dispatch_id`, `session_role`, `attempt_no`, `owner_app` — atomically inside the `terminal.run` call that creates it, so there is no create-then-label window in which an unlabelled or partly labelled terminal exists. No eighth key is written, and the values are closed: `dispatch_id` is `<order_id>/<cell_id>/<attempt_no>`; `session_role` is one of `worker`, `gate`, `inspector`; `attempt_no` is a decimal integer that matches the `dispatch_id` suffix; `owner_app` is injected as `"mstar-factory"` and never taken from caller input.
- Factory-owned label keys never use the `herdr.` prefix. `herdr.space` is written only by the takeover path described in `proposed/process/2026-12-01-human-takeover-as-factory-state.md`. `hc` does not enforce this — the release measured on 2026-12-25 accepts a `herdr.`-prefixed label and stores it — so `factory-exec` (`proposed/architecture/2026-12-25-factory-exec-opaque-native-boundary.md`) rejects every `herdr.`-prefixed or unknown key in Rust, with `LABEL_INVALID`, before it calls `hc`.
- Reconciliation is a double check: `terminal.list{labels:{factory_id}}` intersected with the addresses recorded in the factory's intent log. A terminal is the factory's only if both agree.
- The symmetric difference is reported, never acted on: a terminal that carries the label but is absent from the intent log, or that is in the intent log but no longer carries the label, raises `ESCALATE_ALARM`. The factory does not kill it.
- Opening a cell records the parent/child relationship explicitly (which pane spawned which terminals) so that a cascade from `terminal.kill` is bounded to the factory's own subtree.
- A sleeping factory (per `proposed/architecture/2026-12-01-factory-sleep-semantics.md`) has no running terminals to reconcile; its reconciliation set is empty and that is the expected state, not an alarm.
- `hc` is the user's install, not bundled. Onboarding checks that `hc` is present and at least the minimum supported version — the first release whose schema carries every method and `labels` parameter this record names; the floor is the `MIN_HC_VERSION` constant in `apps/desktop/ext/factory-exec/src/hc.rs`, reported as `minVersion` by `probeHcVersion`, and never copied into this record — and guides the owner to the official installer when it is not; the Hub repeats the version check at every start and creates no terminal until it passes (`proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md`).
- `factory-exec` is the only path that writes these labels, and it re-reads them before any `send`, `read` or `kill` — `send` against `factory_id` and `dispatch_id`, `read` against `factory_id`, `kill` against all three of `factory_id`, `cell_id` and `dispatch_id`: a mismatch with the labels the caller expects is refused with `LABEL_MISMATCH`, and nothing is sent, read or killed.

## Alternatives considered

- **One `HC_SESSION` per factory.** Real core-level isolation; a factory physically cannot reach another factory's terminals. Rejected because the takeover window would have to switch sessions (`hc connect --session`) and the aggregated "every factory in one view" becomes each factory's own work to build. The single-window property is a Phase 0 requirement (PRD §5.2).
- **Shared core for read-only monitoring, per-factory cores for execution.** Isolates the dangerous half while keeping the aggregated view. Rejected as the heaviest to operate — two core lifecycles per host — and as transitional by construction: it would be replaced once the labelling discipline is trusted, so it is a stopgap rather than a decision.

## Acceptance criteria

- Every factory-created terminal carries the closed seven-key label set — `factory_id`, `order_id`, `cell_id`, `dispatch_id`, `session_role`, `attempt_no`, `owner_app` — at creation; no terminal is observable without `factory_id`, each `attempt_no` matches its `dispatch_id` suffix, and every `owner_app` reads `"mstar-factory"`.
- Reconciliation is `terminal.list{labels:{factory_id}}` ∩ intent-log addresses; the symmetric difference raises `ESCALATE_ALARM` and is never auto-killed.
- Factory keys never use the `herdr.` prefix; `herdr.space` appears only on terminals the takeover path wrote, and a `herdr.`-prefixed or unknown key handed to `factory-exec` is refused with `LABEL_INVALID` before `hc` is called.
- No production code path sets `HC_SESSION` or `HC_SOCKET`; the only assignment is the short scratch-core `HC_SOCKET` inside the `factory-exec` Rust `#[cfg(test)]` integration tests.
- A `terminal.kill` issued by one factory is provably scoped to the subtree recorded at cell open; the scope is read from the intent log, not inferred from the terminal tree.

## Risks

- "Zero collateral kill" is a discipline, not a guarantee: a same-UID process can rewrite labels. Borne by the double check — only addresses the factory itself recorded are killable — and by the report-only rule for the symmetric difference.
- A shared core is a single API point; terminals survive a core restart but the API is unavailable during it. Factories queue intent-log writes and reconcile after the core returns.
- Closing a pane ends its terminals; the factory must treat `finished` after takeover as a normal event (see `proposed/process/2026-12-01-human-takeover-as-factory-state.md`).
- Labels are free text, so a factory_id collision between two factories is a configuration error `hc` will not catch; the Hub's factory registry is the only guard.
- The prefix rule is the factory's, not the core's: `hc` accepts a `herdr.`-prefixed label, so a caller that bypassed `factory-exec` could write one. The Rust-side refusal and its test are the whole guard, and the label re-check before `send`, `read` or `kill` bounds what a mislabelled terminal can be made to do.
