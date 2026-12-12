# Morning Star · Foreman onboarding

[Open the r3 interactive reference](index.html) locally. It has no external assets, installer, login flow or network requests. Use the scene picker to inspect 13 states. **Only the framed content is product UI.** Never ship the picker, replay control, simulated delays or automatic success.

![First launch](samples/welcome.png)

## Intent

Show the factory before asking for technical decisions. Give one clear next action. Keep environment details behind a disclosure. Tell the user what the next action opens, what it changes and when to return. Never imply that account authorization enables conversations or dispatch.

The [external setup decision](../../.agents/adr/proposed/architecture/2026-12-12-external-first-foreman-onboarding.md) governs r3. The user opens Terminal or DSH independently. The app shows instructions on request, then checks the result. The [r2 study](r2/index.html) and its [sample](r2/samples/welcome.png) are a historical visual study: the installer and browser-login scenes remain only as context for the artwork and are not a reference for behavior.

## Composition

- Use one surface with edge-to-edge pixel art, the Morning Star signature, an ordered three-stage indicator, one heading, one short explanation, an optional recovery message, one disclosure and the action area. Stages are status, not tabs.
- The reference panel is at most 630 px wide. Its 360 × 142 source artwork uses nearest-neighbor scaling, centered horizontally with a 62% vertical focal point. Keep the yellow helmet, morning star and factory skyline legible. Light the windows and raise the sun only at confirmed completion. Never convey status through the illustration alone.
- At full size use 42 px side insets and 27/34 px top/bottom content padding. Below 520 px use 22 px insets; below 358 px use 18 px and remove stage connectors. Keep the action at least 50 px high and other targets at least 44 px.
- In the [720 × 560 console](samples/console.png), crop the sky to 176 px and use 30 px side insets. Keep the primary action visible at default text size. Let expanded help or larger text scroll without clipping controls.

## Surface palette and typography

These values describe the dark onboarding surface only. [Conversation tokens](../../DESIGN.md) and [their dark variant](../../DESIGN.dark.md) remain scoped to conversation. Do not recolor unrelated windows.

| Role | Reference |
|---|---|
| Surround / panel | `#0c131f` with `#1b2d48` ambient light / `#171b25` |
| Heading / body / secondary | `#f4f7fb` / `#b4bece` / `#b1bdcf` |
| Primary fill / text / hover | `#a9d5ff` / `#11243d` / `#c4e4ff` |
| Focus / recovery | 3 px `#ffcb91`, 3 px offset / `#ffcb93` plus explanatory text |
| Corners | Panel 26 px, compact 20 px, controls 12 px |
| Type | Platform system sans, PingFang SC for Chinese; heading 24–30 px at 1.35; body 15 px at 1.65; stage and help 13 px; primary action 16 px semibold |

## State and interaction rules

| Reference | Required behavior |
|---|---|
| [Compact welcome](samples/compact.png) | Keep one primary action, readable copy and the current stage. Do not expose technical checklists by default. |
| Checking | Show indeterminate progress for one active check. Stopping it invalidates late results; hiding the console must not restart or cancel it. |
| [Incompatible tools](samples/mismatch.png) | Explain which tool needs attention. Offer Terminal guidance, never an automatic install or global replacement. |
| [External authorization](samples/login.png) | Name the dedicated DSH profile before asking for an account recheck. Never show tokens, callback parameters or credentials. |
| [Previous success](samples/pending.png) | Distinguish lack of evidence from a known missing tool. Offer a fresh check. Never light the factory from a cached result. |
| [Confirmed result](samples/ok.png) | Require authoritative confirmation for the current attempt. Pending, cancelled, expired and unknown outcomes are not success. A stale result cannot turn the lights on. |

Use a 320 ms entrance with at most 6 px vertical travel and 150 ms button feedback. Respect reduced motion. Keep focus on a visible action after transitions, label the current step, and announce status changes politely without reading every progress update. Use text as well as color; never disable the only path to instructions.

## Reviewing a change

Open `index.html` in a fresh local browser context with reduced motion. Capture the welcome, console and compact layouts at 790 × 712, 720 × 560 and 390 × 844 respectively. Select `mismatch`, `login`, `pending` and `ok` at 790 × 712. Inspect the hero, headline wrapping, action visibility, focus order, cancellation, retry and the completion cue. Compare the native console separately. Prototype images are visual references, never proof of a successful environment check or authorization.
