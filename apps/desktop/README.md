# apps/desktop

`@mstar-factory/desktop` 是 Morning Star Factory 的 macOS NSH TSX 桌面宿主。应用采用单进程内嵌 Hub 结构，在同一进程内运行工作台主窗口、`64 × 64` 桌宠浮层窗口、菜单栏图标与 Dock 图标，并注册全局快捷键与开机启动项。Hub 领域核心、驱动引擎适配与原生扩展的边界见 [架构说明](../../docs/architecture.md)，发布与打包签名流程见 [发布手册](../../docs/release.md)。

## 窗口、生命周期与权限边界

- 主窗口：`App.tsx` 中的 `console` 窗口，最小内容尺寸 `720 × 560`；`src/onboarding-window.ts` 按阶段设置内容尺寸——引导阶段 `ONBOARDING_CONTENT` 为 `800 × 560`，控制台阶段 `CONSOLE_CONTENT` 为 `1360 × 860`，`fitRequest()` 在当前显示器工作区内夹取并居中。窗口以解析后的阶段尺寸打开（已保存偏好时直接按控制台尺寸打开，不闪现引导尺寸）；用户手动调整尺寸后保持手动尺寸直到下一次阶段切换；阶段切换有过渡动画，系统开启减弱动态效果时关闭动画。引导完成前关闭主窗口会退出整个应用并一并关闭桌宠；引导完成后关闭主窗口仅隐藏窗口，Dock 图标、菜单栏「打开控制台」、桌宠点击与全局快捷键 `mod+alt+m` 均可重新唤起控制台。
- 桌宠浮层：`pet` 窗口，`kind="overlay"`，尺寸 `64 × 64`，`pointerEvents="box-none"`，由 `src/components/PetDock.tsx` 渲染。首次出现且用户尚未交互前，应用会把它移到当前屏幕的空白角落一次。全局快捷键 `mod+alt+p` 切换浮层显隐且不改变焦点；点击桌宠浮层会唤起控制台、展开 Hub Assistant 面板并高亮首个待处理的 L2 决策卡，点击菜单栏「打开控制台」则仅唤起并前置控制台主窗口。
- 菜单栏与开机启动：菜单栏菜单由 `App.tsx` 设置，包含「打开控制台」、引导完成后的「检查更新」与「退出」。`src/login.ts` 与 `src/readiness.ts` 维护开机启动状态（`pending`、`applying`、`on`、`off`、`unavailable`）与对应中文文案。`src/shortcut.ts` 以 `pending`、`registered`、`unavailable` 三态记录快捷键真实注册结果，超时（`3000 ms`）后若系统迟到应答仍以真实结果覆盖。
- 应用身份与窗口上限：`nsh.json` 声明最低系统版本 macOS 14.0（`LSMinimumSystemVersion` 为 `14.0`）、`macos.activationPolicy` 为 `"regular"`、`application.quitMode` 为 `"explicit"`、图标 `assets/app-icon.png`、固定暗色外观 `appearance: "dark"` 与主题文件 `theme.json`。`windows` 授权允许 `normal` 与 `overlay` 两类窗口、`normal` 与 `aboveDock` 层级，`max` 为 `2`。
- 最小权限能力：`capabilities.fs` 的读写范围仅为 `${dataDir}`，`capabilities.openUrl` 限 `http` 与 `https` 协议，`capabilities.clipboard` 为 `true`（仅用于显式命令复制写入）。打包生成的 `capabilities.json` 中 `process`（`execute`、`exit`、`env`）与 `network`（`hosts`、`http`）保持空授权，且不含 `homeDir` 权限；外部进程启动、网络通信与仓库外文件访问由原生扩展模块承担。

## 工作台壳层、曜石黑主题与引导

完成驱动引擎选择后，主窗口挂载 `src/components/ForemanConsole.tsx` 工作台壳层，整体使用 Obsidian Carbon（曜石黑）暗色令牌：

