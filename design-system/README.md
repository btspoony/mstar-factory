# Design system references

This directory holds the visual references and provenance for the desktop console and Pet overlay. It is reference material and a licence record, not a runtime dependency and not a second product specification.

## What is here

| Path | What it is |
| --- | --- |
| [onboarding/](onboarding/README.md) | The first-run three-stage reference, its 13 checked scenes and its validator |
| [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) | DesignMe provenance, the exact MIT text, adaptations and the third-party exclusions |
| [../DESIGN.md](../DESIGN.md) and [../DESIGN.dark.md](../DESIGN.dark.md) | Conversation tokens, light and dark, checked against `apps/desktop/theme.json` |

The decisions these references serve are records, not this page: [Factory Soft design language](../.agents/adr/implemented/architecture/2026-12-13-factory-soft-design-language.md) (implemented) and [Factory work surfaces](../.agents/adr/proposed/feature/2026-12-13-factory-work-surfaces.md) (proposed).

## Factory Soft

Factory Soft is the first style family: quiet rounded surfaces, one blue accent with separate fill, text and mark roles, warm focus, native system type and the ITER 10 pixel scene. It is translated from a pinned DesignMe snapshot — [commit `4af23ba`](https://github.com/bydesignme/designme-dev/tree/4af23ba27e97c8df09dd8acde2e8dd5f71e11771) — as a source of interaction, shape and state decisions. Nothing from upstream is installed, loaded at runtime or shipped as an asset. The design requires Factory Soft dark as the only exposed style: Settings is the only surface that states the default and carries the DesignMe attribution, with no theme or family switch, and the paired roles for a future family remain contract only. This page records the requirement, not shipped behavior: before this decision, the ITER 10 baseline (`283c778e`) followed the system appearance and had no Settings attribution surface.

The [desktop contract](../.agents/specs/architecture/factory-soft.md) separates the real shell from the offline preview. Five native controls adapt these patterns:

| Upstream slug | Factory role | What is kept | What is dropped |
| --- | --- | --- | --- |
| [status-pill](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/status-pill.md) | Factory status line | Six textual states, live region, optional action | Shimmer-dependent meaning; color-only states |
| [approval-queue](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/approval-queue.md) | Attention queue | Needs/running/done grouping, counts, one action per row | Cost, permission and "approve" implications |
| [decision-prompt](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/decision-prompt.md) | Contextual decision | One question at a time, explicit selection, recap | Preselected answers, automatic send |
| [composer](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/composer.md) | Scoped reply box | Growing text, send/stop | Attachments, model picker, edit modes, dictation |
| [reasoning-trail](https://github.com/bydesignme/designme-dev/blob/4af23ba27e97c8df09dd8acde2e8dd5f71e11771/components/reasoning-trail.md) | Activity disclosure | Expand recorded event times and summaries | Generated traces and inferred reasoning |

The shared method comes with them: role-named accent tokens, gray field edges, one `:focus-visible` ring, 40 px coarse-pointer tap areas, cut animation under `prefers-reduced-motion`, and `aria-live="polite"` for changing status. Native constraints win where they conflict — boxed hit targets over small glyphs, system type over supplied fonts, textual status over animation. Two composer behaviours are Factory overrides, not upstream behaviour: a visible recipient chip (upstream's chip names the work scope) and an IME composition guard before Enter sends.

## Finding and citing a component

The complete catalog — 55 components in 10 upstream groups, plus core, docs, the 330-image reference wall, 4 templates and 111 site content files — lives in the [design language record](../.agents/adr/implemented/architecture/2026-12-13-factory-soft-design-language.md#the-pinned-catalog). Each row gives the slug, what it is, its Factory use and one disposition: **Adopted**, **Candidate**, **Reference only** or **Not applicable**.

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

## Reviewing a change

- Open the onboarding reference in a fresh local browser context with reduced motion and run `node design-system/onboarding/validate.mjs`; only the framed content is product UI.
- Check a changed control against its upstream row in the catalog and against the accessibility list: live region, focus ring, keyboard path, coarse-pointer target, reduced motion, textual status.
- Do not commit review captures. Track only `onboarding/samples/welcome.png` and `onboarding/samples/console.png`.
