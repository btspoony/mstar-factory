# ADR: Make the Factory's UX a legible control loop built on event-backed state

Status: implemented — the motion and UX research of 2026-12-15 is converted into standing interaction principles; the enforceable part is carried by the [verifiable design contract](2026-12-15-verifiable-agent-factory-design-contract.md), and no runtime, appearance or shipped control changes with this record.
Date: 2026-12-15
Scope: Interaction and motion principles for every desktop surface that shows work, waiting, blocking, a terminal outcome, progress or a human decision. The record fixes the semantics later surfaces must keep; it does not authorize a new window, runtime, permission model, meter or grant UI.
Depends on: [Factory Soft design language](2026-12-13-factory-soft-design-language.md) for the pinned source, the adapted patterns and the licence boundary.
Related: [Factory work surfaces](../../proposed/feature/2026-12-13-factory-work-surfaces.md) holds Workspace, Canvas, Charts and playful rendering as future directions with their own data gates.
Research input: the dated motion and UX study under the harness research directory (`.mstar/projects/_default/ux-research/2026-12-15-motion-ux-agent-software-factory.md`, untracked by design). This record keeps its conclusions, not its evidence trail; the study is not a linkable source.

## Problem

The first human-facing factory loop turns one user message into a bounded episode whose reply or controlled terminal outcome appears in a timeline. The user's questions are therefore about control: what is happening now, why, who owns it, whether they can intervene, what changed and what it cost. A surface that answers these wrongly is worse than one that answers them plainly, because a wrong answer is trusted.

Three failure shapes were live risks:

- **A second status language.** The adopted Status Pill, Approval Queue, Decision Prompt, Composer and Reasoning Trail already carry a textual state model. Each new screen that invents its own spinner, progress bar or decision card drifts from that model, and the drift is invisible until two screens disagree about whether work is running.
- **Motion that implies work.** Timer-driven progress, an ETA derived from a step count, a token or cost total interpolated from elapsed time and a looping preview all look like evidence. None is. The design system already forbids simulated progress, but nothing named the wider family of demo defaults.
- **Reduced motion as a degraded mode.** Cutting animation is correct; cutting the only indicator with it leaves the user unable to tell whether a run is still active.

The pinned DesignMe snapshot (and the public design libraries the study reviewed) model these situations well, but their published demos ship defaults that are right for a demo and wrong for a control loop: preselected permission scopes, an "about N min" estimate per step, running spend computed from a span fraction and continuously animating previews. Adapting the patterns without writing down the boundary would import those defaults with them.

## Decision

**The Factory's UX is a legible control loop, not a livelier dashboard.** Every persistent visual answers a current product question — active phase, owner, elapsed time, blocker, next human action or outcome — and motion clarifies a change; it never decorates. The following principles are the standing rules for any surface that presents work. Where a principle can be checked against a declared contract, the [verifiable design contract](2026-12-15-verifiable-agent-factory-design-contract.md) enforces it; where it depends on runtime behavior, it is a review obligation.

1. **Stable semantic identity.** A run, a turn and a decision keep their identity when they move between groups, lists and detail views. Lists key rows by `factoryId` / `runId` / `turnId` / decision id, change state in place and preserve selection and focus; a state change never reads as one task being replaced by another.
2. **Working, waiting, blocked and terminal are different states.** Working shows live phase text, elapsed time and one restrained activity indicator, with stop or inspect available. Waiting for a human shows a static attention mark and the explicit decision. Blocked shows the reason and the affected step with no activity indicator. A terminal state settles to a static result and stays inspectable. No state borrows another's spinner, and a thinking indicator never outlives the run that justified it.
3. **Event-backed progress.** A progress display counts observed lifecycle transitions. A determinate bar needs a real total; without one, the surface shows an indeterminate state plus the current named activity. Nothing advances because time passed.
4. **Real elapsed time over a guessed ETA.** Elapsed time, the current named step and the real retry count are facts and may be shown. An estimated completion time, a per-step default duration or a projected total is a guess and is not shown unless a separately approved, calibrated model with explicit uncertainty backs it.
5. **Controlled progressive disclosure.** The default view supports triage; arguments, logs, diffs and traces are one deliberate action away, expanding from the row that caused them. Expansion reveals only controlled, secret-screened fields — never raw reasoning, credentials or uncontrolled payloads.
6. **Explicit human approval.** An approval is a decision surface before an authorized side effect, not a toast after it. It states the action, the controlled target, the scope, the expected effect, the risk, the expiry or duration, how it is revoked, and a reversible alternative. Nothing is preselected; one confirmed reply per decision; the decision record remains inspectable after the item confirms and folds away.
7. **No grant UI before grant authority.** A permission control appears only when the backend can enforce and audit that exact grant. Until then the capability is not shown; a surface never implies a permission it cannot hold.
8. **Reduced motion is a complete static state.** Under `prefers-reduced-motion: reduce`, state and layout changes apply immediately, loops stop, and every text, glyph and action remains. The static path carries all information; the change takes effect live, not at the next launch.
9. **Interruptible, non-blocking motion.** A newer event wins over an in-flight transition. Motion never delays input, approval, stop or navigation, and stops when its source view or run disappears. Factory keeps its recorded defaults: immediate for panel open, message arrival and state cuts, at most 150 ms for control feedback; the upstream Soft entrance and growth timings are reference evidence, not Factory values.
10. **One transition per meaningful change.** Success motion confirms a meaningful transition once; routine text arrival and background events get none; no celebratory loop.
11. **No demo defaults.** Preselected permission scopes, an ETA derived from step count, linearly interpolated token or cost totals, a looping action preview and a menu of thinking animations are all forbidden in product UI. A metered fact is shown when a real meter supplies it; an unavailable value is absent with a reason and is never rendered as zero.
12. **Continuous timeline across bounded execution.** Process rotation, context compaction and Working Set rebuilds do not reset the visible timeline: events append, identities are stable, earlier detail collapses rather than disappearing.

