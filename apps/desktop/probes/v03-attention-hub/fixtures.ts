import { signal } from "nsh";
import type {
  CanonicalLeafRoleId,
  ConsoleViewId,
  LeafRoleOverride,
  MindcoreNodeSnapshot,
  RoleCardConfig,
  RoleCardId,
  WorkTemplateSnapshot,
} from "../../src/console-state-ports";
import type {
  CanvasNodeItem,
  ContextSegmentSummary,
  FactoryClusterItem,
  HubGateEventLine,
  L2DecisionCardItem,
  PetBubbleState,
} from "../../src/console-state-v3";
import type {
  HubAssistantL1Item,
  HubAssistantUserItem,
} from "../../src/components/HubAssistantPanel";

// Deterministic pure fixture data for the v0.3 Attention Hub native visual probe.
// Imports types ONLY from console-state-v3.ts so zero Node builtins are pulled in here.

export type ScenarioId = "s1" | "s2" | "s3" | "s4" | "s5";
export type ViewportMode = "wide" | "narrow";

export const DEFAULT_ASSISTANT_NAME = "小星";
export const MAX_ASSISTANT_NAME_LENGTH = 12;
export const DEFAULT_ENGINE_LABEL = "OMP (oh-my-pi)";
export const DEFAULT_CATALOG_TIER = "catalog";
export const DEFAULT_MODEL_SUMMARY = "OMP · default-high";

export const QUICK_CHIPS: readonly string[] = [
  "汇报当前产线状态",
  "列出待拍板事项",
];

export const SCENARIOS: readonly {
  readonly id: ScenarioId;
  readonly label: string;
  readonly shortLabel: string;
}[] = [
  { id: "s1", label: "1. 常态并发", shortLabel: "s1" },
  { id: "s2", label: "2. L2 拍板与交付到达", shortLabel: "s2" },
  { id: "s3", label: "3. 工作安排模板配置", shortLabel: "s3" },
  { id: "s4", label: "4. 节点简报与心智抽屉", shortLabel: "s4" },
  { id: "s5", label: "5. 窄屏 720×560 兜底", shortLabel: "s5" },
];

export const NAV_TABS: readonly {
  readonly id: ConsoleViewId;
  readonly label: string;
}[] = [
  { id: "canvas", label: "画布总览" },
  { id: "templates", label: "工作安排模板" },
  { id: "list", label: "清单兜底" },
  { id: "settings", label: "驱动与设置" },
];

export const FORBIDDEN_UI_COPY = [
  "Agents Hub",
  "大脑",
  "Foreman 脑",
  "designme.dev",
  "hc --keep",
  "/skill:",
] as const;

export function normalizeProbeAssistantName(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const clamped = trimmed.slice(0, MAX_ASSISTANT_NAME_LENGTH).trim();
  return clamped.length === 0 ? null : clamped;
}

export function clampProbeZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  const clamped = Math.min(1.5, Math.max(0.5, zoom));
  return Math.round(clamped * 10) / 10;
}

