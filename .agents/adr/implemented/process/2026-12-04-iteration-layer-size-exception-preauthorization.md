# ADR: Pre-authorizing iteration layer size exceptions under a recorded owner rule

Status: implemented — the owner's standing size-exception authorization is carried by this ADR; each layer above the stop still measures, records its exception and discloses it, and the rule is revocable in writing
Date: 2026-12-04
Owner: the repository owner, as the iteration's accountable owner of record

## Problem

An iteration's PR stack publishes each layer as a coherent, task-reviewed integration range with exactly one accountable plan. Sizing guidance aims for about 300 changed lines per layer and stops publication when a candidate measures more than 1,000 changed lines (`adviseSplit`), unless the owner's written size exception is recorded in that layer's pending `PR stack` row (`mstar-iteration`, PR stack reference, "Sizing" and "Records").

Asking the owner the same size-exception question for every oversized candidate carried a repeated round-trip without a new decision. Recording the owner's answer as a knowledge note would make the knowledge corpus itself the authorization carrier — an inverted record that cannot be revoked as one reviewed artifact and that guidance synthesis could quietly rewrite.

## Decision

The owner pre-authorizes the size-exception question for iteration layers. This ADR is the authorization; the knowledge pattern
`.agents/knowledge/workflow-patterns/iteration-layer-size-exceptions.md` explains how to apply it and grants nothing itself. The verbatim owner instruction in the `iter-5` coordination session on 2026-12-04 is its provenance:

> 你问我任何 size exception 问题，后续我的答案都是同意，不用再问我。

A coordinator that meets the stop without this record asks the owner first. The authorization stays in force until the owner revokes it in writing or a successor ADR replaces it. A revocation restores ask-before-publication for every layer published after it and does not retroactively invalidate a layer whose exception was recorded while the rule stood.

### Mandatory obligations

1. **Measure.** Run `mstar pr-review size --base <previous layer> --head <layer>` on the candidate head and record its `changedLines`; a plan's task count or a commit list does not substitute.
2. **Split before excepting.** Prefer a coherent, task-reviewed boundary; the exception serves a range that cannot be split safely — one task owning a single compile unit, or an indivisible `Done` task — not a skipped attempt.
3. **Record.** The layer's pending `PR stack` row carries the exact changed lines, the head measured, this ADR as the source, and why the range is unsplit (`mstar-iteration`, "Records").
4. **Disclose.** The PR body states the stack position, that the layer is published unsplit under this ADR, and the measured changed lines.
5. **Repeat per layer.** The pre-approval removes the conversation, never the per-layer measurement, row entry or disclosure.
6. **Keep every quality gate.** The rule waives only the size stop: no plan QC, CI result, review verdict, PM Acceptance, `pr_merge_policy` merge authorization or unresolved-conversation gate is waived, and the build-boundary probe still precedes the layer's ref.

## Alternatives considered

- **Keep asking per layer.** Rejected: the owner answered the same question the same way; the round-trip carried no new decision.
- **Let the knowledge note carry the authorization.** Rejected: knowledge is synthesized guidance, not an owned decision record; a revocation would have to edit guidance prose, and the corpus would become an authorization surface.
- **Treat the rule as per-layer approval.** Rejected: it removes the question, not the measurement, row entry or disclosure.

## Consequences

- This ADR is the authorization carrier; revoking it is a reviewed edit here. At every sizing checkpoint the coordinator explicitly verifies that this ADR is present at its path, marked implemented and unrevoked. That is a process/human verification recorded with the layer, not an automatic engine check: no tool refuses an oversized layer on this ADR's behalf.
- The knowledge pattern cites this ADR instead of quoting the instruction.
- An oversized layer is still an ordinary layer: every review, gate and landing prerequisite is judged on its own evidence for the current head.
