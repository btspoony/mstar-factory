# Morning Star · Guided Foreman onboarding reference (r1)

[Open the r1 interactive reference](index.html) locally. It runs completely offline under a strict `default-src 'none'` CSP with no external assets, installer, login flow, clipboard mutation or network requests. **Only the framed window (`<article id="window">`) is product UI.** The dashed `<aside>` preview panel, scene selector, simulated return trigger, reduced-motion checkbox and simulated timers exist strictly for inspection and must never ship in the desktop app.

The retired r3 static screenshots (`samples/welcome.png`, `samples/console.png`) have been removed rather than kept as current guidance. The [r2 visual study](r2/index.html) remains tracked as historical context for the pixel artwork only and is not a behavioral reference.

## Intent and authority

First launch opens directly into ordered automatic environment checks (`Node.js · 运行 DSH`, then `DSH · 连接 Foreman`) with concise, intent-based Chinese copy suited to a novice—no manual start button, no routine title descriptions, no default negative assurances and no developer diagnostic lists or console footer.

- **Decision authority:** [external-first onboarding trust boundaries](../../.agents/adr/implemented/architecture/2026-12-12-external-first-foreman-onboarding.md) (external installation, bounded native probe, single release lock, independent account proof and cold-launch containment) plus [guided startup and window lifecycle](../../.agents/adr/implemented/architecture/2026-12-13-guided-onboarding-startup-and-window-lifecycle.md) (automatic ordered startup, inline guidance, adaptive sizing, post-setup Settings boundary and stage-aware close).
- **Design references:** Ordered step rows and textual status lines credit pinned DesignMe **Step Loader** (`step-loader`) and **Status Pill** (`status-pill`) at commit `4af23ba27e97c8df09dd8acde2e8dd5f71e11771` as design references without claiming native implementation of upstream code.
- **Version lock:** `Node.js 24.23.0` (compatible range `^24.22.3 || >=26.13.1`) and `DSH 0.3.0-rc.1` (`packages/hub/src/release-lock.json`).

## Composition, sizing and motion

- **Retained artwork & stages:** Keep the 360 × 142 edge-to-edge pixel factory skyline and worker (`image-rendering: pixelated`), Morning Star header signature, three-stage indicator (`1 环境` — `2 账号` — `3 完成`) and 64 × 64 Pet sprite. Light the factory windows and raise the sun only at confirmed stage-2 completion (`ready`, `hub`, `settings`). Hide the stage indicator once setup is complete (`hub`, `settings`). Never convey status through illustration or color alone.
- **Adaptive window sizing & manual resize:** Start at a `720 × 560` point minimum content area. In the desktop shell, measure intrinsic content height and adjust window bounds via animated `setBounds` clamped to the active display work area (falling back to a single scroll container above the clamp) without resize loops. Deliberate manual resizing takes precedence over automatic fitting. Keep text readable, focus visible and the primary action reachable at both compact (`720 × 560`) and default sizes.
- **Motion & reduced motion:** Animate in-place row state transitions, inline guidance reveal, window-height fitting and live pending spinners only under `prefers-reduced-motion: no-preference`. Never fake progress with timers in production. Under `prefers-reduced-motion: reduce`, disable all animations and transitions across onboarding and Settings (`animated: false`, direct state cuts) while keeping textual labels and static marks complete.
- **Stage-aware close & post-setup Settings:** Closing the window before setup completes (`stage 0`, `stage 1`, `ready`) exits the application together with the Pet. After completion (`hub`, `settings`), closing hides the Hub while keeping the Pet, Dock and menu-bar entries active to restore it. Independent **Hub 设置** (app updates, fixed Factory Soft dark appearance declaration and scrollable full DesignMe MIT licence) is reachable only from the completed Hub and never during setup.

## Surface palette and typography

This reference reuses the Factory Soft Dark tokens defined in [`DESIGN.dark.md`](../../DESIGN.dark.md) (paired light contract in [`DESIGN.md`](../../DESIGN.md), checked against `apps/desktop/theme.json` by `pnpm --filter @mstar-factory/desktop design:check`):

| Role | Token | Dark value |
| --- | --- | --- |
| Window surface / raised inline card / selected | `background-100` / `background-200` / `background-300` | `#171b25` / `#202632` / `#223950` |
| Borders | `gray-400` / `gray-500` | `#2e323b` / `#454c5c` |
| Text (primary / secondary / metadata) | `gray-1000` / `gray-900` / `gray-800` | `#f4f7fb` / `#c4cede` / `#a5b2c8` |
| Primary action fill / ink | `blue-700` / `primary-ink` | `#a9d5ff` / `#11243d` |
| Focus / action warning / verified / uncertain | `focus` / `amber-700` / `positive` / `red-700` | `#ffcb91` / `#ffcb93` / `#90e1c5` / `#ff9c9c` |
| Radii | `sm` / `md` / `lg` / `full` | `12px` / `16px` / `22px` / `9999px` |

