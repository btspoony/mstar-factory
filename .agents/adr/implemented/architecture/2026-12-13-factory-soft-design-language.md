# ADR: Adopt DesignMe Soft as the Factory's interaction and control language, from a pinned source

Status: implemented — the accepted design decision and its full pinned 55-component catalog live in this record; `design-system/README.md` is the navigation entry point and `design-system/THIRD-PARTY-NOTICES.md` carries the MIT attribution. The [desktop contract](../../../specs/architecture/factory-soft.md) distinguishes the five native adaptations from the live shell. No upstream runtime, CLI, webview, font, photo, sound or brand asset is imported.
Date: 2026-12-13
Scope: Design requirements for the presentation of the NSH desktop console and Pet overlay — the single Factory Soft style family, its dark default, the Settings-only attribution and the two-window shell — plus component provenance for later UI plans. The record sets requirements only and changes no shipped runtime behavior.
Source: [designme-dev @ 4af23ba27e97c8df09dd8acde2e8dd5f71e11771](https://github.com/bydesignme/designme-dev/tree/4af23ba27e97c8df09dd8acde2e8dd5f71e11771)
Notice: [design-system/THIRD-PARTY-NOTICES.md](../../../../design-system/THIRD-PARTY-NOTICES.md) carries the exact MIT text and the third-party exclusions.
Related: [Start first use as guided checks and tie quit versus hide to setup completion](2026-12-13-guided-onboarding-startup-and-window-lifecycle.md) governs guided onboarding startup, post-setup Hub Settings placement and close behavior; [Factory work surfaces](../../proposed/feature/2026-12-13-factory-work-surfaces.md) covers Workspace, Canvas, Charts and playful rendering as later directions; [Use agents-hub as the external brain runtime inside single-process NSH](../../implemented/architecture/2026-12-24-agents-hub-external-brain-runtime.md) governs external Harness brain and credential ownership.

## Problem

At the ITER 10 baseline (`283c778e`), the desktop had two windows and a first-run scene, but no shared control language. Hub, Pet and onboarding each drew their own status line, list row, decision and text box, so every new screen re-decided the same states and drifted from the last one. ITER 10 fixed the scene — pixel skyline, gold helmet, blue primary action, warm focus ring, native system type — but not the controls over it.

DesignMe's Soft family is a working reference for exactly the missing controls: quiet rounded surfaces, one blue accent with separate fill, text and mark roles, a live status line that can carry a review button, a grouped attention list, a keyboard-complete decision prompt and a composer with an explicit scope. The project has to record how that reference is used, because all three shortcuts are wrong:

- Running the upstream CLI makes the design a dependency with its own runtime, update path and file ownership.
- Embedding the upstream site or a webview adds a browser engine the desktop deliberately does not have.
- Lifting screenshots loses the state machine, the ARIA roles, the keyboard model and the licence trail, and produces a static reskin that fails the first real interaction.

## Decision

**The pinned snapshot is a source of interaction, shape and state decisions, not a dependency.** Factory Soft is a Factory-owned style family translated from that source. Components are written or adapted into Factory sources; no package is installed, no script is loaded at runtime, and no new capability, storage root or permission is introduced.

The design requires one exposed style family, Factory Soft, dark by default, with no theme or family switch; independent post-setup Hub Settings is the only surface that states the default and carries the DesignMe attribution (alongside app updates), and the paired roles for a future family stay contract only. The two-window shell requires regular Dock activation and the tray; a Pet click opens the existing Hub, and a drag repositions it without taking keyboard focus. These are requirements for the implementation that adapts the controls. Before this decision, the ITER 10 baseline (`283c778e`) followed the system appearance, ran as an accessory app with a tray, and had no Settings attribution surface.

### What is adopted

Five native patterns cover status, attention, replies and recorded activity. The Pet is the worker alone; the controls belong on work surfaces.

| Upstream source | Factory role |
| --- | --- |
| [status-pill](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/status-pill.md) | One textual factory status line whose six states (`idle`, `thinking`, `reading`, `working`, `waiting`, `done`) map to roster and conversation status. Text and a live region carry the state; the glyph is decoration. |
| [approval-queue](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/approval-queue.md) | Grouped attention queue: `needs`, `running`, `done`, count per group, one action per row. The Factory mapping is the triage list; "approve" becomes opening the decision, never an inferred permission. |
| [decision-prompt](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/decision-prompt.md) | Contextual question with explicit selection, a skip path and a recap before send. The Factory keeps its own rule: no preselected answer, one confirmed reply per `(factoryId, decisionId, turnId)`. |
| [composer](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/composer.md) | Scoped reply box with growing text and a send/stop button. Attachments, model choice and edit modes are not adopted, because the desktop has no such authority. The visible recipient and the IME composition guard are Factory additions, not upstream behaviour. |
| [reasoning-trail](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/reasoning-trail.md) | Expandable activity from recorded events. Only timestamps and summaries are shown. |

The shared method is adopted with them: role-named tokens (`--dm-accent`, `--dm-on-accent`, `--dm-accent-fg`, `--dm-accent-mark`, `--dm-accent-bg`, `--dm-focus`, field edges, surface/ink roles) and the accessibility rules in [docs/accessibility.md](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/docs/accessibility.md): one focus ring via `:focus-visible`, 40 px coarse-pointer tap areas, animations cut under `prefers-reduced-motion`, `aria-live="polite"` for changing status, ARIA patterns per control. Factory specifics override or extend the source: native boxed hit targets win over small web glyphs, system type wins over supplied fonts, and the ITER 10 pixel scene stays. Two composer behaviours are Factory additions, not upstream behaviour: a visible recipient (the upstream chip names the work scope) and an IME composition guard that keeps Enter from sending mid-composition.

### What is not adopted

- **The library, CLI, React/Astro packages, site JavaScript and any runtime import.** Nothing here is a dependency; the pinned commit is research input only.
- **BluePrint and Studio families.** Factory Soft is one style family. A second family is a later owner decision with its own complete palette and parity obligations.
- **Per-component feature surface the desktop cannot honestly back:** model choice, context meter, run cost, knowledge sources, tools and connections, recurring jobs, file explorer, billing. Showing them would imply capabilities the application does not hold; they remain catalogued as reference, not scheduled.

### The pinned catalog

Everything below is measured from the pinned tree, not from the live site. GitHub's recursive tree API reported `truncated: false` for 3,798 entries at the pinned commit. File sizes are byte counts of the pinned blobs.

Direct links use the pattern
`https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/<path>`.
A static fetch uses the same path under
`https://raw.githubusercontent.com/bydesignme/designme-dev/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/`.

**Inventory.** 55 components (39 agent components, 16 app basics), each as `<slug>.md` and `<slug>.html`; two shared core files; 6 documentation pages; a 330-image reference wall; 4 templates; 111 site page-content JSON files. Disposition vocabulary: **Adopted** (this record), **Candidate** (credible later mapping, no implementation authorized), **Reference only** (pattern or state model consulted, not planned), **Not applicable** (upstream product or capability the Factory does not have).

#### Conversation

| Slug | What it is | Factory use and disposition |
| --- | --- | --- |
| [live-answer](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/live-answer.md) | Streaming answer with numbered sources | Foreman turn reply; **Candidate** for later conversation work, sources only when events back them |
| [composer](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/composer.md) | Message box with scope, attachments, mode, dictation | Scoped reply box; **Adopted**, attachments/mode/dictation dropped; visible recipient and IME guard are Factory additions |
| [answer-action-bar](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/answer-action-bar.md) | Copy, regenerate, rate, listen under an answer | Copy/retry row; **Reference only** until retry semantics exist |
| [response-versions](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/response-versions.md) | Flip between regenerated answers | **Not applicable**: no regeneration contract |
| [model-picker](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/model-picker.md) | Choose model by speed, quality, cost | **Not applicable**: the external Harness and `agents-hub` own model access, and the desktop exposes no model picker |
| [attachment-tray](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/attachment-tray.md) | Upload files with per-file states | **Not applicable**: no new filesystem authority |
| [feedback-sheet](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/feedback-sheet.md) | Rate an answer and explain | **Reference only**: no feedback channel |

#### Agent status

| Slug | What it is | Factory use and disposition |
| --- | --- | --- |
| [thinking](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/thinking.md) | Live trace, folded away after | **Reference only**: the activity disclosure may borrow the fold pattern, never fabricate a trace |
| [reasoning-trail](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/reasoning-trail.md) | Plan, notes, sources, edits after the fact | **Adopted**: foldable recorded event times and summaries only, no inferred reasoning |
| [parallel-agents](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/parallel-agents.md) | Several agents in lanes with hand-offs | **Candidate**: multi-Foreman roster lanes in a workspace surface |
| [delegation-tree](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/delegation-tree.md) | Orchestrator and sub-agents, cost per branch | **Reference only**: no delegation topology is in scope |
| [approval-queue](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/approval-queue.md) | Needed/running/done groups with actions | Attention queue; **Adopted** without cost or permission implication |
| [trace-view](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/trace-view.md) | Waterfall of spans with latency and tokens | **Reference only**: needs real spans |
| [web-search](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/web-search.md) | Search trail and sources | **Not applicable**: no browsing capability |
| [agent-run-timeline](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/agent-run-timeline.md) | Model and tool steps on one axis | **Reference only**: event-backed timeline, later |
| [context-meter](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/context-meter.md) | Context fill and compact action | **Not applicable**: desktop holds no model context |
| [run-cost](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/run-cost.md) | Live spend with a pausing cap | **Reference only**: display only if a meter exists; never estimate |
| [toast-stack](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/toast-stack.md) | Stacking notifications | **Reference only**: OS notifications own this |
| [toast](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/toast.md) | One background job summary | **Reference only** |
| [status-pill](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/status-pill.md) | Live state line, optional action | Factory status line; **Adopted**, six states map to roster/conversation; also credited as a design reference for guided onboarding row status without shipping upstream code |
| [step-loader](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/step-loader.md) | Named steps with progress | **Candidate** for event-backed setup/run steps; credited as a design reference for guided onboarding's ordered rows without shipping upstream code |
| [thinking-states](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/thinking-states.md) | Six motion indicators | **Reference only**: motion is decoration, not meaning |

#### Review and approve

| Slug | What it is | Factory use and disposition |
| --- | --- | --- |
| [plan-review](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/plan-review.md) | Editable plan before a run | **Reference only**: no plan-editing contract |
| [permission-gate](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/permission-gate.md) | Asks before a new resource | **Reference only**: no permission requests in the desktop |
| [decision-prompt](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/decision-prompt.md) | Quick questions with recap | Contextual decision; **Adopted** with explicit selection and confirmation |
| [action-cards](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/action-cards.md) | Cards for waiting items | **Candidate** for triage cards; no preview image |
| [inline-text-diff](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/inline-text-diff.md) | Accept/reject edits one by one | **Not applicable**: no artifact editing surface |

#### Sources and output

| Slug | What it is | Factory use and disposition |
| --- | --- | --- |
| [terminal-stream](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/terminal-stream.md) | Streaming shell output | **Not applicable**: the app never shows a shell |
| [citation-hover-card](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/citation-hover-card.md) | Hover reveals the cited passage | **Reference only**: only if replies carry citations |
| [source-stack](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/source-stack.md) | Sources folded into one pill | **Reference only** |

#### Workspace

| Slug | What it is | Factory use and disposition |
| --- | --- | --- |
| [tool-rail](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/tool-rail.md) | Vertical tool rail with labels | **Candidate**: workspace navigation; see the work-surfaces record |
| [zoom-bar](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/zoom-bar.md) | Undo, redo, zoom, fit | **Candidate**: Canvas direction only |
| [run-drawer](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/run-drawer.md) | Steps, log and data under a canvas | **Candidate**: Canvas/run evidence direction |
| [command-palette](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/command-palette.md) | Jump anywhere from one box | **Candidate** for roster jump |
| [team-memory](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/team-memory.md) | Editable agent memory | **Not applicable**: no memory store |
| [tool-connections](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/tool-connections.md) | Tool reach and scope per tool | **Not applicable**: external Harnesses (via `agents-hub`) and HC own their tool surfaces |
| [knowledge-sources](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/knowledge-sources.md) | Indexed files, sites and folders | **Not applicable**: no knowledge store |
| [recurring-jobs](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/recurring-jobs.md) | Scheduled tasks with last result | **Not applicable**: no scheduler |
| [file-explorer](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/file-explorer.md) | Project files with touched marks | **Not applicable**: no filesystem authority |

#### Charts and tables

| Slug | What it is | Factory use and disposition |
| --- | --- | --- |
| [line-chart](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/line-chart.md) | SVG line with ranges and readout | **Candidate**: Charts direction, metered data only |
| [health-score](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/health-score.md) | Score ring, factors, next step | **Reference only**: a score needs a defined, honest metric |
| [stat-cards](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/stat-cards.md) | Headline numbers with sparklines | **Candidate**: Charts direction |

#### Dates

| Slug | What it is | Factory use and disposition |
| --- | --- | --- |
| [date-picker](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/date-picker.md) | Field, calendar, quick picks | **Not applicable** |
| [segmented-control](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/segmented-control.md) | Sliding view switch | **Reference only**: the design requires a single Factory Soft dark default with no switch |
| [event-calendar](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/event-calendar.md) | Week view with free-slot search | **Not applicable** |
| [meeting-card](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/meeting-card.md) | Countdown to next meeting | **Not applicable** |

#### Forms and inputs

| Slug | What it is | Factory use and disposition |
| --- | --- | --- |
| [tooltip](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/tooltip.md) | Hover labels and preview cards | **Reference only**: native tooltips remain authoritative |
| [search-input](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/search-input.md) | Scoped search with recent queries | **Candidate** for roster filtering |
| [form](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/form.md) | Brief with inline checks | **Not applicable** |

#### Collaboration

| Slug | What it is | Factory use and disposition |
| --- | --- | --- |
| [banner](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/banner.md) | Tonal announcement block | **Candidate** for recovery/notice copy; color never carries the tone alone |
| [comments](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/comments.md) | Threaded design comments | **Not applicable** |
| [notifications](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/notifications.md) | Live inbox | **Not applicable**: the attention queue is the inbox |
| [profile-menu](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/profile-menu.md) | Account menu | **Not applicable**: one local user, no accounts |
| [context-menu](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/context-menu.md) | Right-click actions | **Not applicable** |

#### Product

| Slug | What it is | Factory use and disposition |
| --- | --- | --- |
| [set-limit](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/set-limit.md) | Monthly spend cap | **Not applicable**: no billing |

#### Shared core

| Path | Role | Disposition |
| --- | --- | --- |
| [components/assets/core.css](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/assets/core.css) (106,270 B) | Shared tokens, style families, motion, focus, tap areas, reduced motion | **Adopted as method**; factory values are re-derived, not shipped wholesale |
| [components/assets/core.js](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/assets/core.js) (116,615 B) | DOM/motion helpers, menu and tab behavior, tooltips, demo mount | **Reference only**; contains third-party `BRAND` and `FLAGS` data URIs that must never be copied |

#### Documentation

| Page | Use | Disposition |
| --- | --- | --- |
| [docs/theming.md](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/docs/theming.md) | Style/theme attributes, accent roles, contrast targets | **Adopted as method**: role-named tokens and the style/appearance split; the design requires one dark default with no switch |
| [docs/accessibility.md](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/docs/accessibility.md) | ARIA patterns, keyboard model, tap areas, reduced motion, contrast | **Adopted as method** and as the parity checklist |
| [docs/introduction.md](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/docs/introduction.md) | Family and category overview | **Reference only** |
| [docs/installation.md](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/docs/installation.md) | CLI, React, Astro, shadcn installation | **Not applicable**: no installation path is used |
| [docs/astro.md](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/docs/astro.md) | Astro packaging | **Not applicable** |
| [docs/using-with-ai.md](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/docs/using-with-ai.md) | Agent-facing copy of the docs | **Reference only**: this catalog supersedes it for Factory work |

#### Reference wall, templates and site content

| Path | What it is | Disposition |
| --- | --- | --- |
| [components/wall/](https://github.com/bydesignme/designme-dev/tree/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/wall) `{soft,bp,studio}-{light,dark}/<slug>.webp` | 6 variants × 55 components = 330 wall images; exactly the component slug set | **Reference only**, never shipped; useful to compare a control across families and schemes |
| `components/thumbs/` and `components/og/` | Per-component social and thumbnail images | **Reference only**, never shipped; site imagery without a stated MIT grant |
| [templates/whiteboard.html](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/templates/whiteboard.html) | Collaborative canvas template | **Reference only**: Canvas direction evidence in the work-surfaces record |
| [templates/workflow-editor.html](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/templates/workflow-editor.html) | Canvas of steps, inspector, trace, runs | **Reference only**: Canvas/Workspace direction evidence |
| [templates/dashboard-builder.html](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/templates/dashboard-builder.html) | Dashboard composition template | **Reference only**: Charts direction evidence |
| [templates/sales-crm.html](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/templates/sales-crm.html) | CRM with accounts, inbox, calendar, deals | **Not applicable** as a domain; its health/next-step treatment is reference only |
| `tools/pages/content/*.json` (111 files) | Site page copy and demo data, including charts and canvas demos absent from the component set | **Not applicable as components**: they are site content, not installable source |

Component pages are `<slug>.html` (published page with site chrome) and `<slug>.md` (the same content as Markdown, including the `## Source` section). Installable source lives in the [registry](https://github.com/bydesignme/designme-dev/tree/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/r) instead: for every slug, `r/<slug>.json` (HTML/CSS/JS), `r/react/<slug>.json`, `r/astro/<slug>.json`, `r/shadcn/<slug>.json` and `r/shadcn/astro/<slug>.json`; shared files `r/core.json`, `r/index.json` (55 items) and `r/theme-bridge.json`; per-variant `r/react/core.json`, `r/astro/core.json`, `r/shadcn/core.json`, `r/shadcn/astro/core.json`, `r/shadcn/registry.json`, `r/shadcn/theme-bridge.json` and `r/shadcn/astro/theme-bridge.json`. The `.html` pages must not be mistaken for the component source.

### Code versus assets

- **Code (MIT, adaptable with attribution):** `components/assets/core.css`, `components/assets/core.js`, the registry JSON above, and the `## Source` blocks in each `<slug>.md`. `core.css` references no external URL. `core.js` embeds third-party brand marks and country flags as data URIs; those constants are excluded even when other helpers are adapted.
- **Assets (not MIT, never imported):** `art/` photographs and AI headshots, `fonts/` (Inter, JetBrains Mono under OFL), `sounds/`, `lab/` prototypes and sounds, `og.png`, the site's icon set and all brand marks. `components/thumbs|og|wall` are **Reference only**, never shipped; the upstream notice does not state a separate MIT grant for them. The exact exclusions and their licences are itemized in [THIRD-PARTY-NOTICES.md](../../../../design-system/THIRD-PARTY-NOTICES.md).
- **Documentation and demos:** Markdown docs and template pages are reference material; their prose is not copied into the product as user-facing text.

### Licence and attribution

The upstream code is MIT, Copyright (c) 2026 DesignMe, verified byte-for-byte against the pinned `LICENSE` (SHA-256 `d0affcd2d62832d744399fd22f3214aac13d1856ddcd5f44900e6586a4bd1a26`). The exact text is preserved in [THIRD-PARTY-NOTICES.md](../../../../design-system/THIRD-PARTY-NOTICES.md). Attribution, the adaptation list and the third-party exclusions travel with any adapted source; the packaged application's notices entry point must carry the DesignMe copyright line and the full MIT text, not repository documentation alone.

## Alternatives considered

- **Install the DesignMe CLI and treat the components as a dependency.** Reproducible and fast, but it adds a package, a generation step and an upstream ownership model to a desktop that has none of them; it also drags component folders whose assets are outside the MIT grant. Lost on weight and on the licence boundary.
- **Embed the upstream site or a webview of the library.** Shows the real thing, but adds a browser runtime the NSH shell deliberately does not have, and cannot meet native hit targets, system type or the two-window boundary. Lost on architecture.
- **Reskin from screenshots.** Cheap, but reproduces pixels without the state model, ARIA roles, keyboard behavior, reduced-motion handling or provenance. Lost on fidelity to interaction, which is what the reference is for.
- **Copy the whole library, including BluePrint/Studio and all 55 controls, then delete what is unused.** Keeps every option, but imports unneeded surface area, third-party assets and a second and third style family the product does not offer. Lost on scope and on reviewability.
- **Design new controls without a pinned reference.** No licence or provenance work, but repeats decisions already solved and leaves no auditable mapping for later UI plans. Lost on traceability and on the owner's confirmed direction.

## Consequences

- **Manual adaptation cost.** Each adopted control is re-derived and reviewed against the pinned source; there is no upgrade path except a new pinned commit and a record that names what changed. That is the price of not taking a dependency.
- **Licence obligation is a shipping obligation.** The complete upstream MIT notice and its copyright line must reach the packaged application's notices entry point; repository-only notices do not satisfy the grant. The implementation that adapts the controls must ship them under `apps/desktop/`, and their absence is a release blocker rather than a documentation task.
- **Asset discipline.** Brand marks, flags, photos, fonts, sounds and wall images are excluded at the source, including the `BRAND`/`FLAGS` constants inside `core.js`. A future copy of core code without that strip would distribute third-party material; the exclusion is written into the notice so a reviewer can check it.
- **Accessibility parity is a checklist, not a claim.** The adopted controls must reproduce live-region announcements, one `:focus-visible` ring, 40 px coarse-pointer targets, keyboard navigation and reduced-motion behavior; the upstream pages describe what their code does, not what Factory's adaptation does, so each adaptation is checked in its own surface.
- **One family.** The design requires Factory Soft dark as the only exposed style, with the default shown in Settings and no switch. A second family later must provide both complete palettes and pass the same geometry, contrast, text, keyboard and reduced-motion contract; nothing in this record pre-approves one.
- **Catalog drift is bounded by the pin.** The catalog is valid for `4af23ba` only. A later refresh is a new pinned commit, a diff of slugs and a change to this record and the notice, never an unpinned fetch.
