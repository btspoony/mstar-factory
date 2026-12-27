# @mstar-factory/node

`@mstar-factory/node` 提供 Morning Star Factory 各包共享的领域类型、工作区数据库契约与存储辅助函数，包入口为 [src/index.ts](src/index.ts)（`package.json` 的 `"main"` 指向该文件）。它被 `@mstar-factory/hub`（见 [packages/hub README](../hub/README.md)）以 `workspace:*` 依赖使用；包内 SQL DDL 与迁移由 TypeScript 模块定义，底层连接由调用方通过 `StoreOpener` 注入。

需要注意运行环境差异：在普通 Node.js 环境（如 `packages/hub` 与 `packages/node` 的 Vitest 测试）中，`src/workspace/store-runtime.ts` 的 `openStore` 用 `node:sqlite` 的 `DatabaseSync` 打开连接；在 NSH 桌面构建中，`apps/desktop/nsh.json` 的 `resolve.alias` 把裸包名 `@mstar-factory/node` 映射到 `apps/desktop/src/nsh-node-domain.ts`，后者只重新导出纯领域函数与归档/注册表操作，避免把入口中的 `node:sqlite` 工作区模块打进桌面包，并由 NSH shim 提供 `node:path`、`node:crypto`、`node:fs` 与 `node:fs/promises`。桌面端 `apps/desktop/src/store-nsh.ts` 通过相对路径直接导入 `lease.ts` 的 `openLeaseDb`（绕过上述裸包名别名），并注入基于 `mstar-store` 的 `openStore` 适配器。

## 包入口真实导出

`src/index.ts` 的导出按来源模块划分如下。未在包入口导出的底层类型与函数（例如 `store-contract.ts` 与 `lease.ts` 中的部分接口）可通过对应的源文件子路径导入，仓库内测试和模块内部即采用这种方式。

| 来源模块（均位于 `src/`） | `src/index.ts` 导出的内容 |
| --- | --- |
| `domain/index.ts` | 通过 `export *` 导出 `ids.ts`（`FactoryId`、`CellId` 品牌类型与 `validSegment`、`factoryId`、`cellId`）、`errors.ts`（`DomainErrorCode` 18 个错误码、`DomainError`、`Result<T, E>`、`ok`、`err`）、`factory.ts`（`Factory`、`FactoryRunState`、`createFactory`）与 `cell.ts`（`Cell`、`CellState`、`ShipEvidence`、`createCell`）。 |
| `workspace/lease.ts` | 仅导出 `openLeaseDb` 函数与 `LeaseDb` 类型；`LeaseRecord`、`acquireLease`、`releaseLease`、`readLease`、`listLeases` 未从包入口导出。 |
| `workspace/intent-log.ts` | 导出 `listPendingIntents`、`markIntentCommitted`、`markIntentRolledBack`、`recordIntent` 四个函数，以及类型 `FactoryNotepadDb`、`IntentRecord`、`IntentState`、`IntentType`。`openFactoryNotepadDb` 未从包入口导出。 |
| `workspace/alarm-log.ts` | 导出 `acknowledgeAlarm`、`findAlarm`、`listAlarms`、`recordAlarm` 与常量 `ALARM_MESSAGES`、`CALLER_REASON_CODES`、`DEFAULT_ALARM_READ_LIMIT`（`50`）、`MAX_ALARM_READ_LIMIT`（`200`）、`OPERATOR_ID_PATTERN`、`isOpaqueId`；类型含 `AlarmCode`、`AlarmCursor`、`AlarmPage`、`AlarmProjection`、`AlarmSource`、`AlarmState`、`AlarmType`、`CallerReasonCode`、`ReasonCode`、`SystemReasonCode`。 |
| `workspace/factory-tools.ts` | 导出人工升级函数与信封辅助：`escalateToHuman`、`escalationInput`、`failedEscalation`、`refusedEscalation`、`reconcilePendingEscalations`、常量 `ESCALATE_OPERATION`（`"escalate_to_human"`）及类型 `EscalationInput`、`EscalationResult`、`EscalationStatus`、`ReconciliationSummary`、`SettlementMode`（`"wait"` 或 `"refuse"`）。 |
| `workspace/factory-runtime-context.ts` | 通过 `export *` 导出 `FactoryRuntimeContext` 接口、`resolveFactoryRuntimeContext`、`readFactoryRuntimeContextFromEnv` 与 `factoryContextEnv`（环境变量键为 `MSTAR_FACTORY_ID` 与 `MSTAR_FACTORY_DIR`）。 |
| `workspace/factory-notepad.ts` | 通过 `export *` 导出 `FactoryNotepadOwner` 接口与 `openFactoryNotepad(context, open)`。 |
| `workspace/factory-registry.ts` | 通过 `export *` 导出 `FACTORY_REGISTRY_SCHEMA`、`migrateFactoryRegistry`、`readFactories`、`writeFactory` 与 `isRegisteredFactory`。 |
| `workspace/foreman-archive.ts` | 通过 `export *` 导出归档类型、`FOREMAN_ARCHIVE_SCHEMA`、迁移函数与全部读写/认领/投影函数（见下文「归档与认领表」）。 |