function baseClusters(): readonly FactoryClusterItem[] {
  return [
    {
      id: "mstar-factory",
      name: "mstar-factory",
      repoLabel: "~/workspace/ai/mstar-factory",
      featured: true,
      status: "attention",
      statusText: "待拍板 L2",
      pendingL2Count: 1,
      activeWorkerCount: 5,
      hasOpenAlarm: true,
      mind: {
        id: "mind:mstar-factory",
        factoryId: "mstar-factory",
        label: "Mindcore · factory:mstar-factory",
        rev: 18,
        cognitionCount: 2,
        cognitionNotes: [
          "判断 #1：跨平台多进程严禁依赖 Unix Socket 或常驻 daemon（macOS/Linux/Windows 一致）",
          "判断 #2：L2 决策卡与发布动作禁止预选默认项，必须显式列出风险与可逆替代",
        ],
        candidates: [
          {
            id: "cand-1",
            principal: "orche:v03-inbox",
            source: "wt/v03-inbox-outbox · capture",
            kind: "决策约束",
            text: "零模型门禁合批窗口设为事件驱动防抖，不启后台定时轮询。",
            status: "pending",
          },
          {
            id: "cand-2",
            principal: "orche:ci-cache",
            source: "wt/release-ci-cache · capture",
            kind: "构建经验",
            text: "Cargo target 缓存需按 rustc 版本哈希隔离，防止跨平台构建命中失效。",
            status: "pending",
          },
          {
            id: "cand-3",
            principal: "orche:v03-inbox",
            source: "wt/v03-inbox-outbox · capture",
            kind: "接口约定",
            text: "workspace/outbox/ 投递采用临时文件 write + rename 原子落盘，Hub 按 idempotency_key 吸入。",
            status: "pending",
          },
        ],
        liveConnected: true,
      },
      lanes: [
        {
          id: "lane-orche-1",
          orche: {
            id: "orche-1",
            factoryId: "mstar-factory",
            parentId: "mind:mstar-factory",
            kind: "orche",
            roleLabel: "Foreman",
            title: "orche-1",
            addr: "t3a1",
            harness: "OMP (oh-my-pi)",
            model: "default-high",
            worktree: "wt/v03-inbox-outbox",
            status: "running",
            statusText: "运行中",
            elapsed: "06:42",
            hetero: false,
            brief:
              "已完成 inbox 原子落盘接口草案，研发席位正在补齐幂等重放单测。\n安全审查（Codex）同步进行 Windows 覆盖语义交叉核对，目前无阻塞。",
            l2CardId: null,
            hasMStarView: true,
            mstarViewLabel: "设计文档 · inbox-outbox-v1.md",
            files: ["crates/mstar-store/src/inbox.rs", "draft-spec/inbox-outbox-v1.md"],
            snippet:
              "[t3a1] outbox: write tmp -> rename inbox-004.json (atomic)\n[t3a1] mindcore-mcp: capture cand-3 accepted (pending review)",
            diff:
              " M crates/mstar-store/src/inbox.rs\n+  pub fn ingest_atomic(key: &str, payload: &str)",
          },
          workers: [
            {
              id: "w-pm-core",
              factoryId: "mstar-factory",
              parentId: "orche-1",
              kind: "worker",
              roleLabel: "研发",
              title: "pm-core",
              addr: "t3a2",
              harness: "OMP (oh-my-pi)",
              model: "default-high",
              worktree: "wt/v03-inbox-outbox",
              status: "running",
              statusText: "运行中",
              elapsed: "05:18",
              hetero: false,
              brief: "正在核对 idempotency_key 唯一索引边界，等待安全审查席位给出交叉复核意见。",
              l2CardId: null,
              hasMStarView: false,
              mstarViewLabel: null,
              files: [".mstar/plans/inbox-contract.md"],
              snippet: "[t3a2] 等待 qc-specialist-2 跨引擎复核结果",
              diff: " M .mstar/plans/inbox-contract.md",
            },
            {
              id: "w-fullstack",
              factoryId: "mstar-factory",
              parentId: "orche-1",
              kind: "worker",
              roleLabel: "专家",
              title: "fullstack-dev",
              addr: "t3a3",
              harness: "OMP (oh-my-pi)",
              model: "reasoning-pro",
              worktree: "wt/v03-inbox-outbox",
              status: "running",
              statusText: "运行中",
              elapsed: "04:12",
              hetero: false,
              brief: "正在补充 inbox 幂等重放单元测试，确认重复事件只写入一条记录。",
              l2CardId: null,
              hasMStarView: false,
              mstarViewLabel: null,
              files: ["src/store/inbox.rs"],
              snippet: "[t3a3] cargo test --lib inbox_replay",
              diff: " M src/store/inbox.rs (+64 -11)\n+  assert_eq!(replay_count, 1);",
            },
            {
              id: "w-qc2",
              factoryId: "mstar-factory",
              parentId: "orche-1",
              kind: "worker",
              roleLabel: "专家",
              title: "安全审查",
              addr: "t3a9",
              harness: "Codex",
              model: "gpt-5-codex",
              worktree: "wt/v03-inbox-outbox",
              status: "running",
              statusText: "交叉复核中",
              elapsed: "03:05",
              hetero: true,
              brief: "跨引擎只读复核中：重点检查 Windows 文件 rename 覆盖语义与锁重试安全性。",
              l2CardId: null,
              hasMStarView: true,
              mstarViewLabel: "审查包 · qc-review-cross.md",
              files: ["(只读审查，无工作区修改)"],
              snippet: "[t3a9] 校验 Windows rename 覆盖语义与锁重试",
              diff: " (只读审查，无改动)",
            },
          ],
        },
        {
          id: "lane-orche-2",
          orche: {
            id: "orche-2",
            factoryId: "mstar-factory",
            parentId: "mind:mstar-factory",
            kind: "orche",
            roleLabel: "Foreman",
            title: "orche-2",
            addr: "t3b4",
            harness: "Codex",
            model: "gpt-5-codex",
            worktree: "wt/release-ci-cache",
            status: "attention",
            statusText: "待拍板 L2",
            elapsed: "11:08",
            hetero: false,
            brief:
              "CI 缓存键隔离补丁已完成三平台格式校验，交付物与多图对比包已就绪。\n等待你确认：推分支生成 PR 草案、补充 Windows dry-run 日志，或放弃补丁。",
            l2CardId: "l2-ci-cache",
            hasMStarView: true,
            mstarViewLabel: "交付原型与 diff 对比包",
            files: [".github/workflows/release.yml", "docs/ci-cache-note.md"],
            snippet:
              "[t3b4] drt-ci (t3b5) 已完成 CI 缓存键隔离补丁\n[t3b4] outbox/ci-cache.json 已投递 L2 拍板卡",
            diff:
              " M .github/workflows/release.yml (+12 -4)\n+  key: cargo-toolchain-lock-hash\n A docs/ci-cache-note.md (+6)",
          },
          workers: [
            {
              id: "w-drt-ci",
              factoryId: "mstar-factory",
              parentId: "orche-2",
              kind: "worker",
              roleLabel: "专家",
              title: "drt-ci",
              addr: "t3b5",
              harness: "Codex",
              model: "gpt-5-codex",
              worktree: "wt/release-ci-cache",
              status: "done",
              statusText: "已完成",
              elapsed: "08:54",
              hetero: false,
              brief: "已验证缓存键在 macOS / Linux / Windows 矩阵下格式一致，退出码 0，已交回 orche-2 汇总。",
              l2CardId: null,
              hasMStarView: true,
              mstarViewLabel: "差异补丁 · ci-cache-diff.patch",
              files: [".github/workflows/release.yml", "docs/ci-cache-note.md"],
              snippet: "[t3b5] exit=0，产出 diff 摘要与回滚方案",
              diff: " M .github/workflows/release.yml (+12 -4)\n A docs/ci-cache-note.md (+6)",
            },
          ],
        },
      ],
    },
    {
      id: "mindcore",
      name: "mindcore",
      repoLabel: "~/workspace/ai/mindcore",
      featured: false,
      status: "running",
      statusText: "运行中",
      pendingL2Count: 0,
      activeWorkerCount: 3,
      hasOpenAlarm: false,
      mind: {
        id: "mind:mindcore",
        factoryId: "mindcore",
        label: "Mindcore · factory:mindcore",
        rev: 42,
        cognitionCount: 3,
        cognitionNotes: [
          "判断 #1：嵌入式 store 多进程 Owner 协议需同时覆盖 macOS/Linux/Windows",
          "判断 #2：mindcore-mcp (stdio) 与 mindcore-cli 共享纯 Rust 内核",
          "判断 #3：所有只读查询保持无锁并发，写入走单写串行队列",
        ],
        candidates: [
          {
            id: "cand-mc-1",
            principal: "orche:mp-owner",
            source: "wt/multiprocess-owner · capture",
            kind: "并发验证",
            text: "记录多进程并发 capture 幂等 key 冲突重试的边界用例。",
            status: "pending",
          },
        ],
        liveConnected: true,
      },
      lanes: [
        {
          id: "lane-mc-1",
          orche: {
            id: "orche-mc",
            factoryId: "mindcore",
            parentId: "mind:mindcore",
            kind: "orche",
            roleLabel: "Foreman",
            title: "orche (t4c2)",
            addr: "t4c2",
            harness: "Claude Code",
            model: "claude-sonnet-4",
            worktree: "wt/multiprocess-owner",
            status: "running",
            statusText: "运行中",
            elapsed: "14:20",
            hetero: false,
            brief:
              "正在对齐 mindcore-mcp (stdio) 与 mindcore-cli 共用鉴权层。\n跨平台并发核验暂未发现锁死或数据损坏。",
            l2CardId: null,
            hasMStarView: true,
            mstarViewLabel: "设计包 · rfc-multiprocess-v2.md",
            files: ["crates/mindcore-mcp/src/stdio.rs"],
            snippet: "[t4c2] pm-mp 拆解 CLI 与 stdio MCP 共用鉴权层",
            diff: " M crates/mindcore-mcp/src/stdio.rs",
          },
          workers: [
            {
              id: "w-pm-mp",
              factoryId: "mindcore",
              parentId: "orche-mc",
              kind: "worker",
              roleLabel: "研发",
              title: "pm-mp",
              addr: "t4c3",
              harness: "Claude Code",
              model: "claude-sonnet-4",
              worktree: "wt/multiprocess-owner",
              status: "running",
              statusText: "运行中",
              elapsed: "12:04",
              hetero: false,
              brief: "正在汇总 principal 吊销与只读降级边界条件。",
              l2CardId: null,
              hasMStarView: false,
              mstarViewLabel: null,
              files: [".mstar/plans/mp-owner.md"],
              snippet: "[t4c3] 汇总 principal 吊销规则",
              diff: " M .mstar/plans/mp-owner.md",
            },
            {
              id: "w-verifier-mc",
              factoryId: "mindcore",
              parentId: "orche-mc",
              kind: "worker",
              roleLabel: "管理",
              title: "verifier",
              addr: "t4c7",
              harness: "OMP (oh-my-pi)",
              model: "default-high",
              worktree: "wt/multiprocess-owner",
              status: "running",
              statusText: "验真中",
              elapsed: "07:31",
              hetero: true,
              brief: "模拟双进程读写冲突：当前样本均未出现锁死或损坏，正在整理证据表。",
              l2CardId: null,
              hasMStarView: true,
              mstarViewLabel: "验真矩阵 · verify-mp-matrix.md",
              files: ["(验真态，仅输出报告)"],
              snippet: "[t4c7] 双进程并发读写检查通过",
              diff: " (验真态，无工作区改动)",
            },
          ],
        },
      ],
    },
    {
      id: "demo-web",
      name: "demo-web",
      repoLabel: "~/workspace/demo-web",
      featured: false,
      status: "blocked",
      statusText: "阻塞",
      pendingL2Count: 1,
      activeWorkerCount: 2,
      hasOpenAlarm: true,
      mind: {
        id: "mind:demo-web",
        factoryId: "demo-web",
        label: "Mindcore · factory:demo-web",
        rev: 7,
        cognitionCount: 1,
        cognitionNotes: ["判断 #1：静态演示站构建前需确认是否允许更新锁定依赖"],
        candidates: [],
        liveConnected: false,
      },
      lanes: [
        {
          id: "lane-dw-1",
          orche: {
            id: "orche-dw",
            factoryId: "demo-web",
            parentId: "mind:demo-web",
            kind: "orche",
            roleLabel: "Foreman",
            title: "orche (t5d8)",
            addr: "t5d8",
            harness: "DSH",
            model: "dsh-default",
            worktree: "wt/landing-polish",
            status: "blocked",
            statusText: "阻塞",
            elapsed: "02:15",
            hetero: false,
            brief:
              "当前阻塞：frontend-dev 试图读取仓库外 ~/Assets/fonts/ 以替换标题字体，已被安全边界挂起。\n请在内联拍板区裁定拒绝越界并改用系统字体栈，或仅放行单次只读复制。",
            l2CardId: "l2-demo-perm",
            hasMStarView: false,
            mstarViewLabel: null,
            files: ["src/styles/hero.css"],
            snippet: "[t5d8] BLOCKED: 等待权限裁定（跨目录字体复制）",
            diff: " (暂停等待裁定，工作区未改动)",
          },
          workers: [
            {
              id: "w-fe-dw",
              factoryId: "demo-web",
              parentId: "orche-dw",
              kind: "worker",
              roleLabel: "专家",
              title: "frontend-dev",
              addr: "t5d9",
              harness: "DSH",
              model: "dsh-default",
              worktree: "wt/landing-polish",
              status: "blocked",
              statusText: "等待中",
              elapsed: "02:09",
              hetero: false,
              brief: "已暂停修改样式文件，等待父 Foreman 转发你的权限裁定结果。",
              l2CardId: null,
              hasMStarView: false,
              mstarViewLabel: null,
              files: ["src/styles/hero.css"],
              snippet: "[t5d9] 挂起等待权限指令",
              diff: " M src/styles/hero.css (待续)",
            },
          ],
        },
      ],
    },
  ];
}

