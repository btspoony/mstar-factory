# Architecture: Factory Soft desktop surfaces

## Scope

The macOS NSH application owns one console window and one non-activating worker overlay. Guided first-run onboarding, the completed Hub and independent post-setup Hub Settings (updates, appearance and notices) are real console surfaces. Multi-Foreman triage runs in an isolated native preview, not a live management connection.

## Current state

Factory Soft dark is the only exposed appearance. The onboarding skyline, pixel worker, system type, action blue and warm focus cues carry across the desktop. Shared semantic roles separate fill, text, mark and focus. The paired light palette is a design contract, not a user preference. Only independent post-setup Hub Settings displays the default appearance, app updates and the scrollable DesignMe MIT attribution; no Settings or developer drawer is exposed during onboarding. Guided onboarding cites the pinned DesignMe **Step Loader** and **Status Pill** (`4af23ba`) as design references for ordered row progress and textual status without claiming native implementation of upstream code.

The console starts at a `720 × 560` point minimum content area, measures intrinsic content height and resizes bidirectionally via animated `setBounds` clamped to the active display work area (with one scroll container above the clamp), yields to deliberate manual resizes, and switches directly without animation under `prefers-reduced-motion`. Closing the window before onboarding completes exits the application together with the worker overlay; after completion, closing hides the Hub and keeps the worker, Dock and menu-bar entries active. The worker occupies a transparent `64 × 64` point window where the worker itself is the target: a press restores the existing Hub, and a drag moves the overlay without taking keyboard focus or activating the console.

The preview maps factory identity to a grouped attention queue, text status, recorded activity, explicit decisions and a scoped composer. A sleeping destination is read-only. Switching factories preserves independent drafts. A queued reply or pending stop is not success: only the matching receipt may advance the corresponding request. Activity contains recorded times and summaries, not a generated trace.

## Invariants

- No standalone button, card, status text or theme control surrounds the worker. Transparent margins keep the entire sprite inside the target. Initial placement must not cover the console when adjacent space is available.
- Setup states show the inline `工厂引擎` selector (only real shipped options, no fake choices) and arbitrary ordered adapter rows, expose the current engine and `更换引擎` on the account step, omit developer diagnostic lists, the retired console footer/drawer, pre-setup Settings and competing quit controls, offer `创建 Foreman 配置` only on genuinely absent dedicated configuration (never auto-writing or overwriting existing/unsafe entries), and write only the exact displayed command on explicit copy clicks with accurate success/failure feedback and zero clipboard reads. At compact (`720 × 560`) and expanded sizes the visible guidance and primary action remain readable and reachable inside the work area without overwriting manual resizes or triggering resize loops. Reduced motion cuts animations across onboarding and Settings.
- Post-setup Hub Settings opens only after completion (or in standalone non-onboarding fixtures), starts at the heading, offers a way back to the Hub, and keeps updates and the full DesignMe MIT licence reachable by scrolling.
- Color alone never identifies a state. Keep a visible recipient, explicit confirmation and a separate composition guard. A late or mismatched receipt must not erase a newer answer or clear another factory's draft.
- No production import of the preview, simulated provider response in the shell, embedded upstream runtime, automatic theme choice or saved appearance override.

## Where it lives

- [Design language and source inventory](../../../design-system/README.md), [notices](../../../design-system/THIRD-PARTY-NOTICES.md), [design language decision](../../adr/implemented/architecture/2026-12-13-factory-soft-design-language.md), [guided startup and window lifecycle decision](../../adr/implemented/architecture/2026-12-13-guided-onboarding-startup-and-window-lifecycle.md) and [onboarding](onboarding.md).
- `apps/desktop/src/appearance.ts` and `apps/desktop/src/design-contract.ts` supply the roles. Under `apps/desktop/src/components/`, see `ReadinessHull.tsx`, `AppearanceSettings.tsx`, `PetDock.tsx`, `worker-art.ts` and the five `Soft*` controls.
- `apps/desktop/src/foreman-presentation.ts` owns presentation state. `apps/desktop/probes/factory-soft/App.tsx` is the offline consumer.

## Change obligations

Update this page with any change to the window contract, exposed appearance, component responsibilities or preview boundary. Keep both design palettes in parity and check the desktop design contract. For any additional adaptation, update the source inventory, preserve the grant and verify the packaged credit. For geometry or focus changes, use the [compact-window checks](../../knowledge/testing-patterns/nsh-compact-window-reachability.md).
