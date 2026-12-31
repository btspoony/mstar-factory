---
version: 0.1.0
name: "Factory Soft"
description: "Factory Soft is the compact, dark-first control and appearance system of the mstar-factory desktop shell. It adapts DesignMe Soft interaction and shape decisions into native NSH surfaces: rounded controls, one accent, textual status and the retained pixel skyline. This is the Light theme; every light value below is a recorded decision. The Dark theme lives at /DESIGN.dark.md with the same token names. The runtime theme is apps/desktop/theme.json, checked against both files by apps/desktop/src/design-contract.ts."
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

primitiveGlobs:
  - "apps/desktop/src/components/AppearanceSettings.tsx"
  - "apps/desktop/src/components/ReadinessHull.tsx"
  - "apps/desktop/src/components/ListFallbackView.tsx"

# LEVEL2_PLACEHOLDER: complete the component scales — Button, Input and size variants — and the full color/typography scales. See references/completeness-checklist.md § Level 2.
---

<!-- COMPLETENESS_LEVEL: 1 — last audited 2026-12-13 -->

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

- `copy-15` is the 15px body and bubble copy at a 1.5 line height.
- `heading-15` is the 15px panel heading at 600 weight.
- `label-12` is the 12px status and metadata label at 600 weight.
- `button-12` is the 12px control label at 600 weight.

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

Radii: `sm` 12px for controls, `md` 16px for cards and bubbles, `lg` 22px for the panel and
`full` 9999px for pills and round controls. Factory Soft controls keep a native
boxed hit target of at least 44 points where the platform expects one, whatever the glyph size.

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
- Use the frontmatter tokens instead of setting colors, sizes or radii by hand.
- Keep onboarding headings intent-based and free of routine subtitles, negative assurances and developer diagnostics.
- Don't signal state with color alone; pair it with the status copy or a distinct shape mark.
- Don't expose Hub Settings, the retired console drawer or a competing quit control before setup completes.
- Don't animate under reduced motion or overwrite a user's manual window resize.
- Don't mix rounded and sharp corners in one view.
