---
status: active
principles:
  - P4
  - P3
subsystems:
  - desktop-shell
  - hub-chief
  - project-mind
reconsider_trigger: "Owner explicitly authorizes deprecating a named core feature via a new owner decision receipt."
source_type: override
---

# Core Product Features Are Wired and Repaired, Never Cut

## Ruling

OpenUI dynamic canvas, Work Templates (团队分工), and Per-Factory Foreman are core product features. Unwired, partial, or broken flows in these features must be repaired as product defects — never proposed for removal or scope downgrade.

## Context

Owner decision `OD-002` (`dec-2ecb775b-9b54-409c-ae2c-5049d60b83eb`) overrode proposals to treat partially wired core surfaces as removable scope. Cutting core differentiators silently weakens the product instead of fixing the underlying wiring defect.

## Counter-Example

Confirmed zero-caller dead legacy code may still be pruned once callers, exports, and tests prove it is genuinely unused and unrelated to the core feature contract.

## Source

- Owner decision `OD-002`, receipt `dec-2ecb775b-9b54-409c-ae2c-5049d60b83eb` (2026-12-31).
