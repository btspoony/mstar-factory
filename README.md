# Morning Star Factory

Morning Star Factory 是一个运行在 macOS 上的本地多智能体工作台（原生 NSH 桌面应用，bundle ID 为 `dev.42ch.mstar-factory`），把本地项目仓库、驱动引擎会话、多机任务现场与记忆管理集中到一个桌面界面中。它适合同时跟踪多条开发产线、需要临时接管智能体终端会话并维护项目经验的开发者。首次使用请阅读[快速上手](docs/getting-started.md)，代码结构见[架构说明](docs/architecture.md)，打包与发布见[发布手册](docs/release.md)。

## 当前能力

- **macOS 原生桌面工作台**：基于 NSH（`nsh 0.12.0`）构建的原生应用，使用常规 Dock 激活策略（`LSMinimumSystemVersion` 为 `14.0`，非 `LSUIElement` 后台程序），带 Dock 图标与菜单栏入口，打包产物 `.app` 严格执行 2-Mach-O 白名单（仅含主程序 `MorningStarFactory` 与伴生 stdio MCP 二进制 `mstar-factory-mind`），不内嵌 Node、`dsh` 或 `hc` 二进制。
- **曜石黑主题与纯图标导航**：`apps/desktop/nsh.json` 声明 `appearance: "dark"` 并指定主题文件 `theme.json`，`theme.json` 仅承载 `cssVars` 令牌，桌面运行时采用其中的 Obsidian Carbon（界面显示「曜石黑」）深色配色（风格名「晨星柔光 · Factory Soft」，常量见 `apps/desktop/src/appearance.ts`），颜色令牌与 `DESIGN.md`、`DESIGN.dark.md` 由 `design-contract` 校验一致；左侧 `56px` 纯图标导航栏顶部渲染 `BrandMark`，提供「全局画布」「项目与仓库」「记忆与经验」「团队分工」「清单视图」五个主模块（「项目与仓库」打开「项目与关联目录」页面），底部固定桌宠开关与「偏好设置」。
- **多机实时画布、就地抽屉与列表侧预览**：全局画布按机器区域（本机 `zone-local`、其他机器 `zone-bg` 半透明区域）实时呈现产线节点与状态；顶栏项目切换器可把画布与 Hub 范围限定到「全部项目」或单个项目。点击节点或记忆入口在画布内滑出就地抽屉，保持当前画布上下文可见；「清单视图」以列表回退呈现待办与接管入口，点击「详情」在右侧打开检查器预览而不离开列表。
- **首次引导探测驱动引擎**：首次启动直接进入两步引导（「选择驱动引擎」到「就绪」），主窗口以 `800 × 560` 居中紧凑内容打开，完成后扩展到控制台工作尺寸；引导左栏含 `BrandMark` 与工厂场景，通过 `agents-hub-nshm` 发现本机外部编码智能体（26 项官方产品注册表，未检测到安装时展示精选 6 项并支持展开全部 26 项），发现后按精选优先顺序以最多 2 个并发探测已发现引擎、选中引擎优先探测；仅当选中引擎状态为「已就绪」时启用「进入工厂 →」。
- **Herdr（`hc`）会话观测、接管与交还**：原生模块 `factory-exec` 订阅 `hc events --json` 事件并管理工作节点；节点检查器以 L1 五要素摘要（身份、一句话结论、下一步动作、快捷出口与展开详情）呈现节点，待拍板时内联 L2 决策卡；展开详情可查看 `hc` 地址、变更文件与终端尾行，点击「我来亲自接手 · Herdr」可在 Herdr 中聚焦对应会话亲自处理，完成后点击「交还给团队」恢复自动处理。
- **本地项目与全局记忆**：基于 `mindcore-nshm` 提供 Hub 级全局记忆与各工厂项目记忆；「记忆与经验」页面和画布内记忆抽屉共用同一组件，支持按范围审阅「待确认候选」（「确认」保留或「忽略」丢弃）、查看「已生效偏好」以及「同步到其他项目」。
- **桌宠浮层与全局快捷键**：`64 × 64` 像素非激活桌宠浮层窗口（`overlay` 类型、`aboveDock` 层级）可切换显示，全局快捷键 `mod+alt+m` 唤起工作台主窗口、`mod+alt+p` 切换桌宠显示；首次引导完成前关闭主窗口退出应用，引导完成后关闭主窗口仅隐藏主界面，保留桌宠、Dock 与菜单栏入口。
- **签名更新与回滚保护**：客户端从 GitHub Releases `btspoony/mstar-factory` 读取 `latest.json` 并用 Ed25519 公钥验签；原生模块 `updater-native` 在 Hub 有活跃任务时推迟安装，安装前执行 `ditto` 备份并启动带回滚保护的辅助脚本，完整流程见 `apps/desktop/README.md` 与[发布手册](docs/release.md)。

## 环境要求

| 依赖 | 要求 | 说明 |
| --- | --- | --- |
| macOS | 14 及以上（Apple Silicon 或 Intel） | `apps/desktop/nsh.json` 中 `LSMinimumSystemVersion` 为 `14.0`；日常构建与发布目标为 `macos-15` runner |
| Node.js | `>=24.22.3` | 根 `package.json` 的 `engines.node`；CI 固定使用 `24.22.3` |
| pnpm | 与 Node 24 兼容的版本 | CI 通过 `pnpm/action-setup@v4` 固定 `12.21.0` |
| NSH | `nsh 0.12.0` | 本地 `nsh -V` 应报告 `0.12.0`；CI 通过 `.github/actions/install-nsh` 固定 `v0.12.0` |
| Rust 工具链 | 支持 Edition 2024 的稳定版 Rust 与 Cargo | `apps/desktop/ext/` 下四个本地原生 crate 均使用 `edition = "2024"`：三个 NSH 扩展 crate（`updater-native`、`mstar-store`、`factory-exec`）依赖 `nsh-core = "0.12.0"`，伴生 stdio MCP 二进制 `mstar-factory-mind` 独立构建并随包分发 |
| Git LFS | 需启用 LFS 拉取 | 应用图标 `apps/desktop/assets/app-icon.png` 受 Git LFS 跟踪，CI checkout 均开启 `lfs: true` |
| `hc` 与 Herdr | 可选 | 用于 Herdr 会话观测、接管与模板桥接；缺失时相关调用返回 `HC_NOT_INSTALLED`、`HERDR_UNAVAILABLE` 等命名错误码 |
| 外部驱动引擎 | 进入工作台前需至少一个就绪 | 由用户在系统内独立安装的编码智能体；引导会列出支持列表并探测本机安装情况 |

