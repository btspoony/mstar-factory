# Morning Star · Guided Foreman onboarding reference (r3)

[Open the r3 interactive reference](index.html) locally. It runs completely offline under a strict `default-src 'none'` CSP with no external assets, installer, login flow, clipboard mutation or network requests. **Only the framed window (`<article id="window">`) is product UI.** The dashed `<aside>` preview panel, scene selector, simulated return trigger, simulated copy-failure toggle, reduced-motion checkbox and simulated timers exist strictly for inspection and must never ship in the desktop app.

The retired static screenshots (`samples/welcome.png`, `samples/console.png`) remain removed rather than kept as current guidance. The historical [r2 visual study](r2/index.html) (an earlier pre-guided artwork trial) stays tracked as historical context for the pixel art only and is distinct from this guided onboarding `r3` reference.

## Intent and brief-copy rules (r3 over confirmed r2 interactions)

Guided `r3` keeps every confirmed `r2` interaction, adapter boundary and capability limit intact while tightening user-facing copy and layout density:

- **Single heading, say each concept once:** One visible heading per stage with no default subtitles, no repeated guide headings/purpose paragraphs and no default negative assurances.
- **Compact engine affordance:** Show `工厂引擎 DSH ▾` inline on the environment stage (expanded option `DSH · DeepSeek Harness`, the only shipped choice with no fake options) and auto-start; show the active engine plus `更换引擎` on the account stage. Switching cancels and detaches the prior adapter and drops stale replies, prior checks and completion.
- **Passed rows without redundant text:** Show the `✓` mark on a pass and add a version (`v24.23.0`) only when it actually helps (such as `missing-dsh` or `unsupported-dsh`), never echoing `已通过` next to the tick or tick + version. Keep a concise purpose per row (`Node.js · 运行 DSH`, `DSH · 连接 Foreman`) and an accessible non-color status (`a11yStatus` / `.sr-only`).
- **One inline expander and one-line steps:** Expand guidance directly at the blocking row through its compact inline toggle (never a separate full-width `收起指引` row). Each step is **one action line** with no heading+description pair or duplicate explanation below the command box; preserve full verified commands, global-install scope (`全局安装 DSH`) and real replacement risk on version mismatches.
- **In-place copy feedback once:** Command copy switches `复制 → 已复制` in place only once (no duplicate success banner underneath) and displays a single concise error line on failure/unconfirmed writes, using owner-approved `clipboard: true` strictly for explicit click writes with zero clipboard reads.
- **Fixed primary footer & single scroller:** Keep the large manual action button (`≥ 50px`) fixed in the footer and allow at most **one** scroll container above it (`#scroll-body`) when constrained. Center control labels vertically (especially menus and copy buttons) and trim excess vertical whitespace rather than shrinking fonts or `≥ 44px` hit targets.
- **Authority & references:** Trust constraints and lifecycle stay governed by [external-first onboarding](../../.agents/adr/implemented/architecture/2026-12-12-external-first-foreman-onboarding.md) and [guided startup and window lifecycle](../../.agents/adr/implemented/architecture/2026-12-13-guided-onboarding-startup-and-window-lifecycle.md); ordered steps and textual status cite pinned DesignMe **Step Loader** (`step-loader`) and **Status Pill** (`status-pill`) at `4af23ba27e97c8df09dd8acde2e8dd5f71e11771` as design references without claiming native implementation of upstream code. Version lock: `Node.js 24.23.0` (`^24.22.3 || >=26.13.1`), `DSH 0.3.0-rc.1`.

## Surface palette and typography (frozen pre-Obsidian reference)

The `r3` onboarding reference is frozen on the pre-Obsidian **Factory Soft Dark** palette below; it is not re-themed to the current v0.5 **Obsidian Carbon** desktop tokens in [`DESIGN.dark.md`](../../DESIGN.dark.md) / [`DESIGN.md`](../../DESIGN.md) / `apps/desktop/theme.json` (checked by `pnpm --filter @mstar-factory/desktop design:check`). The token names and values in this table are historical reference values for this frozen prototype only and are no longer part of the current DESIGN token contract:

| Role | Frozen token | Frozen dark value |
| --- | --- | --- |
| Window surface / raised inline card / selected | `background-100` / `background-200` / `background-300` | `#171b25` / `#202632` / `#223950` |
| Borders | `gray-400` / `gray-500` | `#2e323b` / `#454c5c` |
| Text (primary / secondary / metadata) | `gray-1000` / `gray-900` / `gray-800` | `#f4f7fb` / `#c4cede` / `#a5b2c8` |
| Primary action fill / ink | `blue-700` / `primary-ink` | `#a9d5ff` / `#11243d` |
| Focus / action warning / verified / uncertain | `focus` / `amber-700` / `positive` / `red-700` | `#ffcb91` / `#ffcb93` / `#90e1c5` / `#ff9c9c` |
| Radii | `sm` / `md` / `lg` / `full` | `12px` / `16px` / `22px` / `9999px` |

## Scene contract and machine-checked expectations

