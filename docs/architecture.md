# 架构说明

本文描述 Morning Star Factory 当前代码树的 Monorepo 分层、单进程嵌入式 Hub 结构、原生扩展模块边界与应用权限模型。配置与权限的权威来源是 `apps/desktop/nsh.json`；原生模块的精确版本以 `apps/desktop/nsh.json` 和锁文件 `apps/desktop/nsh.lock` 为准，本文不固定具体小版本号。返回入口见 [README.md](../README.md)，本地启动与操作见[快速上手](getting-started.md)。

## Monorepo 分层

工作区由 `pnpm-workspace.yaml` 声明的 `packages/*` 与 `apps/*` 组成，另含独立的设计契约与跨进程测试目录。

| 层级 | 包名或路径 | 职责边界 |
| --- | --- | --- |
| 桌面应用层 | `apps/desktop`（`@mstar-factory/desktop`） | NSH TSX 应用壳层（`App.tsx`、`src/components/`，含共享 UI 原语 `ui-primitives.tsx`、`BrandMark.tsx` 与 `EngineSwitcher.tsx`）、按阶段调整尺寸的窗口（`src/onboarding-window.ts`）、进程内 Hub 挂载与生命周期、原生模块桥接、主题与偏好管理。运行时配置在 `nsh.json`，主题为 `theme.json`，本地 Rust crate 位于 `ext/`（3 个 NSH 扩展 `updater-native`、`mstar-store`、`factory-exec`，以及独立伴生 stdio MCP 二进制 `mstar-factory-mind`）。 |
| Hub 领域核心 | `packages/hub`（`@mstar-factory/hub`） | 与 Node 运行时解耦的进程内领域层：`bus.ts` 进程内事件总线、`store.ts` 工厂/单元存储、`scene-ir.ts` 画布场景模型、`canvas-surfaces.ts` 画布表面、`foreman-*.ts`（会话 episode、驻留、意图、告警、时间线与脱敏）、`external-brain-port.ts` 外部驱动引擎端口、`mindcore-port.ts` 记忆端口、`repo-mounts.ts` 仓库挂载记录、`handoff-header.ts` 交接头压缩、`hub-events.ts` 事件收件箱、`release-lock.json` 发布版本锁。仅依赖 `@mstar-factory/node`。 |
| 共享领域与存储契约 | `packages/node`（`@mstar-factory/node`） | `src/domain/` 导出工厂、单元（cell）、标识符与错误类型；`src/workspace/` 导出 `LeaseDb`（`lease.ts`）、通用 `Store` 接口契约（`store-contract.ts`）、意图日志（`intent-log.ts`）、告警日志（`alarm-log.ts`）、工厂注册表与运行上下文、工厂归档等共享契约。 |
| 设计契约 | `design-system` | `ux-contract.json` 与 `validate-ux-contract.mjs`、`ux-contract.test.mjs` 定义并测试 UX 契约；Tier-2 令牌夹具 `tokens.fixture.json` 由 `sync-tokens-fixture.mjs` 从 `DESIGN.md`/`DESIGN.dark.md` frontmatter（`geometry`、`surfacePatterns`、`primitiveGlobs`）派生并在 `pnpm design:check` 中校验；运行时桌面颜色令牌由 `apps/desktop/theme.json` 承载，并通过 `apps/desktop/src/design-contract.ts` 与 `DESIGN.md`、`DESIGN.dark.md` 对照检查。 |
| 测试层 | `tests` | `tests/e2e/signed-updater.e2e.ts` 通过根脚本 `pnpm e2e`（`vitest.e2e.config.ts`）验证本地打包应用的签名更新配置、双 Mach-O 白名单载荷与权限边界；`tests/release/` 验证发布清单签名与 `.github/workflows/release.yml` 的门禁脚本。 |
| CI 与发布编排 | `.github/workflows` | `ci.yml` 在 `ubuntu-latest` 运行静态检查、无头桌面测试、Rust 测试、Hub/Node 测试与 `release-gates`；`macos.yml` 负责 macOS 宿主测试与 ad-hoc 打包检查；`release.yml` 负责 `v<semver>` Tag 的签名、公证与发布。 |

## 单进程嵌入式 Hub 架构

桌面端采用单进程内嵌 Hub 结构：Hub 作为应用内部对象运行在桌面进程里，不启动独立守护进程，也不监听 HTTP 或 WebSocket 端口。

