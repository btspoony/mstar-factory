---
version: 0.1.0
name: "Factory Soft"
description: "Factory Soft is the compact, dark-first control and appearance system of the mstar-factory desktop shell. It adapts DesignMe Soft interaction and shape decisions into native NSH surfaces: rounded controls, one accent, textual status and the retained pixel skyline. This is the Dark theme and carries the approved dark values. The Light theme uses the same token names with different values and lives at /DESIGN.md. The runtime theme is apps/desktop/theme.json, checked against both files by apps/desktop/src/design-contract.ts."
colors:
  background-100: "#171b25"
  background-200: "#202632"
  background-300: "#223950"
  gray-400: "#2e323b"
  gray-500: "#454c5c"
  gray-800: "#a5b2c8"
  gray-900: "#c4cede"
  gray-1000: "#f4f7fb"
  blue-700: "#a9d5ff"
  amber-700: "#ffcb93"
  red-700: "#ff9c9c"
  focus: "#ffcb91"
  positive: "#90e1c5"
  primary-ink: "#11243d"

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
  lg: 22px
  full: 9999px

# LEVEL2_PLACEHOLDER: mirror the component scales when DESIGN.md reaches Level 2. See references/completeness-checklist.md § Level 2.
---

<!-- COMPLETENESS_LEVEL: 1 — last audited 2026-12-06 -->

# Factory Soft — Dark

## Overview

Factory Soft Dark is the fixed appearance of the shipped desktop shell and the dark companion to
`/DESIGN.md`. Token names are identical to the light file; only the values change. Every active token in
the YAML frontmatter above has a corresponding entry in `DESIGN.md`. The shell does not switch modes or
store an appearance preference; the light file records the paired half of the family for a future
appearance.

This file carries the approved dark values. `apps/desktop/theme.json` is the current runtime theme:
`apps/desktop/src/design-contract.ts` checks both DESIGN files and the token classes of the hull and
settings console against it, and fails closed on drift.

## Colors

Token values are defined in the frontmatter `colors:` map. The design roles map as follows:

| Design role | Value | Color token |
|---|---|---|
| panel surface | `#171b25` | `background-100` |
| raised card | `#202632` | `background-200` |
| selected / bubble | `#223950` | `background-300` |
| border | `#2e323b` | `gray-400` |
| strong border | `#454c5c` | `gray-500` |
| quiet metadata | `#a5b2c8` | `gray-800` |
| secondary text | `#c4cede` | `gray-900` |
| primary text | `#f4f7fb` | `gray-1000` |
| primary action | `#a9d5ff` | `blue-700` |
| text on primary | `#11243d` | `primary-ink` |
| focus ring | `#ffcb91` | `focus` |
| warning | `#ffcb93` | `amber-700` |
| positive | `#90e1c5` | `positive` |
| negative | `#ff9c9c` | `red-700` |

`background-100` is the panel surface, `background-200` the raised card and composer surface and
`background-300` the selected or bubble surface. `gray-400` and `gray-500` are the two border weights,
`gray-800` quiet metadata, `gray-900` secondary text and `gray-1000` primary text. `blue-700` is the
single accent and primary action fill; `primary-ink` is its text. `focus` is the warm focus ring.

## Typography

Token values are defined in the frontmatter `typography:` map and are identical to the light theme:
one native system stack, `copy-15` body, `heading-15` panel heading, `label-12` metadata and
`button-12` control labels.

## Spacing & Layout

Token values are defined in the frontmatter `spacing:` and `rounded:` maps and are identical to the
light theme. The base unit is 4px. Radii: `sm` 12px controls, `md` 16px cards and bubbles, `lg` 22px
panel, `full` 9999px pills, mode segments and round controls.

### Breakpoints

The breakpoints are identical to `DESIGN.md`; do not duplicate them here. In short: `sm: 560px` is
the one width breakpoint, and `prefers-reduced-motion: no-preference` gates the thinking-dot loop.
The PM-approved scoped Level 1 exception for the single width breakpoint (2026-12-06) applies to
both themes; `DESIGN.md` records it.

## Elevation & Depth

| Element | Value |
|---|---|
| Launcher | `0 12px 40px rgba(0, 0, 0, 0.5)` |
| Panel | `0 24px 70px rgba(0, 0, 0, 0.55)` |
| New reply | `0 6px 20px rgba(0, 0, 0, 0.45)` |

The composer carries a 1px border, not a shadow, and Factory Soft controls separate by border and
surface tone, as recorded in `DESIGN.md`.

## Motion

The thinking indicator loops at `1.2s` under `prefers-reduced-motion: no-preference` and stops under
reduced motion, where `Foreman is thinking…` remains sufficient. This is the recorded override in
`DESIGN.md`; all other motion defaults to instant.

## Layout & Interaction

The default layout-discipline set applies unchanged: no cards in cards, no extra dividers, accent on
roughly one tenth of the view, spacing on whole multiples of `spacing.base`, and secondary actions
revealed with their context. Soft interaction states are identical to the light theme: border,
focus ring, selected surface and disabled text stay readable and never carry meaning by color alone.

## Voice & Content

The current readiness console and appearance settings own their displayed copy. Errors state what
happened and what to do next; in-progress states use the ellipsis character; no live tool result is
claimed. A preference that could not be saved says so and remains active for the session only.
