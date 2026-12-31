# Design system references

This directory holds the visual references and provenance for the desktop console and Pet overlay. It is reference material and a licence record, not a runtime dependency and not a second product specification.

## What is here

| Path | What it is |
| --- | --- |
| [onboarding/](onboarding/README.md) | The guided first-run three-stage reference (`r3`), its machine-checked scene expectations and its validator |
| [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) | DesignMe provenance, the exact MIT text, adaptations and the third-party exclusions |
| [../DESIGN.md](../DESIGN.md) and [../DESIGN.dark.md](../DESIGN.dark.md) | Factory Soft light and dark token and interaction contracts, checked against `apps/desktop/theme.json` |
| [ux-contract.json](ux-contract.json), [validate-ux-contract.mjs](validate-ux-contract.mjs) and [ux-contract.test.mjs](ux-contract.test.mjs) | The machine-readable UX contract — state vocabulary, event-backed progress, approval defaults, motion limits, reduced motion and the unavailability rule — with its strict validator and tests |

The decisions these references serve are records, not this page: [Factory Soft design language](../.agents/adr/implemented/architecture/2026-12-13-factory-soft-design-language.md) (implemented), [guided onboarding startup and window lifecycle](../.agents/adr/implemented/architecture/2026-12-13-guided-onboarding-startup-and-window-lifecycle.md) (implemented) and [Factory work surfaces](../.agents/adr/implemented/feature/2026-12-13-factory-work-surfaces.md) (implemented), [Agent Factory UX principles](../.agents/adr/implemented/architecture/2026-12-15-agent-factory-ux-principles.md) (implemented), [verifiable design contract](../.agents/adr/implemented/architecture/2026-12-15-verifiable-agent-factory-design-contract.md) (implemented) and [v0.3 Attention Hub and multi-process Mindcore](../.agents/adr/implemented/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) (implemented).

## Factory Soft

