---
status: active
principles:
  - P3
  - P2
  - P5
subsystems:
  - desktop-shell
  - design-system
  - release-governance
reconsider_trigger: "Owner supersedes any of OD-001..OD-006 with a new owner decision receipt, the desktop runtime gains a compatible Web CSS designSystem pipeline, or Owner explicitly delegates PR merge sign-off for a named wave."
source_type: owner-decision
---

# Desktop UI Craft Locks and Design System Tier-2 Self-Regression

## Ruling

1. **Locked Owner choices** (bundle `notes:2027-01-01/desktop-ui-ux-craft`, target revision `r1+p1`): `shell-chrome` → `unified-floating-shell`; `inspector-openui-layout` → `non-occluding-docked`; `type-radius-tokens` → `add-hierarchy-scalars`; `settings-unification` → `single-in-shell-settings`; `onboarding-polish` → `include-onboarding-switcher-polish`; the bundle is approved via `approve`. Later tracks implement these directions as-is; a different direction needs a new Owner receipt.
2. **Hierarchy scalars.** `text-title: 18px`, `text-ui: 13px`, `radius-xs: 8px` are added incrementally in `DESIGN.md`, `DESIGN.dark.md`, `apps/desktop/theme.json` and `apps/desktop/src/design-contract.ts` together, and count only once a real consumer references them. All 20 Obsidian Carbon color token names and their dark values stay unchanged.
3. **Tier-2 self-regression.** `design-system/tokens.fixture.json` is a tracked, derived baseline: only `design-system/sync-tokens-fixture.mjs --write` regenerates it and `--check` fails on drift. The closure is three links — `pnpm design:check`, `.github/workflows/ci.yml`, and `mstar-harness lint --type design-md .`; a drift in any link fails the PR. The Web CSS `designSystem.consumerRoots` / `generatedStylesheet` pipeline stays off while the desktop runtime does not consume it.
4. **Decision OS regression.** Every `mstar-harness audit health` `decisions.decision-overrides-pending` signal is triaged under ask-first: a signal already covered by an active precedent closes as covered; a signal that needs a new ruling is recorded for the Owner and reported, never auto-promoted into a precedent, a knowledge document, or a skill-promotion PR.
5. **No self-merge.** This wave runs with `pr_merge_signoff_delegated: denied`: delivery stops at a merge-ready PR with a frozen HEAD SHA and waits for the human Owner to approve the exact PR# + HEAD SHA.

## Context

Owner decisions `OD-001`..`OD-006` settled the desktop UI craft direction on 2027-01-01 after live review showed duplicated shell chrome, an occluding inspector drawer, `text-copy`/`text-heading` both at 15px and a 12px minimum radius that scattered inline font sizes, two divergent settings surfaces, and onboarding / `EngineSwitcher` polish gaps. Design System Tier-2 keys were declared in both DESIGN files but had no tracked regression baseline, and Decision OS override signals had accumulated without a recorded triage.

## Counter-Example

- This precedent does not authorize cutting any core feature (OpenUI dynamic canvas, Work Templates, Per-Factory Foreman, collaboration arcs, G8 routing, Level 1 sub-canvas); `2026-12-31-core-features-wire-not-cut.md` governs that boundary.
- The three scalars are not a frozen scale. Adding a scalar is allowed when it is declared in both DESIGN files and the runtime contract together and the fixture is regenerated — never on one side alone, never by hand-editing the fixture, and never without a consumer.
- `pr_merge_signoff_delegated: denied` is per wave, not permanent: a later wave may opt in through its own `pr-merge-signoff` Owner receipt, exactly as an earlier wave did.
- An `audit health` advisory on its own authorizes nothing; only an Owner receipt does.

## Source

- Owner decisions `OD-001`..`OD-006`: receipts `dec-5a019d43-4439-4930-a58c-23eefe8fc296`, `dec-4458edf9-7910-464b-bb13-85487ac962de`, `dec-8ec5c35d-e469-4740-ada9-ae18b296f92a`, `dec-b5f0af6b-902e-4593-8606-fe2325519114`, `dec-bc9ebc3b-48f5-42dc-aae9-211e70092724`, `dec-eab76b33-fd61-444e-9570-826eab43ba27` (2027-01-01), bundle `notes:2027-01-01/desktop-ui-ux-craft`.
- `DESIGN.md`, `DESIGN.dark.md`, `apps/desktop/theme.json`, `design-system/tokens.fixture.json`, `design-system/sync-tokens-fixture.mjs`, `.github/workflows/ci.yml`, `.agents/skills/design-system/SKILL.md`.

## Completion Record

- On 2027-01-02 at HEAD `99dcaf87`, the three implementation tracks completed and merged: PR #155 (`feat/ui-t1-deps-design-os-onboarding`), PR #156 (`feat/ui-t3-secondary-unified-settings`), and PR #157 (`feat/ui-t2-workbench-shell-canvas`).
- `apps/desktop/src/components/ui-primitives.tsx` is the shared UI primitive boundary: it imports only `nsh` and `nsh/base` plus pure TypeScript, with zero backend, IPC, store or hub imports.
- Ruling 5 (`pr_merge_signoff_delegated: denied`) remains explicitly intact: this wave granted no self-merge delegation.

## Revision Notes

- 2027-01-02: Dark `ink-faint` moved from `#767c8a` to `#858b9a` to satisfy WCAG AA 4.5:1 contrast on every dark surface. This supersedes ruling 2's "All 20 ... dark values stay unchanged" only for dark `ink-faint`; the other 19 dark color tokens remain unchanged.
