# Morning Star · Guided Foreman onboarding reference (r2)

[Open the r2 interactive reference](index.html) locally. It runs completely offline under a strict `default-src 'none'` CSP with no external assets, installer, login flow, clipboard mutation or network requests. **Only the framed window (`<article id="window">`) is product UI.** The dashed `<aside>` preview panel, scene selector, simulated return trigger, simulated copy-failure toggle, reduced-motion checkbox and simulated timers exist strictly for inspection and must never ship in the desktop app.

The retired r3 static screenshots (`samples/welcome.png`, `samples/console.png`) have been removed rather than kept as current guidance. The historical [r2 visual study](r2/index.html) (an earlier pre-guided artwork trial) remains tracked as historical context for the pixel art only and is distinct from this guided onboarding `r2` contract.

## Intent and authority

First launch shows the inline `工厂引擎` selector (default `DSH ▾`; expanded option `DSH · DeepSeek Harness`, the only real shipped choice with no fake options) and starts automatically with concise, intent-based Chinese copy suited to a novice—no manual start button, no routine title descriptions, no default negative assurances and no developer diagnostic lists or console footer.

- **Adapter-owned rows & engine switching:** The UI renders arbitrary ordered requirement rows provided by the active engine adapter rather than treating `Node.js` or `DSH` as global prerequisites. `Node.js · 运行 DSH` → `DSH · 连接 Foreman` belong strictly to the DSH adapter. Selecting the already-active engine is idempotent; switching engines cancels and detaches the prior adapter and drops stale replies, prior checks and completion. The account step displays the selected engine and exposes `更换引擎`.
- **Decision authority:** [external-first onboarding trust boundaries](../../.agents/adr/implemented/architecture/2026-12-12-external-first-foreman-onboarding.md) plus [guided startup, engine selection and window lifecycle](../../.agents/adr/implemented/architecture/2026-12-13-guided-onboarding-startup-and-window-lifecycle.md) (confirmed `r2`, 2026-12-14).
- **Design references:** Ordered step rows and textual status lines credit pinned DesignMe **Step Loader** (`step-loader`) and **Status Pill** (`status-pill`) at commit `4af23ba27e97c8df09dd8acde2e8dd5f71e11771` as design references without claiming native implementation of upstream code.
- **Version lock:** `Node.js 24.23.0` (compatible range `^24.22.3 || >=26.13.1`) and `DSH 0.3.0-rc.1` (`packages/hub/src/release-lock.json`).

## Composition, sizing, copy, profile creation and close

- **Retained artwork & stages:** Keep the 360 × 142 edge-to-edge pixel factory skyline and worker (`image-rendering: pixelated`), Morning Star header signature, three-stage indicator (`1 环境` — `2 账号` — `3 完成`) and 64 × 64 Pet sprite. Light the factory windows and raise the sun only at confirmed stage-2 completion (`ready`, `hub`, `settings`). Hide the stage indicator once setup is complete (`hub`, `settings`). Never convey status through illustration or color alone.
- **Adaptive window sizing & manual resize:** Start at a `720 × 560` point minimum content area. Measure intrinsic content height and adjust window bounds via animated `setBounds` clamped to the active display work area (falling back to a single scroll container above the clamp) without resize loops. Deliberate manual resizing takes precedence over automatic fitting. Keep text readable, focus visible and the primary action reachable at both compact (`720 × 560`) and default sizes.
- **Motion & reduced motion:** Animate in-place row state transitions, inline guidance reveal, window-height fitting and live pending spinners only under `prefers-reduced-motion: no-preference`. Never fake progress with timers in production. Under `prefers-reduced-motion: reduce`, disable all animations and transitions across onboarding and Settings (`animated: false`, direct state cuts) while keeping textual labels and static marks complete.
- **Explicit configuration creation (`创建 Foreman 配置`):** Offered **only** when the dedicated Foreman configuration directory under existing `${dataDir}` is genuinely absent (`profile-missing`). Clicking it writes the bundled official configuration and verified plugin exclusively and rechecks before advancing—never auto-writing, overwriting or repairing existing, linked or unsafe entries (`profile-unsafe` refuses creation and preserves existing data).
- **Approved click-only command copy:** Production uses the owner-approved `clipboard: true` grant strictly to write the exact displayed command on explicit button press (`Clipboard.writeText`), showing accurate success or failure feedback, with zero clipboard reads.
- **Lifecycle return & separate external sign-in:** Application-level lifecycle transitions (not window key changes) drive the single automatic return recheck, and only when installation guidance (`missing-node`, `missing-both`, `missing-dsh`) was already visible before leaving and the user returns to that same state. When sign-in is required (`login`) or expired (`expired`), the account step displays the source-verified dedicated `HOME` + `DSH_HOME` + `workspace` `dsh web` command (using `<数据目录>` placeholder in reference copy—never bare `dsh web` and never a personal path) so the user manually opens DSH, confirms identity and authorizes in the browser account entry, and returns to click `检查账号` / `重新检查账号`. Source and isolated `--dump-config` checks confirm `profiles/web` coexists with the four-row `factory-brain` composition; live browser login is not claimed.
- **Stage-aware close & post-setup Settings:** Closing before completion (`stage 0`, `stage 1`, `ready`) exits the application together with the Pet. After completion (`hub`, `settings`), closing hides the Hub while keeping Pet, Dock and menu-bar entries active. Independent **Hub 设置** (app updates, fixed Factory Soft dark declaration and full scrollable DesignMe MIT licence) is reachable only from the completed Hub.

