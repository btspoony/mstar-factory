---
version: 0.1.0
name: "Factory Soft"
description: "Factory Soft is the compact, dark-first control and appearance system of the mstar-factory desktop shell. It adapts DesignMe Soft interaction and shape decisions into native NSH surfaces: rounded controls, one accent, textual status and the retained pixel skyline. This is the Light theme; every light value below is a recorded decision. The Dark theme lives at /DESIGN.dark.md with the same token names. The runtime theme is apps/desktop/theme.json, checked against both files by apps/desktop/src/design-contract.ts. The Tier-2 keys geometry, surfacePatterns and primitiveGlobs are identical in both files."
colors:
  canvas-bg: "#f4f6fa"
  chrome-bg: "#eceff5"
  surface: "#ffffff"
  surface-raised: "#f4f7fb"
  surface-hover: "#e8edf5"
  code-bg: "#eef2f7"
  bubble: "#e0efff"
  edge: "#dbe3ef"
  edge-strong: "#c3cfdf"
  ink-faint: "#536784"
  ink-dim: "#344966"
  ink: "#11243d"
  accent: "#15599c"
  warn: "#93470b"
  danger: "#b3261e"
  focus: "#a04c0a"
  positive: "#09664b"
  primary-ink: "#ffffff"
  zone-bg: "#f4f6fae0"
  zone-local: "#fffffff0"

typography:
  copy-15:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif'
    fontSize: 15px
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: 0
  heading-15:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif'
    fontSize: 15px
    fontWeight: 600
    lineHeight: 1.5
    letterSpacing: 0
  title-18:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif'
    fontSize: 18px
    fontWeight: 600
    lineHeight: 1.5
    letterSpacing: 0
  ui-13:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif'
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: 0
  label-12:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif'
    fontSize: 12px
    fontWeight: 600
    lineHeight: 1.5
    letterSpacing: 0
  button-12:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif'
    fontSize: 12px
    fontWeight: 600
    lineHeight: 1.5
    letterSpacing: 0

spacing:
  base: 4px
  1: 4px
  2: 8px
  3: 12px
  4: 16px
  6: 24px
  8: 32px

rounded:
  sm: 12px
  md: 16px
  full: 9999px

scalars:
  text-title: 18px
  text-ui: 13px
  radius-xs: 8px
  radius-lg: 22px

designSystem:
  fixture: "design-system/tokens.fixture.json"

components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.primary-ink}"
    typography: "{typography.button-12}"
    rounded: "{rounded.sm}"
    height: "36px"
  button-secondary:
    backgroundColor: "{colors.surface-raised}"
    textColor: "{colors.ink}"
    borderColor: "{colors.edge-strong}"
    typography: "{typography.button-12}"
    rounded: "{rounded.sm}"
    height: "36px"
  card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    borderColor: "{colors.edge}"
    typography: "{typography.copy-15}"
    rounded: "{rounded.md}"
    padding: "16px"
  badge-selected:
    backgroundColor: "{colors.bubble}"
    textColor: "{colors.accent}"
    typography: "{typography.label-12}"
    rounded: "{rounded.full}"
    height: "24px"
  badge-warn:
    backgroundColor: "{colors.surface-raised}"
    textColor: "{colors.warn}"
    borderColor: "{colors.warn}"
    typography: "{typography.label-12}"
    rounded: "{rounded.full}"
    height: "24px"
  badge-danger:
    backgroundColor: "{colors.surface-raised}"
    textColor: "{colors.danger}"
    borderColor: "{colors.danger}"
    typography: "{typography.label-12}"
    rounded: "{rounded.full}"
    height: "24px"
  badge-positive:
    backgroundColor: "{colors.surface-raised}"
    textColor: "{colors.positive}"
    borderColor: "{colors.positive}"
    typography: "{typography.label-12}"
    rounded: "{rounded.full}"
    height: "24px"
  code-block:
    backgroundColor: "{colors.code-bg}"
    textColor: "{colors.ink}"
    typography: "{typography.copy-15}"
    rounded: "{rounded.sm}"
    padding: "12px"

