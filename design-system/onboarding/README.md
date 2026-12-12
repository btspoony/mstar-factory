# Morning Star · Foreman onboarding

[Open the r3 interactive reference](index.html) locally. It has no external assets, installer, login flow or network requests. Use the scene picker to inspect 13 states. **Only the framed content is product UI.** Never ship the picker, replay control, simulated delays or automatic success.

![First launch](samples/welcome.png)

## Prerequisites

Run `git lfs install` once, then clone normally. This repository keeps the two tracked sample PNGs in Git LFS; a clone without LFS receives only pointers, so `samples/welcome.png` and `samples/console.png` will not render.

## Intent

Show the factory before asking for technical decisions. Give one clear next action. Keep environment details behind a disclosure. Tell the user what the next action opens, what it changes and when to return. Never imply that account authorization enables conversations or dispatch.

The [external setup decision](../../.agents/adr/implemented/architecture/2026-12-12-external-first-foreman-onboarding.md) governs r3. The user opens Terminal or DSH independently. The app shows instructions on request, then checks the result. The [r2 study](r2/index.html) is a historical visual study kept as text only: the installer and browser-login scenes remain as context for the artwork and are not a reference for behavior.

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

[`fixtures/scenes.json`](fixtures/scenes.json) is the machine-checked expectation for all 13 states; `node design-system/onboarding/validate.mjs` proves it against the inline copy in `index.html`.

| Scene | Required behavior |
|---|---|
| `start` | One primary action (`检查已有环境`), the current stage stays visible, and no technical checklist is exposed by default. |
| `check` | One indeterminate progress. `停止检查` is the only action; stopping invalidates late results and hiding the console must not restart or cancel the check. |
| `stopped` | Offer `重新检查`; the environment and any external login are unchanged. |
| `missing` | State that no usable environment was found; offer Terminal guidance, never an automatic install or global replacement. |
| `guide` | Keep the manual Terminal steps open in the disclosure; the only action is `重新检查`. |
| `mismatch` | Name the DSH profile mismatch and keep the daily version untouched; offer Terminal guidance. |
| `login` | Name the dedicated DSH profile before asking for `检查账号`; never show tokens, callback parameters or credentials. |
| `account` | One indeterminate progress with `停止检查` as the only action; no credential value is read. |
| `expired` | Offer `重新检查账号`; a cached grant is not evidence. |
| `pending` | Distinguish missing evidence from a known missing tool, offer `重新检查`, and never light the factory from a cached result. |
| `unavailable` | Say the terminal result proves nothing about the app; offer Terminal guidance. |
| `ok` | Require authoritative confirmation for the current attempt; offer `完成设置`; conversation and dispatch stay closed. |
| `finish` | Offer `重新检查`; conversation and dispatch stay explicitly closed; a stale result cannot turn the lights on. |

Use a 320 ms entrance with at most 6 px vertical travel and 150 ms button feedback. Respect reduced motion. Keep focus on a visible action after transitions, label the current step, and announce status changes politely without reading every progress update. Use text as well as color; never disable the only path to instructions.

## Reviewing a change

Open `index.html` in a fresh local browser context with reduced motion. Inspect the welcome and console layouts at 790 × 712 and 720 × 560, the compact layout at 390 × 844, and the `mismatch`, `login`, `pending` and `ok` scenes at 790 × 712. Inspect the hero, headline wrapping, action visibility, focus order, cancellation, retry and the completion cue. Compare the native console separately. Do not commit review captures: only `samples/welcome.png` and `samples/console.png` are tracked. Run `node design-system/onboarding/validate.mjs` to prove `fixtures/scenes.json` matches the inline states. Prototype images are visual references, never proof of a successful environment check or authorization.