## Surface palette and typography

This reference reuses the Factory Soft Dark tokens in [`DESIGN.dark.md`](../../DESIGN.dark.md) (paired light contract in [`DESIGN.md`](../../DESIGN.md), verified against `apps/desktop/theme.json` by `pnpm --filter @mstar-factory/desktop design:check`):

| Role | Token | Dark value |
| --- | --- | --- |
| Window surface / raised inline card / selected | `background-100` / `background-200` / `background-300` | `#171b25` / `#202632` / `#223950` |
| Borders | `gray-400` / `gray-500` | `#2e323b` / `#454c5c` |
| Text (primary / secondary / metadata) | `gray-1000` / `gray-900` / `gray-800` | `#f4f7fb` / `#c4cede` / `#a5b2c8` |
| Primary action fill / ink | `blue-700` / `primary-ink` | `#a9d5ff` / `#11243d` |
| Focus / action warning / verified / uncertain | `focus` / `amber-700` / `positive` / `red-700` | `#ffcb91` / `#ffcb93` / `#90e1c5` / `#ff9c9c` |
| Radii | `sm` / `md` / `lg` / `full` | `12px` / `16px` / `22px` / `9999px` |

Primary action targets stay at least `50px` tall and interactive controls at least `44px` tall, with a visible `3px` warm focus ring (`#ffcb91`) on `:focus-visible`.

## Scene contract and machine-checked expectations

`index.html` embeds the single source of truth (`<script type="application/json" id="scenes">`) for all 21 guided `r2` states. [`fixtures/scenes.json`](fixtures/scenes.json) is derived directly from it (`node design-system/onboarding/validate.mjs --generate`), and `node design-system/onboarding/validate.mjs` proves exact parity plus all `r2` invariants.