## 通用存储契约（`workspace/store-contract.ts`）

`src/workspace/store-contract.ts` 定义引擎无关的同步 SQL 接口，自身不导入任何数据库引擎：

- `StoreParameter`：`null | number | string`；`StoreStatement` 提供 `get`、`all`（返回 `Record<string, unknown>` 行）与 `run`（返回 `{ changes: number }`）。
- `StoreConnection`：`exec(sql)`、`prepare(sql)`、`isTransaction`（布尔只读属性）与幂等的 `close()`。
- `StoreOpener`：`(path, options?: { readOnly?: boolean; timeoutMs?: number }) => StoreConnection`，由宿主绑定具体 SQLite 引擎后传给打开函数。
- `src/workspace/store-runtime.ts` 的 `openStore` 基于 `node:sqlite` 实现该契约，每次 `prepare` 新建语句、不复用句柄，`run` 的 `changes` 统一转为 `number`。该文件可直接导入，但未由 `src/index.ts` 重新导出。

## `LeaseDb` 与 Hub 状态库契约（`workspace/lease.ts`）

`LeaseDb` 是对 `<stateDir>/hub-state.sqlite` 的不透明句柄，Hub 是该文件的唯一写入者：

- 字段：`path`（数据库文件绝对路径）、`connection`（共享的 `StoreConnection`，挂载注册表与归档表共用同一连接）与 `close()`（调用 `connection.close()`）。
- `openLeaseDb(stateDir, open)`：异步创建 `stateDir`（递归创建），用注入的 `open` 打开 `hub-state.sqlite`，设置 `PRAGMA journal_mode = WAL` 与 `PRAGMA busy_timeout`，随后执行 `leases`、`mounts`、`mount_holds`、`mount_claims` 表结构，再执行 `FACTORY_REGISTRY_SCHEMA` 及 `migrateFactoryRegistry` 和 `FOREMAN_ARCHIVE_SCHEMA` 及 `migrateForemanArchive`。任一迁移失败时先关闭连接再向上抛错，调用方不会拿到半初始化的句柄。
- `leases` 租约记录（`LeaseRecord`）区分 `slot` 与 `port_slice` 两类，记录 `factoryId`、`cellId`、`pid`、`epoch`、`expiresAt` 与 `lastHeartbeat`；`port_slice` 另记录 `basePort` 与 `portCount`。`lease.ts` 内部的 `acquireLease`（校验整数 `ttlMs >= 1`、端口范围上限 `MAX_PORT` 与容量上限）等租约函数供直接引用该模块的调用方使用。

## 工作区、工厂目录与记事本契约

