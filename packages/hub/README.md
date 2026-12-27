# @mstar-factory/hub

`@mstar-factory/hub` 是 Morning Star Factory 的进程内 Hub 领域核心，作为库在桌面应用进程内运行，不启动独立守护进程，也不监听 HTTP 或 WebSocket 端口，不使用控制文件、pid 文件或 loopback 探活。包的运行时依赖只有 `workspace:*` 的 `@mstar-factory/node`（共享领域类型与 `LeaseDb` 契约），测试文件与源码并排放置为 `*.test.ts`。[package.json](package.json) 提供 `pnpm typecheck`（`tsc --noEmit`）与 `pnpm test`（`vitest run --passWithNoTests`）两个脚本。

多数模块只依赖 TypeScript 类型、纯函数与注入的 `LeaseDb`；少数模块使用特定宿主能力：`src/hub-events.ts` 使用 `node:crypto` 的 `randomUUID` 生成事件标识，`src/release-lock.ts` 使用 `node:fs` 与 `node:url` 读取旁边的 `release-lock.json`。`src/external-brain-port.ts`、`src/mindcore-port.ts` 与 `src/handoff-header.ts` 本身不导入 Node 内置模块，也不导入具体的驱动引擎或 `mindcore` 原生包。

## 包入口与模块清单

包入口 [src/index.ts](src/index.ts) 直接导出以下内容：

- `src/foreman-redact.ts` 的 `redact`。
- `src/external-brain-port.ts` 的 `EXTERNAL_BRAIN_REFUSAL_CODES` 与全部端口类型（`ExternalBrainPort`、`ExternalBrainSession`、`ExternalBrainFrame`、`ExternalBrainUsage`、`ExternalBrainModelCatalog`、`ExternalBrainRefusalCode` 等）。
- `src/foreman-episode.ts` 的 `ForemanFrameEvent` 类型、`src/foreman-timeline.ts` 的 `projectTimeline` 及其类型，以及 `src/foreman-conversation.ts` 的会话记录与快照类型。
- 以 `export *` 重新导出的 6 个模块：`canvas-surfaces.ts`、`foreman-intent.ts`、`handoff-header.ts`、`hub-events.ts`、`mindcore-port.ts` 与 `scene-ir.ts`。

下表覆盖 `src/` 目录的全部非测试模块。未列入 `index.ts` 的模块（如 `createBus`、`createStore`、`createForemanEpisodeService`）由调用方按模块文件路径直接导入；桌面端 `single-process-hub.ts` 也采用这种直接引用 `packages/hub/src/*.ts` 的方式。

