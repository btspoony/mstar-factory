# Third-party notices

This file records the provenance of the design references in `design-system/` and the licence obligations that travel with them. It is not a blanket licence for any artwork, font, sound, brand mark, icon or photograph.

The repository's own code is MIT, Copyright (c) 2026 BT.Wood(Tang Bo Hao); see [LICENSE](../LICENSE). The notices below apply to material that is not the repository's own.

## DesignMe

**Source.** [bydesignme/designme-dev](https://github.com/bydesignme/designme-dev/tree/4af23ba27e97c8df09dd8acde2e8dd5f71e11771), commit `4af23ba27e97c8df09dd8acde2e8dd5f71e11771`, retrieved 2026-12-13. GitHub's recursive tree API reported the tree that commit contains as not truncated (3,798 entries).

**What was consulted.** The shared core (`components/assets/core.css`, `components/assets/core.js`), the component pages and their source sections, `docs/theming.md`, `docs/accessibility.md`, `docs/introduction.md`, the reference wall under `components/wall/`, and the templates under `templates/`. The full mapping from upstream slug to Factory use is in the [Factory Soft design language record](../.agents/adr/implemented/architecture/2026-12-13-factory-soft-design-language.md); the later directions those demos inform are in the [Factory work surfaces record](../.agents/adr/implemented/feature/2026-12-13-factory-work-surfaces.md).

**What is adapted.** Factory Soft is a translated, repository-owned style family. It adopts the interaction, shape and state decisions of five patterns — status pill, approval queue, decision prompt, composer and activity disclosure — plus the token-role and accessibility method of the shared core and docs. The activity disclosure follows the foldable `reasoning-trail` pattern (`components/reasoning-trail.md`) and shows only recorded event times and summaries, never inferred progress, cost or reasoning traces. It is not an installation of DesignMe and does not import its packages, CLI, site scripts or runtime. Any portion of DesignMe source that is copied or modified rather than re-derived remains under the MIT License below, with this notice and the copyright line preserved.

**Adaptations this repository decides.** The five patterns ship in `apps/desktop/src/components/`; their adaptation decisions follow. Token names are re-derived for the Factory theme rather than reused verbatim; the six status states map to Factory roster and conversation status; the approval queue drops cost and permission implications; the decision prompt keeps explicit selection and single confirmed reply; the composer drops attachments, model choice and edit modes and adds a visible recipient and an IME composition guard, neither of which upstream has; the activity disclosure lists each recorded event's time and summary only. The third-party data embedded in the upstream core — brand marks and country flags — is excluded from any adaptation (see "Excluded material").

### MIT License

The following is the complete text of the licence shipped with the pinned snapshot, reproduced verbatim. Upstream file: `LICENSE` (1,065 bytes, SHA-256 `d0affcd2d62832d744399fd22f3214aac13d1856ddcd5f44900e6586a4bd1a26`).

```text
MIT License

Copyright (c) 2026 DesignMe

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Excluded material

The upstream repository is not uniformly MIT. Nothing listed below is imported, copied or distributed by this repository. The first table is itemized from its `NOTICE.md` (SHA-256 `1a95043b0a80c3dd4a5b88022ac258ad49c2d6cbfe90cb98cb9fa75b643a1863`); the second records this repository's own disposition for material the upstream notice does not itemize.

### Listed in upstream `NOTICE.md`

| Material | Upstream location | Licence or status | Disposition |
| --- | --- | --- | --- |
| Country flags | Flag data in the country-select and currency-converter components; `FLAGS` data URIs in `core.js` | MIT, [flag-icons](https://github.com/lipis/flag-icons) by Panayiotis Lipiridis | Never copied; stripped from any adapted core |
| GitHub, Notion and Linear marks | `BRAND` data in `core.js`; social sign-in, tool connections, buttons, agent run timeline, team memory | CC0 1.0, [Simple Icons](https://simpleicons.org) | Never copied; stripped from any adapted core |
| Google, Figma and Slack marks | `BRAND` data; same components | MIT, [Devicon](https://devicon.dev) | Never copied; stripped from any adapted core |
| Gmail and Google Drive marks | `BRAND` data | Google's own logos; trademarks of their owners | Never copied |
| Photographs | `art/` (carousel, image generation, sales CRM portraits) | [Pexels License](https://www.pexels.com/license/), not MIT | Not imported |
| AI-generated headshots | `art/people/*-g01.jpg` to `*-g10.jpg` | Owner-generated; not under MIT; site use only | Not imported |
| Interface fonts | `fonts/` (Inter, JetBrains Mono) | SIL Open Font License 1.1 | Not imported; the desktop uses system fonts |
| Site icons | Sidebar and header icon set | MIT, [Phosphor Icons](https://phosphoricons.com) | Not imported |
| three.js | `fab/three/` (landing-page mark) | MIT, [three.js](https://threejs.org) | Not imported |
| Sounds | `sounds/`, `lab/sounds/`, `tools/site/sounds-src/` | CC0 1.0, Kenney interface audio packs | Not imported |
| HTML5, React, Astro, GitHub marks | Install-command and header marks | CC0 1.0 via Simple Icons; trademarks of their owners | Not imported |
| Agent tool marks | Landing page (Claude Code, Codex, Cursor, VS Code) | Trademarks of their owners; paths from Simple Icons | Not imported |

### This repository's disposition only

| Material | Upstream location | Status | Disposition |
| --- | --- | --- | --- |
| Google Meet mark | `BRAND` data in `core.js` | Not named in the upstream notice; Google's own logo and a trademark of its owner | Never copied; stripped from any adapted core |
| Component thumbnails, social cards, reference wall | `components/thumbs/`, `components/og/`, `components/wall/` (6 variants × 55 = 330 images) | Site imagery; the upstream notice says only that the share image `og.png` inherits the component credits, and states no separate licence for thumbs or the wall | **Reference only**; never shipped |
| Templates and site demo content | `templates/*.html`, `tools/pages/content/*.json` | Demo data and site copy, not installable source | **Reference only**; never shipped as product source |

The upstream `NOTICE.md` also states that the brand marks illustrate integrations only and do not imply endorsement. This repository makes no such claim.

## Distribution obligation

The MIT grant requires the copyright notice and permission notice to accompany copies or substantial portions of the adapted code. The obligation is on the shipped application, not on this repository file:

- The packaged application's third-party notices entry point must carry the complete original DesignMe MIT notice — the copyright line (`Copyright (c) 2026 DesignMe`) and the full text above — whenever Factory-owned sources contain adapted DesignMe code.
- Distributing this whole repository file is not the requirement; a notices surface that carries the complete upstream MIT notice and copyright satisfies it. The implementation that adapts the controls must ship that surface under `apps/desktop/`.
- A build that ships adapted code without that attribution is a release blocker.

This obligation is recorded in the [Factory Soft design language record](../.agents/adr/implemented/architecture/2026-12-13-factory-soft-design-language.md). Accessibility and theming behavior derived from the upstream docs carries no separate licence obligation beyond the MIT text above.

## v0.3 DesignMe consultation rule

Component design for Factory Soft and v0.3 Attention Hub surfaces may consult `https://designme.dev/` within the existing Factory Soft and `design-system/THIRD-PARTY-NOTICES.md` boundaries recorded in the [v0.3 Attention Hub ADR](../.agents/adr/implemented/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md):

- **Factory-owned implementation only.** Use Factory-owned implementation tokens, markup, and markers only; never install DesignMe packages, site scripts, or runtime code.
- **No non-MIT assets.** Never copy non-MIT assets listed above — brand marks, country flags, photographs, AI-generated headshots, interface fonts, site icons, sounds, templates, wall imagery, or thumbnails.
- **Repository-records-only attribution for product UI copy.** This DesignMe design-reference note belongs strictly in repository records (ADRs and `design-system/` documentation). Product UI copy must not mention `designme.dev` or display "inspired by" or "designed with DesignMe" provenance notes.
- **Legal MIT distribution obligation unchanged.** This UI copy restriction is separate from the legal MIT licence text obligation above: whenever adapted DesignMe MIT source is shipped, the packaged application's third-party notices entry point and `nsh/bundle.nshc` must still carry the complete DesignMe MIT notice and `Copyright (c) 2026 DesignMe` line. (CI step `bundle.notice` in `.github/workflows/macos.yml` and `.github/workflows/release.yml` checks only for the `Copyright (c) 2026 DesignMe` line, not the full MIT grant text.)
