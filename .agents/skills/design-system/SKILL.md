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

- Parse YAML frontmatter in `DESIGN.md` (light) and `DESIGN.dark.md` (dark) before editing UI. They are the SSOT for `colors`, `typography`, `spacing`, `rounded`, `components` (8 variants checked for WCAG AA contrast across both themes), and the Tier-2 keys `geometry`, `surfacePatterns`, `primitiveGlobs`. The Tier-2 keys are identical in both files; `geometry` is part of the light/dark parity check, `surfacePatterns` and `primitiveGlobs` are mirrored by convention.
- `apps/desktop/theme.json` is the sole runtime theme file (`cssVars.theme`, `cssVars.light`, `cssVars.dark`). Keep all 20 Obsidian Carbon semantic color token names (`canvas-bg`, `chrome-bg`, `surface`, `surface-raised`, `surface-hover`, `code-bg`, `bubble`, `edge`, `edge-strong`, `ink-faint`, `ink-dim`, `ink`, `accent`, `warn`, `danger`, `focus`, `positive`, `primary-ink`, `zone-bg`, `zone-local`) and their dark values unchanged; translucent tokens use 8-digit `#rrggbbaa` hex so both NSH and static AA contrast checks agree.
- **Hierarchy scalars.** The frontmatter declares typography `title-18` (18px / 600) and `ui-13` (13px / 400), plus a custom `scalars` map (`text-title: 18px`, `text-ui: 13px`, `radius-xs: 8px`, `radius-lg: 22px`). `rounded` keeps only `sm` / `md` / `full`, the three slots the Tier-2 fixture can express.
  They map to the runtime tokens `text-title: 18px`, `text-ui: 13px`, `radius-xs: 8px` and `radius-lg: 22px` in `cssVars.theme`, registered in `apps/desktop/src/design-contract.ts` `SCALAR_TOKENS` next to the existing `text-copy`, `text-heading`, `text-label`, `radius-sm`, `radius-md`, `radius-full`.
  A runtime token exists only once it is in both places; `design-contract.ts` rejects a runtime token that no class names and a DESIGN color that has no runtime token, so never add a token on one side alone.
- Read `design-system/ux-contract.json` for state vocabulary, motion limits (`default: 0`, `controlMaxMs: 150`, `detailMaxMs: 220`, immediate reduced motion), event-backed progress, disclosure, and decision rules.
- **NSH rule for `designSystem`:** never enable `designSystem.consumerRoots` or `designSystem.generatedStylesheet` — they drive the Web CSS `var(--*)` / stylesheet pipeline, which NSH `0.12.0` does not use (`theme.json` is the runtime).
  `designSystem.fixture: "design-system/tokens.fixture.json"` is declared in both DESIGN files and is the tracked Tier-2 baseline; it is derived, never hand-edited: `node design-system/sync-tokens-fixture.mjs --write` regenerates it from the DESIGN.md/DESIGN.dark.md frontmatter and `--check` fails on missing or drifted output.

## 2. NSH styling rules

