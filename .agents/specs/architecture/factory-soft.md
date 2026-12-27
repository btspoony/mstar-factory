# Architecture: Factory Soft desktop surfaces

## Scope

Covers the production macOS Native Shell surfaces: guided first-run onboarding, the completed Hub, the independent Pet overlay, Settings, Canvas/List/Templates views, scene rendering, node detail, work templates and the UX/design-contract gate.

The page describes the current v0.4 Living Factory implementation. It does not claim packaged `.app` LaunchServices cold-start, VoiceOver, global-hotkey or live three-factory verification; those belong to the separate external E2E workflow.

Governing records include [Factory Soft design language](../../adr/implemented/architecture/2026-12-13-factory-soft-design-language.md), [guided startup](../../adr/implemented/architecture/2026-12-13-guided-onboarding-startup-and-window-lifecycle.md), [UX principles](../../adr/implemented/architecture/2026-12-15-agent-factory-ux-principles.md), [Attention Hub](../../adr/implemented/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) and [Factory work surfaces](../../adr/proposed/feature/2026-12-13-factory-work-surfaces.md).

## Current state

- **Living Factory boss view is the default.** Layer 1 presents direction, status and decisions in plain owner-facing copy. A single `显示详情` ("Show details") action reveals Layer 2 expert information such as raw machine names, terminal addresses, branches and real `bundleId`/`prRef`. Layer 2 never preselects a decision.
- **Layout 3a is production.** The wide layout places the Canvas main stage beside the collapsible resident `HubAssistantPanel`; compact width degrades to a single-primary pane without losing actions. The console has one window, and the non-activating `64 × 64` Pet overlay is the second window.
- **Two scene renderers share one contract.** `SceneRenderer` ships `factory-soft-dashboard` and `plain-list`, both consuming `FactorySceneIR` from `packages/hub/src/scene-ir.ts`. The desktop contract is a one-line re-export, not a duplicated type mirror. The dashboard groups observed actors by machine; the list preserves the same facts and actions in a table.
- **Production views are Canvas, List, Templates and Settings.** `ForemanConsole` hosts `CanvasStage`, `ListFallbackView`, `WorkTemplatesView` and `HubSettingsView`. The former `WorkerPanel` is retired; worker detail lives in the node briefing drawer.
- **The node drawer stays minimal.** It shows identity and real elapsed time, a short conclusion/blocker, an inline pending L2 decision, explicit actions to open browser review, take over in Herdr or view project memory, and default-collapsed technical details. It does not rebuild a heavy review workbench.
- **The assistant and Pet share one persona.** `HubAssistantPanel` renders user messages, L1 briefs, L2 cards and OpenUI dynamic snapshot cards in one timeline. `App.tsx` derives `PetCue` from scene events/snapshots and passes it to `PetDock`; `PetSkinRenderer` is the current skin extension point. Complex frame animation, skeletal animation, wardrobe stores and multi-theme asset packs are not implemented.
- **Work Arrangement Templates are real.** Four role cards map Foreman to `orche`, R&D to `pm`, Management to `mgr` and Specialist to `drt`. Canonical leaf-role overrides are collapsed by default. Template data loads and saves through `console-state-ports.ts`; raw `hc --keep` toggles and bare CLI setup controls are not exposed.
- **Takeover is an explicit owner action.** `herdr-app do agent.focus` focuses the selected `hc` terminal. `TAKING_OVER` appears in the node drawer and scene and suppresses automatic paths until hand-back.
- **Mindcore is part of the surface.** Memory cards show real recall/cognition/candidate state from `mindcore-nshm`. Cross-factory adoption shows a read-only preview and writes only after an explicit per-item owner click.
- **External review opens on click only.** `apps/desktop/nsh.json` grants `capabilities.openUrl` for `http` and `https` only. Neither an effect nor a model action opens a URL automatically; `javascript:`, `data:` and `file:` are outside the grant.
- **Factory Soft dark remains the shipped appearance.** The paired light palette is a design contract, not a user preference. Settings exposes updates, start-at-login, assistant name and appearance information with the required third-party notice.
- **Window behavior is content-aware.** The console starts at a `720 × 560` point minimum content area, fits intrinsic content within the active display, respects a deliberate manual resize and applies changes directly under reduced motion. Closing before onboarding completion exits with the Pet; afterward it hides the Hub while the Pet, Dock and menu-bar restore route remain.
- **The design gate is semantic, not visual evidence.** `design-system/ux-contract.json` is checked by `validate-ux-contract.mjs` and its tests. `apps/desktop/src/design-contract.ts` checks the runtime theme and DESIGN files. Root `design:ux` and `design:check` run these checks; a pass certifies declarations and token consistency, not a rendered or accessible surface.

