# ADR: Worktree dependency provisioning — per-worktree install, fail-closed setup

Status: implemented — retired/absorbed by mstar-harness
Archived: 2026-12-27 — dependency installation moved out of the Factory worktree provisioner into repository-owned setup
Date: 2026-12-01

## Problem



## Decision

Factory no longer provisions per-worktree dependency installs, APFS clones, .worktreeinclude copies or setup-command execution. Mounted repositories own their dependency setup; Factory verifies only the Git ignore and worktree boundaries it needs.

## Alternatives considered



## Consequences

A repository with broken dependencies fails in its own setup or gate rather than receiving a Factory-managed install.
