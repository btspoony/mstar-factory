---
status: active
principles:
  - P5
subsystems:
  - desktop-shell
  - hub-chief
reconsider_trigger: "Owner directs a product-wide terminology rename in a new owner decision superseding OD-001 dec-3630a752-c82b-4438-bb89-14fed3b3c926."
source_type: owner-decision
---

# Use "驱动引擎" / Driving Engine Terminology in User-Facing Copy

## Ruling

All user-facing UI copy, onboarding strings, and Boss-view explanations must describe the underlying runtime/orchestration engine as "驱动引擎" (driving engine) rather than "大脑" (brain).

## Context

Owner decision `OD-001` (`dec-3630a752-c82b-4438-bb89-14fed3b3c926`) standardized product language to reflect what the component actually does — driving execution and coordination — without anthropomorphic "brain" phrasing that blurs authority with owner judgment.

## Counter-Example

Internal crate/module identifiers (such as `mindcore-nshm`) or historical ADR/receipt quotes do not need gratuitous renaming solely to remove "mind" or "brain" tokens from code symbols or immutable records.

## Source

- Owner decision `OD-001`, receipt `dec-3630a752-c82b-4438-bb89-14fed3b3c926` (2026-12-24).
