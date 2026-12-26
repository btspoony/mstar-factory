# ADR: Anti-Skip Audit decides from the test runner's structured report, base versus head

Status: implemented — retired/absorbed by mstar-harness
Archived: 2026-12-27 — structured runner evidence and harness review replace the unbuilt Factory anti-skip adapter
Date: 2026-12-01
Assumes: `a/architecture/2026-12-01-worktree-dependency-provisioning.md` (A-14) — a setup that fails closed is a precondition for a report that can be trusted

## Problem



## Decision

The proposed Factory Anti-Skip Audit adapter is retired. Test-runner evidence, deterministic checks and independent review carry the anti-fake-green duty; source regexes never decide acceptance alone.

## Alternatives considered



## Consequences

Repositories without structured reports need an explicit evidence limitation; deleted tests and configuration narrowing remain review responsibilities.
