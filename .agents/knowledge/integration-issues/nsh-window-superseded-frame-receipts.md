---
module: apps/desktop/src/onboarding-window, apps/desktop/App.tsx
date: 2026-12-14
problem_type: integration_issue
category: integration-issues
severity: medium
symptoms:
  - The console window stops following its content after the first expansion during install; a later collapse or re-expand leaves it stuck at the previous height.
  - `policy()` answers `manual` for the rest of the window binding although no person dragged the frame.
  - A `boundsChange` arrives whose size equals an earlier, already superseded `setBounds` request, after a newer request was asked for.
  - After a work-area clamp moves the frame, a later content change keeps the clamped top edge instead of returning to the position the user chose.
root_cause: A programmatic `setBounds` is applied by the platform asynchronously, so an older request's settled frame can be reported after a newer request superseded it; matching reported bounds against only the newest target classifies that receipt as a person's resize and disables auto-fit.
resolution_type: code_fix
plan_id: 60-guided-onboarding
tags:
  - nsh
  - desktop-window
  - bounds-change
  - auto-fit
  - macos
  - onboarding
  - frame-receipt
  - work-area-clamp
related_components:
  - apps/desktop/src/onboarding-window.ts
  - apps/desktop/src/onboarding-window.test.ts
  - apps/desktop/App.tsx
---

# Guided onboarding auto-fit: track every outstanding frame request, not only the newest

## Problem

The guided-onboarding console window sizes itself to its measured content: `measureContent` reports a height, `fitRequest` turns it into a frame clamped to the display's work area, and `createOnboardingWindow` applies it with `setBounds`. The window content grows and shrinks during installation, guide collapse/re-expand and Settings navigation, so consecutive measurements can be only milliseconds apart while the platform is still animating an earlier frame.

NSH reports frame changes as `boundsChange` events carrying a `Bounds`. Those events are receipts for what the window did, not for the request that caused them, and they can arrive after a newer request replaced the earlier one. The module must tell the app's own outstanding request apart from a person resizing the window; getting that classification wrong disables auto-fit for the rest of the binding.

`nsh-native-runtime-probe-boundaries.md` covers native process discovery and capability probing; it does not cover window-event ordering.

## Symptoms

- After the first content expansion during install, collapsing or re-expanding the guide no longer changes the window height; it stays at the frame of a superseded request.
- `policy()` is `manual` even though the user never resized, and every later measurement and display change is ignored.
- The observed frames show a late receipt: a tall request (for example 1083 points) settles after a shorter one (925 points) was already asked for.
- The window keeps the top edge a work-area clamp gave it, so a later collapse does not return to the user's chosen position.
- Unit tests that apply `setBounds` synchronously stay green, because a synchronous fake never produces a superseded receipt.

## What Didn't Work

- **Matching reported bounds against the newest target only.** The newest request is the frame the window is heading to, not the only frame it can legitimately report. An older receipt then matches nothing, falls through to "different size, therefore the user", and pins `manual`.
- **Treating every non-newest `boundsChange` as a person's resize.** A real resize between two pending targets must still select manual sizing, but a superseded receipt is the app's own. Without a record of outstanding requests the two are indistinguishable.
- **Polling, timers or an expiry for stale requests.** A timer only guesses at platform latency, adds a callback that can fire after teardown, and still cannot distinguish a late receipt from a drag. A tolerance or a special case for the one observed height would hide the ordering defect instead of modelling it.
- **Suppressing motion on the first applied request to avoid the transient frame.** The window would then jump hard to the transient tall frame that is superseded milliseconds later, trading the reviewed no-initial-jump rule for a visible bounce.
- **Hard-coding title-bar chrome.** Platform chrome height differs per host; deriving it per call from `frame.height - contentBounds.height` keeps the policy independent of a fixture constant.

## Solution

Keep three separate facts in `apps/desktop/src/onboarding-window.ts`:

- `pending: FitRequest[]` — every frame asked for and not yet reported, oldest first.
- `settled: Bounds | null` — the frame the window reported last.
- `anchor: Point | null` — the top-left the user keeps, preserved across a work-area clamp.