geometry:
  bodyTypography: "{typography.copy-15}"
  controlHeights:
    sm: 24px
    md: 32px
    lg: 36px
  rowHeights:
    sm: 44px
    md: 56px
    lg: 64px
  tabHeight: 28px

surfacePatterns:
  elevation:
    order: "canvas-bg < chrome-bg < surface < surface-raised < surface-hover"
    rule: "each token sits on top of the one before it; a child never reuses its parent's surface"
  separation:
    rule: "tone first, then border"
    card: "surface on chrome-bg, one edge border; a nested row separates by surface-raised or surface-hover tone alone"
  nesting:
    rule: "no cards in cards"
    cardOnCard: "flatten into rows on the parent card; never a second bordered card"

primitiveGlobs:
  - "apps/desktop/src/components/AppearanceSettings.tsx"
  - "apps/desktop/src/components/ReadinessHull.tsx"
  - "apps/desktop/src/components/ListFallbackView.tsx"
  - "apps/desktop/src/components/DynamicSurfaceSlot.tsx"
  - "apps/desktop/src/components/ModelDrawer.tsx"
  - "apps/desktop/src/components/ContextHandoffModal.tsx"
  - "apps/desktop/src/components/MemoryPanel.tsx"
  - "apps/desktop/src/components/RepoMountPanel.tsx"
  - "apps/desktop/src/components/WorkTemplatesView.tsx"
  - "apps/desktop/src/components/OnboardingView.tsx"
  - "apps/desktop/src/components/EngineSwitcher.tsx"

# LEVEL2_PLACEHOLDER: complete the component scales — Button, Input and size variants — and the full color/typography scales. See references/completeness-checklist.md § Level 2.
---

<!-- COMPLETENESS_LEVEL: BELOW_MVP — last audited 2027-01-01 -->

# Factory Soft

## Overview

Factory Soft is the compact, dark-first control and appearance system of the mstar-factory desktop shell.
It adapts DesignMe Soft's interaction, shape and state decisions (commit
`4af23ba27e97c8df09dd8acde2e8dd5f71e11771`) into native NSH surfaces rather than importing an upstream
runtime. Guided first-run setup cites the pinned **Step Loader** (`step-loader`) and **Status Pill**
(`status-pill`) components from that commit as design references for ordered row progress and textual
status lines without claiming native implementation of upstream code. The retained pixel skyline, gold
helmet, worker sprite, lamp states, three-stage indicator and native system type remain first-party
Factory identity.

Factory Soft is a style family, not a synonym for light mode. The family owns spacing, radii, typography,
motion, disabled, focus and selected states. The shell exposes Factory Soft dark as its fixed appearance:
there is no mode switching, stored preference or per-window override. The light values stay recorded as
the paired half of the family for a future appearance, not as an active mode. Controls present state
through text and shape as well as color.

All concrete token values live in the YAML frontmatter above. The Dark theme uses the same token
names with the approved dark values and lives at `/DESIGN.dark.md`. The current runtime theme is
`apps/desktop/theme.json`: `apps/desktop/src/design-contract.ts` checks its light and dark values,
the hull's and settings console's token classes and both DESIGN files, and fails closed on drift.

The frontmatter also carries the Tier-2 declarations, identical in both theme files: `geometry`
(the body typography reference, control and row heights and the tab height), `surfacePatterns`
(the surface elevation and nesting grammar), `primitiveGlobs` (the files the single-source guard
enforces full-repo) and `designSystem.fixture` (the tracked derived fixture at
`design-system/tokens.fixture.json`, regenerated by `design-system/sync-tokens-fixture.mjs`). The
custom `scalars` map holds the compact and panel radii that have no `rounded` fixture slot;
`design-contract.ts` checks them against the runtime. They declare values for the NSH runtime, not
a Web CSS pipeline: no `designSystem.consumerRoots` and no `designSystem.generatedStylesheet` is
set.

## Colors

Token values are defined in the frontmatter `colors:` map. Controls consume semantic roles, and
`apps/desktop/theme.json` carries them as runtime tokens:

