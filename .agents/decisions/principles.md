---
kind: "principles"
sync_commit: "5ad4eb8a26cae209d5b3898dc58e8eefe8307010"
covered_paths:
  - ".agents/AGENTS.md"
  - "DESIGN.md"
  - "apps/desktop/nsh.json"
  - "packages/hub/src/scene-ir.ts"
---

# Principles

Apply these tie-breakers in priority order (`P1` highest) whenever two or more valid approaches compete.

## P1 — Capability & Security Zero-Expansion
- **Scope**: Native extensions, `apps/desktop/nsh.json` capabilities, packaged binaries, filesystem access, and third-party license notices.
- **Tradeoff order**: Minimal attack surface and explicit owner approval > convenience, speed, or speculative capability expansion.
- **Counter-example**: Do not block an already-authorized `${dataDir}` read/write path or a pure JS/TS module that adds zero native surface.

## P2 — Deterministic Evidence Over Narrative Claims
- **Scope**: Verification, tests, CI gates, PR sizing, and status reporting across desktop, hub, native, and release surfaces.
- **Tradeoff order**: Real exit codes, protocol receipts, and non-mocked CLI contracts > narrative assertions or mock-green checks.
- **Counter-example**: Do not demand live network or full macOS bundle rebuilds for pure type/schema logic covered by deterministic black-box tests.

## P3 — Owner-Confirmed Authority & Zero Preselection
- **Scope**: Decisions (`mstar view decide`), Knowledge writes, PR merges, autonomy expansion, and irreversible changes.
- **Tradeoff order**: Explicit human choice (click, confirmation, or PR# + HEAD SHA sign-off) > defaults, automation, or preselected options.
- **Counter-example**: Do not re-ask standing owner-preauthorized rules (such as documented iteration layer size exceptions) that still preserve measurement and disclosure.

## P4 — Core Product Features Wire, Never Cut
- **Scope**: OpenUI dynamic canvas, Work Templates (团队分工), Per-Factory Foreman, and canvas navigation/arcs.
- **Tradeoff order**: Wiring and repairing core product defects > proposing feature removal or scope downgrades to hit a shortcut.
- **Counter-example**: Confirmed zero-caller dead legacy code is safe to prune once callers and tests verify it is unused.

## P5 — Boss-First Progressive Disclosure & Pure IR
- **Scope**: Desktop UI copy, Chief/chat presentation, scene rendering, theme layering, and design provenance.
- **Tradeoff order**: L1 plain-language owner clarity, clean chat, pure `FactorySceneIR`/`SceneEventIR`, and zero UI `designme.dev` provenance copy (while preserving the legal MIT notice) > raw telemetry or theme-coupled renderers.
- **Counter-example**: Explicit L2 detail toggles and repository docs/legal notices should retain full technical detail and exact upstream MIT attribution.

## P6 — Domain & Tooling Boundaries
- **Scope**: Multi-repo project modeling, orchestration ownership, and terminal/process lifecycle (`mstar-harness` and `hc`).
- **Tradeoff order**: `1 Factory = 1 Project` multi-repo/multi-orche separation, `mstar-harness` git/plan/PR ownership, and parent-attached `hc` background agents (never `--no-parent`) > ad-hoc scripts or orphaned processes.
- **Counter-example**: Use `--outlive-parent` only when survival past parent exit is explicitly required by the workflow design.