function baseL2Cards(): readonly L2DecisionCardItem[] {
  // Strictly ZERO preselection: selectedOptionId starts at null for every card.
  return [
    {
      id: "l2-ci-cache",
      factoryId: "mstar-factory",
      nodeId: "orche-2",
      shortLabel: "CI 缓存交付已就绪",
      tone: "attention",
      badge: "L2 待拍板 · 交付到达",
      title: "orche-2：release-ci-cache 补丁已就绪",
      action: "决定如何处理 CI 缓存键隔离补丁",
      target: "mstar-factory · wt/release-ci-cache（2 个文件，+18/-6）",
      scope: "仅 .github/workflows/release.yml 与 docs/ci-cache-note.md",
      risk: "变更缓存键后首次 CI 会冷启动重建一次缓存，不改动线上运行时代码",
      reversible: "可先停留在分支草案，或直接 revert 恢复旧缓存键",
      options: [
        { id: "open-pr", label: "推分支并生成 PR 草案", detail: "先不合并，等待 CI 实测与人工审阅" },
        {
          id: "hold-review",
          label: "暂存工作区，要求补充 Windows 验证日志",
          detail: "由 drt-ci 续跑一次跨平台 dry-run",
        },
        { id: "drop", label: "放弃本补丁并清理 worktree", detail: "保持现有 release.yml 不变" },
      ],
      selectedOptionId: null,
      resolvedOptionId: null,
      resolvedAt: null,
    },
    {
      id: "l2-demo-perm",
      factoryId: "demo-web",
      nodeId: "orche-dw",
      shortLabel: "demo-web 权限待裁定",
      tone: "blocked",
      badge: "L2 待拍板 · 阻塞升级",
      title: "demo-web：frontend-dev 触发越界目录写入确认",
      action: "裁定是否允许读取/复制仓库外本地资源路径",
      target: "demo-web · wt/landing-polish（orche t5d8）",
      scope: "试图访问项目目录外的 ~/Assets/fonts/ 以替换演示页标题字体",
      risk: "放行会扩大本次会话的读取面；拒绝会保持离线系统字体栈",
      reversible: "推荐拒绝越界并保持系统字体，可随时撤销改由人工拷入仓库内",
      options: [
        {
          id: "deny-system",
          label: "拒绝越界访问，改用系统字体栈",
          detail: "零风险，立刻解除阻塞继续收尾",
        },
        {
          id: "allow-once",
          label: "仅放行单次只读复制（由人工确认路径）",
          detail: "需你确认目标文件名与版权归属",
        },
        { id: "pause", label: "保持挂起，等待你稍后接管 Herdr", detail: "不改动当前会话与文件" },
      ],
      selectedOptionId: null,
      resolvedOptionId: null,
      resolvedAt: null,
    },
  ];
}

