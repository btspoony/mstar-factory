---
version: 0.1.0
name: "Factory Soft"
description: "Factory Soft is the compact, dark-first control and appearance system of the mstar-factory desktop shell. It adapts DesignMe Soft interaction and shape decisions into native NSH surfaces: rounded controls, one accent, textual status and the retained pixel skyline. This is the Dark theme and carries the approved dark values. The Light theme uses the same token names with different values and lives at /DESIGN.md. The runtime theme is apps/desktop/theme.json, checked against both files by apps/desktop/src/design-contract.ts. The Tier-2 keys geometry, surfacePatterns and primitiveGlobs are identical in both files."
colors:
  canvas-bg: "#090a0d"
  chrome-bg: "#0d0e12"
  surface: "#121318"
  surface-raised: "#171920"
  surface-hover: "#1f222b"
  code-bg: "#0e1015"
  bubble: "#1b1f29"
  edge: "#22252d"
  edge-strong: "#313540"
  ink-faint: "#767c8a"
  ink-dim: "#b4b9c4"
  ink: "#f2f4f7"
  accent: "#a9d5ff"
  warn: "#ffcb93"
  danger: "#ff9c9c"
  focus: "#ffcb91"
  positive: "#90e1c5"
  primary-ink: "#0c1829"
  zone-bg: "#101116e0"
  zone-local: "#14161cf0"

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

# LEVEL2_PLACEHOLDER: mirror the component scales when DESIGN.md reaches Level 2. See references/completeness-checklist.md § Level 2.
---

<!-- COMPLETENESS_LEVEL: BELOW_MVP — last audited 2027-01-01 -->

# Factory Soft — Dark

## Overview

Factory Soft Dark is the fixed appearance of the shipped desktop shell and the dark companion to
`/DESIGN.md`. Token names are identical to the light file; only the values change. Every active token in
the YAML frontmatter above has a corresponding entry in `DESIGN.md`. The shell does not switch modes or
store an appearance preference; the light file records the paired half of the family for a future
appearance. Guided first-run setup cites the pinned DesignMe **Step Loader** (`step-loader`) and
**Status Pill** (`status-pill`) components (`4af23ba27e97c8df09dd8acde2e8dd5f71e11771`) as design
references without claiming native implementation of upstream code.

This file carries the approved dark values. `apps/desktop/theme.json` is the current runtime theme:
`apps/desktop/src/design-contract.ts` checks both DESIGN files and the token classes of the hull and
settings console against it, and fails closed on drift. The Tier-2 keys `geometry`,
`surfacePatterns` and `primitiveGlobs` are identical to `DESIGN.md`; `DESIGN.md` documents their
intent, and this file only mirrors the values.

## Colors

Token values are defined in the frontmatter `colors:` map. The design roles map as follows:

| Design role | Value | Color token |
|---|---|---|
| spatial canvas backdrop | `#090a0d` | `canvas-bg` |
| top bar / left rail / status bar | `#0d0e12` | `chrome-bg` |
| dock / drawer / module surface | `#121318` | `surface` |
| node card / panel / button | `#171920` | `surface-raised` |
| neutral hover surface | `#1f222b` | `surface-hover` |
| code and diff block | `#0e1015` | `code-bg` |
| selected badge / bubble | `#1b1f29` | `bubble` |
| hairline border | `#22252d` | `edge` |
| strong border | `#313540` | `edge-strong` |
| quiet metadata | `#767c8a` | `ink-faint` |
| secondary text | `#b4b9c4` | `ink-dim` |
| primary text | `#f2f4f7` | `ink` |
| highlight-only theme blue | `#a9d5ff` | `accent` |
| warning | `#ffcb93` | `warn` |
| negative / error | `#ff9c9c` | `danger` |
| focus ring | `#ffcb91` | `focus` |
| positive | `#90e1c5` | `positive` |
| text on accent fill | `#0c1829` | `primary-ink` |
| machine zone surface | `#101116e0` | `zone-bg` |
| local machine zone surface | `#14161cf0` | `zone-local` |

Obsidian Carbon (`OD-D`) replaces the previous blue-grey surfaces with neutral carbon tones:
`canvas-bg` is the near-black canvas backdrop, `chrome-bg` the window chrome, `surface` the dock,
drawer and module page surface, and `surface-raised` the node card, panel and button surface.
`surface-hover` is the only neutral hover fill and `code-bg` the code and diff block fill; `bubble`
is retained as the neutral selected badge and chip surface so existing status badges keep contrast.
`edge` and `edge-strong` are the two border weights; `ink-faint`, `ink-dim` and `ink` are the text
ramp. `zone-bg` and `zone-local` are the recessed translucent neutral machine zone surfaces.

`accent` (`#a9d5ff`) is restricted to highlight focus only: the active rail indicator and icon,
the primary CTA fill with `primary-ink` text, active or selected connection lines and glow, the
focused node border and the active location capsule. Blue is never used as a general background,
grid, hover or inactive zone wash. `warn`, `danger`, `focus` and `positive` keep their semantic roles.

## Typography