- 顶栏：`ForemanConsole` 的 `workbench-topbar` 左侧为项目切换器（`project-switcher`，菜单含「全部项目」与各项目），切换后画布与 Hub 面板范围跟随所选项目；其后显示当前模块标题与「N 台设备 · M 项进行」摘要。右侧提供「显示详情」开关（`detail-mode-toggle`）、「+ 新建项目」与助手面板开关。
- 左侧导航：`src/components/WorkbenchRail.tsx` 实现 `56px` 宽的纯图标导航栏（`w-[56px]`，顶部渲染 32px `BrandMark`，图标悬停显示中文 Tooltip，当前项带左侧强调条）。上部 5 个主模块依次为 `canvas`（全局画布）、`repos`（项目与仓库，打开「项目与关联目录」页面）、`memory`（记忆与经验）、`team`（团队分工）与 `list`（清单视图）；底部固定 `pet`（桌宠开关）与 `settings`（偏好设置）。`canvas` 图标角标显示待处理决策数，`memory` 图标角标显示待审记忆候选数。
- 主区与抽屉：画布视图由场景渲染器（`SceneRenderer` 的 `factory-soft-dashboard` 入口）渲染 `packages/hub` 编译出的场景模型；节点详情与接管交还在 `NodeInspectorDrawer` 中完成——L1 简报按五要素（身份、一句话结论、下一步动作、快捷出口、展开详情）组织，待拍板时内联零预选的 L2 决策卡，技术细节在「展开详情」（L2）中查看。其他视图分别挂载 `RepoMountPanel`（「项目与关联目录」页，按项目分组管理关联目录并支持「+ 新开工头」草稿）、`MemoryPanel`、`WorkTemplatesView`（4 张角色卡在 L1 选择驱动引擎，执行席位卡内折叠 12 个专业席位的 3 列覆写网格，含「任务自动路由」）、`ListFallbackView`（点「详情」在右侧 `372px` 检查器预览中打开且保持列表视图，窄窗口改为卡片行）与 `HubSettingsView`（统一 `760px` 居中分组页；`settingsOpen()` 现在路由到壳内 `settings` 视图，不再挂载全屏 `ReadinessHull`）。工作台还挂载 `HubAssistantPanel`、`ModelDrawer`（四档模型目录，提供「跟随引擎默认」选项与读取失败时的「重试」按钮）、`ContextHandoffModal`（简洁模式逐段概览，详情模式展开四段上下文与 0.6E 异步交接头）与 `EngineSwitcher`（复用 `800 × 560` 的居中覆盖卡片）。共享原语位于 `src/components/ui-primitives.tsx`（`cachedPath`、`MiniIcon`、`DecorativeGlyph`、`SectionLabel`、`SettingsSection`、`SettingsRow`、`SegmentedTabs`、`ToggleRow`、`DisclosureButton`），供设置页、二级模块、引导与检查器共用。
- 主题与外观令牌：[theme.json](theme.json) 承载运行时 CSS 变量，`dark` 配色为中性碳黑系（`canvas-bg` 为 `#090a0d`，`chrome-bg` 为 `#0d0e12`，`surface` 为 `#121318`，`accent` 为 `#a9d5ff` 且仅用于高亮焦点）。`src/appearance.ts` 的 `STYLE_NAME` 为 `晨星柔光 · Factory Soft`：统一偏好设置页的「外观」一行显示该风格名与固定「深色」标签，页面底部经 `AppearanceSettings` 导出的 `LicenseNotice` 展示「第三方许可 · DesignMe MIT」与 `DESIGNME_LICENSE` 内置 MIT 许可全文。固定暗色由 `nsh.json` 的 `appearance: "dark"` 指定，壳层不提供明暗切换，也不存储外观偏好。`src/design-contract.ts` 校验 `theme.json`、壳层令牌类名与仓库根目录 [DESIGN.md](../../DESIGN.md)、[DESIGN.dark.md](../../DESIGN.dark.md) 的一致性，由 `pnpm design:check` 执行。
- 首次引导：未读取到 `${dataDir}/preferences.json` 中已保存的驱动引擎时，主窗口以 `800 × 560` 居中紧凑内容打开 `OnboardingView`，按「选择驱动引擎」与「就绪」两步展示；左栏渲染 `BrandMark`、工厂场景、步骤与详情，右栏为按组排列的两列引擎卡片。适配层通过 `AgentsHub.open()` 打开 `agents-hub-nshm` 客户端并调用 `discover()` 发现外部安装的编码智能体，产品官方名称与协议标签取自 `src/agents-hub-catalog.ts`（`AGENT_CATALOG` 映射 `agents-hub` 的 `harnessCatalog()`，共 26 项注册项；`POPULAR_ENTRIES` 为 6 项精选）。发现后按精选优先顺序排队，对已发现引擎以最多 2 个并发调用 `probeFor(runtime, "agentic")` 探测，选中引擎移至队首优先探测；重新扫描会重建队列。每行状态文案为「已就绪」「待检测」「检查中」「需登录」「未通过信任」「探测失败」，恢复指引内联显示且保留其他引擎可点击；未发现已安装引擎时展示精选 6 项与可展开的「查看全部 26 个支持列表」。仅当所选引擎就绪时「进入工厂 →」可用。
- 驱动引擎切换与偏好：引导完成后，统一偏好设置页的「驱动引擎」行与 `EngineSwitcher` 提供「更换驱动引擎」入口；`EngineSwitcher` 在控制台内以复用 `ONBOARDING_CONTENT`（`800 × 560`）的居中覆盖卡片呈现，重新扫描并按最多 2 个并发探测本机引擎，仅当所选引擎就绪时允许「确认应用」，并提示「切换不会中断正在执行的任务」。`src/preferences.ts` 将选中的驱动引擎与模型偏好写入 `${dataDir}/preferences.json`（无数据目录的无头测试宿主使用 NSH 键值存储作为替代），模型目录与运行时模型由 `src/model-catalog.ts` 和端口方法读取。厂商账号凭证由外部驱动引擎与原生模块管理，应用界面只展示官方产品名称与状态文案。`src/shortcut.ts` 的快捷键状态独立记录，不与 Hub 连接状态混同。