function baseRoleCards(): readonly RoleCardConfig[] {
  return [
    {
      id: "foreman",
      title: "Foreman（工厂总管）",
      badge: "全局调度",
      harness: "OMP (oh-my-pi)",
      model: "default-high",
      note: "常驻统筹单一项目的多个并发任务与汇报收敛。",
    },
    {
      id: "pm",
      title: "研发（pm · 交付主线）",
      badge: "标准交付",
      harness: "OMP (oh-my-pi)",
      model: "default-high",
      note: "已安装 MStar Harness 插件，研发内部子角色默认由该引擎插件自动编排。",
    },
    {
      id: "mgr",
      title: "管理（mgr · 验证与巡检）",
      badge: "独立核验",
      harness: "Claude Code",
      model: "claude-sonnet-4",
      note: "负责独立验真、审计、调研与质量巡检，内部席位默认由插件编排。",
    },
    {
      id: "drt",
      title: "专家（drt · 专项直达与角色覆写）",
      badge: "专项直达",
      harness: "Codex",
      model: "gpt-5-codex",
      note: "处理小修、独立评审与定向专项单元。",
    },
  ];
}

function baseLeafRoles(): readonly LeafRoleOverride[] {
  return [
    { role: "architect", zh: "架构", mode: "plugin", harness: "OMP (oh-my-pi)", model: "reasoning-pro" },
    { role: "prototyper", zh: "原型", mode: "plugin", harness: "OMP (oh-my-pi)", model: "default-high" },
    { role: "verifier", zh: "验真", mode: "plugin", harness: "OMP (oh-my-pi)", model: "default-high" },
    { role: "code-reviewer", zh: "代码审查", mode: "plugin", harness: "Claude Code", model: "claude-sonnet-4" },
    { role: "fullstack-dev", zh: "全栈主线", mode: "plugin", harness: "OMP (oh-my-pi)", model: "reasoning-pro" },
    { role: "fullstack-dev-2", zh: "全栈并行", mode: "plugin", harness: "Codex", model: "gpt-5-codex" },
    { role: "frontend-dev", zh: "前端", mode: "plugin", harness: "DSH", model: "dsh-default" },
    { role: "qc-specialist", zh: "质量审查", mode: "plugin", harness: "OMP (oh-my-pi)", model: "default-high" },
    { role: "qc-specialist-2", zh: "安全审查", mode: "override", harness: "Codex", model: "gpt-5-codex" },
    { role: "ops-engineer", zh: "运维", mode: "plugin", harness: "Codex", model: "gpt-5-codex" },
    { role: "writing-specialist", zh: "文档", mode: "plugin", harness: "Claude Code", model: "claude-sonnet-4" },
    { role: "prompt-engineer", zh: "提示词", mode: "plugin", harness: "Claude Code", model: "claude-sonnet-4" },
  ];
}

