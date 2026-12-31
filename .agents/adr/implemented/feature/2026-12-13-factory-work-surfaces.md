# ADR: Treat Workspace, Canvas, Charts and playful rendering as separate future surfaces with their own evidence

Status: implemented — Canvas (`factory-soft-dashboard`), `plain-list`, `HubAssistantPanel`, OpenUI dynamic slots, Work Templates and post-setup Settings are shipped; Charts/`UsageView` and playful milestones remain separate future proposals requiring real data gates
Date: 2026-12-13
Scope: Production surfaces delivered in the desktop console and evidence gates for still-deferred directions. Does not authorize non-MIT assets, new window kinds or fabricated metrics.
Depends on: [Factory Soft design language](../architecture/2026-12-13-factory-soft-design-language.md)
Notice: [design-system/THIRD-PARTY-NOTICES.md](../../../../design-system/THIRD-PARTY-NOTICES.md)
Related: [Attention Hub and multi-process Mindcore](../architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md), [external brain runtime](../architecture/2026-12-24-agents-hub-external-brain-runtime.md), [guided onboarding](../architecture/2026-12-13-guided-onboarding-startup-and-window-lifecycle.md)

## Problem

Beyond the controls in the Factory Soft catalog, upstream design references show workspace groups, canvas templates, chart components and motion-rich rendering. Demo data, sample numbers and site imagery are not product behavior. Treating them as an approved roadmap without data gates risks painting surfaces the Factory cannot back with events, importing assets outside the licence, or implying progress and cost that no meter reports.

At the same time, a compact triage window alone cannot present multiple factories, concurrent lines, artifact detail and owner decisions at once. The product needed spatial overview and unified timeline surfaces backed by real event contracts, while keeping unproven surfaces explicitly gated.

## Decision

The desktop console ships the event-backed spatial, timeline, template and settings surfaces behind shared contracts, while holding Charts/`UsageView`, heavy review workbenches and playful milestones as separate future proposals.

- **Canvas and `plain-list` over shared `FactorySceneIR`:** `SceneRenderer` provides `factory-soft-dashboard` as the spatial main stage alongside `plain-list` (`ListFallbackView`), both compiling the same `FactorySceneIR` so Canvas is never the sole route to any fact or decision. Nodes key by `factoryId`, `runId` and `turnId`; edges exist only where events state a relation.
- **Unified `HubAssistantPanel` timeline:** one resident `hub_chief` timeline runs across factories with user messages, L1 briefs, L2 decision cards and dynamic snapshot cards, never a per-factory chat stack.
- **OpenUI dynamic slots:** dynamic summary surfaces consume real scene/timeline state through the existing slot contract. Unavailable sources render read-only with an explicit reason rather than empty success or fabricated values.
- **Work Templates and post-setup Settings:** four-card Work Arrangement Templates (`WorkTemplatesView`) and post-setup Settings (`HubSettingsView` / `ReadinessHull`) are shipped production views.
- **Heavy document review stays external:** long documents and visual diffs open in the system browser via click-only `http`/`https` `openUrl`. The node drawer keeps identity, conclusion, decision, explicit actions and collapsed technical details.
- **Shared boundaries:** no upstream template, demo, image, font, photo, sound or brand mark is shipped; the two-window ceiling stands; no new storage root, filesystem permission or network runtime is implied; every surface honors textual status, keyboard reach, focus visibility and reduced motion.

## Alternatives considered

- **Build all directions at once including Charts and gamification.** Fastest to a broad demo, but paints fabricated data where no meter exists, risks licence leakage and degrades the core console. Rejected.
- **Reskin upstream templates directly.** Faster composition, but upstream demos, fonts, images and brand marks fall outside the MIT grant and do not match Factory state semantics. Rejected.
- **Drop spatial and timeline surfaces entirely.** Minimal scope, but leaves multi-factory supervision cramped inside a single compact list. Rejected.
- **Ship Charts with sample or estimated numbers.** Looks complete, but fabricates cost, latency and progress. Rejected.
- **Gamify engagement with points, streaks or leaderboards.** Invents an engagement reward system that pressures activity rather than decisions. Rejected.
- **Keep Canvas and the assistant timeline as preview-only targets.** Avoids committing to the layout despite having the real event kernel and `FactorySceneIR`. Rejected.

## Consequences

- **Truthful multi-factory workbench:** Canvas (`factory-soft-dashboard`), `plain-list`, `HubAssistantPanel`, OpenUI dynamic slots, Work Templates and post-setup Settings share observed event state with read-only unavailable fallbacks and zero fabricated metrics.
- **Charts / `UsageView` remain deferred:** no real cost/latency meter or defined quality metric exists yet. Any future Charts or `UsageView` proposal must prove its meter data source, cite this record and provide an absent/unavailable state rather than rendering zeroes or estimates.
- **Playful milestones remain deferred:** any future completion cue must remain opt-in, backed by an authoritative milestone event, non-exclusive with normal text/screen-reader announcements, and free of persisted scores, streaks or leaderboards.
- **Workspace expansion remains gated:** expanding beyond the current Canvas + drawer hierarchy requires a concrete artifact reference contract without expanding filesystem authority.
- **OpenUI drift risk:** mitigated by forbidding any independent store or model client inside dynamic slots; they consume only the shared scene/timeline state.
- **Licence and accessibility discipline:** asset notices under `design-system/THIRD-PARTY-NOTICES.md` and `design-system` UX contract checks guard against licence leakage and inaccessible spatial-only interactions.
