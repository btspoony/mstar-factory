# Architecture: Factory Soft desktop surfaces

## Scope

The macOS NSH application owns one console window and one non-activating worker overlay. Guided first-run onboarding, the completed Hub and independent post-setup Hub Settings (updates, appearance and notices) are real console surfaces. Multi-Foreman triage runs in an isolated native preview, not a live management connection. The page also covers the declared UX contract — the state vocabulary, progress source, approval defaults, motion limits, reduced-motion behavior and unavailability rule that any surface presenting work must keep — and its static gate.

## Current state

Factory Soft dark is the only exposed appearance. The onboarding skyline, pixel worker, system type, action blue and warm focus cues carry across the desktop. Shared semantic roles separate fill, text, mark and focus. The paired light palette is a design contract, not a user preference. Only independent post-setup Hub Settings displays the default appearance, app updates and the scrollable DesignMe MIT attribution; no Settings or developer drawer is exposed during onboarding. Guided onboarding cites the pinned DesignMe **Step Loader** and **Status Pill** (`4af23ba`) as design references for ordered row progress and textual status without claiming native implementation of upstream code.

The console starts at a `720 × 560` point minimum content area, measures intrinsic content height and resizes bidirectionally via animated `setBounds` clamped to the active display work area (with one scroll container above the clamp), yields to deliberate manual resizes, and switches directly without animation under `prefers-reduced-motion`. Closing the window before onboarding completes exits the application together with the worker overlay; after completion, closing hides the Hub and keeps the worker, Dock and menu-bar entries active. The worker occupies a transparent `64 × 64` point window where the worker itself is the target: a press restores the existing Hub, and a drag moves the overlay without taking keyboard focus or activating the console.

The preview maps factory identity to a grouped attention queue, text status, recorded activity, explicit decisions and a scoped composer. A sleeping destination is read-only. Switching factories preserves independent drafts. A queued reply or pending stop is not success: only the matching receipt may advance the corresponding request. Activity contains recorded times and summaries, not a generated trace.

### UX contract

`design-system/ux-contract.json` is the single machine-readable source of UX semantics. It declares a closed state vocabulary (working, waiting for a human, blocked and terminal states are distinct), event-backed progress only, real elapsed time in place of an estimated completion, approvals that are never preselected and always scoped, motion values consistent with the `DESIGN.md` body, a reduced-motion mode that keeps every state, the `unavailableNotZero` rule and `permissions.implemented: false` for capabilities no real source supplies. It carries its own schema version and the DesignMe source pin; it copies no upstream catalog fact and no token value. Motion remains body-only in the DESIGN format; the contract adds machine-checkable UX limits rather than a new token group.

The contract is checked statically. `design-system/validate-ux-contract.mjs` uses Node built-ins only, exits non-zero on any violation and prints coverage counts; `design-system/ux-contract.test.mjs` runs it against the real source and against mutated copies. The root scripts are `design:ux` (the contract tests) and `design:check` (the desktop design check plus `design:ux`); the Design contract CI step runs `design:check`. Nothing reads the contract at runtime and no shipped control or appearance depends on it.

The gate is a semantic check of declared intent. It does not render, measure, compute contrast, run a screen reader or observe a running animation; a passing run certifies the declaration, never a surface. Surface-level checks stay with the control that adapts a pattern.

Permission, plan-review, run-drawer, trace and parallel-lane presentations are not implemented and have no grant, plan or meter authority behind them. They are future candidates under [Factory work surfaces](../../adr/proposed/feature/2026-12-13-factory-work-surfaces.md) and follow their own data gates; the contract does not describe them as present.

## Invariants