## 五个原生扩展

[nsh.json](nsh.json) 的 `dependencies` 声明 5 个原生扩展模块：3 个为仓库内本地 crate（`path` 依赖），2 个来自 crates.io（`version` 依赖，另启用 `agents-hub-nshm` 的 `all-drivers` feature）。`mindcore-nshm` 与 `agents-hub-nshm` 的精确版本、锁文件校验和与 TS 模块名以 [nsh.json](nsh.json) 和 [nsh.lock](nsh.lock) 为准，本文不固定具体小版本号。这 5 个模块最终静态链接进主可执行文件 `MorningStarFactory`。此外，`ext/mstar-factory-mind` 为第 4 个本地 Rust crate，作为独立伴生 stdio MCP 二进制随包拷贝至 `Contents/MacOS/mstar-factory-mind`（严格 2-Mach-O 白名单）。

| `nsh.json` 键名 | 来源 | TS 侧引用与封装位置 | 职责与边界 |
| --- | --- | --- | --- |
| `updater-native` | 本地 `ext/updater-native` | `nativeModule("updater-native")`，封装于 `src/updater.ts` | 整包更新原生协调器 `Updater` 单元模块：发布版本锁、活跃工作推迟门禁、备份与标记写入、回滚脚本辅助进程监督、健康确认、撤回与结算；全部方法返回 JSON 字符串，耗时操作经 `tokio::task::spawn_blocking` 离开引擎线程。 |
| `mstar-store` | 本地 `ext/mstar-store` | 静态导入 `import { Bindings } from "mstar-store"`，封装于 `src/store-nsh.ts` | bundled SQLite（`rusqlite`）的薄同步绑定，提供 `prepare`/`get`/`all`/`run`/`exec` 接口；表结构与迁移由 TypeScript 模块管理，同步调用在引擎线程执行，固定参数上限之外的参数会被 `src/store-nsh.ts` 拒绝。 |
| `agents-hub-nshm` | crates.io（`features: ["all-drivers"]`） | 导入模块名 `agents-hub`（如 `import { AgentsHub } from "agents-hub"`），封装于 `src/agents-hub-engine.ts` 与 `src/agents-hub-brain.ts` | 外部驱动引擎适配底座，负责运行时发现、探测、模型目录、会话开启与流式数据收发；子进程、认证与驱动差异由原生模块封装，TS 壳层保持空的进程与网络授权。 |
| `factory-exec` | 本地 `ext/factory-exec` | `nativeModule("factory-exec")`，封装于 `src/factory-exec.ts` | 本地 Git 仓库不透明句柄挂载与校验、锚定 worktree 创建与读取、`hc` worker 管理（封闭标签集）、`hc` 事件订阅与 Herdr 窗口聚焦；不开放通用 shell 执行或任意路径读写，返回 `{ ok: true, value }` 或 `{ ok: false, code }` 信封，错误码限定在 `FACTORY_EXEC_CODES` 的 20 个命名码内。 |
| `mindcore-nshm` | crates.io | 导入模块名 `mindcore`（如 `import { MindcoreClient } from "mindcore"`），封装于 `src/mindcore-bridge.ts` | 本地记忆存储与检索引擎，为 Hub 全局记忆与各工厂项目记忆提供打开、召回、候选记录、审阅与归并接口；存储目录限定在 `${dataDir}` 下的 Hub 或工厂目录内，写操作由桥接层的 `MindWriteMutex` 按 `mindId` 串行化。 |