- 工厂注册表（`factory-registry.ts`）：表 `factories` 以自增 `seq` 为主键、`factory_id` 唯一，列为 `name`、`charter_path` 与 `run_state`（`running` 或 `sleeping`）。`migrateFactoryRegistry` 识别缺少 `seq` 列的旧表并用 `BEGIN IMMEDIATE` 事务重建、保持原有物理行顺序；`writeFactory` 按 `factory_id` 唯一约束更新或插入（冲突时更新 `name`/`charter_path`/`run_state`）。
- 工厂运行上下文（`factory-runtime-context.ts`）：`FactoryRuntimeContext` 只含 `factoryId` 与已规范化的 `factoryDir`。`resolveFactoryRuntimeContext` 在指定 `stateDir` 下创建或校验工厂目录（权限 `0700`，拒绝符号链接、非目录项与解析后逃出根目录的路径），失败返回 `FACTORY_ROOT_UNSAFE` 错误码的固定文案 `DomainError`。
- 工厂记事本（`intent-log.ts` 与 `factory-notepad.ts`）：每个工厂对应独立文件 `<factoryDir>/notepad.sqlite`，绝不在该文件中写 `hub-state.sqlite`。`openFactoryNotepadDb` 设置 `WAL` 与 `busy_timeout`，建立 `factory_intent_log` 表（意图状态 `pending`/`committed`/`rolled_back`，类型与认领 TTL 由模块常量定义）。`openFactoryNotepad` 在进程内按规范化工厂目录复用同一个 `FactoryNotepadOwner`：文件创建使用 `O_CREAT | O_EXCL | O_NOFOLLOW` 且权限为 `0600` 的防符号链接预检查，并同时调用 `ensureAlarmLogSchema` 建立 `factory_alarm_log` 表；`close()` 幂等，关闭后再读取 `owner.db` 抛出 `FACTORY_NOTEPAD_CLOSED`。意图日志通过 `FactoryNotepadDb`（含 `path`、`connection` 与 `close()`）读写，告警日志（`alarm-log.ts`）则共用该连接记录升级告警并支持游标分页与确认。

## 归档与认领表（`workspace/foreman-archive.ts`）

`foreman-archive.ts` 定义 `FOREMAN_ARCHIVE_SCHEMA` 与 `migrateForemanArchive`，在 `LeaseDb` 上维护 7 张只追加表（`APPEND_ONLY_TABLES`）：`foreman_wake_claims`（唤醒认领）、`foreman_identity_versions`（基线快照版本）、`foreman_episode_transitions`（回合状态迁移：`opened`/`admitted`/`refused`/`sealed`/`reclaimed`）、`foreman_archive`（归档条目，种类 `ArchiveKind` 为 `event`/`reply`/`outcome`/`human`）、`foreman_turn_claims`（人类回合认领）、`foreman_episode_processes`（回合关联的进程组）与 `foreman_model_calls`（模型调用用量）。每张表都带有 `BEFORE UPDATE`、`BEFORE DELETE` 与同键 `BEFORE INSERT` 三类 `RAISE(ABORT, ...)` 触发器：改写、删除或同键替换都会被拒绝，修正只能写入新行。

包入口从该模块导出的主要接口分组如下：

- 写入与读取：`appendArchiveEntry`、`appendArchiveEntries`、`listArchiveEntries`、`listEpisodeEntries`、`listArchiveTail`、`openEpisode`、`listOpenEpisodes`、`listRecordedFactories`。
- 认领与幂等：`claimWake`、`claimHumanTurn` 与 `findHumanTurn`，为唤醒和人类回合提供按主键认领与重复请求判定。
- 状态与投影：`appendEpisodeTransition`、`replayProjection`、`recordEpisodeProcess` 与 `appendModelCall`。

包内类型检查与测试命令分别为 `pnpm typecheck`（`tsc --noEmit`）与 `pnpm test`（`vitest run --passWithNoTests`），均在本包目录执行。
