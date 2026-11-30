# ADR: Anti-Skip Audit decides from the test runner's structured report, base versus head

Status: proposed — decided, but no runner adapter exists yet and the configuration-diff guard is deliberately deferred to Phase 1
Date: 2026-12-01
Assumes: `proposed/architecture/2026-12-01-worktree-dependency-provisioning.md` (A-14) — a setup that fails closed is a precondition for a report that can be trusted

## Problem

The Anti-Skip Audit as drafted applies four regexes over added lines plus a `max_deleted_assertion_ratio = 0.25` threshold. It misfires on `skipif`, RxJS `.skip(`, legitimate `#[ignore]` benches and renames, while missing `it.only`, `test.todo`, commented-out tests, tautological assertions, deleted test files and `testMatch` changes. A gate that both cries wolf and lets real skips through trains the owner to ignore it, which turns the anti-fake-green guard into a liability.

Deterministic state must come from a protocol or an exit code, never from text a model or a regex reads off the diff; a regex over source lines is a guess about what the runner did, and the runner already reports what it did.

## Proposal

- The primary decision source is the test runner's structured report, compared between base and head: jest/vitest JSON reporter, `cargo test` JSON, `pytest --junitxml`.
- Any increase in `skipped` / `pending` / `ignored` / `todo` counts from base to head is red, regardless of language.
- A decrease in total `tests` is red unless it matches a test-file deletion the charter names.
- Phase 0 implements exactly this comparison and nothing else.
- The four regexes are demoted to auxiliary signals, scoped to test files, and never decide a gate on their own; they surface as review items alongside the report comparison.
- The configuration-surface diff guard — jest/vitest config, `Cargo.toml [test]`, `pytest.ini` / `pyproject.toml`, CI workflow files forcing owner review — is deferred to Phase 1. It is named here so the deferral has a home; Phase 0 does not ship it.
- The discipline that carries the verdict is the gate's own capture of both reports: base and head runs are produced by the gate process and stored in the cell evidence, not supplied by the agent.

## Alternatives considered

- **Regex as primary, human reviews false positives.** Rejected because it makes the human the filter, and a filter that is wrong often enough is switched off; it also misses the skips that matter most (`it.only`, deleted files, `testMatch` narrowing).
- **AST-level diff with tree-sitter counting skip/only calls.** Precise and language-aware, but one implementation per language and still blind to runner-level configuration. Rejected for Phase 0 as too much machinery for the first working gate; it remains available as a Phase 1 auxiliary if the regexes prove too noisy.
- **Ship the configuration-diff guard together with the report comparison in Phase 0.** Rejected because the guard needs a per-repository enumeration of configuration files; the comparison alone makes the main verdict work first.

## Acceptance criteria

- A head run with one more `skipped` than base is red, regardless of language.
- A head run with fewer total `tests` than base is red unless the charter names the deleted test file.
- Both base and head reports are captured by the gate process and stored in the cell evidence; a report supplied by the agent is not accepted.
- The regex signals never decide a gate on their own.

## Risks

- Not every target repository has a runner with structured output. Such repositories fall back to the auxiliary regex signals with that fact recorded in the gate evidence; the fallback is visible, not silent.
- Two full test runs per cell (base and head) cost time on large suites; the comparison needs both, and a cached base report is reused only when the base commit is unchanged.
- Deferring the configuration guard to Phase 1 leaves `testMatch` narrowing and config-level skips uncaught until then; the charter's named-deletion rule covers the deleted-file case only.
