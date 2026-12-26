# ADR: Scorers and benchmarks are an advisory evaluation layer

Status: implemented — retired before implementation because direct harness-store access conflicts with the Factory lifecycle boundary
Archived: 2026-12-25 — direct `.mstar/store.db` access conflicts with the Factory and harness lifecycle authority boundary
Date: 2026-12-11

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

## Decision

The advisory evaluation layer was retired before implementation. It would have
measured completed work and configuration changes without driving plan status,
dispatch, merge or Done, but its proposed run records in `.mstar/store.db`
conflicted with the Factory lifecycle boundary.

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

Definitions would be tracked in the repository. The proposed run records in
`.mstar/store.db` are the conflict that retired this record; no Factory-owned
scorer or benchmark store is authorized.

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
  second state store before the value is proven; existing artifacts would have been sufficient only inside the harness authority boundary.
- **Keep evaluation definitions only in gitignored `.mstar/`.** Avoids a new
  tracked corpus. Rejected because rubrics and benchmark tasks must be reviewed,
  versioned and shared across checkouts; only run records belong in process
  state.
- **Make scores a merge gate immediately.** Strong incentive to act on quality.
  Rejected: uncalibrated judges would block or approve work, and a score target
  invites gaming before the rubric and sampling are stable.

## Consequences

The evaluation layer was never implemented. Its proposed direct run-record
storage in `.mstar/store.db` conflicted with the Factory lifecycle boundary;
tracked rubric and benchmark exploration remains historical reference only.

### Retired acceptance evidence

- One completed plan would have been scored with a tracked rubric; the score, sampled
  evidence, judge configuration and redaction status are stored and reproducible
  from the recorded inputs.
- A three-task benchmark suite would have replayed on pinned commit SHAs and compared two
  model or harness configurations; the report includes quality, latency and cost
  and does not mutate any plan or iteration.
- No scorer or benchmark path may write plan status, iteration status, QC verdict,
  PM Acceptance, merge readiness or Done.
- Disabling sampling or deleting a definition would leave the lifecycle and the store
  usable; no migration is required.
- A future export would produce schema-valid Open Factory scorer and benchmark
  documents without adding an Open Factory runtime dependency.
- Redaction would be verified on stored evidence; no secret, token or unrelated
  repository content is retained.

### Historical risks

The retired design carried these unresolved risks:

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

## Reference: Open Factory Spec evaluation


Date: 2026-12-11
Research status: read-only
Scope: `warpdotdev/open-factory-spec` and `warpdotdev/warp-factory-examples`
Audience: mstar-factory architecture and iteration planning

### Question

What should mstar-factory absorb from Open Factory Spec's model of a software
factory, without adopting its runtime, its configuration format as an execution
authority, or an unstable compatibility contract?

### Sources

- `https://github.com/warpdotdev/open-factory-spec`
  - `README.md`, `SPEC.md`
  - `docs/factory.md`, `docs/workers.md`, `docs/blueprints.md`,
    `docs/automations.md`, `docs/webhooks.md`, `docs/runners.md`,
    `docs/skills.md`, `docs/scorers.md`, `docs/benchmarks.md`
  - `schemas/*.schema.json`
- `https://github.com/warpdotdev/warp-factory-examples`
  - `examples/blueprint-human-gate`
  - `examples/cve-remediation`
- Read at spec commit `a2e08ab` (2026-12-10) and examples commit `bcf817a`
  (2026-12-10). No local installation or execution of the specification was
  performed.

### What the specification is

Open Factory Spec is a repository-native file format for declaring a software
factory independently of the runtime that executes it. Its first-class resources
are:

| Resource | Purpose |
|---|---|
| `factory.yaml` | Repositories, worker defaults, credentials by name, network policy, optional blueprint |
| `workers/<name>/worker.md` | Worker prompt plus model, harness, runner, MCP, secret and network overrides |
| `skills/` and `workers/<name>/skills/` | Shared and worker-scoped Agent Skills |
| `blueprint` in `factory.yaml` | Stages, natural-language transitions, human gates, nested scopes |
| `automations/<name>/automation.md` | Event, webhook and cron triggers with a run prompt |
| `webhooks/<name>.yaml` | Authenticated inbound event sources referencing secret names |
| `runners/<name>.yaml` | Linux, macOS or Windows sandbox definitions |
| `scorers/<slug>/scorer.md` | LLM-as-a-judge rubric, labels, sampling and passing score |
| `benchmarks/<suite>/` | Replay tasks pinned to commit SHAs, compared across model/harness configurations |

The design goals are versioning, reproducibility and improvability. The
specification deliberately separates "what the factory does" from "where it
runs"; Warp Factories is one implementation, not part of the format.

### Maturity evidence

This is a very young specification. It should be treated as a design reference,
not a dependency:

- The repository has two commits: `c582912` (2026-12-09, initial v0.1) and
  `a2e08ab` (2026-12-10, naming and docs refinement).
- It has no tags.
- `SPEC.md` requires `schemaVersion: "0.1"`, while the linked examples repository
  uses `schemaVersion: v1alpha1`.
- The repository is MIT-licensed and describes itself as initially maintained by
  Warp, with broader ecosystem participation intended over time.

The schema shape is useful now. The compatibility promise is not.

### Concepts worth absorbing

### 1. Factory definition separated from runtime state

The strongest idea is not YAML. It is that the factory's reusable architecture
should be declarative, reviewable and portable, while execution state remains
runtime-owned. It gives a clean answer to "what is the factory?" without asking
the runtime to expose its database.

For mstar-factory, the analogous boundary is:

- reusable definitions: roles, skills, evaluation rubrics, benchmark tasks;
- runtime state: claims, leases, plans, iterations, reviews, scores and runs.

The boundary should be explicit before any compatibility work.

### 2. Workers as execution profiles, not only prompts

Open Factory workers bind a role prompt to model, harness, runner and capability
scope. This makes a role reproducible and benchmarkable. mstar-factory roles are
currently prompt identities; the host chooses much of the execution profile.

The concept is useful, but a second configuration authority would be harmful.
Worker profiles should be derived from the existing role registry or resolved at
dispatch time, not maintained as an independent source of truth.

### 3. Blueprints make workflow inspectable

Stages, transitions and gates turn an implicit process into an artifact that can
be rendered, reviewed and tested. The same-worker-inline / different-worker-child
rule is a particularly clean execution model.

mstar-factory already enforces stronger lifecycle semantics than a blueprint:
claims, worktrees, QC, PM Acceptance, merge gates and Done ownership. The gap is
not execution rigor; it is a read-only, inspectable view of the process. A
blueprint should be a projection of the existing state machine, never its
authority.

### 4. Human gates carry explicit outputs

Open Factory gates pause work until a human supplies an answer that satisfies a
declared output contract. This is better than a free-form "approved" because the
next transition can depend on the answer.

mstar-factory has owner decisions and PM Acceptance, but the result is often
prose. A machine-readable result on the existing acceptance record would improve
audit and recovery without replacing the current gate.

### 5. Evaluation as a first-class loop

Scorers and benchmarks are the most differentiated part of the specification.
They turn "the factory feels better" into a repeatable comparison:

- a scorer defines a rubric, labels, score range, sampling rate and judge
  configuration;
- a benchmark suite replays tasks pinned to exact commit SHAs across model or
  harness configurations;
- the scorer's judge is configured separately from production workers.

This is the highest-value idea for mstar-factory because QC is currently
per-plan and binary. It proves correctness, but it does not measure quality,
cost, latency or the effect of a process change across iterations.

### 6. Strict core with namespaced extensions

Core objects reject unknown keys; extension keys use an `x-` prefix. This is a
good compatibility discipline: a consumer can add vendor data without silently
changing core semantics. It is a candidate rule for any future export or import
surface, not a reason to add a second configuration system now.

### Mapping to mstar-factory