- **唯一运行时与挂载点**：`apps/desktop/src/single-process-hub.ts` 创建并持有 Hub 实例，通过 `currentSingleProcessHub()` 暴露当前实例，通过 `hubActivity()` 对外提供 `activeWork()`、`drain()` 与 `resume()` 生命周期操作，供签名更新流程在重启前判断活跃工作并排空或恢复 Hub。壳层没有控制端口文件、pid 文件或 loopback 探活。
- **单写者存储与内存状态**：Hub 状态库位于 `${dataDir}/hub-state/hub-state.sqlite`，由 `apps/desktop/src/store-nsh.ts` 通过原生模块 `mstar-store` 打开。`packages/hub/src/store.ts` 在构造时从注入的 `LeaseDb` 一次性水合工厂数据，`putFactory` 先写数据库再更新内存映射；单元（cell）状态保存在内存映射中。所有 SQL DDL 与表结构迁移由 TypeScript 模块定义并执行。
- **进程内事件与场景投影**：`packages/hub/src/bus.ts` 在进程内派发 `factory.created`、`cell.created` 与 `foreman.episode` 等事件，单个订阅者抛错会被记录并继续投递给其余订阅者。`scene-ir.ts` 把内部状态编译为画布场景模型（Scene IR），桌面端 `ForemanConsole` 与 `SceneRenderer` 订阅并渲染画布、抽屉与列表视图。
- **驱动引擎端口隔离**：Foreman 会话服务面向 `packages/hub/src/external-brain-port.ts` 定义的 `ExternalBrainPort` 接口工作（发现、探测、打开会话、流式 turn 帧、用量、取消、关闭回收证明与可选 `reclaim`）。桌面适配层 `src/agents-hub-engine.ts`、`src/agents-hub-brain.ts` 通过 `agents-hub`（即 `agents-hub-nshm` 导出的 TS 模块）对接外部编码智能体运行时；驱动引擎进程的发现、认证与进程组管理由适配层与原生模块负责，Hub 只处理会话、认领与归档。
- **记忆与执行桥接**：记忆读写通过 `packages/hub/src/mindcore-port.ts` 契约与 `apps/desktop/src/mindcore-bridge.ts` 桥接到 `mindcore` 模块（`mindcore-nshm`）；桥接层为打开的 Mind 句柄维护 `MindWriteMutex` 串行化记忆写操作，并对错误文本做统一映射。Hub 级记忆使用 `${dataDir}/hub/mind` 目录，各工厂记忆使用 `${dataDir}/factories/<factoryId>/mind` 目录（路径由 `packages/hub/src/mindcore-port.ts` 的 `resolveMindDirectory` 按 scope 解析）。

## 五个原生扩展模块边界

`apps/desktop/nsh.json` 的 `dependencies` 声明了 5 个原生模块：其中 3 个是仓库内 `ext/` 下的本地 crate（`path` 依赖），另外 2 个来自 crates.io（`version` 依赖，锁文件为 `apps/desktop/nsh.lock`）。原生模块的精确版本号、来源与解析后的 crate 位置始终读取 `apps/desktop/nsh.json` 与 `apps/desktop/nsh.lock`；升级原生依赖时以这两个文件为准，不修改 TS 侧权限模型。

| 模块标识（`nsh.json` 键） | TS 侧引用方式 | 来源形式 | 职责与能力边界 |
| --- | --- | --- | --- |
| `updater-native` | `nativeModule("updater-native")`（封装于 `src/updater.ts`） | 本地路径 `ext/updater-native` | 整包签名更新的原生协调器：检查活跃任务并推迟或准备安装、复制备份、写入更新标记、启动 `updates/rollback.sh` 回滚辅助进程、执行健康确认、撤回与结算。所有方法返回 `Promise<string>` JSON 字符串，耗时进程与磁盘操作通过 `tokio::task::spawn_blocking` 离开引擎线程执行。 |
| `mstar-store` | 静态导入 `{ Bindings } from "mstar-store"`（封装于 `src/store-nsh.ts`） | 本地路径 `ext/mstar-store` | 对 bundled SQLite（`rusqlite`）的薄同步绑定：提供打开文件与 `prepare`/`get`/`all`/`run`/`exec` 形式的 SQL 执行接口。自身不持有表结构、迁移、事务封装或语句缓存；失败抛出带 `code`/`errcode`/`errstr` 的 `Error`，同步调用占用引擎线程。 |
| `agents-hub-nshm` | 导入 `"agents-hub"`（`AgentsHub` 等） | crates.io 版本依赖，`features` 为 `["all-drivers"]`（在 `nsh.json` 配置） | 外部驱动引擎适配层，负责发现与探测本机编码智能体、开启会话与收发 turn 数据。子进程启动、凭证与驱动内部细节由该原生模块封装，因此 TS 壳层保持空的进程执行授权与空网络授权。 |
| `factory-exec` | `nativeModule("factory-exec")`（封装于 `src/factory-exec.ts`） | 本地路径 `ext/factory-exec` | 本地 Git 仓库的不透明句柄挂载、锚定 worktree 创建与状态读取、`hc` worker 管理（封闭标签集）、`hc` 事件订阅与 Herdr 窗口聚焦/模板桥接。不开放通用 shell 执行或任意文件读写；返回值统一为 `{ ok: true, value }` 或 `{ ok: false, code }` JSON 信封，错误码限定在 20 个命名码内，所有进程与磁盘调用离开 NSH 引擎线程执行。 |
| `mindcore-nshm` | 导入 `"mindcore"`（`MindcoreClient` 等，封装于 `src/mindcore-bridge.ts`） | crates.io 版本依赖 | 本地记忆存储与检索引擎，为 Hub 全局记忆和各工厂项目记忆提供打开、召回、候选记录与审阅接口。数据目录限定在 `${dataDir}` 及 `${dataDir}/factories/<factoryId>/mind` 内，由桥接层负责句柄管理与写操作串行化。 |