export function baseTemplateSnapshot(): WorkTemplateSnapshot {
  return {
    roleCards: baseRoleCards(),
    leafRoles: baseLeafRoles(),
    importedFiles: [
      "foreman-default.md（已识别 · 只读兼容预览）",
      "ci-release.md（已识别 · 只读兼容预览）",
    ],
    dirtyCount: 0,
  };
}

export function baseGateEvents(): readonly HubGateEventLine[] {
  return [
    { id: "gate-1", at: "18:04", text: "hc.status t3a1 working (wt/v03-inbox-outbox)", zeroToken: true },
    { id: "gate-2", at: "18:05", text: "hc.status t3a2 working (pm-core)", zeroToken: true },
    { id: "gate-3", at: "18:06", text: "hc.status t3a9 working (安全审查 · Codex)", zeroToken: true },
    { id: "gate-4", at: "18:07", text: "outbox/ci-cache.json ingested (idempotent_key=ci-cache-001)", zeroToken: true },
    { id: "gate-5", at: "18:08", text: "hc.status t4c2 working (mindcore · Claude Code)", zeroToken: true },
    { id: "gate-6", at: "18:09", text: "hc.status t5d8 blocked (permission_wait)", zeroToken: true },
  ];
}

export function baseL1Messages(assistantName: string): readonly HubAssistantL1Item[] {
  return [
    {
      id: "m-l1-1",
      at: "18:09",
      sender: assistantName,
      title: "L1 进展简报 · mstar-factory",
      text: "结论：两条并发产线已共享单一 Factory Mind（rev 18），无锁死告警。orche-1 正在补齐原子投递单测；orche-2 的 CI 缓存补丁已完成验证并转为下方 L2 拍板卡。",
      deliverable: "deliverable/ci-cache-diff.patch",
      factoryId: "mstar-factory",
      targetNodeId: "orche-2",
    },
  ];
}

export function buildProbeContextSegments(
  assistantName: string,
  pendingL2Count: number,
  pendingCandidateCount: number,
  mindRev: number,
  inboxDeltaCount: number,
): readonly [
  ContextSegmentSummary,
  ContextSegmentSummary,
  ContextSegmentSummary,
  ContextSegmentSummary,
] {
  const name = normalizeProbeAssistantName(assistantName) ?? DEFAULT_ASSISTANT_NAME;
  return [
    {
      index: 1,
      title: "① 系统提示与工具（段内冻结）",
      badge: "静态可缓存",
      badgeTone: "done",
      body: `${name} 身份约束、L0/L1/L2 汇报门控、工作安排模板摘要与工具定义；同一段对话内保持冻结。`,
      bytes: null,
    },
    {
      index: 2,
      title: "② 交接头（0.6E 后台异步更新）",
      badge: "rev 4 · 612 B",
      badgeTone: "running",
      body: `最近更新：18:09 · 待拍板 L2 ${pendingL2Count} 项 · 待归并候选 ${pendingCandidateCount} 条 · Mindcore · factory:mstar-factory@rev${mindRev}`,
      bytes: 612,
    },
    {
      index: 3,
      title: "③ 最近轮次（换段完整保留）",
      badge: "2 轮原文",
      badgeTone: "neutral",
      body: "保留最近完整交互与已拍板的 owner-decisions.md 记录原文。",
      bytes: null,
    },
    {
      index: 4,
      title: "④ 本轮输入（Inbox 事件增量）",
      badge: `增量 ${inboxDeltaCount} 条`,
      badgeTone: "neutral",
      body: "来自持久化 hub_inbox 的本轮增量：用户输入原文、L1/L2 事件、零模型门禁合批计数（0 Token）。",
      bytes: null,
    },
  ];
}

