---
status: active
principles:
  - P6
subsystems:
  - hub-chief
  - project-mind
reconsider_trigger: "Owner explicitly changes the Factory isolation boundary away from per-project grouping."
source_type: owner-decision
---

# `1 Factory = 1 Project` Domain Model

## Ruling

The core domain unit is `1 Factory = 1 Project`, not `1 Factory = 1 Repo`. A single Factory may mount multiple repositories or directories and run multiple `orche` sessions that share the Factory Mind and Work Templates.

## Context

Real projects routinely span multiple repositories, workspaces, and concurrent orchestration sessions. Modeling a Factory as a single repo forces artificial fragmentation of project context, Work Templates (团队分工), and Foreman coordination.

## Counter-Example

Do not merge unrelated projects into one Factory merely because they share an author or dependency; separate projects keep separate Factory Minds, templates, and owner attention queues.

## Source

- Owner decision on the Factory domain model (2026-12-29).
