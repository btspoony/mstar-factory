---
version: 0.1.0
name: "Foreman Conversation"
description: "Foreman Conversation is a compact, dark-first conversation panel design system for the mstar-factory desktop shell. This is the Light theme; every light value below is a recorded decision. The Dark theme lives at /DESIGN.dark.md with the same token names. The runtime theme is apps/desktop/theme.json, checked against both files by apps/desktop/src/design-contract.ts."
colors:
  background-100: "#ffffff"
  background-200: "#f5f6f8"
  background-300: "#eceef2"
  gray-400: "#d6d9df"
  gray-500: "#b9bdc5"
  gray-800: "#6b7079"
  gray-900: "#4a4f57"
  gray-1000: "#17181c"
  blue-700: "#1f6feb"
  amber-700: "#9a6700"
  red-700: "#c62828"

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

# LEVEL2_PLACEHOLDER: complete the component scales — Button, Input and size variants — and the full color/typography scales. See references/completeness-checklist.md § Level 2.
---

<!-- COMPLETENESS_LEVEL: 1 — last audited 2026-12-06 -->

# Foreman Conversation

## Overview

Foreman Conversation is a compact, dark-first conversation panel for the mstar-factory desktop shell.
It keeps one dialogue in view: a minimal header with Close only, right-aligned human bubbles,
left-aligned Foreman groups, quiet separators and timestamps, and a sticky rounded composer.

The visual identity is restrained and low-chrome: one accent carries the human voice, neutral
surfaces separate the panel, cards and composer, and hierarchy comes from alignment and spacing
rather than dividers. The panel is small by design; it is an overlay on the existing console
context, not a dashboard.

All concrete token values live in the YAML frontmatter above. The Dark theme uses the same token
names with the approved dark values and lives at `/DESIGN.dark.md`. The current runtime theme is
`apps/desktop/theme.json`: `apps/desktop/src/design-contract.ts` checks its light and dark values,
the hull's token classes and both DESIGN files, and fails closed on drift. No HTML baseline or
fixture is a current authority.

The light values above are **decisions** recorded for the light theme; the dark file carries the
approved dark values.

## Colors

Token values are defined in the frontmatter `colors:` map. The design roles map to the color
names, and `apps/desktop/theme.json` carries them as runtime tokens:

| Design role | Color token |
|---|---|
| `--panel` | `background-100` |
| `--card` | `background-200` |
| `--bubble-bot` | `background-300` |
| `--panel-edge` | `gray-400` |
| `--bubble-bot-edge` | `gray-500` |
| `--ink-faint` | `gray-800` |
| `--ink-dim` | `gray-900` |
| `--ink` | `gray-1000` |
| `--bubble-user` | `blue-700` |
| `--danger` | `amber-700` and `red-700` |

`background-100` is the panel surface, `background-200` the raised card surface and
`background-300` the Foreman bubble surface. `gray-400` and `gray-500` are the two border weights.
`gray-800` is quiet metadata, `gray-900` secondary text and `gray-1000` primary text. `blue-700` is
the human voice and the single accent. `amber-700` and `red-700` carry the same approved danger
value in the dark theme and are kept as separate semantic names; the light theme gives them
accessible dark-on-light values.

Light-theme decisions (the dark file carries the approved dark values):

| Token | Approved dark | Light decision | Reason |
|---|---|---|---|
| `background-100` | `#17181c` | `#ffffff` | white page and panel surface |
| `background-200` | `#1e2026` | `#f5f6f8` | one neutral step above the page |
| `background-300` | `#26282e` | `#eceef2` | Foreman bubble surface on the light page |
| `gray-400` | `#2a2c33` | `#d6d9df` | default border weight on light surfaces |
| `gray-500` | `#33363e` | `#b9bdc5` | stronger border weight on light surfaces |
| `gray-800` | `#7d828b` | `#6b7079` | quiet metadata that keeps contrast on white |
| `gray-900` | `#9aa0a8` | `#4a4f57` | secondary text at body contrast |
| `gray-1000` | `#f2f3f5` | `#17181c` | primary text, the inverted dark value |
| `blue-700` | `#2b7fff` | `#1f6feb` | the accent darkened for white backgrounds |
| `amber-700` | `#e8a33d` | `#9a6700` | warning text readable on white |
| `red-700` | `#e8a33d` | `#c62828` | error text readable on white |