A `boundsChange` whose size matches **any** pending entry is the app's own, including one a newer request overtook; it settles that request and drops every older entry. The window's opening report and an unchanged size are not resizes. Only a different, unrequested size selects `manual`.

```ts
// Before: only the newest target is remembered, so a late receipt for a
// superseded request reads as a person's resize.
if (target && sameSize(target.size, bounds.size)) return;
policy = "manual";
```

```ts
// After: a superseded request still belongs to the app; the receipt settles
// that request and every older one.
const passed = pending.findIndex((asked) => sameSize(asked.size, bounds.size));
if (passed !== -1) {
  settle(pending[passed].origin, bounds);
  pending.splice(0, passed + 1);
  return;
}
policy = "manual";
```

The supporting pieces, all in the same module:

- `fitRequest` keeps `anchor` as the origin, clamps it into `state.display.visibleBounds`, and never writes the clamped origin back to the anchor. It compares against `target ?? bounds` (newest pending request, else the reported frame) so a repeated measurement of the same height asks for nothing and a frame already in place is not re-requested.
- `settle(expected, bounds)` moves the anchor only when the frame arrived somewhere other than where it was asked to go. A receipt that landed on a request's origin leaves the user's anchor intact.
- The opening report consumes the first frame; a measurement buffered while `state()` was null is applied once the window shows instead of being dropped.
- `animated` is `animate && request.animated` with `request.animated = !motionReduced()`; reduced motion changes only that flag, never the policy.
- A `manual` policy makes `fit` return early, so later measurements and display changes leave the user's frame alone. No redundant `fit` follows the switch.

## Why This Works

`setBounds` is asynchronous: the platform applies the frame, animates it, and reports the result. When content is re-measured while an earlier frame is in flight, the earlier request still describes a frame the window will pass through and report. Tracking the whole outstanding set makes "this receipt is mine" a question about what was asked, not about what was asked last. A person's drag matches no outstanding size and differs from the settled size, so it remains the only input that selects manual sizing.

Separating the settled frame from the anchor removes the second defect: the settled frame answers "where is the window now" and must accept the clamped position, while the anchor answers "where does the user want it" and must survive the clamp. Conflating them makes the clamped top edge permanent and turns every later fit into a slow drift away from the user's choice.

Deriving chrome per call keeps the requested size in reported coordinates, so a frame is matched against the receipt that produced it regardless of the host's title-bar height.

## Prevention

- Drive the module's own tests from the observed native ordering, not from a synchronous fake alone: a delayed receipt for a superseded request, a receipt arriving before and after the first measurement, a real drag between two pending targets, reduced motion, and a display change whose refit receipts must not read as resizes. Assert the consumer contract (`policy()`, requested sizes, requested origins, `animated`), never module internals.
- Treat `pending`, `settled` and `anchor` as three facts with three owners. A change that lets `fitRequest` or `settle` collapse them should be treated as a design change, not a simplification.
- Keep the chrome measurement and the work-area clamp inside `fitRequest`, so the policy stays pure state plus geometry and no timer, poll or height literal is needed.
- **Remaining native limits, stated as limits:** receipts are matched by size alone, so a person's drag to exactly a pending height is consumed as the app's own (the height is the one the app wanted and the origin still comes from the frame, but the action is not recorded as `manual`); a matched receipt splices older pending entries, so a platform that reported the newer frame before the older one would leave the older report unmatched and select `manual`; and a platform-generated move reported at an unchanged size rewrites the anchor, so the frame can keep the platform's top rather than the user's across that tail. None of these is reachable as a wrong policy on the observed ordering, and none can be expired without the timers the policy forbids.
- Unit tests prove the policy's transitions, not the platform. AppKit delivery order, intermediate animation, the final origin and focus behaviour are only observable in an app-window-only native capture on the integrated head; a lock screen, a stale frame or a fixed-size probe is not evidence of production frame resizing.
