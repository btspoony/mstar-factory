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

<!-- COMPLETENESS_LEVEL: 1 — last audited 2026-12-13 -->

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
panel, `full` 9999px pills and round controls.

Adaptive content sizing matches `DESIGN.md`: start at a `720 × 560` point content area, grow and shrink
with inline guidance within the current work area, keep the primary action fixed with at most one scroll
container above it when constrained, vertically center control labels, trim excess whitespace without
shrinking fonts or hit targets, preserve deliberate manual resizing and never loop resize measurements.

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

Guided setup boundaries match `DESIGN.md`: inline `工厂引擎 DSH ▾` selection (only real shipped options,
`更换引擎` plus active engine label on the account step), automatic adapter-owned ordered checks showing
`✓` (with version only when helpful and no redundant `已通过` echo) plus accessible non-color status,
one compact inline expander at the blocker (no separate `收起指引` row) with one-line action steps
(distinct for missing tools with clear global install scope, incompatible versions with real risk,
absent-only explicit `创建 Foreman 配置` vs. preserved existing/unsafe entries, timeout/uncertain
recovery, and separate user-initiated account verification with dedicated `HOME` + `DSH_HOME` +
`workspace` `dsh web` guidance rather than bare `dsh web` or personal paths), click-only exact command
copy (`复制 → 已复制` in place once, concise failure once, zero clipboard reads), application-lifecycle
single return recheck on visible install guidance, no developer diagnostics or retired console
footer/drawer, post-setup Hub Settings only, and stage-aware close behavior (exit with the Pet before
completion; hide the Hub after completion).

## Voice & Content

User-facing desktop copy is brief, intent-based Chinese for novices: one visible heading per stage, no
default subtitles or negative assurances, no repeated guide headings or `已通过` pass echoes, each
concept stated once and each step as one action line. Errors state the real risk or next step concisely;
in-progress states indicate real ongoing checks; no background install, live login or unverified result
is claimed.