## Typography

Token values are defined in the frontmatter `typography:` map. The one font stack is
`-apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif`.

- `copy-15` is the 14.5px body and bubble copy at a 1.5 line height.
- `heading-15` is the 14.5px panel heading at 600 weight.
- `label-12` is the 12px Foreman name and status metadata at 600 weight.
- `button-12` is the 12px control label at 600 weight.

The conversation presentation contract's copy strings are the voice authority; typography changes never change them.

## Spacing & Layout

Token values are defined in the frontmatter `spacing:` and `rounded:` maps. The base unit is 4px;
the scale is `1: 4px`, `2: 8px`, `3: 12px`, `4: 16px`, `6: 24px`, `8: 32px`.

Keep a three-step rhythm: a small step inside a group (icon plus label), the medium step between
related groups, and the large step between sections. The panel's measured paddings are the
approved literal values, recorded as design decisions; they are not rounded to the
scale.

Radii: `sm` 14px for cards, `md` 16px for bubbles, `lg` 20px for the panel and `full` 9999px for
pills and the round controls.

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
second would change the approved design, so none is added. Achieved level: **MVP (Level 1) with
this one exception** — every other Level 1 item passes, this item does not, and the completeness
audit reports `breakpoints-2` as failed. The exception covers that item only; any other Level 1 gap
would still fail the claim. It expires if the panel becomes fluid, at which point a second
breakpoint returns to prototype review.

## Elevation & Depth

Hierarchy comes from tonal surfaces and borders first; shadows are few and quiet.

| Element | Value |
|---|---|
| Launcher | `0 12px 40px rgba(0, 0, 0, 0.5)` |
| Panel | `0 24px 70px rgba(0, 0, 0, 0.55)` |
| New reply | `0 6px 20px rgba(0, 0, 0, 0.45)` |

Decision: the composer carries a 1px border, not a shadow. The approved design is silent on composer
elevation, so no shadow is invented for it; the border is its only separation from the panel.

## Motion

Motion clarifies a change; it never decorates. Default 0ms is the right choice for panel open,
message arrival and state changes.

Decision: the thinking indicator is a three-dot loop at `1.2s` under
`prefers-reduced-motion: no-preference`. This is a recorded override of the no-looping rule: the
loop is confined to a transient pending indicator, it never conveys sole meaning
(`Foreman is thinking…` remains), and the media query removes it under reduced motion. Rejected: a
static-only indicator, which would lose the approved pending affordance.

## Layout & Interaction

The default set in `mstar-design-md` `references/layout-discipline.md` applies without override:
no cards in cards, no extra dividers or subtitles, accent on roughly one tenth of the view, spacing
on whole multiples of `spacing.base`, and secondary actions revealed with their context.

## Voice & Content

Every panel string comes from the conversation presentation contract in
`.agents/specs/architecture/foreman-conversation.md`; this document does not restate them. Errors
state what happened and what to do next; in-progress states use the ellipsis character; the panel
never claims a live tool result.

## Do's and Don'ts

- Use `gray-1000` for primary text and `gray-900` for secondary text.
- Keep the accent for the human voice and the single most important action in view.
- Show a focus ring at `:focus-visible`; never remove focus without moving it deliberately.
- Use the frontmatter tokens instead of setting colors, sizes or radii by hand.
- Don't signal state with color alone; pair it with the status copy or an icon.
- Don't add controls inside the panel; the only control outside it is the opener.
- Don't mix rounded and sharp corners in one view.