| 模块文件 | 职责与关键导出 |
| --- | --- |
| `src/bus.ts` | `createBus()` 与 `Bus`：进程内同步扇出队列，支持 `factory.created`、`cell.created`、`foreman.episode`、`foreman.frame`、`foreman.alarm`、`foreman.worker`、`foreman.turn`、`hub.inbox`、`hub.outbox`、`canvas.state` 十类事件；`emit` 重入时追加到当前队列，订阅者先按类型 `on` 投递再给 `onAny`，单个订阅者抛错会被记录并继续投递给后续订阅者，`onAny` 返回取消订阅函数。 |
| `src/store.ts` | `Store` 与 `createStore(db?)`：构造时从注入的 `LeaseDb` 调用 `readFactories` 一次性水合工厂列表，`putFactory` 先执行 `writeFactory` 写库再更新内存映射；单元（`Cell`）只保存在内存映射中，`putCell` 不写数据库；未传 `db` 时为纯内存存储。 |
| `src/scene-ir.ts` | 画布场景模型（Scene IR）与编译函数 `buildFactorySceneIR`：描述设备（`local`/`lan`/`tailscale`）、执行体（`managed_orche`/`managed_subagent`/`external_hc` 及 `orche`/`pm`/`mgr`/`drt`/`external` 角色与运行状态）、工厂、工具调用、用量、拒绝通知（`SceneRefusalNoticeIR`）、决策卡、记忆候选与摘要；另导出 `toSceneEventIR` 场景事件与 `derivePetCueFromScene` 桌宠提示推导。 |
| `src/canvas-surfaces.ts` | 持久化画布动态面板表 `canvas_surfaces`：`ensureCanvasSurfaceSchema`、`upsertCanvasSurface`、`getCanvasSurface`、`listCanvasSurfaces`、`setCanvasSurfacePinned`、`deleteCanvasSurface`。仅允许 `source: "assistant"`（其他来源拒绝 `CANVAS_SURFACE_AUTHORITY_DENIED`）；标题上限 `120` 个 UTF-16 码元，DSL 的 UTF-8 字节上限 `CANVAS_SURFACE_MAX_DSL_BYTES` 为 `32768`，置顶数量上限 `CANVAS_SURFACE_MAX_PINNED` 为 `12`；其余错误码为 `CANVAS_SURFACE_INVALID_INPUT`、`CANVAS_SURFACE_DSL_TOO_LARGE`、`CANVAS_SURFACE_LIMIT_REACHED`、`CANVAS_SURFACE_NOT_FOUND` 与 `CANVAS_SURFACE_UNAVAILABLE`。 |
| `src/external-brain-port.ts` | `ExternalBrainPort` 与 `ExternalBrainSession` 接口、流式帧 `ExternalBrainFrame`、用量 `ExternalBrainUsage`、模型目录与偏好类型、`EXTERNAL_BRAIN_REFUSAL_CODES` 及可序列化结果信封 `ExternalBrainResult<T>`，详见下文「外部驱动引擎端口」。 |
| `src/mindcore-port.ts` | 与具体运行时版本解耦的 Mindcore 记忆端口：定义 `MINDCORE_ERROR_CODES`（`SCOPE_DENIED`、`JOURNAL_DIR_REQUIRED`、`READ_ONLY_SECONDARY`、`NOT_AUTHORIZED`、`STORE_ALREADY_OPEN`、`NOT_FOUND`、`CONFLICT`、`INVALID_INPUT`、`UNAVAILABLE`、`INTERNAL_ERROR`）、作用域（`hub` 或带 `factoryId` 的 `factory`）、打开模式（`read_write`/`read_only`/`auto`）与访问模式（`read_write`/`shared_sqlite`/`read_only`）；`MindcoreClientPort` 负责实例与 Mind 句柄生命周期，`MindcoreHandlePort` 提供 `recallContext`（默认上限 `DEFAULT_RECALL_CONTEXT_MAX_BYTES` 为 `16384` 字节）、`capture`、`review`、`absorb`、`adopt`、画像、授权与知识摄入分页接口；另含 `resolveMindDirectory`、`validateMindcoreExtensions`、`buildCaptureExtensions`、`validateKnowledgeReserve`、`filterAndRankSuperseded`、`isSupersededRecord` 与 `driveIngestLoop`（步进输出上限默认 `8192` 字节，固定 `reasoningBudget: "low"`）等辅助函数。桌面端由 `apps/desktop/src/mindcore-bridge.ts` 桥接到 `mindcore-nshm`。 |
| `src/foreman-episode.ts` | `createForemanEpisodeService(deps: ForemanEpisodeDeps)` 构建 `ForemanEpisodeService`：必填 `db`、`port`、`target`，可选 `now`、`emit`、`onAlarm`、`onFrame`、`onTurnSettled`、`sessionRequest`、`contextFor`、`deferralBoundMs`、`handoffHeader`、`intentRecoveryCutoffMs`、`onSoftWatermark` 与计时器注入点。服务方法包括 `wake`（单次唤醒认领、上限 `EPISODE_DEADLINE_MS` 为 `120000 ms`）、`turn`（可选人类回合入口）、`inFlight`、`turnActive`、`conversationState`、`stop`（拒绝排队唤醒并排空驻留会话）、`cancelTurn`、`advertisedModels` 与 `currentModel`；常量包含 `WAKE_REFUSALS`、`SEAL_REASONS` 与结果文案。 |
| `src/foreman-resident.ts` | 驻留会话生命周期与重启记账：`createResidentEpisode`、`sealDecision`、`EPISODE_BOUNDS`、`TURN_REFUSALS`、`TurnAdmission`，以及重启恢复函数 `settleOrphanedEpisodes` 与 `createRestartRecovery`。基于 `claimHumanTurn` 保证同一 `turnId` 幂等返回 `duplicate`，在工作集增长触发轮换阈值时先封存旧会话再认领新回合，非完成回合统一取消并关闭会话以获取回收证明。 |
| `src/foreman-intent.ts` | `mstar-intent/v1` 严格意图协议（`INTENT_VERSION = 1`，动作 `dispatch`/`reply`/`stop`/`none`）：每回合一个围栏 JSON 代码块，`parseMstarIntent`、`admitIntent`、单次修复规划（`buildRepairPrompt`、`planIntentRepair`）、结构化输出（`structuredShotSchema`、`intentFromStructuredShot`、`shotModeFor`）与 worker 输出包裹标记；`foreman_intents` 表是 Hub 单写者意图日志（`ensureIntentSchema`、`recordIntent`、`applyIntentReceipt`、`listIntents`、`pendingIntents`、`runIntentOutbox`）；规范 `dispatchId` 为四段 `${factoryId}/${orderId}/${cellId}/${attemptNo}`，旧三段式经 `parseDispatchId`/`normalizeLegacyIntentRow` 只读归一；`reconcileStalePendingIntents`（标记 `CRASH_RECOVERY_STALE_PENDING`）处理崩溃残留，`recordBaseHead`/`enforceBaseHeadDelta` 校验 base HEAD 约束。每工厂 `notepad.sqlite` 中的旧 `factory_intent_log` 由 `@mstar-factory/node` 保留兼容。 |
| `src/handoff-header.ts` | 会话交接头持久化与后台压缩：`ensureHandoffHeaderSchema`、`saveHandoffHeader`、`loadHandoffHeader` 与四段上下文组装 `assembleFourSegmentContext`。软触发阈值为 `HANDOFF_SOFT_RATIO`（`0.6`，乘 `EPISODE_GROWTH_BOUND_BYTES` 得 `HANDOFF_SOFT_THRESHOLD_BYTES`）；压缩请求固定 `reasoningBudget: "low"`（`HANDOFF_REASONING_BUDGET`），输出经 `truncateUtf8Bytes` 强制截断到 `HANDOFF_MAX_BYTES`（`4096` UTF-8 字节）硬上限；组装时过滤已被替代（superseded）或标记作废的记忆条目并中和标记，`createHandoffCompactor` 管理后台压缩触发。 |
| `src/hub-events.ts` | 基于 `LeaseDb` 的收件箱/发件箱事件内核、注意力门禁与会话调度器：事件分 `L0`/`L1`/`L2` 三级，L2 决策卡正文上限 `L2_MAX_CHARS` 为 `450` 个 Unicode 码点；`enqueueInboxEvent`、`claimNextInboxEvent`（默认租约 `30000 ms`、默认最大尝试 `3` 次，支持去重键与过期认领回收 `reclaimExpiredInboxClaims`）、`completeInboxEvent`、`releaseInboxEvent`、`failInboxEvent`；`appendOutboxCard`（带游标读取、送达标记 `markOutboxDelivered` 与确认 `acknowledgeOutboxCard`）；`appendChiefMessage`/`listChiefMessages`、受跟踪派发记录、零模型调用的确定性 `createAttentionGate`（`AttentionGate`）与 `createSessionScheduler`（`SessionScheduler`）。 |
| `src/foreman-alarms.ts` | 持久化操作员告警表 `foreman_alarms`：`ensureForemanAlarmSchema`、`recordForemanAlarm`、`listForemanAlarms`（按最新在前返回）与 `acknowledgeForemanAlarm`（确认一次后记录 `acknowledgedAt`）。 |
| `src/repo-mounts.ts` | 持久化仓库挂载表 `repo_mounts`：`ensureRepoMountSchema`、`upsertRepoMount`、`deleteRepoMount` 与 `listRepoMounts(db, factoryId?)`，按不透明仓库句柄保存路径与所属工厂，供重启后重新水合。 |
| `src/foreman-conversation.ts` | 纯函数投影 `projectConversation(entries)`：把归档（Archive）行转换为面板会话条目 `ConversationEntry`（角色 `human`/`foreman`/`turn-failed`）与 `ConversationSnapshot`，输出前经过 `redact` 脱敏。 |
| `src/foreman-timeline.ts` | 纯函数投影 `projectTimeline`：把归档与告警行整理为时间线快照 `TimelineSnapshot`、`TimelineRecord` 与 `TimelineProjection`，识别旧版载体不可用（`carrier-unavailable`）结果。 |
| `src/foreman-projection.ts` | 会话与时间线共用的守卫：`isInstant` 要求带时区偏移或 `Z` 的 ISO 时间（裸本地时间返回 `false`），`OUTCOMES` 定义封闭的合法结果字符串集合，防止两种投影对同一行给出不一致解释。 |
| `src/foreman-working-set.ts` | 驻留基线与工作集测量：`FOREMAN_STANDING` 冻结基线文本，`WORKING_SET_LIMIT_BYTES`（`131072`，即 `128 KiB`）限制首条输入的 JSON 字节数，`EPISODE_GROWTH_BOUND_BYTES`（`524288`，即 `512 KiB`）与预留余量 `EPISODE_RESERVED_MARGIN_BYTES`（`32768`，即 `32 KiB`）共同决定轮换与硬准入上界；提供标记中和 `neutralizeMarkers`、基线组装与测量函数。 |
| `src/foreman-redact.ts` | 按固定形状做密钥脱敏：`redact`、`redactValue`、`redactPathValue` 与 `CREDENTIAL_SHAPES`，覆盖 `sk-` 令牌、`Bearer` 令牌、`43` 位 base64url 令牌、PEM 私钥块以及常见 `key`/`token`/`secret`/`password` 键值对。匹配仅覆盖代码中列出的正则形状，未匹配形状或跨字段拆分的字符串保持原样。 |
| `src/release-lock.ts` | 读取并校验旁边的 `release-lock.json`：导出 `parseReleaseLock`、`loadReleaseLock` 与冻结常量 `APP_RELEASE_LOCK`，校验规则见下文「发布版本锁」。 |

