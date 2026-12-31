# ADR: The pet is one aggregated dock from Phase 0; standalone edge-docked pets are a later client preference

Status: implemented — the single aggregated `64 × 64` Pet overlay, two-window ceiling, unified `hub_chief` persona, `PetCue` bus and `PetSkinRenderer` extension point are shipped; richer Phase 2 animation, skins and wardrobe remain deferred behind `PetSkinRenderer`
Date: 2026-12-01
Depends on: [Native Shell runtime ownership](../architecture/2026-12-08-nsh-shell-and-runtime-ownership.md)
Related: [Attention Hub and multi-process Mindcore](../architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md), [Factory work surfaces](2026-12-13-factory-work-surfaces.md)

## Problem

"One floating pet per factory" and "one aggregated park dock" have very different window-management and screen-clutter profiles. N pets mean N always-on-top windows the owner must place, dismiss and keep clear of their work, while an aggregated dock is one.

Placing `pet_window_mode = "dock" | "standalone"` in a per-factory `factory.toml` also mismatches scope: a per-factory file cannot express a desktop-wide presentation preference or aggregate state across factories.

Treating the Pet as a cosmetic shell also loses its product role. The owner needs a persistent, low-focus signal of active work, pending decisions and takeover without monitoring a terminal or reading a dashboard. Building rich animation before establishing a trustworthy cue contract would create motion without observed state.

## Decision

The Pet ships as one aggregated, floating, always-on-top `overlay` window (`64 × 64`, `pointerEvents="box-none"`) unified with the single resident `hub_chief` persona.

- **Two-window ceiling:** the application creates at most one Hub/Canvas `normal` window and one non-activating Pet `overlay` window (`nsh.json` sets `windows.max` to `2`). Adding a factory adds state to the same Pet; it never adds a window or a per-factory Pet process.
- **No per-factory window-mode key:** `pet_window_mode` is excluded from per-factory configuration. Any future standalone edge-docked mode is a desktop-local client preference, not a per-factory config field.
- **One persona and one state source:** the Pet and `HubAssistantPanel` share the `hub_chief` identity, `FactorySceneIR` and `PetCue`. The Pet holds no model client, conversation store or independent factory state.
- **Event-backed `PetCue` bus:** `App.tsx` initializes from `hub.getSceneSnapshot()` and subscribes to `hub.subscribeSceneEvents`. `petCueFromSceneEvent` maps observed events to idle, working, needs-control and taking-over cues. `PetDock` keeps the pending-attention badge separate from the cue so counts never overlap.
- **`PetSkinRenderer` extension point:** presentation is isolated behind `PetSkinRenderer`, with the shipped pixel skin on the `64 × 64` overlay as the baseline. Clicking the Pet raises the console, opens `HubAssistantPanel` and focuses the first pending L2 decision card.

## Alternatives considered

- **Ship both dock and standalone modes in the first release.** Roughly doubles window management, click routing and state sync before any user requests standalone pets. Rejected.
- **Build the standalone floating window first and add aggregation later.** Forces a rebuild of the badge switcher and window skeleton once multiple factories exist. Rejected.
- **Keep the Pet a passive sprite with all state inside the console.** Simplest rendering, but forfeits the persistent low-focus signal for pending decisions and takeover. Rejected.
- **Build animation and wardrobe systems before the cue bus.** Risked animating unobserved or fake progress and forcing a later renderer migration. Rejected.
- **Give each factory its own Pet window.** Breaks the two-window ceiling, duplicates state and fragments the unified `hub_chief` persona. Rejected.

## Consequences

- **Minimal window footprint and honest state:** the desktop stays within the two-window ceiling regardless of factory count, and every Pet cue corresponds to observed scene state with a textual/accessibility equivalent separate from the attention badge.
- **Clean Phase 2 extension boundary:** richer frame animation, skeletal animation, themes and wardrobe/asset stores are deferred to later plans behind `PetSkinRenderer`. Future skins must preserve the existing `PetCue` vocabulary, reduced-motion behavior, accessible textual state, transparent hit testing and the two-window ceiling.
- **Shared blast radius mitigated by thinness:** the Pet shares the desktop application process, mitigated by holding zero model or store authority while worker truth stays in `hc`.
- **External verification needed for native behaviors:** native overlay residency, VoiceOver announcements, global-hotkey behavior (`mod+alt+p`) and packaged cold-start presentation require separate macOS runtime evidence beyond headless tests.