- **Tailwind semantic classes:** Use role tokens (`bg-surface`, `bg-surface-raised`, `bg-chrome-bg`, `text-ink`, `text-ink-dim`, `border-edge`, `border-edge-strong`, `ring-focus`, `text-positive`, `text-warn`, `text-danger`, `bg-accent`, `text-primary-ink`). Avoid Tailwind palette utilities (`bg-red-500`, `border-transparent`) that bypass `theme.json`.
- **NSH scalar shorthands:** Reference runtime radii and typography via `rounded-(--radius-xs)`, `rounded-(--radius-sm)`, `rounded-(--radius-md)`, `rounded-(--radius-lg)`, `rounded-(--radius-full)`, `text-(length:--text-title)`, `text-(length:--text-copy)`, `text-(length:--text-ui)`, `text-(length:--text-heading)`, `text-(length:--text-label)`, and `font-sans`. Never write `text-[13px]`, `text-sm`, `rounded-md` or a fixed `h-[..]` for a size that a token already names.
- **Geometry steps:** `geometry` is the height scale — `controlHeights` (`sm` badge, `md` default control, `lg` primary action), `rowHeights` (`sm` rail/compact row, `md` settings/list row, `lg` engine choice card), `tabHeight` (pill scope filter), and `bodyTypography` = `copy-15`. Pick the step whose height matches; heights are minimums (`min-h-*`), content grows a row and never shrinks it. `geometry` has no runtime CSS var in NSH `0.12.0`: it is the declared value the literal must agree with.
- **Surfaces:** Follow `surfacePatterns` — elevation order `canvas-bg < chrome-bg < surface < surface-raised < surface-hover`, a child never reuses its parent's surface; a card is `surface` with one `edge` border; a nested row separates by `surface-raised` / `surface-hover` tone alone, never by a second border or a second card; `edge-strong` is reserved for inputs, the focused outline and the primary frame.
- **Canvas colors:** Inside NSH Canvas drawing code, read theme colors with `token("<color-name>")` (e.g., `token("zone-bg")`, `token("accent")`). `design-contract.ts` counts `token("...")` calls as valid token usage.
- **No raw hex in standard UI:** Standard production `.tsx` files must never hardcode `#rgb`/`#rrggbb`/`#rrggbbaa` literals. Only pixel-art artwork carries a raw-color exemption: `apps/desktop/src/components/FactoryScene.tsx` in the `.tsx` scan, alongside pixel-art `.ts` modules `apps/desktop/src/components/pet-skin.ts` and `apps/desktop/src/components/worker-art.ts`. Unmatched color utilities and unknown `--*` tokens remain enforced on all files, including exempted paths.
- **No color-only state:** Pair every state indicator with explicit text or distinct non-color shape marks, keep `:focus-visible` focus rings visible, and honor `prefers-reduced-motion: reduce`.

## 3. Single-source primitives, fixture and CI closure

- `primitiveGlobs` in both DESIGN files guards nine files, all passing `mstar-harness lint --type design-md .` with zero findings and no allowlist entry:
  - `apps/desktop/src/components/AppearanceSettings.tsx`
  - `apps/desktop/src/components/ReadinessHull.tsx`
  - `apps/desktop/src/components/ListFallbackView.tsx`
  - `apps/desktop/src/components/DynamicSurfaceSlot.tsx`
  - `apps/desktop/src/components/ModelDrawer.tsx`
  - `apps/desktop/src/components/ContextHandoffModal.tsx`
  - `apps/desktop/src/components/MemoryPanel.tsx`
  - `apps/desktop/src/components/RepoMountPanel.tsx`
  - `apps/desktop/src/components/WorkTemplatesView.tsx`
- Not yet guarded because they still hardcode dimensions (`design-md.single-source.primitive-hardcode`): `OnboardingView.tsx` and `EngineSwitcher.tsx` (`h-[11px]`, `h-[20px]`, `fontSize: 14` / `fontSize: 11` in `Text` style objects, `height: 12` on the status-mark `Canvas`), `WorkbenchRail.tsx` (`h-[38px]`, `h-4`), `HubAssistantPanel.tsx`, `L2DecisionCard.tsx`, `NodeInspectorDrawer.tsx`, `HubSettingsView.tsx`, `PetDock.tsx`, `ForemanConsole.tsx`, `SceneRenderer.tsx`.
  `OnboardingView.tsx` / `EngineSwitcher.tsx` join `primitiveGlobs` after their hardcode cleanup; Track 2/3 files join when their owning track removes the literals.
  Inside `primitiveGlobs`, the lint rejects a fixed `h-*` height, a Tailwind palette size or radius, and a `height` / `min-height` / `font-size` / `border-radius` literal in a style object; bind them to `rounded-(--radius-*)`, `text-(length:--text-*)` and the `geometry` steps instead, and extend `primitiveGlobs` in both DESIGN files at once.
