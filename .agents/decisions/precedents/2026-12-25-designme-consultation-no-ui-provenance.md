---
status: active
principles:
  - P5
  - P1
subsystems:
  - design-system
  - desktop-shell
reconsider_trigger: "Legal notice requirements change, adapted DesignMe source is completely removed, or Owner approves an explicit UI attribution surface."
source_type: owner-decision
sync_commit: "7424a7a5fc39d0689bde02c43ce8bda07eb9c7d8"
covered_paths:
  - "design-system/THIRD-PARTY-NOTICES.md"
---

# DesignMe Consultation Allowed; Zero UI Provenance Copy; Preserve MIT Notice

## Ruling

Component design for Factory Soft surfaces may consult `designme.dev` within Factory-owned implementation boundaries, but product UI copy must never mention `designme.dev` or display "inspired by" / "designed with DesignMe" provenance copy. Whenever adapted DesignMe MIT source ships, the packaged application's third-party notices entry point and `nsh/bundle.nshc` must preserve the complete DesignMe MIT notice and `Copyright (c) 2026 DesignMe` line.

## Context

DesignMe is a reference input recorded in repository documentation (`design-system/THIRD-PARTY-NOTICES.md`), not an upstream package, runtime, or product brand. Keeping provenance in repo records keeps product UI clean while honoring the MIT distribution license.

## Boundaries

- Use Factory-owned tokens, markup, and markers only; never install DesignMe packages, scripts, or runtime code.
- Never copy non-MIT assets (brand marks, country flags, photos, headshots, interface fonts, site icons, sounds, templates, wall imagery, or thumbnails).
- Never surface `designme.dev` or "inspired by" provenance copy in product UI.
- Preserve full MIT notice and `Copyright (c) 2026 DesignMe` in packaged third-party notices and `nsh/bundle.nshc` (shipping adapted code without it is a release blocker).

## Counter-Example

Do not strip `Copyright (c) 2026 DesignMe` or the MIT license text from `design-system/THIRD-PARTY-NOTICES.md`, packaged notices, or `nsh/bundle.nshc` in an attempt to remove UI provenance copy.

## Source

- `design-system/THIRD-PARTY-NOTICES.md` (2026-12-25).
