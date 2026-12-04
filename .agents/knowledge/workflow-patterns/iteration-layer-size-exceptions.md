---
module: iteration delivery / PR stack sizing
date: 2026-12-04
last_updated: 2026-12-05
problem_type: workflow_issue
category: workflow-patterns
severity: medium
applies_when:
  - an iteration layer candidate measures over the size stop and must be published unsplit
  - the coordinator would otherwise ask the owner whether an oversized layer may skip the split
tags:
  - iteration
  - pr-stack
  - layer-size
  - owner-approval
  - delivery
---

# Iteration layer size exceptions are pre-authorized by a recorded owner ADR

## Context

An iteration's PR stack publishes each layer as a coherent, task-reviewed integration range with exactly one accountable plan. Sizing guidance aims for about 300 changed lines per layer and stops publication when a candidate measures more than 1,000 changed lines (`adviseSplit`), unless the owner's written size exception is recorded in that layer's pending `PR stack` row (`mstar-iteration`, PR stack reference, "Sizing" and "Records").

That stop used to become a question to the owner for every oversized candidate. The owner has replaced the repeated question with one standing rule.

## Authorization record

The authorization is `.agents/adr/implemented/process/2026-12-04-iteration-layer-size-exception-preauthorization.md`, an implemented process ADR owned by the repository owner and registered in the store catalog as `iteration-layer-size-exception-preauthorization`. This knowledge note explains how to apply that record; it grants no authorization itself, and quoting the owner's instruction here would make guidance the carrier of a decision only the ADR may carry.

The ADR covers size-exception questions only. It is not a per-layer approval — each layer above the stop still carries its own measured exception entry and PR disclosure (Guidance 5–7) — and it stays in force until the owner revokes it in writing or a successor ADR replaces it, after which later layers return to ask-before-publication.

## Guidance

1. **Apply the ADR; do not infer authorization from this note.** When the coordinator would ask the owner whether an iteration layer may be published above the size stop, first verify the ADR is present at its path, marked implemented and not revoked. That verification is the coordinator's explicit obligation at every sizing checkpoint — a process/human check, not an engineering check the tooling performs. Only then proceed without asking, citing the ADR as the exception's source. Without that record, ask; a revocation restores ask-before-publication behaviour for later layers.

2. **Measure the candidate first.** Run `mstar pr-review size --base <previous layer> --head <layer>` on the candidate head and record its `changedLines` value. The measurement is what the exception governs; it is not inferred from a plan's task count or a commit list.

3. **Split before excepting.** Prefer splitting the range at a coherent, task-reviewed boundary and measuring again. The exception serves ranges that cannot be split safely — one task that owns a single compile unit, or an indivisible task of a plan already `Done` — not a shortcut around the split attempt.

4. **Never split a published range retroactively.** A layer that has been pushed and reviewed is a historical range; rewriting it later to satisfy the size target is not an option. Publish the larger range whole under the exception instead. When a plan is not yet `Done` and one task cannot be split safely, the plan and its acceptance boundaries are revised with the owner first — that is a plan-boundary decision, and this standing rule does not cover it.

5. **Record the exception where the layer is recorded.** When the coordinator creates the layer ref and its pending `PR stack` row, the row carries the measured head and the owner's written size exception, per `mstar-iteration` "Records". The exception entry names: exact changed lines, the head it was measured at, the ADR as its source, and the reason the range is not split at a safe boundary.

6. **Disclose it on the PR.** The PR body carries the usual stack position — iteration id, layer order, predecessor PR, accountable plan — and states that the layer is published unsplit under the owner's standing size-exception rule, with the measured changed lines.

7. **Repeat the record for each layer.** The pre-approval removes the conversation, not the per-layer record: every layer above the stop still carries its own measured exception entry and disclosure.

## Why This Matters

The size stop exists so a reviewer can hold one layer in view; the exception exists because a reviewed, indivisible range is a worse thing to cut than to publish whole. The ADR's pre-approval removes a repeated round-trip that carried no new decision, while the per-layer measurement, row entry and PR disclosure keep the oversized publication auditable: a later reader can see which layers were above the stop, how far above, and why they were not split.

The ADR waives exactly one thing: the size stop for that layer. It waives no plan QC, no CI result, no review verdict, no PM Acceptance, no merge authorization under the iteration's `pr_merge_policy`, and no unresolved-conversation gate. Each of those is judged on its own evidence for the current head (`mstar-roles`, PR delivery reference, "Merge-ready checklist" and "Merge authorization"; `mstar-iteration`, PR stack reference, "Landing"). A layer published under the exception is otherwise an ordinary layer, including the build-boundary probe that precedes its ref.

## When to Apply

- An iteration layer candidate measures above the 1,000-line stop or reports `adviseSplit: true`.
- The candidate cannot be split at a coherent reviewed boundary, or the split would cut a single compile unit or an indivisible `Done` task.
- Not for the standalone development plan's single-PR route, which never enters the iteration PR stack.
- Not for widening a plan's acceptance boundaries, changing a layer's accountable plan, or landing a layer whose landing prerequisite is unmet.

## Examples

Pending `PR stack` row entry for a layer published under the ADR:

```markdown
| 4 | 12-sign-in-bridge | acme/repo#412 | iteration-stack/005-a27-sign-in/s04 |
  base 3f2c1a9 / head 9d4e77b | Build: pass (bun run typecheck) | ready |
  size exception: 1,284 changed lines at 9d4e77b; unsplit — one compile unit
  (hub observer + decoder), ADR 2026-12-04 size-exception preauthorization |
```

PR body sentence alongside the stack position:

```markdown
Size: 1,284 changed lines, published unsplit under the owner's size-exception
preauthorization (ADR 2026-12-04; single compile unit; splitting would cut reviewed code).
```