## 外部驱动引擎端口

`ExternalBrainPort`（`src/external-brain-port.ts`）把 Foreman 领域核心与执行模型回合的外部宿主进程隔开：适配器负责目标可执行文件、宿主认证与进程组管理，Hub 负责会话认领、回合准入、意图处理与归档。所有端口操作返回可序列化的 `ExternalBrainResult<T>`：成功为 `{ ok: true, value }`；失败为 `{ ok: false, code, message, promptDispatched?, retryable? }`，其中 `promptDispatched` 标记提示词是否已发给外部进程，`retryable` 给出是否适合重试的判断。

### 接口与生命周期能力

- `ExternalBrainPort`：必需方法为 `discover(input?: { loginShell?: boolean })`、`probe(target)` 与 `openSession(request)`；可选方法为 `reclaim?(pgid)`（接管并回收上一个 Hub 遗留的进程组）与 `listModels?(target)`（不发送提示词即可读取运行时报告的模型目录）。
- `ExternalBrainSession`：`turn(prompt, onFrame, signal?)` 流式执行一个回合，`cancel()` 中止当前在途回合，`close()` 关闭会话并返回进程组回收证明 `ExternalBrainReclaimProof`。可选能力包括 `advertisedModels?()`（当前打开的会话报告的模型列表）、`currentModel?()`（会话当前使用的模型，运行时未报告时为 `null`）、`steer?(prompt)`（向进行中的回合插入转向提示词）与 `resumeToken?()`（驱动器支持时返回原生恢复令牌，否则为 `null`）。`session.pgid` 在适配器可提供进程组 id 时存在，供重启恢复调用 `reclaim(pgid)`。
- 回收证明：`ExternalBrainReclaimProof` 的 `pgid` 在未启动进程时为 `null`，`treeState` 取值为 `"gone"`、`"alive"`、`"unverified"`，未启动进程时为 `null`。

