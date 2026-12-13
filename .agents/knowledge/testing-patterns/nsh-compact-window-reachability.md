---
module: apps/desktop
problem_type: testing_pattern
category: testing-patterns
date: 2026-12-13
severity: medium
plan_id: 59-factory-soft
tags:
  - nsh
  - macos
  - scroll
  - overlays
  - onboarding
  - accessibility
applies_when:
  - A compact native view swaps scrollable destinations above a fixed footer
  - A non-activating overlay can cover controls in a second window
related_components:
  - apps/desktop/src/components/ReadinessHull.tsx
  - apps/desktop/src/components/PetDock.tsx
  - apps/desktop/App.test.tsx
---

# Test the visible action, not just its accessibility label

## Context

A button can be reachable by accessibility name while its lower corners disappear behind a fixed footer. A second, always-on-top window can cover the same button without changing the first window's layout or screenshot.

## Guidance

- Start at the minimum content size, not the outer frame. Inspect the complete action outline and the gap above the footer **before scrolling**. Drag a window corner inward and compare the resulting content bounds, not just the requested size.
- Scroll the drawer down before navigating to Settings. Check the heading and first row for clipping, then go back. Exercise both the setup and standalone shells. Give distinct destinations independent scroll containers, but preserve position when expanding text inside one destination.
- Compare the two windows in the same screen coordinates. Check initial overlay placement separately from user movement. A real drag must change the overlay origin without activating the console; a separate press must restore the same console destination. Test just outside the overlay against an app-owned control, never an unrelated window.

## Why This Matters

An isolated screenshot excludes sibling windows. Headless placement can also start with non-overlapping bounds even when native windows open on top of one another. A successful accessibility press proves neither visible clearance nor physical pointer routing.

## When to Apply

Use these checks when changing desktop window geometry, destination switching, or the worker hit target. The standalone update fixture exercises navigation, not production colors.

## Examples

**Before:** Opening Settings at the top of the drawer cannot expose an inherited scroll offset. Checking that the title exists cannot detect a clipped first row.

**After:** In `App.test.tsx`, scroll before switching, assert that both the heading and appearance row are fully visible, then exercise the return route in the non-onboarding consumer. Pair this regression with a native capture at 720 × 560 content points and a separate worker-window capture.