| Design role | Color token |
|---|---|
| spatial canvas backdrop | `canvas-bg` |
| top bar / left rail / status bar | `chrome-bg` |
| dock / drawer / module surface | `surface` |
| node card / panel / button | `surface-raised` |
| neutral hover surface | `surface-hover` |
| code and diff block | `code-bg` |
| selected badge / bubble | `bubble` |
| hairline border | `edge` |
| strong border | `edge-strong` |
| quiet metadata | `ink-faint` |
| secondary text | `ink-dim` |
| primary text | `ink` |
| highlight-only theme blue | `accent` |
| warning | `warn` |
| negative / error | `danger` |
| focus ring | `focus` |
| positive | `positive` |
| text on accent fill | `primary-ink` |
| machine zone surface | `zone-bg` |
| local machine zone surface | `zone-local` |

The family uses Obsidian Carbon semantic token names in both themes (`OD-D`). In dark, `accent` is
restricted to highlight focus and never washes backgrounds; in light the same discipline holds with
`accent` darkened for contrast on white. `bubble` is retained for existing selected badges and chips.

Light-theme decisions (the dark file carries the approved Obsidian Carbon values):

| Token | Approved dark | Light decision | Reason |
|---|---|---|---|
| `canvas-bg` | `#090a0d` | `#f4f6fa` | neutral canvas field, distinct from chrome |
| `chrome-bg` | `#0d0e12` | `#eceff5` | window rail, top bar and status bar chrome |
| `surface` | `#121318` | `#ffffff` | primary panel, dock and module surface |
| `surface-raised` | `#171920` | `#f4f7fb` | cards, panels and controls on the page surface |
| `surface-hover` | `#1f222b` | `#e8edf5` | neutral hover fill with no blue cast |
| `code-bg` | `#0e1015` | `#eef2f7` | code and diff block background |
| `bubble` | `#1b1f29` | `#e0efff` | selected badge and chip surface |
| `edge` | `#22252d` | `#dbe3ef` | default border weight |
| `edge-strong` | `#313540` | `#c3cfdf` | stronger border weight |
| `ink-faint` | `#767c8a` | `#536784` | quiet metadata that keeps contrast |
| `ink-dim` | `#b4b9c4` | `#344966` | secondary text at body contrast |
| `ink` | `#f2f4f7` | `#11243d` | primary text |
| `accent` | `#a9d5ff` | `#15599c` | theme blue darkened for white surfaces |
| `warn` | `#ffcb93` | `#93470b` | warning text readable on white |
| `danger` | `#ff9c9c` | `#b3261e` | failure text readable on white |
| `focus` | `#ffcb91` | `#a04c0a` | warm focus ring readable on both themes |
| `positive` | `#90e1c5` | `#09664b` | success text readable on white |
| `primary-ink` | `#0c1829` | `#ffffff` | text on the primary action fill |
| `zone-bg` | `#101116e0` | `#f4f6fae0` | recessed machine zone surface |
| `zone-local` | `#14161cf0` | `#fffffff0` | recessed local machine zone surface |

## Typography

Token values are defined in the frontmatter `typography:` map. The one font stack is the native
system stack: `-apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif`.

- `copy-15` is the 15px body and bubble copy at a 1.5 line height; `geometry.bodyTypography`
  references it.
- `heading-15` is the 15px panel heading at 600 weight.
- `title-18` is the 18px page and dialog title at 600 weight, so a conclusion reads before its
  actions and records.
- `ui-13` is the 13px control, helper and record text at 400 weight.
- `label-12` is the 12px status and metadata label at 600 weight.
- `button-12` is the 12px control label at 600 weight.

Runtime scalar mapping: NSH reads sizes from `apps/desktop/theme.json` (`cssVars.theme`) through
the class shorthand `text-(length:--<token>)`. `title-18` maps to `text-title`, `ui-13` to
`text-ui`, `copy-15` to `text-copy`, `heading-15` to `text-heading` and `label-12` to `text-label`;
the `fontFamily` of every token is the `font-sans` stack. `radius-xs` and `radius-lg` read from the
`scalars` map, while `radius-sm`, `radius-md` and `radius-full` read from `rounded`.
`apps/desktop/src/design-contract.ts` names the runtime tokens it checks and fails closed when a
DESIGN scalar and its runtime value drift.