Keep primary action targets at least `50px` tall and interactive controls at least `44px` tall, with a visible `3px` warm focus ring (`#ffcb91`) on `:focus-visible`.

## Scene contract and machine-checked expectations

`index.html` embeds the single source of truth (`<script type="application/json" id="scenes">`) for all 20 guided states. [`fixtures/scenes.json`](fixtures/scenes.json) is derived directly from it (`node design-system/onboarding/validate.mjs --generate`), and `node design-system/onboarding/validate.mjs` proves exact parity plus all product invariants.

| Scene | Stage | Required behavior |
| --- | --- | --- |
| `check-node` | 0 | Auto-started Node check (`working`); DSH stays `idle` (`等待检查`); only `停止检查` is shown. |
| `check-dsh` | 0 | Node ticked (`done`, `已通过`); DSH active (`working`); only `停止检查` is shown. |
| `missing-node` | 0 | Node `action` (`缺少 Node.js`), DSH `idle`; inline install guide with `open "https://nodejs.org/dist/v24.23.0/"` (`node-v24.23.0.pkg`), no `sudo` or self-diagnosis; `recheckOnReturn: true`. |
| `missing-both` | 0 | Both absent: stops at Node first without ticking Node; shows only the applicable Node install step; returning after Node install rechecks once and advances to `missing-dsh`. |
| `missing-dsh` | 0 | Node ticked immediately via independent compatible version evidence (`nodeTickProof: "independent-node-version"`, never bare `found` or fake `runtimeId`); DSH inline install guide with `npm install -g @deepseek-ai/dsh@0.3.0-rc.1`, no `sudo`; `recheckOnReturn: true`. |
| `unsupported-node` | 0 | Node `action` (`版本不适用`), DSH `idle`; explains impact on other projects using older Node; no `sudo` or self-diagnosis; manual `重新检查` (`recheckOnReturn: false`). |
| `unsupported-dsh` | 0 | Node `done`, DSH `action` (`版本不适用`); explains overwrite impact in active Node prefix before offering `npm install -g @deepseek-ai/dsh@0.3.0-rc.1`; no `sudo`; manual `重新检查` (`recheckOnReturn: false`). |
| `profile` | 0 | Node `done`, DSH `action` (`需要专用配置`); explicitly distinguished from version mismatch; notes dedicated profile distribution channel is pending confirmation; no install command. |
| `timeout` | 0 | Node `done`, DSH `uncertain` (`检查超时`); routes to recovery copy rather than an install claim; no command. |
| `unverified` | 0 | Node `uncertain` (`待确认`), DSH `idle`; Node does not tick; routes to `重新检查` without an install command. |
| `stopped-node` / `stopped-dsh` | 0 | Bounded check cancelled cleanly; offers `重新检查` without side effects. |
| `env-passed` | 0 | Both rows `done` (`已通过`) on verified paired runtime; advances to stage 1 (`继续确认账号`). |
| `login` | 1 | Separate explicit account step (`检查账号`); notes dedicated isolated DSH sign-in channel is pending confirmation; reads no credentials. |
| `checking-account` | 1 | Live one-shot account verification (`正在确认本次账号授权…`); only `停止检查` is shown. |
| `account-stopped` / `expired` | 1 | Stopped or expired authorization recovery offering `重新检查账号`; cached grants never pass. |
| `ready` | 2 | Confirmed environment + account pass (`litFactory: true`), `conversationReady: false`, `dispatchReady: false`; offers `完成设置`; closing still exits with Pet until setup completes. |
| `hub` | 2 | Completed Hub (`litFactory: true`, stage indicator hidden); offers `重新检查` and independent `Hub 设置`; closing hides Hub (`hide-hub`). |
| `settings` | 2 | Independent post-setup `Hub 设置` with `返回 Hub`, app updates, fixed Factory Soft dark declaration and full scrollable DesignMe MIT notice (`hide-hub`). |

## Reviewing a change

1. Run `node design-system/onboarding/validate.mjs` to prove `fixtures/scenes.json` matches the embedded `index.html` source and satisfies all invariants (use `--generate` after updating scenes in `index.html`).
2. Open `design-system/onboarding/index.html` in a fresh, throwaway local browser context and inspect:
   - Compact (`720 × 560`) and default/expanded layouts with inline guidance open (`missing-dsh`, `missing-node`, `unsupported-dsh`, `timeout`, `profile`) and Settings (`settings`);
   - Focus ring visibility, keyboard toggle/copy feedback, absence of developer UI or pre-setup Settings, and stage-aware close simulation (`quit-with-pet` before completion vs. `hide-hub` after);
   - Reduced-motion mode (both via OS/emulated `prefers-reduced-motion: reduce` and the preview toggle) confirming instant transitions and static indicators.
3. Run `pnpm --filter @mstar-factory/desktop design:check` and `mstar design-md validate .` to verify `DESIGN.md`, `DESIGN.dark.md` and `apps/desktop/theme.json` stay in parity.
4. Never commit browser review captures or treat the HTML preview as proof of native runtime checks, real installation or live login.