## 命令

以下命令除特别注明运行目录外，均在 `apps/desktop` 目录下执行。运行环境要求 macOS 14 及以上、Node.js `>=24.22.3`（见根 [package.json](../../package.json)）、pnpm、`nsh 0.12.0` 与 Rust 工具链；安装 NSH 后可先运行 `nsh -V` 核对版本。[package.json](package.json) 定义的脚本如下表所示。

| 命令 | 实际执行与作用 |
| --- | --- |
| `pnpm dev` | 执行 `nsh dev`，启动带热重载的桌面开发会话 |
| `pnpm typecheck` | 执行 `nsh check`，检查类型与原生模块声明并生成被 gitignore 忽略的 `.nsh/` 声明文件 |
| `pnpm test` | 执行 `nsh test`，以无头方式运行桌面测试套件（含 `App.test.tsx`、`App.lifecycle.test.ts` 与 `src/` 下的测试文件） |
| `pnpm design:check` | 执行 `node --test src/design-contract.test.mjs`，检查 `theme.json`、壳层令牌与 `DESIGN.md`/`DESIGN.dark.md` 一致性（根 `pnpm design:check` 还会运行 `design-system/sync-tokens-fixture.mjs --check` 与 `pnpm design:ux`） |
| `nsh test App.test.tsx --target macos` | 在 macOS 开发宿主上运行 `App.test.tsx`（可加 `--headless` 保持窗口离屏） |
| `cd ext/updater-native && cargo test` | 运行 `updater-native` crate 的 Rust 测试，覆盖活跃工作推迟、备份、安装期限、结算与回滚辅助进程行为 |
| `nsh package --target macos --sign -` | 构建 ad-hoc 签名的 `.nsh/out/Morning Star Factory.app` 与更新归档 `Morning-Star-Factory-<version>-macos-<arch>.tar.gz` |
| `pnpm e2e tests/e2e/signed-updater.e2e.ts`（在仓库根目录执行） | 执行根脚本 `vitest run --config vitest.e2e.config.ts`；测试在 `beforeAll` 中自行调用 `nsh package --target macos --sign -` 打包（首次构建发布宿主耗时较长，钩子超时设为 `600000 ms`） |