Guided onboarding, post-setup Hub and independent Hub Settings own their Chinese user-facing copy under
the desktop shell; future conversation copy belongs to the conversation migration. Typography tokens
never dictate copy wording.

## Spacing & Layout

Token values are defined in the frontmatter `spacing:` and `rounded:` maps. The base unit is 4px;
the scale is `1: 4px`, `2: 8px`, `3: 12px`, `4: 16px`, `6: 24px`, `8: 32px`.

Keep a three-step rhythm: a small step inside a group (icon plus label), the medium step between
related groups, and the large step between sections. The panel's measured paddings are the
approved literal values, recorded as design decisions; they are not rounded to the
scale.

Radii: `scalars.radius-xs` 8px for compact controls (buttons, inputs, tiles and rows), `rounded.sm`
12px for larger controls and code blocks, `rounded.md` 16px for cards and bubbles,
`scalars.radius-lg` 22px for the panel and `rounded.full` 9999px for pills and round controls. The
runtime radii are `radius-xs`, `radius-sm`, `radius-md`, `radius-lg` and `radius-full`, read
through `rounded-(--radius-*)`. Factory Soft controls keep a native boxed hit target of at least 44
points where the platform expects one, whatever the glyph size.

### Geometry

`geometry` in the frontmatter is identical in both themes and records the heights the approved
views already use, so a new view picks a step instead of a literal. Every height is a minimum:
content may grow a row, never shrink it.

| Group | Step | Height | Grounded in |
|---|---|---|---|
| `controlHeights` | `sm` | 24px | the `badge-*` components |
| | `md` | 32px | the default button, select and input height |
| | `lg` | 36px | the `button-primary` / `button-secondary` height and the footer primary action |
| `rowHeights` | `sm` | 44px | rail items and compact list rows (the boxed hit target) |
| | `md` | 56px | settings and list rows |
| | `lg` | 64px | the driving-engine choice cards |
| `tabHeight` | | 28px | the pill-shaped `role="tab"` scope filters |

### Adaptive window sizing and manual resize

The guided onboarding window opens at a `720 × 560` point minimum content area, measures intrinsic
content height and adjusts via animated window bounds clamped to the active display work area as inline
guidance expands or collapses. When height is constrained, keep the primary action fixed in the footer
with at most one scroll container above it; tighten excess vertical whitespace rather than shrinking
fonts or hit targets, and vertically center control labels (especially menus and copy buttons). Text
readability, focus visibility and the primary action remain reachable at both default and compact
(`720 × 560`) sizes without forcing manual enlargement or triggering resize feedback loops. Once the
user manually resizes the window, manual sizing takes precedence rather than being overwritten by
automatic fit updates.

### Breakpoints

- `sm: 560px` — the one width breakpoint the approved design defines; below it the panel height drops from
  `min(660px, 82vh)` to `min(600px, 86vh)`.
- `prefers-reduced-motion: no-preference` — the only motion condition; under reduced motion the
  thinking dots stop and the static `Foreman is thinking…` text remains sufficient.

Decision: the approved design defines one width breakpoint. The panel is a fixed-width overlay on the
console, so there is no second responsive breakpoint; none is invented to satisfy a two-breakpoint
checklist item. A second width breakpoint returns to prototype review if the panel ever becomes
fluid.

**Approved scoped exception — Level 1 breakpoint item.** The project manager approved on 2026-12-06
(P23 Task 1 fix round) that this design's single responsive width breakpoint is an explicit,
scoped exception to the `mstar-design-md` Level 1 checklist item "Breakpoints — at least 2
responsive breakpoints documented in body". The approved r2 design has exactly one; adding a
second would change the approved design, so none is added. The lint reports `breakpoints-2` as
failed. The exception covers that item only. It expires if the panel becomes fluid, at which point
a second breakpoint returns to prototype review.

### Completeness audit

Audited 2027-01-01 with `mstar-harness lint --type design-md .`: `BELOW_MVP`, 13 of 35 checklist
items passing, 16 of 16 component text pairs at or above WCAG AA across both themes. The verdict is
recorded as-is; no token is added only to raise the level.

