# Architecture: Factory Soft desktop surfaces

## Scope

The macOS NSH application owns one console and one non-activating worker overlay. Onboarding, readiness, updates and Settings are real console surfaces. Multi-Foreman triage runs in an isolated native preview, not a live management connection.

## Current state

Factory Soft dark is the only exposed appearance. The onboarding skyline, pixel worker, system type, action blue and warm focus cues carry across the desktop. Shared semantic roles separate fill, text, mark and focus. The paired palette is a design contract, not a user preference. Only Settings displays the default and the scrollable DesignMe attribution.

The console keeps a 720 × 560 point minimum content area. The worker occupies a transparent 64 × 64 point window. The worker itself is the target. A press restores the existing console; a drag moves the overlay without taking keyboard focus or activating the console. The regular application also exposes Dock and status-bar entry points.

The preview maps factory identity to a grouped attention queue, text status, recorded activity, explicit decisions and a scoped composer. A sleeping destination is read-only. Switching factories preserves independent drafts. A queued reply or pending stop is not success: only the matching receipt may advance the corresponding request. Activity contains recorded times and summaries, not a generated trace.

## Invariants

- No standalone button, card, status text or theme control surrounds the worker. Transparent margins keep the entire sprite inside the target. Initial placement must not cover the console when adjacent space is available.
- At minimum size the first onboarding action clears the footer. Each Settings entry starts at the heading and offers a way back, including when onboarding is absent. Long text and the end of the licence remain reachable by scrolling.
- Color alone never identifies a state. Keep a visible recipient, explicit confirmation and a separate composition guard. A late or mismatched receipt must not erase a newer answer or clear another factory's draft.
- No production import of the preview, simulated provider response in the shell, embedded upstream runtime, automatic theme choice or saved appearance override.

## Where it lives

- [Design language and source inventory](../../../design-system/README.md), [notices](../../../design-system/THIRD-PARTY-NOTICES.md), [decision](../../adr/implemented/architecture/2026-12-13-factory-soft-design-language.md) and [onboarding](onboarding.md).
- `apps/desktop/src/appearance.ts` and `apps/desktop/src/design-contract.ts` supply the roles. Under `apps/desktop/src/components/`, see `ReadinessHull.tsx`, `AppearanceSettings.tsx`, `PetDock.tsx`, `worker-art.ts` and the five `Soft*` controls.
- `apps/desktop/src/foreman-presentation.ts` owns presentation state. `apps/desktop/probes/factory-soft/App.tsx` is the offline consumer.

## Change obligations

Update this page with any change to the window contract, exposed appearance, component responsibilities or preview boundary. Keep both design palettes in parity and check the desktop design contract. For any additional adaptation, update the source inventory, preserve the grant and verify the packaged credit. For geometry or focus changes, use the [compact-window checks](../../knowledge/testing-patterns/nsh-compact-window-reachability.md).
