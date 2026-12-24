# ADR: Treat Workspace, Canvas, Charts and playful rendering as separate future surfaces with their own evidence

Status: proposed — no surface, chart, canvas or gamified rendering is implemented; this record fixes the conditions under which each may be designed later, so no plan imports a template, invents data, or treats an upstream demo as an approved product screen.
Date: 2026-12-13
Scope: Future presentation directions beyond the confirmed console and Pet surfaces. It does not authorize implementation, new windows, storage or permissions.
Depends on: [Factory Soft design language](../../implemented/architecture/2026-12-13-factory-soft-design-language.md) for the pinned source, catalog and licence boundary.
Notice: [design-system/THIRD-PARTY-NOTICES.md](../../../../design-system/THIRD-PARTY-NOTICES.md)
Related: [Use agents-hub as the external brain runtime inside single-process NSH](../../proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md) governs `agents-hub` discovery, external brain sessions and usage reporting behind Foreman surfaces; [guided onboarding](../../implemented/architecture/2026-12-13-guided-onboarding-startup-and-window-lifecycle.md) governs first-use setup through `agents-hub` discovery with no DSH profile setup steps.

## Problem

Beyond the controls in the [Factory Soft catalog](../../../../design-system/README.md), the pinned DesignMe snapshot shows a Workspace group, canvas templates (`whiteboard`, `workflow-editor`), chart components and page demos, and motion-rich rendering that could become a playful visual language. Each looks like an approved screen. None is: the templates are demos with placeholder data, the wall and thumbnails are site imagery, and the chart components render sample numbers. If a later plan treats them as a roadmap, it will paint surfaces the Factory cannot back with data, import third-party assets, or imply progress and cost that no event supports.

The product also has a real gap. At the ITER 10 baseline (`283c778e`), the console was a compact 720 × 560 triage-and-conversation window. A user with several Foremen, or one who wants to inspect what a run actually did, will outgrow a two-column layout. The question is not whether more surface will be wanted, but what each direction must prove before it is designed.

## Proposal

Four directions are recorded, each with a concrete future use, its identity and data dependencies, the trigger that justifies starting it, and a fallback that keeps the product honest. Implementation stays out of scope; each direction needs its own ADR or plan with evidence, and none may reuse upstream templates or assets as shipped code.

### Workspace

**Use.** One place per Factory — roster, the selected conversation, its artifacts and its observed activity — instead of a stack of chat panels. A user running several Foremen needs to switch without losing each draft, and to see what a Factory produced without scrolling its transcript.

**Upstream evidence (reference only).** `tool-rail` (navigation), `command-palette` (jump), `run-drawer` (run detail under a surface), `file-explorer`, `knowledge-sources`, `team-memory`, `tool-connections`, `recurring-jobs`, and the `workflow-editor` template's inspector layout.

**Identity and data.** Keyed by `factoryId`; selection, draft and receipt follow the same identity rules as the console. Requires the Hub event stream for activity and an artifact reference the desktop can open without new filesystem authority. Artifact inspection had no data source at the ITER 10 baseline; it is the first dependency to prove.

**Trigger.** The roster and conversation no longer fit the console's hierarchy — for example, when selection or artifact inspection needs a surface the two-column window cannot show without hiding the decision action.

**Fallback.** The existing triage list plus one conversation; a Factory whose surface cannot load is read-only with a reason, never an empty workspace.

### Canvas

**Use.** A spatial overview of concurrent Foremen and their run topology: lanes, hand-offs and the evidence attached to each node. Useful when several runs are in flight and a list cannot show who is waiting on whom.

**Upstream evidence (reference only).** `templates/whiteboard.html` and `templates/workflow-editor.html` for canvas composition; `zoom-bar`, `run-drawer`, `delegation-tree` and `parallel-agents` for the node and lane vocabulary; site page content such as the automation canvas is demo data, not a component.

**Identity and data.** Nodes keyed by `factoryId`, `runId` and `turnId`; edges exist only where an event states a parent/child or hand-off relation. Requires event-backed topology with timestamps and terminal states. No inferred edges, no decorative wiring as fact.

**Trigger.** A proven event stream carries run lineage for at least two concurrent runs, and the owner asks for an overview that lists cannot provide.

**Fallback.** Rows and a timeline — the attention queue or an event-backed run list — with the same facts and no spatial claim. Canvas is never the only route to a decision.

### Charts

**Use.** Read metered facts across Factories: run cost, latency, token and duration trends, and their limits. Charts are for the user's own measurements, not for inferring quality or progress.

**Upstream evidence (reference only).** `line-chart`, `stat-cards`, `health-score`; the site's bar, donut, funnel and heatmap page content is illustrative markup without component status.