### What this record does not change

Factory Soft stays the only shipped family, dark, with system type and the retained pixel scene. DesignMe remains a pinned source of interaction, shape and state decisions at commit `4af23ba`, never a runtime or an asset source. No animation library, web view, canvas or 3D renderer is introduced into the native shell. Permission Gate, Plan Review, Run Drawer, Trace View, Parallel Agents and similar upstream patterns stay references until the authority or data contract each needs exists; [Factory work surfaces](../../proposed/feature/2026-12-13-factory-work-surfaces.md) holds the gates for the larger surfaces.

### Enforced versus reviewed

The principles are enforced in two tiers, and the difference matters to anyone reading a green check as a certification:

- **Statically checked.** The [UX contract](../../../../design-system/ux-contract.json) declares the state vocabulary, progress source, approval defaults, motion limits, the unavailability rule and reduced-motion behavior; its validator and tests fail on an unknown state, timer-driven progress, a preselected approval or missing scope, a motion value outside the approved limit, and a fabricated progress or cost claim.
- **Reviewed per surface.** Identity stability, interruption, live announcements, keyboard paths, secret screening and the actual behavior of a running control are not provable from a declared document. Each adaptation is checked in its own surface against the pinned slug, the Factory tokens, native hit targets, focus, live status and reduced motion.

## Alternatives considered

- **Adopt the reviewed library list as a stack.** Fast to start, but it mixes interaction libraries, offline video tools, a skill pack and an encoder; most of what the Factory needs is information design, not animation technology, and the native shell already exposes interruptible motion with reduced-motion landing. Lost on need and on the two-runtime cost.
- **Let each surface choose its own status treatment.** No upfront decision, but it reproduces the drift that produced one control language per screen before Factory Soft, and nothing catches two screens that disagree about whether work is running. Lost on consistency.
- **Show an ETA and a running cost to look informative.** Reads as progress, but a guess presented as a fact makes the surface less trustworthy the moment it is wrong, and the product already forbids timer-driven progress. Lost on truth.
- **Show permission and plan controls now, wired to placeholder behavior.** Demonstrates the intended experience, but implies an authority the application does not hold and would have to be rebuilt once a real grant contract exists. Lost on honesty and on rework cost.
- **Treat reduced motion as "animation off".** Cheapest to implement, but removing the indicator with the loop leaves the user unsure whether work continues. Lost on completeness.
- **Record the principles only, with no machine-checkable contract.** Smallest change, but a principle that lives only in prose is enforced by recall; the forbidden defaults return with the next adapted demo. Lost on durability — the [contract record](2026-12-15-verifiable-agent-factory-design-contract.md) closes this gap.

## Consequences

- **A declared vocabulary is a constraint on later surfaces.** New states must join the shared model or extend it deliberately; a surface cannot invent a local status meaning. Changing the vocabulary is a contract change with its own review.
- **Honest absence over populated screens.** Cost, token, ETA and permission information stay absent until a real source exists. Some surfaces will look emptier than the upstream demos; that is the intended result, not a gap to fill.
- **The check is a static semantic gate, not a certification.** The validator reads declared intent. It does not render, measure, run a screen reader, verify contrast, or prove a running control interrupts correctly; those remain surface-level verification duties recorded in the [desktop contract](../../../specs/architecture/factory-soft.md).
- **Research evidence is dated.** The study behind this record was documentation and narrow browser observation on one day; it was not a user study or an accessibility audit. The principles rest on product architecture and primary documentation, and the upstream pin is valid for `4af23ba` only — a later refresh is a new pin with a catalog and motion-core diff, never an automatic update.
- **No user evidence yet.** The recommendations are grounded in the product's authority model and observed documentation. If factory-user behavior later contradicts a principle, the principle is revised by a superseding record, not quietly broken.