`tests/e2e/signed-updater.e2e.ts` 断言打包后的文件集合精确匹配预期清单、应用内更新配置与 `nsh.json` 一致、公钥与 `keys/update.pub` 内容一致、TSX 权限未扩张、版本号与 `release-lock.json` 一致，并验证以临时密钥生成的更新清单键名为 `macos-<arch>`（NSH 将 `arm64` 映射为 `aarch64`）。

`.github/workflows/macos.yml` 的 `package` 任务还会断言本地 ad-hoc 包的边界：`Contents/Info.plist` 的 `LSMinimumSystemVersion` 为 `14.0`、`LSUIElement` 缺省或为 `false`、`CFBundleIdentifier` 为 `dev.42ch.mstar-factory`、`CFBundleIconFile` 为 `AppIcon`（`AppIcon.icns` 为有效图标容器）；整个 `.app` 的 Mach-O 严格匹配 2 项白名单 `{Contents/MacOS/MorningStarFactory, Contents/MacOS/mstar-factory-mind}`（不内嵌 Node、`dsh` 或 `hc` 二进制）；`Contents/Resources/nsh/bundle.nshc` 含随包分发的 MIT 许可声明；`capabilities.json` 保持 `application: true`、`windows.kinds` 为 `["normal", "overlay"]`、`windows.overlay` 为 `true`、`fs` 读写均为 `["${dataDir}"]`，且 `process` 与 `network` 为空授权。

## 签名更新

`nsh.json` 指定更新源 `updater.github` 为 `btspoony/mstar-factory`，`updater.publicKey` 直接内嵌 Ed25519 公钥字符串，其值与 `keys/update.pub` 文件内容一致。应用当前为版本 `0.1.0`、build `2`，`packages/hub/src/release-lock.json` 记录对应发布版本的 `appVersion`。更新私钥只保存在发布流水线的密钥配置中，不进入代码仓库。

`src/updater.ts` 通过 `nativeModule("updater-native")` 获取原生模块 `Updater`，解析并校验每个方法返回的 JSON 字符串。TSX 本身不执行文件复制或进程启动，全部状态与回滚逻辑由 `ext/updater-native` 完成，原生调用通过 `tokio::task::spawn_blocking` 在引擎线程之外运行。

| 方法 | 返回值 JSON 形状（`prepareUpdate`、`beginInstall`、`completeUpdate`、`cancelUpdate` 的 `code` 与 `reason` 经控制器归一为可空字段） |
| --- | --- |
| `releaseLock()` | `{ appVersion }`，当前构建携带的发布版本锁 |
| `prepareUpdate(target, build?, activeWork?)` | `{ status: "prepared" \| "deferred" \| "unavailable", code, reason }`；`target` 必填，`activeWork` 为进程内 Hub 的活跃任务数 |
| `beginInstall()` | `{ status: "begun" \| "idle" \| "unavailable", code, reason }`；紧接 `installAndRestart` 之前调用 |
| `completeUpdate()` | `{ status: "cleared" \| "idle" \| "waiting" \| "unavailable", code, reason }` |
| `cancelUpdate()` | `{ status: "cancelled" \| "idle" \| "unavailable", code, reason }` |
| `updateStatus()` | `{ status: "idle" \| "pending" \| "rolled-back", target, previousVersion, previousBuild, backup, healthVersion, helperRunning, cancelled, failedCopy, restored }` |

### 准备、安装门禁与回滚看门狗