`index.html` embeds the single source of truth (`<script type="application/json" id="scenes">`) for all 21 guided `r3` states. [`fixtures/scenes.json`](fixtures/scenes.json) is derived directly from it (`node design-system/onboarding/validate.mjs --generate`), and `node design-system/onboarding/validate.mjs` proves exact parity plus all `r3` brief-copy and `r2` interaction/safety invariants.

| Scene | Stage | Required behavior |
| --- | --- | --- |
| `check-node` | 0 | Inline `工厂引擎 DSH ▾`; auto-started Node check (`working`), DSH `idle`; only `停止检查`. |
| `check-dsh` | 0 | Node `done` (`✓`, no redundant `已通过`), DSH `working`; only `停止检查`. |
| `missing-node` | 0 | Node `action`, DSH `idle`; 3 one-line steps with `open "https://nodejs.org/dist/v24.23.0/"` (`node-v24.23.0.pkg`), in-place copy, no `sudo`/self-diagnosis; `recheckOnReturn: true`. |
| `missing-both` | 0 | Stops at Node first without ticking Node; returning after Node install rechecks once into `missing-dsh`. |
| `missing-dsh` | 0 | Node `done` (`✓` + `v24.23.0`, backed by `independent-node-version`); DSH 3 one-line steps clarifying `全局安装 DSH` with `npm install -g @deepseek-ai/dsh@0.3.0-rc.1`; `recheckOnReturn: true`. |
| `unsupported-node` | 0 | Node `action`; concise impact warning on global switch + manual `重新检查` (`recheckOnReturn: false`). |
| `unsupported-dsh` | 0 | Node `done` (`✓` + `v24.23.0`), DSH `action`; concise overwrite risk warning + `npm install -g @deepseek-ai/dsh@0.3.0-rc.1` + manual `重新检查`. |
| `profile-missing` | 0 | Node `done` (`✓`), DSH `action`; single concise line + explicit `创建 Foreman 配置` (absent-only under `${dataDir}`, then recheck) and `重新检查`. |
| `profile-unsafe` | 0 | Node `done` (`✓`), DSH `action`; single concise preservation line (refuses create/overwrite/repair), `重新检查` only. |
| `timeout` | 0 | Node `done` (`✓`), DSH `uncertain`; single recovery line (`重新检查`), no install command. |
| `unverified` | 0 | Node `uncertain`, DSH `idle`; Node does not tick; single recovery line (`重新检查`), no command. |
| `stopped-node` / `stopped-dsh` | 0 | Cleanly cancelled check; single concise retry line (`重新检查`). |
| `env-passed` | 0 | Both rows `done` (`✓`, no redundant `已通过`); advances to account (`继续确认账号`). |
| `login` | 1 | Active engine (`DSH`) + `更换引擎`; concise 3-step dedicated `HOME` + `DSH_HOME` + `workspace` `dsh web` guide (`<数据目录>` placeholder, never bare `dsh web` or personal paths) + `检查账号`. |
| `checking-account` | 1 | Live one-shot check (`正在确认账号授权…`) with `更换引擎`; only `停止检查`. |
| `account-stopped` | 1 | Concise stopped notice (`账号检查已停止。`) with `更换引擎` and `重新检查账号`. |
| `expired` | 1 | Concise 2-step expired dedicated `dsh web` re-authorization guide + `重新检查账号`. |
| `ready` | 2 | Concise ready line (`环境与账号已就绪。`), `litFactory: true`, `conversationReady: false`, `dispatchReady: false`; `完成设置`; closing still exits with Pet. |
| `hub` | 2 | Completed Hub (`已完成设置`, no default subtitle, stage indicator hidden); `重新检查` + `Hub 设置`; closing hides Hub (`hide-hub`). |
| `settings` | 2 | Post-setup `Hub 设置` with `返回 Hub`, app updates, fixed `晨星柔光 · 深色` and scrollable full DesignMe MIT licence (`hide-hub`). |

## Reviewing a change

1. Run `node design-system/onboarding/validate.mjs` to prove `fixtures/scenes.json` matches `index.html` and all 21 `r3` brief-copy + `r2` safety invariants (use `--generate` after editing scenes in `index.html`).
2. Open `design-system/onboarding/index.html` in a fresh, throwaway local browser context and verify:
   - Brief copy without repeated headings, `已通过` echoes next to `✓`, duplicate copy banners or standalone `收起指引` rows;
   - Vertical label centering on `工厂引擎 DSH ▾`, menu options, `更换引擎` and `复制`;
   - Fixed `50px` action footer with at most one scroll container (`#scroll-body`) when constrained, compact `720 × 560` and expanded `1280 × 900` layouts, `profile-missing` creation vs. `profile-unsafe` preservation, copy success/failure feedback, stage-aware close and reduced motion.
3. Run `pnpm --filter @mstar-factory/desktop design:check` and `mstar design-md validate .`.
4. Never commit review captures or treat the HTML reference as proof of native runtime checks, real installation, real clipboard grants or live login.
