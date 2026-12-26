# ADR: The pet is one aggregated dock from Phase 0; standalone edge-docked pets are a later client preference

Status: proposed — revised for v0.4: the Pet is a core product pillar unified with `hub_chief`, driven by `PetCue` and `PetSkinRenderer`; Phase 2 extends animation, skins and themes without changing the one-timeline/one-state boundary.
Date: 2026-12-01
Depends on: [Native Shell runtime ownership](../../implemented/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md)
Related: [Attention Hub and multi-process Mindcore](../../implemented/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md), [Factory work surfaces](2026-12-13-factory-work-surfaces.md)

## v0.4 Direction Update (2026-12-27)

The Pet is not a decorative wrapper around the console. It is one of the two persistent product pillars: the resident `hub_chief` timeline in the Hub and the Pet presence that makes factory state visible without opening the console.

- **One persona and one state source.** The Pet and `HubAssistantPanel` share the assistant identity, `FactorySceneIR` and `PetCue`. The Pet holds no model client, conversation store or independent factory state.
- **Current cue bus.** `App.tsx` subscribes to `hub.subscribeSceneEvents` and initializes from `hub.getSceneSnapshot()`. `petCueFromSceneEvent` maps observed events into idle, working, needs-control and taking-over cues; `PetDock` keeps the attention badge separate from the cue so pending counts do not overlap.
- **Current skin extension point.** `PetSkinRenderer` allows a replacement renderer without changing `PetDock` or the scene contract. The shipped pixel skin and `64 × 64` overlay remain the baseline.
- **Phase 2 route.** Richer frame animation, skeletal animation, wardrobe/asset stores and multiple visual themes are later work. Each addition must preserve the cue vocabulary, reduced-motion behavior, accessible textual state, transparent hit testing and the two-window ceiling.
- **Two-window ceiling.** One Hub/Canvas window plus one non-activating Pet overlay remains the product shape. A second Pet window or a per-factory Pet process is not a Phase 2 default.

The original dock-versus-standalone analysis remains the lineage for why there is one aggregated Pet surface.

## Problem

"One floating pet per factory" and "one aggregated park dock" have different window-API and screen profiles. A pet per factory may no longer cost a WebContent process in Native Shell, but N pets are N always-on-top windows the user must place, dismiss and keep clear of their work, while a dock is one.

The PRD offers both as a user switch and places `pet_window_mode = "dock" | "standalone"` in `factory.toml`. That states a property as if the configuration mechanism could carry it: a per-factory file cannot express a desktop-level preference, and it cannot express "these two factories standalone, the rest docked". Aggregation is a presentation across factories, not a property of one.

Treating the Pet as a cosmetic shell also loses its product role. The owner needs a persistent, low-focus signal of active work, pending decisions and takeover without monitoring a terminal or reading a dashboard. A richer animation system built before that cue contract would create motion without trustworthy state.

## Proposal

The delivered Pet remains one floating, always-on-top `overlay` window with the `PetDock` worker. Adding a factory adds state to the same Pet; it does not add a window. The Pet is unified with the single resident `hub_chief` assistant and consumes only observed Factory/scene state.

`pet_window_mode` leaves `factory.toml`; no per-factory file carries a window-mode key. Several independently edge-docked Pets are a later client-local preference, stored on the desktop per user, and are not part of any factory's configuration.

Phase 2 extends the Pet through the existing `PetSkinRenderer` and `PetCue` boundaries. New animation frames, themes or wardrobe assets may change presentation, but they may not create a second state authority, hide pending decisions, imply work that is not observed, or remove the textual/accessibility equivalent of every cue.

## Alternatives considered

- **Ship both dock and standalone modes in the first release.** Roughly doubles window management, click routing and state sync, and N pets are N always-on-top windows the user must manage. Lost because no user has asked for standalone pets and one dock covers the single- and multi-factory cases.
- **Build the standalone floating window first and add the dock in the first multi-factory phase.** Under one factory the two look the same on screen; the difference is the skeleton. A floating-pet window built first has the badge switcher bolted on later. Lost on that rebuild cost.
- **Keep the Pet a passive sprite and put all state in the console.** Simplest rendering. Lost because it removes the persistent presence that lets the owner notice pending work without opening the Hub.
- **Build the Phase 2 animation/wardrobe system before the cue bus.** More visual richness up front. Lost because animation without observed state becomes decoration or fake progress, and a new renderer API before `PetCue`/`PetSkinRenderer` would force a second migration.
- **Give each factory its own Pet window.** Strong per-factory identity. Lost on window clutter, duplicated state and the broken one-persona/one-timeline model.

## Acceptance criteria

- The application creates exactly one Pet overlay and one Hub/Canvas window; adding a factory adds no window.
- The Pet consumes `PetCue` from scene events/snapshots and holds no model client or second store.
- Working, needs-control and taking-over cues are backed by observed state, have a textual/accessibility equivalent, and never overlap the pending-attention badge.
- `PetSkinRenderer` can replace presentation without changing `PetDock` state handling or the shared scene contract.
- No per-factory configuration file contains a window-mode key.
- Phase 2 animation, skins, themes or wardrobe assets preserve reduced motion, transparent hit testing, the two-window ceiling and the existing cue vocabulary.
- Native Pet residency, VoiceOver, global-hotkey and packaged cold-start claims require separate external evidence.

## Risks

- A richer Pet can become visually noisy or imply continuous work. Mitigation: cues remain event-backed, terminal/idle states stay distinct, and reduced motion removes nonessential movement without removing information.
- A skin renderer can diverge from the cue contract. Mitigation: `PetCue` is the only state input and every skin must render the same textual/accessibility state.
- The Pet shares the application's blast radius. Mitigation: it remains a thin surface with no model or store authority, and worker truth stays in `hc`.
- Phase 2 scope can expand into an asset platform. Mitigation: animation, wardrobe and theme work stays behind the existing renderer extension point and requires a separate plan with its own evidence.