这 5 个 `nsh.json` 扩展模块最终静态链接进主可执行文件 `MorningStarFactory`；此外，`apps/desktop/ext/mstar-factory-mind` 独立构建为伴生 stdio MCP 二进制并拷贝至 `Contents/MacOS/mstar-factory-mind`。因此，打包合规检查要求 `.app` 内严格匹配 2-Mach-O 白名单 `{Contents/MacOS/MorningStarFactory, Contents/MacOS/mstar-factory-mind}`，且不携带 Node、`dsh` 或 `hc` 二进制。

## 应用数据目录 `${dataDir}`

NSH 宿主通过 `process.dataDir` 提供应用专属数据目录（原生 Rust 侧对应 `nsh_core::data_dir()`）。在 macOS 上，该目录为 `~/Library/Application Support/dev.42ch.mstar-factory/`（与 `nsh.json` 的 `id` 一致）。

`apps/desktop/src/app-data.ts` 是所有应用自有路径的唯一解析器：它只读取 `process.dataDir`，去掉末尾分隔符并校验其为绝对路径；宿主未提供数据目录时返回 `null`，调用方需要强制数据目录的接口会抛出 `APP_DATA_DIR_UNAVAILABLE`。解析器不读取环境变量、不拼接账户主目录，也没有相对当前工作目录的回退。

在 `${dataDir}` 根目录下，布局固定为：

| 相对路径 | 用途 |
| --- | --- |
| `hub-state/` | Hub 单写者 SQLite 状态库 `hub-state.sqlite` 及相关文件 |
| `hub/mind/` | Hub 级记忆目录（含 `journal/` 子目录），由 `resolveMindDirectory` 按 `hub` scope 解析 |
| `locks/` | 应用内共享锁文件 |
| `logs/` | 应用日志 |
| `artifacts/` | 运行产物文件 |
| `updates/` | 签名更新状态目录：标记文件、`install-started.json`、`health.json`、`cancel.json`、`backups/` 私有备份、`history/` 历史回滚记录与 `rollback.json` |
| `factories/<factoryId>/` | 单个工厂的目录根（`factoryId` 必须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`），下含 `workspace/`、`mind/` 与 `outbox/` |
| `preferences.json` | 持久化的驱动引擎与模型偏好 |
| `work-templates.json` | 持久化的工作模板配置封装 |

## 最小权限能力边界

`apps/desktop/nsh.json` 的 `capabilities` 与 macOS 配置限定宿主授予 TSX 代码的能力：

| 能力项 | 配置值 | 边界说明 |
| --- | --- | --- |
| `capabilities.application` | `true` | 允许使用宿主应用级 API；`application.quitMode` 为 `"explicit"`，`macos.activationPolicy` 为 `"regular"` |
| `capabilities.fs` | `read: ["${dataDir}"]`，`write: ["${dataDir}"]` | TS 侧文件读写严格限制在应用数据目录 `${dataDir}` 内；仓库外部文件访问由 `factory-exec` 原生边界执行 |
| `capabilities.windows` | `kinds: ["normal", "overlay"]`、`levels: ["normal", "aboveDock"]`、`overlay: true`、`max: 2` | 最多同时存在 2 个窗口：工作台主窗口（`normal`）与桌宠浮层（`overlay`） |
| `capabilities.openUrl` | `schemes: ["http", "https"]` | 仅允许打开 `http` 和 `https` 协议的 URL，其他协议被宿主拒绝 |
| `capabilities.clipboard` | `true` | 仅用于显式命令复制（仅写不读），应用不读取系统剪贴板内容 |

打包后生成的 `Contents/Resources/nsh/capabilities.json` 由 `.github/workflows/macos.yml` 与 `release.yml` 的合规检查脚本强制断言以下不变量：

- `process` 严格等于 `{"execute": [], "exit": false, "env": []}`：TS 侧没有任何进程执行、退出宿主或环境变量读取权限。
- `network` 严格等于 `{"hosts": [], "http": []}`：TS 侧没有任何主机或 HTTP 网络授权；外部引擎通信、模型请求和 Git 远端交互均由原生模块承担。
- `fs` 读写范围保持为 `["${dataDir}"]`，且未授予 `homeDir` 权限。
- `application` 为 `true`，`windows` 的 `kinds` 为 `["normal", "overlay"]` 且 `overlay` 为 `true`。
- `Info.plist` 保持 `LSMinimumSystemVersion` 为 `14.0`、`CFBundleIdentifier` 为 `dev.42ch.mstar-factory`、`CFBundleIconFile` 为 `AppIcon`，普通 Dock 应用（`LSUIElement` 缺省或为 `false`），`nsh/bundle.nshc` 中包含随包分发的第三方 MIT 许可声明。
