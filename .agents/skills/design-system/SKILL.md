---
name: design-system
description: "Use before editing UI styles, tokens, primitives, or layout components in mstar-factory's NSH desktop app: read DESIGN.md, DESIGN.dark.md, apps/desktop/theme.json, and design-system/ux-contract.json. Read-only; no Morning Star CLI required to read."
sync_commit: "7424a7a5fc39d0689bde02c43ce8bda07eb9c7d8"
kind: "design-system"
covered_paths:
  - "DESIGN.md"
  - "DESIGN.dark.md"
  - "apps/desktop/theme.json"
  - "design-system/ux-contract.json"
source_refs: []
---

# design-system (NSH-native)

Read-only guidance for UI and style changes in `mstar-factory`. The desktop shell runs on NSH with a fixed dark appearance (`apps/desktop/nsh.json`: `"appearance": "dark"`) and keeps paired light values recorded in `DESIGN.md` and `apps/desktop/theme.json`.

## 1. Read the token and UX contracts first

- Parse YAML frontmatter in `DESIGN.md` (light) and `DESIGN.dark.md` (dark) before editing UI. They are the SSOT for `colors`, `typography`, `spacing`, `rounded`, `components` (8 variants checked for WCAG AA contrast across both themes), and `primitiveGlobs`.
- `apps/desktop/theme.json` is the sole runtime theme file (`cssVars.theme`, `cssVars.light`, `cssVars.dark`). Keep all 20 Obsidian Carbon semantic color token names (`canvas-bg`, `chrome-bg`, `surface`, `surface-raised`, `surface-hover`, `code-bg`, `bubble`, `edge`, `edge-strong`, `ink-faint`, `ink-dim`, `ink`, `accent`, `warn`, `danger`, `focus`, `positive`, `primary-ink`, `zone-bg`, `zone-local`) unchanged; translucent tokens use 8-digit `#rrggbbaa` hex so both NSH and static AA contrast checks agree.
- Read `design-system/ux-contract.json` for state vocabulary, motion limits (`default: 0`, `controlMaxMs: 150`, `detailMaxMs: 220`, immediate reduced motion), event-backed progress, disclosure, and decision rules.
- **Do NOT add `designSystem.fixture` or `designSystem.consumerRoots` to `DESIGN.md`:** NSH `0.12.0` uses `theme.json` rather than a web CSS stylesheet/fixture pipeline, and those keys are incompatible in v7.

## 2. NSH styling rules

- **Tailwind semantic classes:** Use role tokens (`bg-surface`, `bg-surface-raised`, `bg-chrome-bg`, `text-ink`, `text-ink-dim`, `border-edge`, `border-edge-strong`, `ring-focus`, `text-positive`, `text-warn`, `text-danger`, `bg-accent`, `text-primary-ink`). Avoid Tailwind palette utilities (`bg-red-500`, `border-transparent`) that bypass `theme.json`.
- **NSH scalar shorthands:** Reference runtime radii and typography via `rounded-(--radius-sm)`, `rounded-(--radius-md)`, `rounded-(--radius-lg)`, `rounded-(--radius-full)`, `text-(length:--text-copy)`, `text-(length:--text-heading)`, `text-(length:--text-label)`, and `font-sans`.
- **Canvas colors:** Inside NSH Canvas drawing code, read theme colors with `token("<color-name>")` (e.g., `token("zone-bg")`, `token("accent")`). `design-contract.ts` counts `token("...")` calls as valid token usage.
- **No raw hex in standard UI:** Standard production `.tsx` files must never hardcode `#rgb`/`#rrggbb`/`#rrggbbaa` literals. Only pixel-art artwork carries a raw-color exemption: `apps/desktop/src/components/FactoryScene.tsx` in the `.tsx` scan, alongside pixel-art `.ts` modules `apps/desktop/src/components/pet-skin.ts` and `apps/desktop/src/components/worker-art.ts`. Unmatched color utilities and unknown `--*` tokens remain enforced on all files, including exempted paths.
- **No color-only state:** Pair every state indicator with explicit text or distinct non-color shape marks, keep `:focus-visible` focus rings visible, and honor `prefers-reduced-motion: reduce`.

## 3. Single-source primitives & checks

- `primitiveGlobs` in `DESIGN.md` currently guards:
  - `apps/desktop/src/components/AppearanceSettings.tsx`
  - `apps/desktop/src/components/ReadinessHull.tsx`
  - `apps/desktop/src/components/ListFallbackView.tsx`
- Inside `primitiveGlobs`, bind heights, font sizes, and radii to design tokens instead of hardcoded literals.
- Keep `DESIGN.md` and `DESIGN.dark.md` `colors`, `typography`, `spacing`, `rounded`, and `components` keys in exact parity (`>= 4.5:1` text AA contrast, `>= 3.0:1` non-text).
- Product UI copy must never mention `designme.dev` or display "inspired by" provenance; keep the legal DesignMe MIT notice in post-setup Hub Settings and `design-system/THIRD-PARTY-NOTICES.md`.

## 4. Verification commands

Run from the repository root after changing tokens, `DESIGN*.md`, `theme.json`, `ux-contract.json`, or desktop UI:

- `pnpm design:check` — validates `theme.json` ↔ `DESIGN*.md`, auto-discovers all production `.tsx` files under `apps/desktop/` (with pixel-art raw-color exemption only for `FactoryScene.tsx`), checks Hub contrast, and validates `design-system/ux-contract.json`.
- `mstar-harness lint --type design-md .` — validates frontmatter schema, light/dark parity, `primitiveGlobs`, and WCAG AA contrast across all 8 `components` variants (16 measurements across light + dark).