| Scene | Stage | Required behavior |
| --- | --- | --- |
| `check-node` | 0 | Inline `工厂引擎` (`DSH ▾`); auto-started Node check (`working`), DSH `idle`; only `停止检查`. |
| `check-dsh` | 0 | Node ticked (`done`), DSH active (`working`); only `停止检查`. |
| `missing-node` | 0 | Node `action` (`缺少 Node.js`), DSH `idle`; inline guide with `open "https://nodejs.org/dist/v24.23.0/"` (`node-v24.23.0.pkg`), click-only exact copy with success/failure feedback, no `sudo`/self-diagnosis; `recheckOnReturn: true`. |
| `missing-both` | 0 | Both absent: stops at Node first without ticking Node; returning after Node install rechecks once and advances to `missing-dsh`. |
| `missing-dsh` | 0 | Node ticked immediately via independent compatible version proof (`nodeTickProof: "independent-node-version"`, never bare `found` or fake `runtimeId`); DSH inline guide with `npm install -g @deepseek-ai/dsh@0.3.0-rc.1`, no `sudo`; `recheckOnReturn: true`. |
| `unsupported-node` | 0 | Node `action` (`版本不适用`), DSH `idle`; explains impact on other projects using older Node; manual `重新检查` (`recheckOnReturn: false`). |
| `unsupported-dsh` | 0 | Node `done`, DSH `action` (`版本不适用`); explains overwrite impact in active Node prefix before `npm install -g @deepseek-ai/dsh@0.3.0-rc.1`; no `sudo`; manual `重新检查`. |
| `profile-missing` | 0 | Node `done`, DSH `action` (`缺少专用配置`); offers explicit `创建 Foreman 配置` (opt-in absent-only creation under `${dataDir}`, then rechecks) plus `重新检查`. |
| `profile-unsafe` | 0 | Node `done`, DSH `action` (`专用配置不可用`); refuses creation/overwrite/repair, preserves existing/linked/unsafe entries, offers `重新检查` only. |
| `timeout` | 0 | Node `done`, DSH `uncertain` (`检查超时`); routes to recovery copy rather than an install claim; no command. |
| `unverified` | 0 | Node `uncertain` (`待确认`), DSH `idle`; Node does not tick; routes to `重新检查` without an install command. |
| `stopped-node` / `stopped-dsh` | 0 | Bounded check cancelled cleanly; offers `重新检查` without side effects. |
| `env-passed` | 0 | Both DSH adapter rows `done` on verified paired runtime; advances to stage 1 (`继续确认账号`). |
| `login` | 1 | Shows active engine (`DSH · DeepSeek Harness`) and `更换引擎`; displays dedicated `HOME` + `DSH_HOME` + `workspace` `dsh web` sign-in guidance (never bare `dsh web` or personal paths) to confirm identity in the browser account UI, then separate explicit `检查账号`. |
| `checking-account` | 1 | Live one-shot account verification (`正在确认本次账号授权…`) with active engine and `更换引擎`; only `停止检查`. |
| `account-stopped` | 1 | Stopped account verification with active engine, `更换引擎` and `重新检查账号`; cached grants never pass. |
| `expired` | 1 | Expired authorization with active engine, `更换引擎`, dedicated `HOME` + `DSH_HOME` + `workspace` `dsh web` re-authorization guidance (never bare `dsh web` or personal paths) and `重新检查账号`. |
| `ready` | 2 | Confirmed environment + account pass (`litFactory: true`), `conversationReady: false`, `dispatchReady: false`; offers `完成设置`; closing still exits with Pet. |
| `hub` | 2 | Completed Hub (`litFactory: true`, stage indicator hidden); offers `重新检查` and independent `Hub 设置`; closing hides Hub (`hide-hub`). |
| `settings` | 2 | Independent post-setup `Hub 设置` with `返回 Hub`, app updates, fixed Factory Soft dark declaration and full scrollable DesignMe MIT notice (`hide-hub`). |

## Reviewing a change

1. Run `node design-system/onboarding/validate.mjs` to prove `fixtures/scenes.json` matches the embedded `index.html` source and satisfies all `r2` invariants (use `--generate` after updating scenes in `index.html`).
2. Open `design-system/onboarding/index.html` in a fresh, throwaway local browser context and inspect:
   - Inline `工厂引擎` selector (`DSH ▾` → single real option `DSH · DeepSeek Harness`, idempotent re-select, Escape/focus return) and account-stage active engine display + `更换引擎`;
   - `profile-missing` explicit `创建 Foreman 配置` → recheck flow vs. `profile-unsafe` preservation with no creation button;
   - Copy success and simulated copy failure feedback without clipboard reads;
   - Compact (`720 × 560`) and default/expanded layouts across inline guidance and Settings, stage-aware close (`quit-with-pet` vs. `hide-hub`), and reduced motion (`prefers-reduced-motion: reduce` + preview toggle).
3. Run `pnpm --filter @mstar-factory/desktop design:check`, `mstar design-md validate .`, `mstar lint .agents/specs --type specs --profile mstar`, `mstar lint .agents/adr --type adr --profile mstar` and `mstar compound validate .agents/knowledge/architecture-patterns/nsh-native-runtime-probe-boundaries.md`.
4. Never commit browser review captures or treat the HTML preview as proof of native runtime checks, real installation, real clipboard grants or live login.
