# ADR: Scorers and benchmarks are an advisory evaluation layer

Status: proposed — awaiting owner approval of evaluation scope and the tracked definition location; no implementation is authorized.
Date: 2026-12-11
Related: `.mstar/projects/_default/research/2026-12-11-open-factory-spec-evaluation.md` (control checkout; gitignored)

## Problem

mstar-factory can prove that a plan passed QC and CI, but it cannot answer
whether a model, harness, prompt or process change made the factory better. QC
is per-plan and binary; plan acceptance and CI cover correctness, not quality,
cost or latency across iterations. Every change is therefore judged by
anecdote, and there is no repeatable way to compare configurations before
adopting them.

Open Factory Spec supplies a useful reference model: declarative scorers with
rubrics and sampling, and benchmark suites that replay tasks pinned to commit
SHAs across worker configurations. The specification is also immature: v0.1,
two commits, no tags, and examples that still use `v1alpha1` while the spec
requires `"0.1"`. Adopting it wholesale would make mstar-factory's lifecycle
subordinate to an unstable external format and would add no claim, lease,
worktree, QC or merge-gate semantics.

## Proposal

Add an **advisory, read-only evaluation layer** to mstar-factory. It measures
completed work and configuration changes; it never drives plan status, dispatch,
merge or Done.

### Artifacts

- **Scorer definition**: a tracked markdown file with YAML frontmatter and a
  rubric body. Fields: slug, target (`plan`, `iteration`, later `stage` or
  `task`), labels with numeric scores and descriptions, `passingScore`,
  `samplingRate`, and a judge configuration independent of production workers.
- **Benchmark suite**: a tracked manifest with a name, a target, named
  configurations that vary model or harness, and a list of tasks.
- **Benchmark task**: a prompt, success criteria, and starting repository refs
  pinned to exact 40-character commit SHAs.
- **Evaluation run**: a stored record containing the target, scorer or suite,
  judge configuration, sampled evidence, score or comparison, cost, latency,
  timestamps and redaction status.

Definitions are tracked in the repository. Run records and scores live in
`.mstar/store.db` as process state. The exact tracked definition path is an open
question and must be reconciled with the proposed `.mstar/factory.yaml` charter
ADR; this decision does not create a second config authority or a new top-level
configuration root.

### Authority boundary

- Scorers and benchmarks are **advisory**. They do not change plan status,
  iteration status, QC verdicts, PM Acceptance, merge readiness or Done.
- They do not dispatch plans, spawn production workers, post reviews or merge.
- A human or the existing QC/PM gates remain the decision authority. A score may
  be cited as evidence; it cannot replace evidence.
- Disabling a scorer or a suite has no lifecycle effect: no plan, claim or
  acceptance record is migrated.

### Execution

- The first iteration evaluates **completed plans and iterations** from existing
  artifacts: plan, task reports, QC, PM Acceptance, PR/CI evidence and recorded
  cost or latency.
- A separate evaluator seat performs scoring; production workers do not score
  their own output.
- A benchmark run uses disposable worktrees and the existing dispatch and
  execution path. Phase 1 adds no new runner, cloud sandbox or scheduler.
- Evidence is redacted before storage: no secrets, tokens, personal data or
  unrelated repository contents.
- Sampling and budget caps are explicit; a run that exceeds its cap records the
  refusal rather than silently truncating evidence.

### Compatibility

The internal model is authoritative. A future one-way export may emit
Open Factory-compatible `scorers/` and `benchmarks/` documents, validated
against the official JSON Schemas and carrying mstar-specific data under
`x-mstar`. No Open Factory type enters `.mstar` state, and no automation or
worker execution is imported. The supported spec version is pinned once the
upstream examples and specification agree on a release.

### Phasing

1. Define the scorer and benchmark schemas; score one completed plan manually
   with a tracked rubric.
2. Add the benchmark replay path for a three-task suite pinned to commit SHAs;
   compare two model or harness configurations.
3. Add the one-way export adapter and schema validation.
4. Decide whether scores become an input to iteration close; the default remains
   advisory.

### Non-goals

