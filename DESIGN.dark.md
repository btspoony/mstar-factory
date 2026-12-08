---
version: 0.1.0
name: "Foreman Conversation"
description: "Foreman Conversation is a compact, dark-first conversation panel design system for the mstar-factory desktop shell. This is the Dark theme and carries the approved dark values. The Light theme uses the same token names with different values and lives at /DESIGN.md. The runtime theme is apps/desktop/theme.json, checked against both files by apps/desktop/src/design-contract.ts."
colors:
  background-100: "#17181c"
  background-200: "#1e2026"
  background-300: "#26282e"
  gray-400: "#2a2c33"
  gray-500: "#33363e"
  gray-800: "#7d828b"
  gray-900: "#9aa0a8"
  gray-1000: "#f2f3f5"
  blue-700: "#2b7fff"
  amber-700: "#e8a33d"
  red-700: "#e8a33d"

typography:
  copy-15:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif'
    fontSize: 14.5px
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: 0
  heading-15:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif'
    fontSize: 14.5px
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
  sm: 14px
  md: 16px
  lg: 20px
  full: 9999px

# LEVEL2_PLACEHOLDER: mirror the component scales when DESIGN.md reaches Level 2. See references/completeness-checklist.md § Level 2.
---

<!-- COMPLETENESS_LEVEL: 1 — last audited 2026-12-06 -->

# Foreman Conversation — Dark

## Overview

Foreman Conversation Dark is the dark theme companion to `/DESIGN.md`. Token names are identical to
the light file; only the values change. Every active token in the YAML frontmatter above has a
corresponding entry in `DESIGN.md`.

This file carries the approved dark values. `apps/desktop/theme.json` is the current runtime theme:
`apps/desktop/src/design-contract.ts` checks both DESIGN files and the hull's token classes against
it, and fails closed on drift. No HTML baseline or fixture is a current authority.

## Colors

Token values are defined in the frontmatter `colors:` map. The design roles map as follows:

| Design role | Value | Color token |
|---|---|---|
| `--panel` | `#17181c` | `background-100` |
| `--card` | `#1e2026` | `background-200` |
| `--bubble-bot` | `#26282e` | `background-300` |
| `--panel-edge` | `#2a2c33` | `gray-400` |
| `--bubble-bot-edge` | `#33363e` | `gray-500` |
| `--ink-faint` | `#7d828b` | `gray-800` |
| `--ink-dim` | `#9aa0a8` | `gray-900` |
| `--ink` | `#f2f3f5` | `gray-1000` |
| `--bubble-user` | `#2b7fff` | `blue-700` |
| `--danger` | `#e8a33d` | `amber-700` and `red-700` |

`background-100` is the panel surface, `background-200` the raised card surface and
`background-300` the Foreman bubble surface. `gray-400` and `gray-500` are the two border weights,
`gray-800` quiet metadata, `gray-900` secondary text and `gray-1000` primary text. `blue-700` is the
human voice and the only accent. `amber-700` and `red-700` both carry the approved danger value
and stay separate semantic names.

## Typography

Token values are defined in the frontmatter `typography:` map and are identical to the light theme:
one font stack, `copy-15` body, `heading-15` panel heading, `label-12` metadata and `button-12`
control labels.

## Spacing & Layout

Token values are defined in the frontmatter `spacing:` and `rounded:` maps and are identical to the
light theme. The base unit is 4px. Radii: `sm` 14px cards, `md` 16px bubbles, `lg` 20px panel,
`full` 9999px pills and round controls.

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

The composer carries a 1px border, not a shadow, as recorded in `DESIGN.md`.

## Motion

The thinking indicator loops at `1.2s` under `prefers-reduced-motion: no-preference` and stops under
reduced motion, where `Foreman is thinking…` remains sufficient. This is the recorded override in
`DESIGN.md`; all other motion defaults to instant.

## Layout & Interaction

The default layout-discipline set applies unchanged: no cards in cards, no extra dividers, accent on
roughly one tenth of the view, spacing on whole multiples of `spacing.base`, and secondary actions
revealed with their context.

## Voice & Content

Every panel string comes from the conversation presentation contract in
`.agents/specs/architecture/foreman-conversation.md`; this document does not restate them. Errors
state what happened and what to do next, in-progress states use the ellipsis character, and no live
tool result is claimed.