| Open Factory concept | mstar-factory current state | Assessment |
|---|---|---|
| `factory.yaml` | `.mstarc` declares layout; runtime state in `.mstar/store.db`; no portable factory manifest | Export-only view, not a new authority |
| Workers | Role identity plus PM Assignment; model/harness/runner chosen by host | Worker profiles worth adding later |
| Blueprint stages/transitions/gates | Phase gates, plan status machine, SDD and PM Acceptance | Stronger enforcement; missing a read-only graph view |
| Automations/webhooks | Issue mirror and manual dispatch; no declarative event intake | Optional, owner-gated |
| Runners | Local macOS/NSH plus CI; no runner manifest | Low urgency |
| Scorers | QC and review judgment; no sampling, rubric history or score store | Highest-value gap |
| Benchmarks | CI and E2E regression; no configuration matrix, pinned replay tasks or cost comparison | High-value, after scorers |
| Skills | Shared skills corpus with role-driven loading | Already aligned; worker-scoped skills are a possible refinement |
| `x-` extension rule | No equivalent in the current tracked/process boundary | Cheap to adopt in an export format |

### Recommendation

Adopt the evaluation loop first, and build a one-way export seam second. Do not
adopt Open Factory as the runtime or as a second lifecycle authority.

Priority order:

1. **Scorers and benchmarks as advisory evaluation.** Score completed plans and
   iterations from existing evidence; add a small replay suite pinned to commits.
   No automatic dispatch, no automatic merge, no plan-status mutation.
2. **Read-only factory export.** Project roles, gates, skills and evaluation
   definitions into an Open Factory-compatible shape. Validate against official
   schemas. The export is generated, not edited by hand.
3. **Worker profiles.** Make model, harness, runner and capability scope explicit
   enough to compare configurations. Derive them from existing role data.
4. **Gate result fields.** Add machine-readable outputs to existing acceptance
   decisions for audit and recovery.
5. **Event intake.** Consider GitHub/Linear/Slack triggers only after the first
   four items are stable; keep owner and PM gates authoritative.

### What not to copy

- Do not replace `.mstar` lifecycle state with `factory.yaml`. Open Factory has
  no claim, lease, worktree, review-thread, QC or merge-gate semantics.
- Do not let natural-language blueprint transitions decide merges, destructive
  actions or acceptance. They may suggest routing; existing gates decide.
- Do not adopt cloud runner, secret federation or multi-forge abstractions in the
  critical path. They solve a different runtime problem.
- Do not implement compatibility against `v0.1` while the examples disagree with
  the spec and no release tag exists.
- Do not add a second config source of truth. Any manifest must be generated
  from, or subordinate to, the existing role/store model.

### Compatibility seam

If the specification stabilizes:

1. Start with **one-way export** from mstar-factory to Open Factory documents.
2. Put mstar-specific data under `x-mstar`; never overload core fields.
3. Import only declarative workers, skills and blueprint/gate definitions.
   Never import automation execution rights.
4. Keep the adapter outside the lifecycle core; Open Factory types do not enter
   `.mstar` state.
5. Pin the supported spec version and validate exported documents against the
   official JSON Schemas in CI.
6. Treat examples as documentation, not as a conformance target, until the
   examples and spec versions agree.

### Research open questions

- Where should tracked evaluation definitions live, given the existing proposed
  `.mstar/factory.yaml` charter ADR and the `.mstar/**` ignore rule?
- Which judge model/harness and budget are acceptable for routine scoring?
- Should iteration close consume scores, or remain advisory for several
  iterations?
- What retention and redaction policy applies to scored conversation evidence?
- Which three replay tasks represent the factory's actual work without becoming
  a permanent benchmark treadmill?

### Research conclusion

Open Factory Spec validates the direction of a declarative, measurable software
factory. Its most transferable contribution is the evaluation loop, not its
file layout. A small advisory evaluation layer plus a future one-way export seam
captures the idea without making mstar-factory's lifecycle subordinate to an
unstable external format.