**Identity and data.** Metric windows keyed by `factoryId` and period. Requires a real meter from the Factory/`agents-hub` session boundary (usage token and timing fields reported by `agents-hub` turns/sessions, and provider cost rates only from an explicit configured price source — never copied guesses); no desktop meter existed at the ITER 10 baseline, and no chart may estimate missing values or fabricate cost, thought or progress. A score such as `health-score` additionally needs a defined, documented metric before it can render.

**Trigger.** A meter is implemented and verified to expose cost, token, duration or latency facts, and the owner wants them aggregated.

**Fallback.** Plain numbers or no display. An unavailable metric stays absent with a reason rather than rendering zero.

### Playful rendering and optional gamification

**Use.** A small, opt-in moment of delight at a genuine milestone — the onboarding completion scene after `agents-hub` discovery and external Harness readiness checks pass (never after retired DSH profile-creation or `runtime-probe` steps) and a Factory's first confirmed reply — using the existing pixel scene rather than a new art system. Gamification in the scoreboard sense (streaks, points, leaderboards, badges for engagement) is not in the pinned source and is not proposed as product behavior.

**Upstream evidence (reference only).** Motion and state patterns in `status-pill`, `step-loader` and `thinking-states`; the pinned source has no gamification system, so this direction is a Factory proposal, not upstream reuse.

**Identity and data.** No score, level or streak is stored. The cue depends only on an authoritative completion event and the user's explicit preference; it adds no identity and no storage.

**Trigger.** The owner asks for a completion cue and an event proves the milestone. The cue cannot be the only signal of status.

**Fallback.** The static pixel scene with text and the normal completion announcement. Reduced motion, contrast and screen-reader output take precedence; if the cue cannot run, nothing about the task's state changes.

### Shared boundaries

- No upstream template, demo or image is shipped; only Factory-owned markup informed by the patterns.
- No new window kind, storage root, filesystem permission or network runtime is implied. The two-window ceiling stands, and the appearance contract this design sets — Factory Soft dark as the default in Settings with no switch — is unchanged.
- Status, cost, progress and completion are shown only from events. A surface that cannot load its facts is read-only with a reason.
- Each direction must pass the same geometry, contrast, text, keyboard, reduced-motion and textual-status contract as Factory Soft before it enters the product or ships.

## Alternatives considered

- **Build all four directions at once, as one surface.** Fastest to a demo, but paints data the product does not have, imports assets the licence does not cover, and makes the compact console a second-class view. Lost on honesty and on review cost.
- **Reskin the upstream templates directly.** The visuals are already composed, but their data, fonts, images and brand marks are not part of the MIT grant, and their demos are not Factory behavior. Lost on licence and on state semantics.
- **Drop the future directions entirely.** Keeps scope minimal, but the console's limits are real: multi-Factory work and run inspection will need somewhere to go. Lost because it defers the question without answering it.
- **Ship charts with sample or estimated numbers.** Makes the screen look complete, but fabricates cost and progress, which the presentation contract forbids. Lost on truthfulness.
- **Gamify engagement with points and streaks.** Could increase return visits, but it invents a reward system the source does not ship and pressures users toward activity rather than decisions. Lost on product intent.

## Acceptance criteria

- A later plan for any direction cites this record, names the specific upstream slugs it referenced, and adds its own ADR or spec that states identity keys, data source, unavailable state and fallback.
- The data dependency named for Workspace (artifact reference), Canvas (event-backed lineage) and Charts (a real meter) is proven before the surface is designed, not after.
- No shipped file copies an upstream template, wall image, font, photo, sound or brand mark; the notice's exclusion list is checked in review.
- Each surface demonstrates textual status, keyboard reach, focus visibility, reduced-motion behavior and an unavailable/empty/error path in its own fixture.
- Playful rendering remains opt-in, event-backed and non-exclusive; no score or streak is persisted, and the two-window ceiling is unchanged.

## Risks

- **Scope creep through "just one more template."** The catalog makes every demo easy to reach. Mitigation: each direction is gated by a named data dependency and a separate record.
- **Fabricated fidelity.** Charts and canvases invite plausible-looking data. Mitigation: unavailable states are required by the acceptance criteria, and screenshots are never evidence of a real run.
- **Accessibility debt in spatial surfaces.** Canvas and chart interactions need keyboard and screen-reader equivalents that are not free. Mitigation: each direction ships its textual fallback first.
- **Gamification pressure.** Even an opt-in cue can become a dark pattern. Mitigation: no score, no streak, no engagement metric; the cue never carries status alone.
- **Licence leakage.** A copied template or wall image would redistribute non-MIT material. Mitigation: the asset boundary in the implemented record and the notice is the review checklist.