export function buildProbePetBubble(
  assistantName: string,
  l2Cards: readonly L2DecisionCardItem[],
  clusters: readonly FactoryClusterItem[],
): PetBubbleState {
  const name = normalizeProbeAssistantName(assistantName) ?? DEFAULT_ASSISTANT_NAME;
  const pending = l2Cards.filter((card) => card.resolvedOptionId === null);
  const runningCount = clusters.reduce(
    (sum, cluster) =>
      sum +
      cluster.lanes.filter((lane) => lane.orche.status === "running").length,
    0,
  );
  const blockedCount = clusters.filter((cluster) => cluster.status === "blocked").length;

  if (pending.length > 0) {
    const hasBlocked = pending.some((card) => card.tone === "blocked");
    const lead = pending[0];
    return {
      badgeCount: pending.length,
      badgeTone: hasBlocked ? "blocked" : "attention",
      bubbleText: `${name}：${pending.length} 项待拍板 · ${lead.shortLabel}`,
      bubbleMeta: `点击展开 ${name} 主线并直达拍板卡`,
      bubbleTone: hasBlocked ? "blocked" : "urgent",
      captionText: `${name} · 桌宠 overlay`,
    };
  }

  if (blockedCount > 0) {
    return {
      badgeCount: 0,
      badgeTone: "zero",
      bubbleText: `${name}：${runningCount} 条产线运行中 · ${blockedCount} 项阻塞`,
      bubbleMeta: "点击查看阻塞详情",
      bubbleTone: "blocked",
      captionText: `${name} · 桌宠 overlay`,
    };
  }

  return {
    badgeCount: 0,
    badgeTone: "zero",
    bubbleText: `${name}：${runningCount} 条产线平稳运行 · 无待拍板`,
    bubbleMeta: `点击展开 ${name} 对话流`,
    bubbleTone: "calm",
    captionText: `${name} · 桌宠 overlay`,
  };
}

export function findNodeInClusters(
  clusters: readonly FactoryClusterItem[],
  nodeId: string | null,
): CanvasNodeItem | null {
  if (nodeId === null) return null;
  for (const cluster of clusters) {
    for (const lane of cluster.lanes) {
      if (lane.orche.id === nodeId) return lane.orche;
      for (const worker of lane.workers) {
        if (worker.id === nodeId) return worker;
      }
    }
  }
  return null;
}

export function findMindInClusters(
  clusters: readonly FactoryClusterItem[],
  factoryId: string | null,
): MindcoreNodeSnapshot | null {
  if (factoryId === null) return null;
  return clusters.find((cluster) => cluster.id === factoryId)?.mind ?? null;
}