## 常用命令

以下命令默认在仓库根目录执行，首次先运行 `pnpm install --frozen-lockfile`。

| 命令 | 作用 |
| --- | --- |
| `pnpm dev:desktop` | 运行 `pnpm --filter @mstar-factory/desktop dev`（即 `nsh dev`），启动带热重载的桌面应用 |
| `pnpm typecheck` | 递归运行各包 `typecheck`（桌面端为 `nsh check` 并生成 `.nsh/` 声明，Hub 与 Node 为 `tsc --noEmit`），并检查 `tests/e2e` |
| `pnpm test` | 运行 `pnpm -r test`：Hub 与 Node 包执行 `vitest run`，桌面包执行 `nsh test` |
| `cd apps/desktop && nsh test src/single-process-hub.test.ts` | 在桌面目录运行指定的无头测试文件 |
| `cd apps/desktop && nsh test App.test.tsx --target macos` | 在 macOS 开发宿主机上运行真实 AppKit 目标下的桌面测试 |
| `cargo test --manifest-path apps/desktop/ext/mstar-store/Cargo.toml` | 运行指定本地原生 crate 的 Rust 测试；`factory-exec` 与 `updater-native` 同理 |
| `pnpm e2e` | 运行 `vitest run --config vitest.e2e.config.ts`（签名更新端到端测试，macOS 上测试在 `beforeAll` 中自动执行 `nsh package --target macos --sign -` ad-hoc 打包，首次构建耗时较长） |
| `pnpm lint` | 对 `packages`、`apps`、`tests` 运行 `oxlint` |
| `pnpm design:check` | 运行桌面 `design:check`（校验 `theme.json`、壳层令牌与 `DESIGN.md`/`DESIGN.dark.md` 一致性）、`design-system/sync-tokens-fixture.mjs --check`（Tier-2 令牌夹具同步检查）与 `pnpm design:ux`（UX 契约测试） |
| `cd apps/desktop && nsh package --target macos --sign -` | 本地构建 ad-hoc 签名的 `apps/desktop/.nsh/out/Morning Star Factory.app` |
| `pnpm exec vitest run tests/release` | 在本地运行发布清单签名、差分包与工作流门禁测试（需 `PATH` 中有 `nsh 0.12.0`） |
| `pnpm exec tsc --noEmit -p tests/release` | 对 `tests/release` 执行 TypeScript 静态检查 |

## 仓库目录

| 路径 | 内容 |
| --- | --- |
| `apps/desktop` | 桌面应用包 `@mstar-factory/desktop`：`App.tsx` 与 `src/`（壳层、组件、Hub 挂载与桥接）、`ext/`（本地 Rust 原生模块）、`probes/`、`nsh.json`、`theme.json` |
| `packages/hub` | 进程内 Hub 领域核心 `@mstar-factory/hub`：事件总线、存储、场景 IR、画布表面、Foreman 会话与意图、记忆与外部驱动引擎端口契约 |
| `packages/node` | 共享领域类型与工作区存储契约 `@mstar-factory/node`：工厂/单元领域模型、租约数据库、意图与告警日志、工厂工具边界 |
| `design-system` | UX 契约 `ux-contract.json`、校验脚本与测试、Tier-2 令牌夹具 `tokens.fixture.json`（由 `sync-tokens-fixture.mjs` 从 `DESIGN.md`/`DESIGN.dark.md` 派生并校验）、引导参考素材及第三方声明 |
| `tests/e2e` | 签名更新端到端测试 `signed-updater.e2e.ts` |
| `tests/release` | 发布清单/差分测试 `update-manifest.test.ts` 与工作流门禁测试 `release-workflow.test.ts` |
| `.github/workflows` | `ci.yml`（Pull Request 与 main 分支 Ubuntu 检查）、`macos.yml`（手动或每日 macOS 测试与 ad-hoc 打包）、`release.yml`（`v*` Tag 签名发布） |
| `DESIGN.md`、`DESIGN.dark.md` | 「晨星柔光 · Factory Soft」明暗主题设计规范（桌面运行时固定使用 `DESIGN.dark.md` 对应的曜石黑值，风格名来自 `apps/desktop/src/appearance.ts` 的 `STYLE_NAME`） |

## 文档导览

- [快速上手](docs/getting-started.md)：环境准备、开发启动、首次引导选引擎、管理项目与关联目录与日常工作台操作。
- [架构说明](docs/architecture.md)：Monorepo 分层、单进程嵌入式 Hub、五个原生扩展模块边界、`${dataDir}` 数据布局与最小权限模型。
- [发布手册](docs/release.md)：发布资产、Secret 隔离、Tag 发布门禁、本地校验与操作边界。
- 包级说明：桌面宿主见 [apps/desktop/README.md](apps/desktop/README.md)，Hub 领域核心见 [packages/hub/README.md](packages/hub/README.md)，UX 契约见 [design-system/README.md](design-system/README.md)。