### 拒绝码

`EXTERNAL_BRAIN_REFUSAL_CODES` 固定为以下 `12` 个字符串字面量，作为 `ExternalBrainRefusalCode` 联合类型跨端口边界传递：

| 拒绝码 | 语义 | 拒绝码 | 语义 |
| --- | --- | --- | --- |
| `HOST_AUTH_UNAVAILABLE` | 宿主认证不可用，需要用户先完成登录或授权 | `RATE_LIMITED` | 模型或宿主限流 |
| `UNSUPPORTED` | 目标运行时或会话不支持该可选能力 | `QUOTA_EXCEEDED` | 额度或配额耗尽 |
| `TIMEOUT` | 探测、打开或回合操作超时 | `MODEL_NOT_FOUND` | 请求的模型不存在或不可用 |
| `CANCELLED` | 操作被取消或中断 | `CONTEXT_OVERFLOW` | 上下文长度超出模型窗口 |
| `NOT_INSTALLED` | 目标驱动引擎未安装 | `INVALID_REQUEST` | 请求参数不合法 |
| `PROBE_FAILED` | 驱动引擎探测未通过 | `PROVIDER_FAILED` | 模型提供方或驱动执行失败 |

`src/foreman-resident.ts` 的驻留回合在收到非完成结果时会取消并关闭当前会话、记录脱敏后的错误结果文本并封存当前驻留会话，下一次回合改开新会话；其中 `HOST_AUTH_UNAVAILABLE` 归类为 `OUTCOME_UNSUCCESSFUL` 并触发告警，其余非取消失败记为 `OUTCOME_TURN_ABORTED` 与 `cancelled`/`failed` 状态。

