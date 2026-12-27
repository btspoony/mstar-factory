# ADR: Treat Workspace, Canvas, Charts and playful rendering as separate future surfaces with their own evidence

Status: proposed — revised for v0.4: Canvas, the unified assistant timeline and OpenUI dynamic surfaces are current; Charts, gamified scoreboards and a heavy review workbench remain deferred.
Date: 2026-12-13
Scope: Production and future presentation surfaces beyond the compact console. Does not authorize non-MIT assets, new window kinds or fabricated metrics.
Depends on: [Factory Soft design language](../../implemented/architecture/2026-12-13-factory-soft-design-language.md)
Notice: [design-system/THIRD-PARTY-NOTICES.md](../../../../design-system/THIRD-PARTY-NOTICES.md)
Related: [Attention Hub and multi-process Mindcore](../../implemented/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md), [external brain runtime](../../implemented/architecture/2026-12-24-agents-hub-external-brain-runtime.md), [guided onboarding](../../implemented/architecture/2026-12-13-guided-onboarding-startup-and-window-lifecycle.md)

## v0.4 Direction Update (2026-12-27)

The former "future surfaces" record now distinguishes delivered v0.4 surfaces from later candidates.

- **Canvas is current.** Layout 3a places the Canvas main stage beside the collapsible resident assistant feed and degrades to a compact single-primary pane without losing actions. `factory-soft-dashboard` and `plain-list` render the same `FactorySceneIR`; Canvas is not the only route to a decision.
- **The assistant timeline is current.** `HubAssistantPanel` is the single resident `hub_chief` timeline across factories, with user messages, L1 briefs, L2 cards and OpenUI dynamic snapshot cards. It is not a per-factory chat stack.
- **OpenUI is current.** Dynamic summary surfaces consume real scene/timeline state through the existing slot contract. A surface that cannot load its facts is read-only with a reason, not an empty success or fabricated data.
- **Templates and Settings are current.** Four-card Work Arrangement Templates and post-setup Settings are production views, not preview-only targets.
- **Charts and gamified scoreboards remain deferred.** No real cost/latency meter or defined quality metric exists to back them. Playful rendering remains an opt-in, event-backed cue rather than a score or streak system.
- **The heavy review workbench is not built in NSH.** Long documents and visual diffs open in the system browser through click-only `http`/`https` `openUrl`; the node drawer keeps only identity, conclusion, decision, explicit actions and collapsed technical details.

The historical direction analysis below remains the evidence boundary for Workspace, Charts and playful rendering.

## Problem

Beyond the controls in the Factory Soft catalog, upstream design references show workspace groups, canvas templates, chart components and motion-rich rendering. Each can look like an approved screen, but demo data, sample numbers and site imagery are not product behavior. If a later plan treats them as a roadmap, it can paint surfaces the Factory cannot back with data, import assets outside the licence, or imply progress and cost that no event supports.

The product also has a real surface gap. A compact triage window cannot show several factories, concurrent lines, artifact detail and owner decisions at once. The question is not whether more surface is wanted, but what each direction must prove before it is designed.

v0.4 resolves part of that gap with Canvas, the unified timeline and OpenUI. It does not resolve the data dependencies for Charts, a full workspace workbench or gamification. Those remain separate decisions with separate evidence.

## Proposal

Each surface direction has a concrete use, identity/data dependencies, a trigger that justifies starting it, and a fallback that keeps the product honest. Delivered Canvas/timeline/OpenUI surfaces still obey those boundaries; later directions require their own ADR or plan and may not reuse upstream templates or assets as shipped code.

### Workspace

**Use.** One place per Factory — roster, selected conversation, artifacts and observed activity — instead of a stack of panels. A user running several Foremen needs to switch without losing each draft and see what a Factory produced without scrolling its transcript.

**Identity and data.** Keyed by `factoryId`; selection, draft and receipt follow the same identity rules. Requires the real event stream and an artifact reference the desktop can open without new filesystem authority.

**Trigger.** The roster, conversation and artifact inspection no longer fit the current Canvas/drawer hierarchy without hiding the decision action.

**Fallback.** The current Canvas/list plus one conversation and node drawer. A surface that cannot load is read-only with a reason.

### Canvas and unified timeline

**Use.** A spatial overview of factories and observed run topology beside one resident assistant timeline. Useful when several lines are in flight and a list cannot show where attention is needed.

**Identity and data.** Nodes key by `factoryId`, `runId` and `turnId`; edges exist only where an event states a relation. `FactorySceneIR` is the shared contract for both renderers.