**Level 1 gaps (frontmatter).** `colors-background`, `colors-text` and `colors-semantic` fail
because the engine looks for scale names (`background-100`; `gray-1000` with `gray-900`; `red-700`
with `amber-700`) or semantic aliases (`bg-canvas` / `bg-surface`; `text-primary` / `text-secondary`
/ `text-muted`; `success` / `warning` / `danger`). Factory Soft carries the 20 Obsidian Carbon names
instead (`canvas-bg` / `surface`, `ink` / `ink-dim` / `ink-faint`, `positive` / `warn` / `danger`),
and `apps/desktop/src/design-contract.ts` rejects a DESIGN color that has no runtime `theme.json`
token, so an alias would be an unused duplicate rather than a token.

**Level 1 gap (body).** `breakpoints-2` is the approved single-breakpoint exception above. The CLI
lint never reads the body, so every body item reports as unverified whatever the body says.

**Level 2 gaps (frontmatter).** Full background, gray-solid, gray-alpha and accent scales; three
`heading-*` levels (the design has `heading-15` and `title-18`); the nine-step spacing scale (the
approved panel uses six); `button-small`; `input`.

**Body items the document states but the CLI cannot verify.** `breakpoints-4`, button and input
states, the spacing rhythm, three elevation shadows, motion durations and reduced motion, and the
voice rules. `motion-easing` is the one body item the document does not state: the approved design
is silent on an easing curve, so none is invented.

## Elevation & Depth

Hierarchy comes from tonal surfaces and borders first; shadows are few and quiet.

| Element | Value |
|---|---|
| Launcher | `0 12px 40px rgba(0, 0, 0, 0.5)` |
| Panel | `0 24px 70px rgba(0, 0, 0, 0.55)` |
| New reply | `0 6px 20px rgba(0, 0, 0, 0.45)` |

Decision: the composer carries a 1px border, not a shadow. The approved design is silent on composer
elevation, so no shadow is invented for it; the border is its only separation from the panel.
Factory Soft controls likewise separate by border and surface tone, not by elevation.

## Motion

Motion clarifies a change; it never decorates. Default 0ms is the right choice for panel open,
message arrival and instant state cuts. Soft controls may shift background or press scale in at most
150ms. Controlled detail expansion and decision confirmation may take at most 220ms so the source and
destination remain legible; message text never waits for an entrance. Guided setup may animate in-place
row state changes, inline guidance reveal and window-height fitting under
`prefers-reduced-motion: no-preference`. Progress is always event-backed—never simulated by a timer.

Under `prefers-reduced-motion: reduce`, remove all height transitions, reveal animations, button scale
transitions and spinning/looping indicators across the setup journey and Settings: state and layout
changes apply immediately while textual status and static marks remain complete and readable.

Decision: the thinking indicator (a `1.2s` three-dot loop) and an active setup row's check indicator
loop only while a real bounded check is in flight under `prefers-reduced-motion: no-preference`. This
is a recorded override of the no-looping rule: the loop is confined to a live pending state, never
conveys sole meaning (paired with explicit textual status and `aria-live="polite"`), and is removed
under reduced motion.

## Layout & Interaction

The default set in `mstar-design-md` `references/layout-discipline.md` applies without override:
no cards in cards, no extra dividers or routine title subtitles, accent on roughly one tenth of the view,
spacing on whole multiples of `spacing.base`, and secondary actions revealed with their context.

Interaction states come from the Soft language: a control has a resting surface, an `edge` border,
a `focus` ring at `:focus-visible`, a selected state on `bubble` with `accent` text, and a
disabled state whose text stays readable and whose press does nothing. Color never carries state
alone; the label or status text says it.

### Surfaces

`surfacePatterns` in the frontmatter is the canonical Obsidian Carbon surface grammar, identical
in both themes. The 20 color values are kept; hierarchy comes from the surface tone before any
border.

- **Elevation order:** `canvas-bg` < `chrome-bg` < `surface` < `surface-raised` < `surface-hover`.
  Each token sits on top of the one before it, and a child never reuses its parent's surface. In
  dark the order is also the brightness ramp, so a step stays visible without a border.