- 活跃工作门禁：`appUpdater()` 向控制器注入 `hubActivity()`，后者汇总所有已挂载进程内 Hub 的 `activeWork()` 并转发 `drain()`/`resume()`。`prepareUpdate` 在 `activeWork` 大于 `0` 时返回 `deferred` 与 `HUB_ACTIVE_WORK`，且不改动磁盘或应用包。控制器只在收到 `prepared` 后调用 `hub.drain()`，紧接着执行 `beginInstall()` 与 `installAndRestart()`；`drain` 失败、`beginInstall` 未返回 `begun` 或 `installAndRestart` 抛错都会进入失败处理：恢复 Hub（`resume()`）并调用 `cancelUpdate()`。没有 loopback 探针、监听端口或 pid 控制文件。
- 准备原子性：协调器用 `/usr/bin/ditto` 把当前 `.app` 复制到 `updates/backups/<stamp>-<App名称>`，写入 `updates/pending.json`（记录目标版本、被替换版本、`app` 路径、备份路径与 `health` 路径），写入 `updates/rollback.sh` 并以 `/bin/sh` 启动（`process_group(0)` 独立进程组），随后把辅助进程 pid 写回标记。辅助进程存活期间重复准备返回 `UPDATE_IN_PROGRESS`。脚本写入失败（`HELPER_UNWRITABLE`）、进程启动失败（`HELPER_UNSPAWNABLE`）或 pid 标记写入失败时，协调器终止已启动的辅助进程并清理本次写入的标记与文件，旧 `rollback.json` 保持为可见结果；只有标记提交与辅助进程启动全部成功后，才把上一份 `rollback.json` 移入 `updates/history/`。`ditto` 失败会按同一锚定归属检查删除本次留下的部分副本，返回原始 `BACKUP_FAILED`。
- 安装阶段开关与期限：辅助进程启动后的安装前等待上限为 `600` 秒（10 分钟），从辅助进程启动起算到 `beginInstall` 写入 `updates/install-started.json` 为止。若等待超时而 `beginInstall` 尚未发生，辅助进程写入 `updates/expired.json` 并退出；若超时判定与 `beginInstall` 写入并发且后者已写入磁盘，辅助进程删除 `expired.json` 继续监督。辅助进程已超时退出时，`beginInstall` 拒绝安装并返回 `UPDATE_EXPIRED`；无人监督当前尝试时返回 `ROLLBACK_UNAVAILABLE`。`beginInstall` 前的归属检查还会拒绝不属于当前应用包的标记（`PENDING_APP_MISMATCH`）与目标已在运行的情形（`PENDING_TARGET_ALREADY_RUNNING`）。
- 两阶段回滚监督：`updates/rollback.sh` 第一阶段等待 `.app` 的版本号与 build 组合发生变化，仅当 `install-started.json` 尚不存在时才累计安装前等待秒数；安装一旦开始或包已被替换，后续替换等待不设期限。第二阶段在新版本出现后开启 `60` 秒健康窗口，等待 `health.json` 出现；期间若发现 `cancel.json` 或标记被移除则直接退出。健康窗口耗尽后，脚本先确认备份 `Info.plist` 存在，再用 `ditto` 把备份复制到应用旁的临时目录并校验版本，随后把失败应用移到旁边的 `<App名称>.failed-<stamp>` 路径，以一次重命名把校验过的副本换到原路径，用 `/usr/bin/open` 重启恢复后的应用，写入 `updates/rollback.json`（含 `failedCopy`、`restored`、`staging`）并删除 `pending.json` 标记。复制或切换失败时保留原有应用包并记录 `restored: false`；`updateStatus()` 据此报告 `rolled-back`。
- 结算 `completeUpdate()`：只有当当前运行的包精确匹配标记中的目标版本与 build 时才写入 `health.json`。运行包仍是原版本返回 `PENDING_TARGET_MISMATCH`（安装中断），标记属于其他路径的应用返回 `PENDING_APP_MISMATCH`，同路径第三方版本返回 `PENDING_BUNDLE_MISMATCH`。写入健康文件后协调器最多等待 `5` 秒让辅助进程退出，超时返回 `waiting` 与 `HELPER_STILL_RUNNING`；辅助进程退出后执行结算清理，删除私有备份与本次标记文件并返回 `cleared`。无待处理标记时返回 `idle` 与 `NO_PENDING_UPDATE`。
- 撤回 `cancelUpdate()`：仅适用于安装从未发生或中断在替换之前的撤回，且当前运行包必须精确匹配标记记录的原始 `previousVersion`/`previousBuild`。已安装的目标包返回 `PENDING_TARGET_ALREADY_RUNNING`，其他应用路径返回 `PENDING_APP_MISMATCH`，同路径第三方版本返回 `PENDING_BUNDLE_MISMATCH`，且均在写入取消请求前拒绝。合法撤回写入 `updates/cancel.json` 让辅助进程停止，随后复用结算清理移除标记与备份。
- 递归删除锚点约束：`remove_backup` 是协调器执行递归删除的唯一入口，且只处理满足全部条件的目录：`updates/backups` 的直接子项、名称以 ASCII 数字开头并以 `.app` 结尾且至少含两个连字符、不是符号链接的真实目录、解析后仍位于 `updates/backups` 内且 inode 与检查对象一致；不满足时返回 `BACKUP_ANCHOR_UNSAFE`。回滚失败的应用副本、`updates/rollback.json` 与 `updates/history/` 保留给运维人员诊断后清理；回滚恢复后的尝试在标记移除前保留其对应备份，回滚本身不会递归删除失败包。

