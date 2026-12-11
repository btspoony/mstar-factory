# Open Factory Spec evaluation research

Date: 2026-12-11
Status: research; read-only
Scope: `warpdotdev/open-factory-spec` and `warpdotdev/warp-factory-examples`
Audience: mstar-factory architecture and iteration planning

## Question

What should mstar-factory absorb from Open Factory Spec's model of a software
factory, without adopting its runtime, its configuration format as an execution
authority, or an unstable compatibility contract?

## Sources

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

## What the specification is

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

## Maturity evidence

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

## Concepts worth absorbing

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

## Mapping to mstar-factory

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

## Recommendation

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

## What not to copy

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

## Compatibility seam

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

## Open questions

- Where should tracked evaluation definitions live, given the existing proposed
  `.mstar/factory.yaml` charter ADR and the `.mstar/**` ignore rule?
- Which judge model/harness and budget are acceptable for routine scoring?
- Should iteration close consume scores, or remain advisory for several
  iterations?
- What retention and redaction policy applies to scored conversation evidence?
- Which three replay tasks represent the factory's actual work without becoming
  a permanent benchmark treadmill?

## Research conclusion

Open Factory Spec validates the direction of a declarative, measurable software
factory. Its most transferable contribution is the evaluation loop, not its
file layout. A small advisory evaluation layer plus a future one-way export seam
captures the idea without making mstar-factory's lifecycle subordinate to an
unstable external format.
