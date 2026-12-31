---
status: active
principles:
  - P5
  - P4
subsystems:
  - desktop-shell
  - design-system
reconsider_trigger: "Owner approves replacing FactorySceneIR/SceneEventIR or retiring canvas sub-surfaces in a new design ADR."
source_type: owner-decision
sync_commit: "5ad4eb8a26cae209d5b3898dc58e8eefe8307010"
covered_paths:
  - "packages/hub/src/scene-ir.ts"
---

# Canvas Zero-Regression and Pure IR Theme Separation

## Ruling

Refactors and theme updates must retain existing canvas nodes, collaboration arcs, G8 routing, and the Level 1 sub-canvas with zero regression. `SceneRenderer` must stay a pure IR renderer consuming `FactorySceneIR` and `SceneEventIR` with pluggable `sceneRendererId` themes.

## Context

Owner decision `OD-002` (`dec-383fffc0-e849-4b5d-84de-9fc207f9ad4f`) locked visual/theme flexibility to the IR boundary so visual experiments and Factory Soft updates never break canvas topology, routing semantics, or sub-canvas drill-down.

## Counter-Example

Do not block adding a new visual theme registered behind `sceneRendererId` or optimizing rendering internals that preserve identical `FactorySceneIR`/`SceneEventIR` semantics, nodes, collaboration arcs, G8 routing, and Level 1 sub-canvas behavior.

## Source

- Owner decision `OD-002`, receipt `dec-383fffc0-e849-4b5d-84de-9fc207f9ad4f` (2026-12-29).