Token values are defined in the frontmatter `typography:` map and are identical to the light theme:
one native system stack, `copy-15` body, `heading-15` panel heading, `title-18` page and dialog
title, `ui-13` control, helper and record text, `label-12` metadata and `button-12` control labels.
The runtime scalar mapping (`title-18` → `text-title`, `ui-13` → `text-ui`, `copy-15` →
`text-copy`, `heading-15` → `text-heading`, `label-12` → `text-label`) is recorded in `DESIGN.md`.

## Spacing & Layout

Token values are defined in the frontmatter `spacing:`, `rounded:` and `scalars:` maps and are
identical to the light theme. The base unit is 4px. Radii: `scalars.radius-xs` 8px compact controls
(runtime `radius-xs`), `rounded.sm` 12px larger controls and code blocks, `rounded.md` 16px cards
and bubbles, `scalars.radius-lg` 22px panel and `rounded.full` 9999px pills and round controls.

`geometry` is identical to the light theme: `bodyTypography` references `copy-15`, `controlHeights`
and `rowHeights` carry the `sm` / `md` / `lg` steps, and `tabHeight` is the pill-shaped scope-filter
height. `DESIGN.md` records what grounds each step; in dark every height is a minimum.

Adaptive content sizing matches `DESIGN.md`: start at a `720 × 560` point content area, grow and shrink
with inline guidance within the current work area, keep the primary action fixed with at most one scroll
container above it when constrained, vertically center control labels, trim excess whitespace without
shrinking fonts or hit targets, preserve deliberate manual resizing and never loop resize measurements.

### Breakpoints

The breakpoints are identical to `DESIGN.md`; do not duplicate them here. In short: `sm: 560px` is
the one width breakpoint, and `prefers-reduced-motion: no-preference` gates the thinking-dot loop.
The PM-approved scoped Level 1 exception for the single width breakpoint (2026-12-06) applies to
both themes; `DESIGN.md` records it, together with the 2027-01-01 completeness audit
(`BELOW_MVP`, 13 of 35 items, 16 of 16 AA text pairs) and the reason each remaining item is open.

## Elevation & Depth

| Element | Value |
|---|---|
| Launcher | `0 12px 40px rgba(0, 0, 0, 0.5)` |
| Panel | `0 24px 70px rgba(0, 0, 0, 0.55)` |
| New reply | `0 6px 20px rgba(0, 0, 0, 0.45)` |

The composer carries a 1px border, not a shadow, and Factory Soft controls separate by border and
surface tone, as recorded in `DESIGN.md`.

## Motion

Event-backed in-place row transitions, inline guidance reveal, window-height fitting and live pending
indicators (`1.2s` thinking dots and active setup check spinner) run only under
`prefers-reduced-motion: no-preference`. Reduced motion removes all transitions and loops across guided
setup and Settings so state and layout changes apply directly with readable text and static marks. No
progress is simulated by a timer.

## Layout & Interaction

The default layout-discipline set applies unchanged: no cards in cards, no extra dividers or routine
title subtitles, accent on roughly one tenth of the view, spacing on whole multiples of `spacing.base`,
and secondary actions revealed with their context. Soft interaction states are identical to the light
theme: border, focus ring, selected surface and disabled text stay readable and never carry meaning by
color alone.

### Surfaces

`surfacePatterns` is identical to the light theme and is the canonical Obsidian Carbon grammar in
its home appearance: the elevation order `canvas-bg` < `chrome-bg` < `surface` < `surface-raised` <
`surface-hover` is also the dark brightness ramp, so a nested row separates by tone alone. A card is
`surface` on `chrome-bg` with one `edge` border; `edge-strong` is reserved for inputs, the focused
outline and the primary structural frame; no card sits inside a card. The 20 dark values are kept
as approved.

### Single-source primitives

`primitiveGlobs` is identical to the light theme. `mstar-harness lint --type design-md .` enforces
the listed primitive files full-repo under `design-md.single-source.primitive-hardcode`; the rules
and the rejected shapes are recorded in `DESIGN.md`.

Guided setup boundaries match `DESIGN.md`: two-step driving-engine onboarding (`1 选择驱动引擎` →
`2 就绪`) powered by `agents-hub-nshm`, rendering each discovered engine with distinct non-color state
marks (`✓`, `○`, `⋯`, `!`, `■`, `×`) plus accessible status text, curated engines with an expandable
full supported list when nothing is installed, zero credential custody in the desktop shell, one
compact inline recovery expander on any blocker with click-only exact command copy (`复制 → 已复制`
in place once, concise failure once, zero clipboard reads), timeout/uncertain probes never presented as
installation claims, no developer diagnostics or retired console footer/drawer, post-setup Hub Settings
only (housing app updates, fixed Factory Soft dark declaration and the scrollable DesignMe MIT notice),
and stage-aware close behavior (exit with the Pet before completion; hide the Hub after completion).

## Voice & Content

User-facing desktop copy is brief, intent-based Chinese for novices: one visible heading per stage, no
default subtitles or negative assurances, no repeated guide headings or `已通过` pass echoes, each
concept stated once and each step as one action line. Errors state the real risk or next step concisely;
in-progress states indicate real ongoing checks; no background install, live login or unverified result
is claimed.