**Current state.** Canvas, `factory-soft-dashboard`, `plain-list`, `HubAssistantPanel` and OpenUI dynamic slots are implemented. The plain-list route remains mandatory.

**Fallback.** Rows and the assistant timeline with the same facts and no spatial claim.

### Charts

**Use.** Read metered facts across factories: run cost, latency, token and duration trends, and their limits. Charts are for the user's own measurements, not for inferring quality or progress.

**Identity and data.** Metric windows key by `factoryId` and period. Requires a real usage/cost meter and, for price, an explicit configured source. No chart may estimate missing values or fabricate cost, thought or progress.

**Trigger.** A meter is implemented and verified to expose the facts, and the owner wants them aggregated.

**Fallback.** Plain numbers or no display. An unavailable metric stays absent with a reason rather than rendering zero.

### Playful rendering and optional gamification

**Use.** A small opt-in moment at a genuine milestone, using the existing pixel scene. Gamification in the scoreboard sense — streaks, points, leaderboards or engagement badges — is not proposed as product behavior.

**Identity and data.** No score, level or streak is stored. The cue depends only on an authoritative event and an explicit preference.

**Trigger.** The owner asks for a completion cue and an event proves the milestone. The cue cannot be the only status signal.

**Fallback.** The static pixel scene with text and normal completion announcement. Reduced motion, contrast and screen-reader output take precedence.

### Shared boundaries

- No upstream template, demo, image, font, photo, sound or brand mark is shipped; only Factory-owned markup informed by licensed references.
- No new window kind, storage root, filesystem permission or network runtime is implied. The two-window ceiling stands.
- Status, cost, progress and completion come only from events. An unavailable surface is read-only with a reason.
- Every surface passes the same geometry, contrast, text, keyboard, reduced-motion and textual-status contract before it ships.
- Browser review uses click-only `http`/`https` `openUrl`; it does not grant the application a general network or shell capability.

## Alternatives considered

- **Build all directions at once as one surface.** Fastest to a demo, but paints data the product does not have, imports assets outside the licence and makes the compact view second-class. Lost on honesty and review cost.
- **Reskin upstream templates directly.** The visuals are already composed, but their data, fonts, images and brand marks are not part of the MIT grant, and their demos are not Factory behavior. Lost on licence and state semantics.
- **Drop future directions entirely.** Keeps scope minimal, but the console's limits are real. Lost because it defers the question without answering it.
- **Ship charts with sample or estimated numbers.** Makes the screen look complete, but fabricates cost and progress. Lost on truthfulness.
- **Gamify engagement with points and streaks.** Could increase return visits, but invents a reward system and pressures activity rather than decisions. Lost on product intent.
- **Keep Canvas and the assistant timeline as preview-only targets.** Avoids committing to the layout. Lost because v0.4 has the real event kernel, scene contract, renderer themes and assistant panel needed to ship them truthfully.

## Acceptance criteria

- A later plan for Workspace, Charts or playful rendering cites this record, names the upstream slugs it referenced, and adds its own ADR/spec with identity keys, data source, unavailable state and fallback.
- The data dependency for Workspace (artifact reference), Charts (a real meter) and playful rendering (an authoritative milestone event) is proven before that direction is designed.
- Canvas and the assistant timeline remain backed by the same `FactorySceneIR` and observed events; `plain-list` exposes the same facts and actions.
- OpenUI dynamic surfaces never fabricate state when their source is unavailable.
- No shipped file copies an upstream template, wall image, font, photo, sound or brand mark.
- Each surface demonstrates textual status, keyboard reach, focus visibility, reduced motion and an unavailable/empty/error path in its own fixture.
- Playful rendering remains opt-in, event-backed and non-exclusive; no score or streak is persisted, and the two-window ceiling is unchanged.

## Risks

- Scope creep through "just one more template." Mitigation: each direction is gated by a named data dependency and a separate record.
- Fabricated fidelity. Charts and canvases invite plausible-looking data. Mitigation: unavailable states are required and screenshots are never evidence of a real run.
- Accessibility debt in spatial surfaces. Mitigation: Canvas ships with `plain-list`, keyboard reach and textual status from the start.
- Gamification pressure. Mitigation: no score, streak or engagement metric; the cue never carries status alone.
- Licence leakage. Mitigation: the asset boundary and notice are review checklists for every adaptation.
- OpenUI can become a second presentation authority. Mitigation: dynamic slots consume the shared scene/timeline state and have no independent store or model client.