所有更新状态文件都位于应用数据目录 `${dataDir}/updates/` 下。macOS 上 `${dataDir}` 为 `~/Library/Application Support/dev.42ch.mstar-factory/`；`src/app-data.ts` 是应用自有路径的唯一解析器，只读取 `process.dataDir`，不读取环境变量、不拼账户主目录也没有 cwd 回退。宿主未提供有效绝对数据目录时 `appDataPaths` 返回 `null`，`requireAppDataPaths` 抛出 `APP_DATA_DIR_UNAVAILABLE`。`app-data.ts` 定义的完整布局包括 `hub-state/`（进程内 Hub 的 `hub-state.sqlite`）、`locks/`、`logs/`、`artifacts/`、`updates/`、`factories/<factoryId>/`（含 `workspace/`、`mind/`、`outbox/`，`factoryId` 须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`）、`preferences.json` 与 `work-templates.json`。

`ext/updater-native` 的 `cargo test` 覆盖副作用发生前的活跃工作推迟、零活跃准备、存活尝试重试、安装期限与过期拒绝、备份与标记身份校验、重复健康/取消结算、延迟安装、启动失败恢复、不可验证恢复、历史回滚记录归档、离开引擎线程路径、锚点外删除拒绝，以及跨多次安装的生命周期串联场景。

## 更新控制器流程与恢复操作

`src/updater.ts` 的 `appUpdater()` 是设置视图与菜单栏共用的单例控制器，状态包括 `idle`、`checking`、`available`、`downloading`、`ready`、`deferred`、`installing`、`verifying`、`error` 九种，并独立保存发布版本锁、下载进度、保留的回滚报告 `rollback`、错误 `code`/`reason` 与恢复信息 `recovery`。下载与重启基于 NSH 的 `nsh/updater`（`checkForUpdate`、`downloadUpdate`、`installAndRestart`）；重启只由用户在 `ready` 或 `deferred` 状态显式触发 `installAndRestart`，不调用 `installOnQuit`。

- 检查与下载：`check()` 在忙状态或未解决的 `recovery` 存在时直接忽略重复触发，因此菜单栏或面板并发点击不会覆盖进行中的操作或清除未完成的恢复提示。发现新版本进入 `available`，`download()` 只在 `available` 状态执行并累计进度进入 `ready`；检查或下载失败进入带 `code`/`reason` 的 `error`。
- 重启与失败保留：`restart()` 使用目标版本号作为更新标识调用 `prepareUpdate(version, null, activeWork)`（NSH 的 `AppUpdate` 不携带 build，因此 build 传 `null`）。`deferred` 结果保留已下载更新并停留在 `deferred` 状态提示完成手头工作；只有 `prepared` 才排空 Hub 并继续安装。安装失败时 `failInstall` 先恢复 Hub 再尝试 `cancelUpdate()`：撤回成功则保留安装错误的 `code`/`reason`；撤回也失败时额外写入 `recovery: "cancel"`、`recoveryCode` 与 `recoveryReason` 供重试撤回使用。原生返回的 JSON 形状若不符合预期会在控制器边界被拒绝并转成命名错误，不会以未处理异常抛出。
- 挂载结算与应用内提示：主窗口挂载后调用 `appUpdater().onAppMount()` 执行一轮 `settle()`（刷新回滚报告并调用 `completeUpdate()`），结算使用独立的 `mountGeneration` 与用户检查世代隔离。`settle()` 与 `withdraw()` 在首个 `await` 之前以 `settling`/`withdrawing` 标志实现单飞，重复触发被忽略。`HubSettingsView` 的设置页通过 `src/readiness.ts` 把状态映射为简洁中文文案与单一动作按钮，界面文案不直接显示原始错误码：普通恢复动作为「检查更新」「下载更新」「立即重启安装」；`recovery === "settle"` 时按钮为「重新确认更新」，`recovery === "cancel"` 时按钮为「重试撤回」。
- 回滚报告展示规则：运行包因 `PENDING_TARGET_MISMATCH` 无法结算时视为安装中断，提供「重试撤回」；初次中断尚未尝试撤回，`recoveryCode`/`recoveryReason` 保持 `null`。`PENDING_APP_MISMATCH` 与 `PENDING_BUNDLE_MISMATCH` 属于非本应用的尝试，界面保留结算恢复入口（`recovery: "settle"`）而不提供撤回。撤回成功后控制器刷新 `updateStatus()` 并清除空闲待处理快照：若本地存有已下载的 `updateVersion` 则回到 `ready`，否则回到 `idle` 以便重新检查。回滚报告 `rollback` 在结算后保留 `rolled-back` 结果；标记已移除且状态为 `idle` 时快照清空，`rollbackText` 按 `restored`（`false`/`null`/`true`）与 `previousVersion` 输出对应中文说明，不展示内部文件路径。

控制器的状态转换与恢复分支由 `src/updater.test.ts` 使用模拟的 `nsh/updater` 与 `updater-native` 模块覆盖。

## 进程内 Hub 与桌面挂载

进程内 Hub 通过 `src/store-nsh.ts` 的 `openHubStore()` 在 `${dataDir}/hub-state/hub-state.sqlite` 上以读写模式打开（`timeoutMs` 为 `5000`），由 `mstar-store` 作为唯一 SQLite 写入者；`src/single-process-hub.ts` 在其上挂载 `packages/hub` 的存储、事件总线与 `createForemanEpisodeService`，并在未注入自定义端口时通过 `src/agents-hub-brain.ts` 的 `createAgentsHubBrainPort` 对接 `agents-hub-nshm`。

`App.tsx` 在控制台就绪且已有选中的驱动引擎时调用 `holdSingleProcessHub` 持有运行时，在组件卸载时释放。界面交互通过 `hub.sendMessage()` 提交工厂人类回合，Hub 内部的事件唤醒路径调用 `episodes.wake()`（例如 `cell.ready` 事件触发的唤醒），唤醒与驻留回合产生的流式帧、回合结束与告警事件都汇入进程内事件总线供工作台订阅。`currentSingleProcessHub()` 暴露当前持有实例，`hubActivity()` 是更新控制器执行活跃任务判断与 Hub 排空/恢复的门面；整条路径没有独立 Hub 进程、HTTP/WebSocket 监听器、控制文件或 loopback 探活。