- Keep `DESIGN.md` and `DESIGN.dark.md` `colors`, `typography`, `spacing`, `rounded`, `components` and `geometry` keys in exact parity (`>= 4.5:1` text AA contrast, `>= 3.0:1` non-text).
- **Fixture contract.** `designSystem.fixture: "design-system/tokens.fixture.json"` is declared in both DESIGN files; `design-system/sync-tokens-fixture.mjs` derives it deterministically from the DESIGN frontmatter (`--write` regenerates, `--check` fails on missing or drifted output; no timestamps, never hand-edit).
  Schema `{ "themes": { "light": { <layer>: { <token>: "<value>" } }, "dark": { ... } } }`; every value is a string:
  - `light.colors` = the 20 light colors; `dark.colors` = the 20 dark colors.
  - `light.typography` = `typo-<name>-(family|size|weight|line|tracking)` for every typography token (30 keys).
  - `light.spacing` = `spacing-<key>` for every numeric spacing step (`spacing.base` is document-only).
  - `light.rounded` = `radius-control` ← `rounded.sm`, `radius-container` ← `rounded.md`, `radius-pill` ← `rounded.full`.
  - `light.geometry` = `control-h-<key>` ← `geometry.controlHeights.<key>`, `row-h-<key>` ← `geometry.rowHeights.<key>`, `tab-h` ← `geometry.tabHeight` (`geometry.bodyTypography` is a reference, skipped by the reverse check).
  `mstar-harness lint --type design-md .` runs `design-md.fixture.*`: a fixture token must equal the DESIGN value it resolves to (`design-md.fixture.drift`), and every DESIGN leaf under `typography`, `spacing`, `rounded` and `geometry` (except `spacing.base` and `geometry.bodyTypography`) must be expressed (`design-md.fixture.stale-doc-key`).
  `rounded.xs` / `rounded.lg` have no fixture slot, so they live in the custom top-level `scalars` map (checked by `design-contract.ts`) instead of `rounded`; `scalars` is not scanned by the reverse check. A `component` layer, `duration-*` / `ease-*`, `shadow-*` and primitive `font-*` / `breakpoint-*` are unexpressed counts, not drift. Dark colors resolve against `DESIGN.dark.md`; everything else against `DESIGN.md`.
- **CI closure.** `.github/workflows/ci.yml` runs `node design-system/sync-tokens-fixture.mjs --check` and `mstar-harness lint --type design-md . --diff-base <base>` (with `@mstar-harness/cli@7.1.0`) so a drifted fixture fails the PR and the single-source guard also ratchets consumer files on touched lines (`design-md.single-source.consumer-override`). `pnpm design:check` includes the fixture `--check` (desktop contract → fixture check → UX contract).
- Product UI copy must never mention `designme.dev` or display "inspired by" provenance; keep the legal DesignMe MIT notice in post-setup Hub Settings and `design-system/THIRD-PARTY-NOTICES.md`.

## 4. Verification commands

Run from the repository root after changing tokens, `DESIGN*.md`, `theme.json`, `ux-contract.json`, or desktop UI:

- `pnpm design:check` — validates `theme.json` ↔ `DESIGN*.md`, auto-discovers all production `.tsx` files under `apps/desktop/` (with pixel-art raw-color exemption only for `FactoryScene.tsx`), checks Hub contrast, runs the fixture `--check`, and validates `design-system/ux-contract.json`.
- `node design-system/sync-tokens-fixture.mjs --check` — fails when `design-system/tokens.fixture.json` is not the deterministic derivation of both DESIGN files (run `--write` to regenerate; never edit the fixture).
- `mstar-harness lint --type design-md .` — validates frontmatter schema (including `geometry` / `surfacePatterns` / `primitiveGlobs`), light/dark parity, `primitiveGlobs` full-repo, WCAG AA contrast across all 8 `components` variants (16 measurements across light + dark), and the completeness audit (`BELOW_MVP`, 13 of 35 items as of 2027-01-01 — see the Completeness audit section in `DESIGN.md` for why each open item is not faked).
- `mstar-harness lint --type design-md . --diff-base origin/main` — the CI form; add it locally before opening a PR that touches any consumer `.tsx`.