export function createProbeStore() {
  const scenario = signal<ScenarioId>("s1");
  const viewport = signal<ViewportMode>("wide");
  const activeView = signal<ConsoleViewId>("canvas");
  const hubOpen = signal(true);
  const assistantName = signal(DEFAULT_ASSISTANT_NAME);

  const clusters = signal<readonly FactoryClusterItem[]>(baseClusters());
  const l2Cards = signal<readonly L2DecisionCardItem[]>(baseL2Cards());
  const gateEvents = signal<readonly HubGateEventLine[]>(baseGateEvents());
  const l1Messages = signal<readonly HubAssistantL1Item[]>(
    baseL1Messages(DEFAULT_ASSISTANT_NAME),
  );
  const userMessages = signal<readonly HubAssistantUserItem[]>([]);

  const highlightedL2Id = signal<string | null>(null);
  const inspectorOpen = signal(false);
  const inspectorMode = signal<"brief" | "mind">("brief");
  const selectedNodeId = signal<string | null>(null);
  const selectedMindFactoryId = signal<string | null>(null);
  const inspectorActionNotice = signal<string | null>(null);

  const contextModalOpen = signal(false);
  const canvasZoom = signal(1);
  const canvasPanX = signal(0);
  const canvasPanY = signal(0);

  const templateSnapshot = signal<WorkTemplateSnapshot>(baseTemplateSnapshot());
  const templateSaveNotice = signal<string | null>(null);

  const hubDraft = signal("");
  const composerStatus = signal<string>("确定性本地预览 · 零网络写入");

  let msgSeq = 1;

  const openInspector = (nodeId: string, mode: "brief" | "mind") => {
    inspectorActionNotice.set(null);
    if (mode === "mind" && nodeId.startsWith("mind:")) {
      const factoryId = nodeId.slice("mind:".length);
      selectedMindFactoryId.set(factoryId);
      selectedNodeId.set(null);
      inspectorMode.set("mind");
      inspectorOpen.set(true);
      return;
    }
    const found = findNodeInClusters(clusters(), nodeId);
    if (found !== null) {
      selectedNodeId.set(found.id);
      selectedMindFactoryId.set(found.factoryId);
      inspectorMode.set(mode);
      inspectorOpen.set(true);
      return;
    }
    const byMind = clusters().find((cluster) => cluster.mind.id === nodeId);
    if (byMind !== undefined) {
      selectedNodeId.set(null);
      selectedMindFactoryId.set(byMind.id);
      inspectorMode.set("mind");
      inspectorOpen.set(true);
    }
  };

  const closeInspector = () => {
    inspectorOpen.set(false);
  };

  const jumpToL2 = (cardId?: string) => {
    const pending = l2Cards().filter((card) => card.resolvedOptionId === null);
    const targetId = cardId ?? pending[0]?.id ?? l2Cards()[0]?.id ?? null;
    highlightedL2Id.set(targetId);
    hubOpen.set(true);
    if (viewport() === "narrow") {
      activeView.set("canvas");
    }
  };

  const applyScenario = (next: ScenarioId) => {
    scenario.set(next);
    inspectorActionNotice.set(null);
    contextModalOpen.set(false);
    templateSaveNotice.set(null);

    if (next === "s1") {
      viewport.set("wide");
      activeView.set("canvas");
      hubOpen.set(true);
      closeInspector();
      highlightedL2Id.set(null);
      canvasZoom.set(1);
      canvasPanX.set(0);
      canvasPanY.set(0);
      return;
    }
    if (next === "s2") {
      viewport.set("wide");
      activeView.set("canvas");
      hubOpen.set(true);
      closeInspector();
      const firstOpen = l2Cards().find((card) => card.resolvedOptionId === null);
      highlightedL2Id.set(firstOpen?.id ?? "l2-ci-cache");
      return;
    }
    if (next === "s3") {
      viewport.set("wide");
      activeView.set("templates");
      hubOpen.set(true);
      closeInspector();
      highlightedL2Id.set(null);
      return;
    }
    if (next === "s4") {
      viewport.set("wide");
      activeView.set("canvas");
      hubOpen.set(true);
      highlightedL2Id.set(null);
      openInspector("orche-2", "brief");
      return;
    }
    // s5: narrow 720x560 fallback
    viewport.set("narrow");
    activeView.set("canvas");
    hubOpen.set(false);
    closeInspector();
    highlightedL2Id.set(null);
  };

  return {
    scenario,
    viewport,
    activeView,
    hubOpen,
    assistantName,
    clusters,
    l2Cards,
    gateEvents,
    l1Messages,
    userMessages,
    highlightedL2Id,
    inspectorOpen,
    inspectorMode,
    selectedNodeId,
    selectedMindFactoryId,
    inspectorActionNotice,
    contextModalOpen,
    canvasZoom,
    canvasPanX,
    canvasPanY,
    templateSnapshot,
    templateSaveNotice,
    hubDraft,
    composerStatus,
    applyScenario,
    setViewport(mode: ViewportMode) {
      viewport.set(mode);
      if (mode === "narrow") {
        hubOpen.set(false);
      }
    },
    setActiveView(view: ConsoleViewId) {
      activeView.set(view);
      if (viewport() === "narrow") {
        hubOpen.set(false);
      }
    },
    toggleHub() {
      hubOpen.set(!hubOpen());
    },
    renameAssistant(rawName: string) {
      const normalized = normalizeProbeAssistantName(rawName);
      if (normalized === null) return;
      assistantName.set(normalized);
      l1Messages.set(
        l1Messages().map((item) => ({ ...item, sender: normalized })),
      );
    },
    selectL2Option(cardId: string, optionId: string) {
      l2Cards.set(
        l2Cards().map((card) =>
          card.id === cardId && card.resolvedOptionId === null
            ? { ...card, selectedOptionId: optionId }
            : card,
        ),
      );
    },
    confirmL2(cardId: string) {
      const target = l2Cards().find((card) => card.id === cardId);
      if (
        target === undefined ||
        target.selectedOptionId === null ||
        target.resolvedOptionId !== null
      ) {
        return;
      }
      l2Cards.set(
        l2Cards().map((card) =>
          card.id === cardId
            ? {
                ...card,
                resolvedOptionId: card.selectedOptionId,
                resolvedAt: "18:12",
                synced: true,
              }
            : card,
        ),
      );
      const nextCards = l2Cards();
      clusters.set(
        clusters().map((cluster) => {
          if (cluster.id !== target.factoryId) return cluster;
          const remaining = nextCards.filter(
            (card) =>
              card.factoryId === cluster.id && card.resolvedOptionId === null,
          ).length;
          return {
            ...cluster,
            pendingL2Count: remaining,
            hasOpenAlarm: remaining > 0,
            status:
              remaining === 0 && cluster.status === "attention"
                ? "running"
                : cluster.status,
            statusText:
              remaining === 0 && cluster.status === "attention"
                ? "运行中"
                : cluster.statusText,
          };
        }),
      );
      gateEvents.set([
        ...gateEvents(),
        {
          id: `gate-l2-${cardId}`,
          at: "18:12",
          text: `l2.decided ${cardId} -> ${target.selectedOptionId}`,
          zeroToken: true,
        },
      ]);
    },
    jumpToL2,
    openInspector,
    closeInspector,
    setInspectorMode(mode: "brief" | "mind") {
      inspectorMode.set(mode);
      inspectorActionNotice.set(null);
    },
    openMStarView(node: CanvasNodeItem) {
      inspectorActionNotice.set(
        `预览模式：MStar View 后端桥接未挂载，目标「${node.mstarViewLabel ?? node.title}」。`,
      );
    },
    takeoverHerdr(address: string, _factoryId?: string, _nodeId?: string) {
      const msg = `预览模式：Herdr 终端接管未挂载，目标地址 ${address}。`;
      inspectorActionNotice.set(msg);
      composerStatus.set(msg);
    },
    reviewCandidate(
      factoryId: string,
      candidateId: string,
      action: "promote" | "drop",
    ) {
      const targetCluster = clusters().find((cluster) => cluster.id === factoryId);
      if (targetCluster === undefined) return;
      const target = targetCluster.mind.candidates.find(
        (item) => item.id === candidateId,
      );
      if (target === undefined || target.status !== "pending") return;

      const nextStatus = action === "promote" ? "promoted" : "dropped";
      clusters.set(
        clusters().map((cluster) => {
          if (cluster.id !== factoryId) return cluster;
          return {
            ...cluster,
            mind: {
              ...cluster.mind,
              rev: action === "promote" ? cluster.mind.rev + 1 : cluster.mind.rev,
              candidates: cluster.mind.candidates.map((cand) =>
                cand.id === candidateId ? { ...cand, status: nextStatus } : cand,
              ),
            },
          };
        }),
      );
      inspectorActionNotice.set(
        action === "promote"
          ? `已将候选 ${candidateId} 纳入生效记录（rev +1，会话预览）`
          : `已丢弃候选 ${candidateId}（会话预览）`,
      );
    },
    absorbAllCandidates(factoryId: string) {
      const targetCluster = clusters().find((cluster) => cluster.id === factoryId);
      if (targetCluster === undefined) return;
      const pending = targetCluster.mind.candidates.filter(
        (item) => item.status === "pending",
      ).length;
      if (pending === 0) {
        inspectorActionNotice.set("当前没有待归并候选。");
        return;
      }
      clusters.set(
        clusters().map((cluster) => {
          if (cluster.id !== factoryId) return cluster;
          return {
            ...cluster,
            mind: {
              ...cluster.mind,
              rev: cluster.mind.rev + pending,
              candidates: cluster.mind.candidates.map((cand) =>
                cand.status === "pending" ? { ...cand, status: "promoted" } : cand,
              ),
            },
          };
        }),
      );
      inspectorActionNotice.set(`已串行归并 ${pending} 条候选（rev +${pending}，会话预览）`);
    },
    updateRoleCard(
      id: RoleCardId,
      patch: Partial<Pick<RoleCardConfig, "harness" | "model">>,
    ) {
      const prev = templateSnapshot();
      templateSnapshot.set({
        ...prev,
        dirtyCount: prev.dirtyCount + 1,
        roleCards: prev.roleCards.map((card) =>
          card.id === id ? { ...card, ...patch } : card,
        ),
      });
      templateSaveNotice.set(null);
    },
    updateLeafRole(
      role: CanonicalLeafRoleId,
      patch: Partial<Pick<LeafRoleOverride, "mode" | "harness" | "model">>,
    ) {
      const prev = templateSnapshot();
      templateSnapshot.set({
        ...prev,
        dirtyCount: prev.dirtyCount + 1,
        leafRoles: prev.leafRoles.map((item) =>
          item.role === role ? { ...item, ...patch } : item,
        ),
      });
      templateSaveNotice.set(null);
    },
    saveTemplates() {
      const current = templateSnapshot();
      templateSnapshot.set({ ...current, dirtyCount: 0 });
      templateSaveNotice.set("已在当前预览会话暂存模板配置（零磁盘写入）。");
    },
    sendMessage() {
      const text = hubDraft().trim();
      if (text.length === 0) return;
      const id = `msg-${msgSeq++}`;
      userMessages.set([
        ...userMessages(),
        {
          id,
          at: "18:13",
          text,
          factoryId: "mstar-factory",
          sender: "user",
          badge: "预览已接收",
        },
      ]);
      hubDraft.set("");
      composerStatus.set("已写入本地预览队列（无后端连接）");
    },
    resetView() {
      canvasZoom.set(1);
      canvasPanX.set(0);
      canvasPanY.set(0);
    },
    setZoom(next: number) {
      canvasZoom.set(clampProbeZoom(next));
    },
    setPan(x: number, y: number) {
      canvasPanX.set(x);
      canvasPanY.set(y);
    },
  };
}