### 用量与流式帧

`ExternalBrainFrame` 有五种 `kind`：`text`（助手正文，唯一计入存储回复正文的帧类型）、`thought`（推理文本）、`tool_call`（工具调用起始，含 `callId`/`name`/`input`）、`tool_call_update`（工具调用更新，状态为 `pending`/`running`/`completed`/`failed`，可带 `output`、`isError`、`exitCode`、`diff`）与 `status`（状态行，可带 `detail`）。五种帧都可以携带可选的 `usage` 字段；所有帧都会转发给 `onFrame` 观察者，观察回调抛错不影响回合结果。

`ExternalBrainUsage` 的字段全部为 `number | null`：线协议未携带对应计数时保持 `null`，不做估算填充。字段为 `inputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`outputTokens`、`reasoningTokens`、`costUsd`（美元成本）、`contextWindowUsed` 与 `contextWindowSize`。模型调用用量由回合服务聚合后写入归档的模型调用记录。

### 模型目录与选择引导

端口通过分层模型目录支持不同能力的驱动引擎，避免假设所有引擎都提供完整模型列表：

- 目录层级 `ExternalBrainCatalogTier`：`catalog`（完整目录）、`default_only`（仅默认模型）、`session_advertised`（仅已打开会话报告的模型）与 `unavailable`（不提供模型列表）。`ExternalBrainTarget.catalogTier` 把这一信息带给调用方。
- 静态目录：`listModels(target)` 返回 `ExternalBrainModelCatalog`，包含按提供方分组的 `providers`（`ExternalBrainProvider` 的 `kind` 为 `"real"` 或 `"host_managed"`，每个提供方含 `models`）、可选 `defaultProvider` 与 `defaultModel`、是否支持自定义（`customizable`）与来源标识 `source`。每个 `ExternalBrainModel` 含 `modelId`、可选 `displayName`、`isDefault`、可选 `contextWindow`（上下文窗口大小）以及 `capabilities` 和 `reasoningEfforts` 字符串数组。
- 会话内模型查询：`ExternalBrainSession` 的 `advertisedModels()` 与 `currentModel()` 对应 `ForemanEpisodeService.advertisedModels(factoryId)` 与 `currentModel(factoryId)`，供驻留会话在打开后读取会话广告模型和当前模型；不支持时返回 `UNSUPPORTED`。
- 选择请求：`ExternalBrainModelPreference` 含 `modelId`、可选 `provider` 与 `reasoningEffort`（`string | null`）。`ExternalBrainOpenRequest` 还可指定 `target`、模型偏好、`cwd`（会话工作目录）与 `reasoningBudget?: "low"`（后台压缩等低推理预算调用使用）。

在桌面端，`apps/desktop/src/agents-hub-brain.ts` 的 `createAgentsHubBrainPort` 基于 `agents-hub-nshm` 实现上述接口，负责把原生发现、探测、模型列表与流式会话事件转换为端口契约。

## 发布版本锁

`src/release-lock.json` 是应用级发布版本锁，内容精确为：

```json
{ "appVersion": "0.1.0" }
```

`src/release-lock.ts` 在模块初始化时读取一次并导出冻结对象 `APP_RELEASE_LOCK`（`Object.freeze({ appVersion })`）。`parseReleaseLock` 只接受一个非数组对象且只含 `appVersion` 一个键；`appVersion` 必须匹配正则 `^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$`（精确 `x.y.z`，允许预发布后缀）。文件不可读、非合法 JSON、非对象、缺失字段、含未知键或版本格式不精确时均抛出 `Error`，消息格式为 `RELEASE_LOCK_INVALID: <source>: <detail>`；其中文件不可读与非合法 JSON 的 `<detail>` 分别为 `unreadable:` 与 `not JSON:` 后接底层 `error.message` 原文，其余校验使用 `not an object`、`unknown keys: ...` 与 `appVersion must be an exact version, got ...` 等固定描述。原生更新模块在编译时通过 `include_str!` 嵌入同一个 `release-lock.json`。

## 桌面端进程内挂载方式

桌面应用在 `apps/desktop/src/single-process-hub.ts` 中创建并持有 Hub 运行时，`App.tsx` 在其组件树挂载期间持有该运行时并在卸载时释放：

- `createSingleProcessHub(options)`：同步构建一个 `LiveHub`（满足 `SingleProcessHub` 接口）并返回，异步初始化结果通过 `whenReady()` 观察。运行时包含 `bus`、`store`、`episodes`（`ForemanEpisodeService | null`）、`reasoner`（`MindcoreReasoner | null`），并按配置挂载 `factoryExec`、`attentionGate`、`scheduler`、`hcEvents`、`outboxIngestor` 与 `mstarViewBridge`。生命周期与统计方法包括 `activeWork()`（统计在途唤醒、进行中的准入与打开的驻留会话）、`whenReady()`、`turnActive()`、`drain()`、`resume()` 与 `dispose()`；接口还暴露 `listFactories`、`createFactory`、`sendMessage`、`cancelTurn`、`listAlarms`、`acknowledgeAlarm`、`listModels`、`advertisedModels`、`currentModel` 以及仓库挂载、worktree、意图与记忆审阅等方法。
- 存储挂载：桌面端通过 `apps/desktop/src/store-nsh.ts` 的 `openHubStore()` 调用 `@mstar-factory/node` 的 `openLeaseDb`，传入 `HUB_STORE_OPTIONS`（`readOnly: false`、`timeoutMs: 5000`）和基于 `mstar-store` 的 `openStore` 适配器。数据库文件固定为 `${dataDir}/hub-state/hub-state.sqlite`，桌面进程是唯一的 SQLite 写入者；宿主没有应用数据目录（`process.dataDir` 不可用）时 `openHubStore()` 返回 `null`。表结构 DDL 与迁移由 `@mstar-factory/node` 及各 Hub 模块的 `ensure*Schema` 在 TypeScript 侧执行。
- 驱动引擎与回合接线：未注入自定义 `ExternalBrainPort` 时，`build` 通过 `createAgentsHubBrainPort` 在已链接的 `agents-hub-nshm` 原生模块上构造端口，再调用 `createForemanEpisodeService` 创建会话服务，传入 `db`、`port`、`target`、回合结算回调、交接头读取器与软水位压缩回调等依赖；会话事件的 `emit` 回调将 `{ type: "foreman.episode", event }` 投递到 `bus`，`onFrame` 投递 `{ type: "foreman.frame", ... }`，`onTurnSettled` 投递 `{ type: "foreman.turn", ... }`。`ForemanConsole` 的用户输入调用 `hub.sendMessage(factoryId, text)` 进入回合准入，Hub 内部在 `cell.ready` 事件满足条件时调用 `episodes.wake()` 发起唤醒。
- `holdSingleProcessHub(options)`：内部调用 `build(options)` 并返回幂等的释放函数。就绪完成后把实例加入模块级 `heldRuntime` 集合；若释放发生在就绪之前，则在 `ready` 落定后立即调用 `hub.dispose()` 释放，不会留下已释放集合中的实例。
- `currentSingleProcessHub()` 与 `hubActivity()`：`currentSingleProcessHub()` 返回 `heldRuntime` 中最近持有的运行时，没有持有实例时返回 `null`；`hubActivity()` 面向 `src/updater.ts` 的更新控制器，将 `activeWork()`（所有持有实例计数求和）、`drain()` 与 `resume()` 转发到全部持有实例。`App.tsx` 在控制台就绪且选定了驱动引擎时通过 `holdSingleProcessHub` 挂载实例，卸载时调用释放函数。

整个挂载路径中，`packages/hub` 只作为被桌面进程加载的模块运行；对外通信仅经由适配器管理的驱动引擎会话与 `factory-exec` 管理的 `hc` 进程边界，没有独立 Hub 服务进程或本地控制端口。
