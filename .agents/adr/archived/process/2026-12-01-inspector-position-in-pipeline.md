# ADR: Where mstar-inspector sits on the line

Status: implemented — retired/absorbed by mstar-harness
Archived: 2026-12-27 — push, PR and shipped-state handling moved to the external deterministic delivery workflow
Date: 2026-12-01
Depends on: proposed/architecture/2026-12-01-task-leader-git-write-and-commit-ownership.md

## Problem



## Decision

Factory no longer owns the proposed push_branch/open_pr patrol or hotline SHIPPED fallback. Delivery and merge evidence are handled by the external deterministic workflow and its authorized operator.

## Alternatives considered



## Consequences

No model or cell receives push credentials from this retired design, and SHIPPED cannot be inferred from narration or screen text.