- No standalone button, card, status text or theme control surrounds the worker. Transparent margins keep the entire sprite inside the target. Initial placement must not cover the console when adjacent space is available.
- Setup states show the inline `驱动引擎` ("driving engine") selector and arbitrary ordered adapter rows, expose the current engine and `更换驱动引擎` ("change driving engine") after setup, omit developer diagnostic lists, the retired console footer/drawer, pre-setup Settings and competing quit controls, and write only the exact displayed command on explicit copy clicks with accurate success/failure feedback and zero clipboard reads. The selector offers only real shipped options from external Harnesses discovered by `agents-hub-nshm`, and onboarding creates, patches or repairs no dedicated Harness profile. At compact (`720 × 560`) and expanded sizes the visible guidance and primary action remain readable and reachable inside the work area without overwriting manual resizes or triggering resize loops. Reduced motion cuts animations across onboarding and Settings.
- Post-setup Hub Settings opens only after completion (or in standalone non-onboarding fixtures), starts at the heading, offers a way back to the Hub, and keeps updates and the full DesignMe MIT licence reachable by scrolling.
- Color alone never identifies a state. Keep a visible recipient, explicit confirmation and a separate composition guard. A late or mismatched receipt must not erase a newer answer or clear another factory's draft.
- No production import of the preview, simulated provider response in the shell, embedded upstream runtime, automatic theme choice or saved appearance override.
- A run, turn or decision keeps one identity across groups, lists and detail views; state changes in place and a state change never reads as a replacement.
- Working, waiting for a human, blocked and terminal states never share an indicator. Blocked and terminal states show no activity loop, and a working indicator stops with the work that justified it.
- Progress counts observed lifecycle transitions. A determinate bar needs a real total; otherwise the surface is indeterminate with the current named activity. Elapsed time, the named step and the real retry count may be shown; an estimated completion time, a per-step default duration or a projected total may not.
- An approval is never preselected, always names its action, controlled target, scope, effect, risk, duration or expiry and revocation path, and leaves an inspectable decision record. No grant UI exists for a permission the backend cannot enforce and audit.
- No interpolated token or cost total, no looping action preview and no menu of thinking animations. An unavailable value is absent with a reason and never rendered as zero.
- Under reduced motion every text, glyph and action remains and changes apply immediately; the preference takes effect live. A newer event wins over an in-flight transition and motion never delays input, approval, stop or navigation.
- The contract, validator and tests change together: a new state, a wider limit or a new progress source is a reviewed contract change, not a validator loosening.

## Where it lives

- [Design language and source inventory](../../../design-system/README.md), [notices](../../../design-system/THIRD-PARTY-NOTICES.md), [design language decision](../../adr/implemented/architecture/2026-12-13-factory-soft-design-language.md), [guided startup and window lifecycle decision](../../adr/implemented/architecture/2026-12-13-guided-onboarding-startup-and-window-lifecycle.md), [UX principles decision](../../adr/implemented/architecture/2026-12-15-agent-factory-ux-principles.md), [verifiable design contract decision](../../adr/implemented/architecture/2026-12-15-verifiable-agent-factory-design-contract.md) and [onboarding](onboarding.md).
- [UX contract](../../../design-system/ux-contract.json), [validator](../../../design-system/validate-ux-contract.mjs) and [tests](../../../design-system/ux-contract.test.mjs). The `design:ux` and `design:check` scripts are owned by the root `package.json`.
- `apps/desktop/src/appearance.ts` and `apps/desktop/src/design-contract.ts` supply the roles. Under `apps/desktop/src/components/`, see `ReadinessHull.tsx`, `AppearanceSettings.tsx`, `PetDock.tsx`, `worker-art.ts` and the five `Soft*` controls.
- `apps/desktop/src/foreman-presentation.ts` owns presentation state. `apps/desktop/probes/factory-soft/App.tsx` is the offline consumer.

## Change obligations

Update this page with any change to the window contract, exposed appearance, component responsibilities or preview boundary. Keep both design palettes in parity and check the desktop design contract. For any additional adaptation, update the source inventory, preserve the grant and verify the packaged credit. For geometry or focus changes, use the [compact-window checks](../../knowledge/testing-patterns/nsh-compact-window-reachability.md). Update this page in the same change as any contract state, progress source, approval default, motion limit, reduced-motion rule or script; a change to the motion ceiling is made in the `DESIGN.md` body and the contract together.