Factory Soft is the first style family: quiet rounded surfaces, one blue accent with separate fill, text and mark roles, warm focus, native system type and the ITER 10 pixel scene. It is translated from a pinned DesignMe snapshot — [commit `4af23ba`](https://github.com/bydesignme/designme-dev/tree/4af23ba27e97c8df09dd8acde2e8dd5f71e11771) — as a source of interaction, shape and state decisions. Nothing from upstream is installed, loaded at runtime or shipped as an asset. The design requires Factory Soft dark as the only exposed style: post-setup Hub Settings is the only surface that states the default and carries the required legal DesignMe MIT notice (alongside app updates — not a `designme.dev` design-reference or "inspired by" provenance note), with no theme or family switch and no pre-setup drawer; the paired light roles remain contract only.

The [desktop contract](../.agents/specs/architecture/factory-soft.md) separates the real shell from the offline preview. Five production components adapt these patterns (mapped in [ux-contract.json](ux-contract.json)); guided first-run setup cites the pinned **Step Loader** and **Status Pill** as design references without claiming native implementation of upstream code:

| Upstream slug | Factory component | What is kept | What is dropped |
| --- | --- | --- | --- |
| [status-pill](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/status-pill.md) | `ListFallbackView` (status line); `OnboardingView` row status (design reference) | Six textual states, live region, optional action | Shimmer-dependent meaning; color-only states |
| [step-loader](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/step-loader.md) | `OnboardingView` (candidate) | Named steps in order, in-place marks, disclosure on the affected row | Timer-faked progress; upstream code |
| [approval-queue](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/approval-queue.md) | `ForemanConsole` | Needs/running/done grouping, counts, one action per row | Cost, permission and "approve" implications |
| [decision-prompt](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/decision-prompt.md) | `L2DecisionCard` | One question at a time, explicit selection, recap | Preselected answers, automatic send |
| [composer](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/composer.md) | `HubAssistantPanel` | Growing text, send/stop | Attachments, model picker, edit modes, dictation |
| [reasoning-trail](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/reasoning-trail.md) | `NodeInspectorDrawer` | Expand recorded event times and summaries | Generated traces and inferred reasoning |

Step Loader and Status Pill are design references only: no upstream source is adapted or shipped for guided setup, so they add nothing to the adaptation list in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

The shared method comes with them: role-named accent tokens, gray field edges, one `:focus-visible` ring, 40 px coarse-pointer tap areas, cut animation under `prefers-reduced-motion`, and `aria-live="polite"` for changing status. Native constraints win where they conflict — boxed hit targets over small glyphs, system type over supplied fonts, textual status over animation. Two composer behaviours are Factory overrides, not upstream behaviour: a visible recipient chip (upstream's chip names the work scope) and an IME composition guard before Enter sends.

## UX contract

`ux-contract.json` is the single machine-readable source of UX semantics. Visual tokens stay in the `DESIGN.md` frontmatter and `apps/desktop/theme.json` remains the runtime consumption source; the contract declares only what a surface may claim: a closed state vocabulary, progress from observed lifecycle events, real elapsed time rather than an estimated completion, approvals that are never preselected and always scoped, motion inside the approved limit, a reduced-motion mode that keeps every state, and an explicit unavailable value for anything no real source supplies. It carries its own schema version and the DesignMe source pin.

`validate-ux-contract.mjs` uses Node built-ins only, exits non-zero on any violation and prints coverage counts; `ux-contract.test.mjs` runs it against the real source and against mutated copies (drift, missing fields, unknown states, out-of-limit motion, preselected or unscoped approvals, fabricated progress or cost). Run `pnpm design:ux` for the tests alone or `pnpm design:check` for both the desktop design check and the contract; CI runs `design:check` in the Design contract step.

The gate checks declared intent. It does not render, measure, compute contrast, run a screen reader or observe a running animation — a passing run never certifies a surface. No runtime reads the contract and no shipped control changes with it. Permission, plan-review, run-drawer, trace and parallel-lane presentations remain future candidates with no grant or meter authority behind them.

## Finding and citing a component

The complete catalog — 55 components in 10 upstream groups, plus core, docs, the 330-image reference wall, 4 templates and 111 site content files — lives in the [design language record](../.agents/adr/implemented/architecture/2026-12-13-factory-soft-design-language.md#the-pinned-catalog). Its `step-loader` row stays **Candidate**: guided setup follows its interaction decisions as a design reference and does not implement upstream code. Each row gives the slug, what it is, its Factory use and one disposition: **Adopted**, **Candidate**, **Reference only** or **Not applicable**.

Links use the pinned revision:

- Page: `https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/<slug>.md`
- Static file: `https://raw.githubusercontent.com/bydesignme/designme-dev/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/<path>`

The catalog is valid for that commit only. A refresh is a new pin, a slug diff and an edit to the record and the notice — never an unpinned fetch.

Two traps when reading upstream:

- `components/<slug>.html` is the published page with site chrome, not the component. Installable source lives in the [registry](https://github.com/bydesignme/designme-dev/tree/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/r): for every slug, `r/<slug>.json`, `r/react/<slug>.json`, `r/astro/<slug>.json`, `r/shadcn/<slug>.json` and `r/shadcn/astro/<slug>.json`; shared `r/core.json`, `r/index.json` and `r/theme-bridge.json`; per-variant `r/react/core.json`, `r/astro/core.json`, `r/shadcn/core.json`, `r/shadcn/astro/core.json`, `r/shadcn/registry.json`, `r/shadcn/theme-bridge.json` and `r/shadcn/astro/theme-bridge.json`; plus the `## Source` block of each Markdown page.
- `components/wall/` (6 style/scheme variants × 55), `components/thumbs/`, `components/og/`, `templates/` and `tools/pages/content/` are site imagery and demo data. They are **Reference only** and are never shipped.

## Code and assets

- **Adaptable under MIT:** `components/assets/core.css`, `components/assets/core.js`, the registry JSON and the Markdown `## Source` blocks.
- **Never imported:** photographs, AI headshots, fonts, sounds, site icons, brand marks, country flags, thumbnails, wall images, social cards and templates. `core.js` embeds brand and flag data URIs; those constants are stripped from any adaptation.

The itemized list, with each upstream licence, is in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## Licence

DesignMe code is MIT, Copyright (c) 2026 DesignMe. The exact text is preserved verbatim in the notice. Any adapted source keeps that notice, and the packaged application's notices entry point must carry the DesignMe copyright line and the full MIT text — repository documentation alone does not satisfy the grant. The repository's own code is under [MIT](../LICENSE), Copyright (c) 2026 BT.Wood(Tang Bo Hao).

### v0.3 DesignMe consultation rule

Component design for Factory Soft and v0.3 Attention Hub surfaces may consult `https://designme.dev/` within the existing Factory Soft and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) boundaries recorded in the [v0.3 Attention Hub ADR](../.agents/adr/implemented/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md):

- Use Factory-owned implementation tokens and markers only, and never copy non-MIT assets (brand marks, flags, photos, headshots, fonts, icons, sounds, templates, wall imagery, or thumbnails).
- Keep this DesignMe design-reference note strictly in repository records (ADRs and `design-system/` documentation). **Product UI copy must not mention `designme.dev` or display "inspired by" or "designed with DesignMe" provenance notes.**
- This rule does not alter the separate legal MIT licence text obligation for shipped code: whenever adapted MIT source is bundled, the packaged app's third-party notices entry point and `nsh/bundle.nshc` must keep the full DesignMe MIT text and `Copyright (c) 2026 DesignMe` line. (CI step `bundle.notice` in `.github/workflows/macos.yml` and `.github/workflows/release.yml` checks only for the `Copyright (c) 2026 DesignMe` line, not the full MIT grant text.)

## Reviewing a change

- Open the onboarding reference (`design-system/onboarding/index.html`) in a fresh local browser context at compact (`720 × 560`) and expanded sizes plus reduced motion, and run `node design-system/onboarding/validate.mjs`; only the framed window content is product UI.
- Check a changed control against its upstream row in the catalog and against the accessibility list: live region, focus ring, keyboard path, coarse-pointer target, reduced motion, textual status.
- Do not commit review captures or keep outdated static screenshots as current guidance; the interactive `onboarding/index.html` and its validated fixture are the current reference.
