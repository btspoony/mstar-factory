---
kind: "goals"
sync_commit: "63b6df03bb061ea77c992bf1673f3c0d4912b21f"
covered_paths:
  - "README.md"
  - "DESIGN.md"
  - "apps/desktop/nsh.json"
---

# Project Goals

## Overall Mission

Morning Star Factory is a macOS desktop attention hub and multi-project workspace that lets an owner supervise, triage, and decide across concurrent agentic projects (`1 Factory = 1 Project`) without living in bare terminals, while keeping native capabilities minimal and authority owner-confirmed.

## Subsystem Goals & Guardrails

| Subsystem | Status | Goal | Baseline -> Target | Guardrail | Gate / Eval Pointer |
| --- | --- | --- | --- | --- | --- |
| **Desktop Shell & Canvas** (`desktop-shell`) | tracking | Keep Boss-first L1/L2 progressive disclosure, clean chat, OpenUI dynamic canvas, arcs, G8 routing, and Level 1 sub-canvas working end-to-end. | 800x560 onboarding; 5-element L1 inspector; 760px Settings; 12-seat WorkTemplates; shared `ui-primitives.tsx`; no `CanvasStage.tsx` -> zero canvas regressions; core flows wired | Pure IR `FactorySceneIR`/`SceneEventIR`; pluggable `sceneRendererId`; zero `designme.dev` UI copy. | `pnpm design:check` and desktop test/typecheck |
| **Embedded Hub & Chief** (`hub-chief`) | tracking | Serve multi-repo/multi-orche `1 Factory = 1 Project` routing, Work Templates (团队分工), Per-Factory Foreman, and real protocol receipts. | `agents-hub-nshm 0.7.0` (all-drivers) linked; 18 `packages/hub` test suites + desktop agents-hub/foreman suites -> full core flow wiring | Zero preselected owner decisions; deterministic receipts over narrative summaries. | hub unit/integration contract tests |
| **Native Boundary** (`native-boundary`) | healthy | Isolate host interactions inside `factory-exec`, `mstar-store`, `updater-native`, and `mstar-factory-mind`. | 2-Mach-O allowlist `{MorningStarFactory, mstar-factory-mind}`; capabilities `{application, clipboard, fs, openUrl, windows}`; empty `process`/`network`; FS `${dataDir}` -> stay at 2-Mach-O | Strict allowlist `{MorningStarFactory, mstar-factory-mind}`; no FS expansion past `${dataDir}` without owner approval; no `hc --no-parent`. | `apps/desktop/nsh.json` review & release Mach-O check |
| **Project Mind** (`project-mind`) | tracking | Maintain per-project `mindcore-nshm` memory, templates, and shared context across a Factory's repos and `orche` sessions. | `mindcore-nshm 0.6.2` linked; single `mindcore` adapter `mindcore-bridge.ts` + tests -> reliable cross-session recall | Owner confirmation required for Knowledge writes; isolated per Factory. | `mindcore-nshm` contract checks |
| **Design System** (`design-system`) | tracking | Keep `DESIGN.md`, `DESIGN.dark.md`, and `apps/desktop/theme.json` synchronized with Factory Soft tokens and contrast rules. | 20 Obsidian Carbon tokens x 2 themes, 11 scalar tokens, 25 production TSX files / 3216 token refs, 0 drift; 11 `primitiveGlobs` files; Tier-2 fixture in sync -> 100% token & contrast parity | WCAG AA contrast; legal DesignMe MIT notice retained in packaged notices without UI provenance copy. | `pnpm design:check` and `mstar-harness lint --type design-md` |
| **Release & Governance** (`release-governance`) | tracking | Maintain auditable Decision OS, PR sizing discipline, signed updates, and reproducible CI checks. | `decisions` / `repo-skills` / `design-md` lints exit 0; UI wave PRs #154-#157 merged -> active governance | Explicit PR# + HEAD SHA merge sign-off; 0 local harness root leaks in tracked decisions; clean repo-skill lint. | `mstar-harness lint --type decisions` and `mstar-harness lint --type repo-skills .` |

## Cross-Cutting North Stars

1. **Daily Owner Dogfood**: 5 real consecutive working days with `>= 80%` of cross-project attention, triage, and decisions handled through Morning Star Factory rather than bare `hc` + terminal.
2. **Evidence-Backed Minimal Surface**: Keep the packaged native boundary at 2 Mach-O binaries while every shipped feature runs on verified receipts and zero mock-green illusions.
