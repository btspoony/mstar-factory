---
status: active
principles:
  - P2
subsystems:
  - release-governance
reconsider_trigger: "Owner revokes or supersedes .agents/adr/implemented/process/2026-12-04-iteration-layer-size-exception-preauthorization.md in writing."
source_type: adr
sync_commit: "5ad4eb8a26cae209d5b3898dc58e8eefe8307010"
covered_paths:
  - ".agents/adr/implemented/process/2026-12-04-iteration-layer-size-exception-preauthorization.md"
---

# Iteration Layer Size Exceptions Are Pre-Authorized With Mandatory Evidence

## Ruling

Iteration PR stack layers exceeding the 1,000 changed-line stop (`adviseSplit`) do not require a fresh per-layer owner question, provided the coordinator completes all mandatory obligations recorded in the governing ADR.

## Context

Asking the owner the same size-exception question for every oversized candidate added repeated round-trips without new decisions. Moving the standing authorization into a reviewed ADR prevents synthesized knowledge guidance from becoming an authorization carrier.

## Mandatory Obligations

1. Measure with `mstar pr-review size --base <previous layer> --head <layer>` and record `changedLines`.
2. Split safely before excepting; reserve exceptions for indivisible compile units or coherent `Done` ranges.
3. Record the exact `changedLines`, measured head, ADR source, and unsplit reason in the layer's pending `PR stack` row.
4. Disclose stack position, unsplit status under the ADR, and `changedLines` in the PR body.
5. Repeat measurement, row entry, and disclosure per layer.
6. Keep every quality gate intact (plan QC, CI, review verdict, PM Acceptance, merge authorization, unresolved conversations, and build-boundary probe).

## Counter-Example

This ruling waives only the size stop conversation. It does not authorize skipping measurement, hiding oversized diffs, bundling unrelated changes, or waiving any review or merge gate.

## Source

- `.agents/adr/implemented/process/2026-12-04-iteration-layer-size-exception-preauthorization.md`