## Invariants

- No standalone button, card, status text or theme control surrounds the Pet. Transparent margins keep the sprite inside its target, and initial placement avoids covering the console when adjacent space exists.
- Layer 1 uses owner-facing copy; Layer 2 is explicit and reversible. Raw addresses, branch names and protocol identifiers are not the default presentation.
- Color alone never identifies state. Every status has text or another non-color signal, and unavailable data is absent with a reason rather than rendered as zero.
- A run, turn or decision keeps one identity across dashboard, list, assistant and detail views. State changes in place and never reads as a replacement.
- Working, waiting for a human, blocked and terminal states remain distinct. Blocked/terminal states show no activity loop, and a working indicator stops with its observed work.
- Progress counts observed lifecycle transitions. A determinate bar requires a real total; otherwise the current named activity is indeterminate. No estimated completion time, default step duration, projected total, interpolated token total or cost is shown.
- An approval is never preselected and always names the action, target, scope, effect, risk, expiry and revocation path. No grant UI exists for a capability the backend cannot enforce and audit.
- Under reduced motion every text, glyph and action remains and changes apply immediately. Motion never delays input, approval, stop or navigation.
- Canvas is never the only route to a decision; `plain-list` preserves the same facts and actions without spatial interaction.
- `openUrl` is click-only and limited to `http`/`https`. Clipboard remains write-only on explicit copy click.
- The Pet, assistant and scene consume observed Factory state. No simulated provider response, fake progress or second state store is embedded in the shell.
- The UX contract, validator and tests change together. A new state, progress source or motion limit is a reviewed contract change, not a validator loosening.
- Packaged cold-start, native accessibility and live multi-factory behavior remain unverified until the separate external E2E workflow supplies evidence.

## Where it lives

| Concern | Authoritative path |
| --- | --- |
| Production assembly and lifecycle | `apps/desktop/App.tsx`, `apps/desktop/src/app-startup.ts`, `apps/desktop/src/preferences.ts`, `onboarding-window.ts` |
| Console hull and views | `apps/desktop/src/components/ForemanConsole.tsx`, `ReadinessHull.tsx`, `CanvasStage.tsx`, `ListFallbackView.tsx`, `WorkTemplatesView.tsx`, `HubSettingsView.tsx` |
| Scene contract and renderers | `packages/hub/src/scene-ir.ts`, `apps/desktop/src/components/scene-ir-contract.ts`, `SceneRenderer.tsx`, `console-state-scene.ts` |
| Assistant and L2 | `apps/desktop/src/components/HubAssistantPanel.tsx`, `L2DecisionCard.tsx`, `apps/desktop/src/console-state-copy.ts` |
| Node detail and actions | `apps/desktop/src/components/NodeInspectorDrawer.tsx`, `apps/desktop/src/console-state-ports.ts`, `mstar-view-bridge.ts` |
| Pet | `apps/desktop/src/components/PetDock.tsx`, `pet-skin.ts`, `worker-art.ts` |
| Model selection | `apps/desktop/src/components/ModelDrawer.tsx`, `apps/desktop/src/model-catalog.ts` |
| Onboarding | `apps/desktop/src/components/OnboardingView.tsx`, `FactoryScene.tsx`, `apps/desktop/src/engine-flow.ts` |
| Theme and design gate | `apps/desktop/theme.json`, `apps/desktop/src/design-contract.ts`, `design-system/ux-contract.json`, `design-system/validate-ux-contract.mjs` |
| Notices and references | `design-system/README.md`, `design-system/THIRD-PARTY-NOTICES.md` |
| Related specs | [onboarding.md](onboarding.md), [foreman-conversation.md](foreman-conversation.md), [foreman-event-timeline.md](foreman-event-timeline.md) |

## Change obligations

- Changing window contract, appearance, component responsibility, scene state or preview/detail behavior updates this page and the focused component/design checks in the same change.
- Changes to the UX state vocabulary, approval defaults, progress source, motion ceiling or reduced-motion behavior update `design-system/ux-contract.json`, its validator/tests and this page together; motion limits also change in the `DESIGN.md` body.
- Changes to native dependencies or capability grants update `apps/desktop/nsh.json` and `apps/desktop/nsh.lock`; wider filesystem, process, network or URL authority requires explicit Owner approval and a superseding ADR.
- Adding a renderer or Pet skin must consume the shared `FactorySceneIR`/`PetCue` contracts without duplicating state or narrowing the plain-list route.
- Additional design adaptations update the source inventory and packaged notice when required. Geometry/focus changes use the repository's compact-window checks and still require native verification for claims the headless gate cannot prove.
