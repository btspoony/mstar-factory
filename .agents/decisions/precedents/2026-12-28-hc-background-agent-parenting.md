---
status: active
principles:
  - P6
subsystems:
  - native-boundary
  - release-governance
reconsider_trigger: "herdr-core (hc) changes parent-attachment semantics or Owner approves a new detached-agent supervision contract."
source_type: owner-decision
---

# Background `hc` Agents Must Stay Parent-Attached

## Ruling

Background agents launched via `hc run --bg` must stay parent-attached. Never pass `--no-parent`. When a task explicitly requires surviving past its parent's exit, use `--outlive-parent` instead.

## Context

`hc` owns terminal and agent process truth. Passing `--no-parent` breaks parent supervision and ownership tracking, leaving orphaned background processes that are difficult to audit or clean up reliably.

## Counter-Example

A long-running supervised session explicitly designed to persist across parent exit may pass `--outlive-parent` with documented ownership and shutdown expectations.

## Source

- Owner decision on `hc` background agent parenting (2026-12-28).