- Replacing QC, PM Acceptance or the merge gate with an LLM judge.
- Automatic dispatch from scores, events, webhooks or benchmarks.
- Cloud runners, multi-tenant execution or secret federation.
- Full Open Factory compatibility before the specification stabilizes.
- Scoring live Foreman conversations or production traffic in the first phase.

## Alternatives considered

- **Keep the status quo.** QC, CI and PM Acceptance already prove correctness;
  adding evaluation is cost and complexity. Rejected because the factory cannot
  measure improvement across model, harness or process changes, which is the
  central claim of a software factory.
- **Adopt Open Factory Spec wholesale.** Use `factory.yaml`, workers, blueprints,
  automations, runners, scorers and benchmarks as the execution model. Rejected:
  v0.1 is two commits old with no tags and inconsistent examples; the format has
  no claim, lease, worktree, QC or merge semantics, so it would replace a working
  lifecycle with a declarative shell.
- **Replace QC with an LLM judge.** Cheaper than human review and easy to
  automate. Rejected: a judge is probabilistic and can be gamed; QC and PM
  Acceptance remain the authority, and scores stay advisory.
- **Build a separate evaluation service and database.** Clean isolation from the
  lifecycle store. Rejected for the first phase: it adds a deployment and a
  second state store before the value is proven; existing artifacts and
  `.mstar/store.db` are sufficient.
- **Keep evaluation definitions only in gitignored `.mstar/`.** Avoids a new
  tracked corpus. Rejected because rubrics and benchmark tasks must be reviewed,
  versioned and shared across checkouts; only run records belong in process
  state.
- **Make scores a merge gate immediately.** Strong incentive to act on quality.
  Rejected: uncalibrated judges would block or approve work, and a score target
  invites gaming before the rubric and sampling are stable.

## Acceptance criteria

- One completed plan is scored with a tracked rubric; the score, sampled
  evidence, judge configuration and redaction status are stored and reproducible
  from the recorded inputs.
- A three-task benchmark suite replays on pinned commit SHAs and compares two
  model or harness configurations; the report includes quality, latency and cost
  and does not mutate any plan or iteration.
- No scorer or benchmark path writes plan status, iteration status, QC verdict,
  PM Acceptance, merge readiness or Done.
- Disabling sampling or deleting a definition leaves the lifecycle and the store
  usable; no migration is required.
- A future export produces schema-valid Open Factory scorer and benchmark
  documents without adding an Open Factory runtime dependency.
- Redaction is verified on stored evidence; no secret, token or unrelated
  repository content is retained.

## Risks

- **Judge bias and score gaming.** A rubric can reward plausible prose over real
  evidence. Mitigation: evidence-bound rubrics, sampling, periodic human audit,
  and no decision authority for scores.
- **Cost and latency.** Scoring every run is expensive. Mitigation: explicit
  sampling rates, budget caps and a small replay suite before expanding.
- **Evidence leakage.** Scored conversations may contain secrets or personal
  data. Mitigation: redact before storage, restrict access and retain only the
  sampled evidence needed for the score.
- **Benchmark environment drift.** A replay may not reproduce the original
  result. Mitigation: pin commit SHAs, runner definitions and setup commands;
  record deviations as results, not silent retries.
- **Configuration divergence.** A second manifest could compete with
  `.mstarc`, the role registry or the proposed `.mstar/factory.yaml`. Mitigation:
  one source of truth per field; generated views are read-only; the definition
  location decision must reconcile with the charter ADR before implementation.
- **Upstream schema churn.** Open Factory Spec is unversioned in practice.
  Mitigation: export-only, version pinning and contract tests; no runtime
  dependency until a tagged release exists.
- **Scores become targets.** Teams may optimize the metric instead of the
  outcome. Mitigation: keep scores advisory, rotate rubrics and review sampled
  runs.

## Open questions

- Which tracked path holds scorer and benchmark definitions without conflicting
  with the proposed `.mstar/factory.yaml` charter ADR?
- Which judge model and harness are acceptable for routine scoring, and what is
  the per-run budget?
- Should iteration close consume scores, or should scores remain advisory for a
  fixed number of iterations?
- What retention window applies to sampled evidence and score history?
- Which three replay tasks represent the factory's actual work without becoming
  a permanent benchmark treadmill?