- **Tone first, then border:** a card is `surface` on `chrome-bg` with one `edge` border. A row
  nested in that card separates by `surface-raised` or `surface-hover` tone alone and adds no
  second border. `edge-strong` is reserved for inputs, the focused outline and the primary
  structural frame.
- **No cards in cards:** a child of a card is a row on the parent surface, never a second bordered
  card. A view that needs a nested container flattens it into rows or promotes it to a sibling
  card on `chrome-bg`.

### Single-source primitives

`primitiveGlobs` in the frontmatter lists the shared shell, card, decision, drawer and panel
primitives that `mstar-harness lint --type design-md .` enforces full-repo under
`design-md.single-source.primitive-hardcode`: a fixed `h-*` height, a Tailwind palette size or
radius (`text-sm`, `rounded-md`, `text-[13px]`), and a `height`, `min-height`, `font-size` or
`border-radius` literal in a style object are rejected. Bind them to `rounded-(--radius-*)`,
`text-(length:--text-*)` and the `geometry` steps instead. A file joins the list only once it
passes without exemption; no `.design-system-allowlist.json` entry is in use.

### Guided setup, recovery, close and Settings boundaries

- **Two-step driving-engine onboarding (`1 选择驱动引擎` → `2 就绪`):** First-run setup discovers
  supported driving engines via `agents-hub-nshm` and renders each discovered choice with its own
  non-color state mark (`✓` ready, `○` pending, `⋯` checking, `!` auth unavailable, `■` untrusted,
  `×` probe failed) plus accessible status text. When no engine is installed yet, curated engines
  appear with an expandable list of supported engines. Switching or re-probing drops stale replies
  and keeps the window fitted to intrinsic content height.
- **Zero credential custody & inline recovery:** The desktop shell never stores, reads, or proxies
  model/account credentials; sign-in and installation stay in the user's external environment. Any
  blocking row expands one compact inline guide with one-line action steps and exact displayed
  commands (click-only copy flipping `复制 → 已复制` once in place, with a single concise error line
  on failure/unconfirmed write and zero clipboard reads). Timeout or uncertain probes are never
  presented as installation claims.
- **No developer UI during setup:** Omit raw diagnostic lists, internal runtime-slice tables, the
  retired console footer/drawer and any secondary competing quit control on every setup state.
- **Post-setup Settings only:** Independent Hub Settings—housing app updates, the fixed Factory Soft
  dark declaration and the scrollable DesignMe MIT notice—opens only from the completed Hub and never
  before onboarding completes.
- **Stage-aware close behavior:** Clicking the window close button before onboarding completes exits the
  application together with the Pet overlay; after completion, closing hides the Hub and leaves the Pet,
  Dock and menu-bar entry points available to restore it.

## Voice & Content

User-facing desktop copy is brief, intent-based Chinese suited to a novice. Show one visible heading per
stage with no default subtitles, no repeated guide headings, no redundant `已通过` next to a pass tick
and no default negative assurances; state each concept once, with each step as a single action line.
Errors state the real risk or blocker and the next step concisely; in-progress states indicate active
work; no live tool result, background install or login is claimed.

## Do's and Don'ts

- Use `ink` for primary text and `ink-dim` for secondary text.
- Keep the accent for the human voice and the single most important action in view.
- Show a focus ring at `:focus-visible`; never remove focus without moving it deliberately.
- Use the frontmatter tokens instead of setting colors, sizes or radii by hand; in a `primitiveGlobs` file every height, size and radius comes from a `geometry` step or a runtime token.
- Keep a nested row on its parent card's surface.
- Keep onboarding headings intent-based and free of routine subtitles, negative assurances and developer diagnostics.
- Don't signal state with color alone; pair it with the status copy or a distinct shape mark.
- Don't expose Hub Settings, the retired console drawer or a competing quit control before setup completes.
- Don't animate under reduced motion or overwrite a user's manual window resize.
- Don't wrap a card in a card, and don't add a second border where a surface tone already separates.
- Don't mix rounded and sharp corners in one view.
