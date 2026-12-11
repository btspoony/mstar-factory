# AGENTS.md — .agents/ (harness layer)

- Path symbols. The values below are the **bootstrap default** layout — the paths
  this scaffold creates when the repository declares nothing; a `.mstarc` declaration
  overrides them (resolve the live values with `mstar path resolve`):
  {HARNESS_DIR} = .mstar/; {PLAN_DIR} = .mstar/plans/; {SDD_DIR} = .mstar/sdd/<plan-id>/;
  {ITERATION_DIR} = .mstar/iterations/; {KNOWLEDGE_DIR} = .agents/knowledge/;
  {SPECS_DIR} = .agents/specs/; {ADR_DIR} = .agents/adr/; {WORKFLOW_DIR} = .mstar/workflows/;
  {PROJECT_DIR} = .mstar/projects/ (SSOT: skills/mstar-conventions; .mstarc declares the layout).
- Process vs results: process artifacts (plans/, iterations/, sdd/, status.json, workflows/,
  projects/) stay under {HARNESS_DIR} and are gitignored; results (this file, {KNOWLEDGE_DIR},
  {SPECS_DIR}, {ADR_DIR}, `.agents/research/`) are tracked and shared across clones.
- Research records live under `.agents/research/<YYYY-MM-DD>/`; `docs/` is user-facing and
  carries no process or research records.
- Filesystem boundary: no new native filesystem module, member, `capabilities.fs` root, or
  path override may be added without explicit owner approval. A request must name the production
  consumer, why `fs/promises` and existing modules cannot serve it, the security/error contract,
  its test, and why it is not redundant with an existing path or module. Do not expand the FS
  surface pre-emptively.
- Done: only @project-manager may set Done; implementers set InReview.
