import { View, mount, signal, Text } from "nsh";
import { Button } from "nsh/base";
import { Window } from "nsh/desktop";
import {
  DEFAULT_ASSISTANT_NAME,
  type ContextSegmentSummary,
  type HubGateEventLine,
  type L2DecisionCardItem,
} from "../console-state-v3";
import { ContextHandoffModal } from "./ContextHandoffModal";
import {
  HubAssistantPanel,
  type HubAssistantL1Item,
  type HubAssistantUserItem,
} from "./HubAssistantPanel";

const GATE_EVENTS: readonly HubGateEventLine[] = [
  { id: "gate-1", at: "14:20", text: "worker t3a1 (mstar-factory) -> running", zeroToken: true },
  { id: "gate-2", at: "14:21", text: "hub_outbox #12 L2 card-ci -> delivered", zeroToken: true },
];

const L1_MESSAGES: readonly HubAssistantL1Item[] = [
  {
    id: "l1-1",
    at: "14:21",
    sender: "pm-main",
    title: "阶段简报",
    text: "mstar-factory 的 CI 缓存隔离补丁已完成验证。\n\n```mstar-intent\n{\"v\":1,\"action\":\"dispatch\",\"secret\":\"INTENT_PAYLOAD_SECRET\"}\n```\n可以直接查看结果。",
    deliverable: "ci-cache-report.md",
    factoryId: "mstar-factory",
    targetNodeId: "node-ci-1",
  },
];

const INITIAL_L2_CARDS: readonly (L2DecisionCardItem & { readonly at?: string })[] = [
  {
    id: "card-ci",
    at: "14:22",
    factoryId: "mstar-factory",
    nodeId: "node-ci-1",
    shortLabel: "CI 缓存交付已就绪",
    tone: "attention",
    badge: "L2 待拍板 · 交付确认",
    title: "合并 CI 缓存键隔离补丁",
    action: "合并到主干分支",
    target: "mstar-factory",
    scope: "仅更新 .github/workflows/ci.yml",
    risk: "首次冷启动会重建缓存",
    reversible: "可一键 revert 该 commit",
    options: [
      { id: "merge", label: "批准合并", detail: "立即记录并推进交付" },
      { id: "hold", label: "暂缓观察", detail: "保持现场等待人工复核" },
    ],
    selectedOptionId: null,
    resolvedOptionId: null,
    resolvedAt: null,
  },
  {
    id: "card-perm",
    at: "14:24",
    factoryId: "mstar-factory",
    nodeId: "node-perm-1",
    shortLabel: "跨目录字体权限阻塞",
    tone: "blocked",
    badge: "L2 待拍板 · 阻塞升级",
    title: "跨目录复制字体资产需要授权",
    action: "申请只读复制权限",
    target: "apps/desktop/assets",
    scope: "仅涉及字体静态文件",
    risk: "未授权前构建保持阻塞",
    reversible: "改为手动放置资源文件",
    options: [
      { id: "allow", label: "允许本次复制", detail: "记录一次性授权" },
      { id: "deny", label: "拒绝并挂起", detail: "等待人工处理" },
    ],
    selectedOptionId: null,
    resolvedOptionId: null,
    resolvedAt: null,
  },
];

const INITIAL_USER_MESSAGES: readonly HubAssistantUserItem[] = [
  {
    id: "u-1",
    at: "14:20",
    text: "帮我看下当前待处理项",
    factoryId: "mstar-factory",
    sender: "user",
  },
  {
    id: "a-1",
    at: "14:23",
    text: "已整理好 2 件事等你拿主意，都没有预选默认项。\n\n```mstar-intent\n{\"action\":\"reply_only\"}\n```",
    factoryId: "mstar-factory",
    sender: "assistant",
    badge: "已写入 hub_inbox",
    targetNodeId: "node-new-1",
  },
];

const SEGMENTS: readonly [
  ContextSegmentSummary,
  ContextSegmentSummary,
  ContextSegmentSummary,
  ContextSegmentSummary,
] = [
  {
    index: 1,
    title: "① 系统提示与工具（段内冻结）",
    badge: "静态可缓存",
    badgeTone: "done",
    body: "身份约束、L0/L1/L2 汇报门控与工具定义；段内冻结。",
    bytes: null,
  },
  {
    index: 2,
    title: "② 交接头（0.6E 后台异步更新）",
    badge: "rev 3 · 412 B",
    badgeTone: "running",
    body: "待拍板 L2 2 项 · 待归并候选 1 条。",
    bytes: 412,
  },
  {
    index: 3,
    title: "③ 最近轮次（换段完整保留）",
    badge: "6 轮原文",
    badgeTone: "neutral",
    body: "保留最近完整交互与 owner-decisions.md 记录原文。",
    bytes: null,
  },
  {
    index: 4,
    title: "④ 本轮输入（Inbox 事件增量）",
    badge: "增量 2 条",
    badgeTone: "neutral",
    body: "来自持久化 hub_inbox 的本轮增量。",
    bytes: null,
  },
];

const assistantName = signal(DEFAULT_ASSISTANT_NAME);
const l1Messages = signal<readonly HubAssistantL1Item[]>(L1_MESSAGES);
const l2Cards = signal<readonly (L2DecisionCardItem & { readonly at?: string })[]>(INITIAL_L2_CARDS);
const userMessages = signal<readonly HubAssistantUserItem[]>(INITIAL_USER_MESSAGES);
const draft = signal("");
const contextOpen = signal(false);
const lastJump = signal("none");
const settingsOpened = signal(0);
const lastRenamed = signal("none");
const detailMode = signal(false);
const focusComposerSeq = signal(0);

mount(() => (
  <Window
    id="hub-assistant-test"
    title="HubAssistantPanel test"
    defaultSize={{ width: 520, height: 760 }}
    minSize={{ width: 420, height: 600 }}
  >
    <View class="relative h-full w-full flex-col bg-surface">
      <View class="flex-row gap-2 border-b border-edge bg-surface-raised px-2 py-1">
        <Text testID="probe-last-jump" class="text-(length:--text-label) text-ink-faint">
          {`jump:${lastJump()}`}
        </Text>
        <Text testID="probe-settings" class="text-(length:--text-label) text-ink-faint">
          {`settings:${settingsOpened()}`}
        </Text>
        <Text testID="probe-renamed" class="text-(length:--text-label) text-ink-faint">
          {`renamed:${lastRenamed()}`}
        </Text>
        <Button testID="probe-toggle-detail" onPress={() => detailMode.set(!detailMode())}>
          <Text class="text-(length:--text-label) text-ink">{detailMode() ? "detail:on" : "detail:off"}</Text>
        </Button>
        <Button testID="probe-focus-composer" onPress={() => focusComposerSeq.set(focusComposerSeq() + 1)}>
          <Text class="text-(length:--text-label) text-ink">focus</Text>
        </Button>
        <Button
          testID="probe-same-minute"
          onPress={() => {
            const baseMs = Date.parse("2026-12-26T14:32:00.000Z");
            l1Messages.set([
              {
                id: "l1-same-minute",
                at: "14:32",
                sortAtMs: baseMs + 10_000,
                sender: "pm-main",
                text: "同分钟助理简报回复",
                factoryId: "mstar-factory",
                targetNodeId: null,
              },
            ]);
            userMessages.set([
              {
                id: "u-later-same-minute",
                at: "14:32",
                sortAtMs: baseMs + 20_000,
                text: "同分钟用户追问消息",
                factoryId: "mstar-factory",
                sender: "user",
              },
              {
                id: "u-first-same-minute",
                at: "14:32",
                sortAtMs: baseMs + 5_000,
                text: "同分钟用户首发消息",
                factoryId: "mstar-factory",
                sender: "user",
              },
            ]);
            l2Cards.set([
              {
                ...INITIAL_L2_CARDS[0]!,
                id: "card-same-minute",
                at: "14:32",
                sortAtMs: baseMs + 30_000,
                title: "同分钟拍板决策卡",
              },
              {
                ...INITIAL_L2_CARDS[1]!,
                id: "card-untimed",
                at: "",
                resolvedAt: null,
                title: "无时间戳拍板卡",
              },
            ]);
          }}
        >
          <Text class="text-(length:--text-label) text-ink">same-minute</Text>
        </Button>
      </View>

      <HubAssistantPanel
        assistantName={assistantName()}
        engineLabel="OMP (oh-my-pi) · 默认"
        gateEvents={GATE_EVENTS}
        l1Messages={l1Messages()}
        l2Cards={l2Cards()}
        userMessages={userMessages()}
        draft={draft()}
        detailMode={detailMode()}
        focusComposerSeq={focusComposerSeq()}
        hint={{ kind: "ok", icon: "✓", text: "看板已同步" }}
        highlightedL2Id="card-ci"
        quickChips={["汇报待归并候选"]}
        onRename={(next) => {
          assistantName.set(next);
          lastRenamed.set(next);
        }}
        onOpenSettings={() => settingsOpened.set(settingsOpened() + 1)}
        onOpenContextModal={() => contextOpen.set(true)}
        onSelectL2Option={(cardId, optionId) => {
          l2Cards.set(
            l2Cards().map((card) =>
              card.id === cardId && card.resolvedOptionId === null
                ? { ...card, selectedOptionId: optionId }
                : card,
            ),
          );
        }}
        onConfirmL2={(cardId) => {
          l2Cards.set(
            l2Cards().map((card) =>
              card.id === cardId && card.selectedOptionId !== null
                ? {
                    ...card,
                    resolvedOptionId: card.selectedOptionId,
                    resolvedAt: "14:25",
                    synced: cardId === "card-perm",
                  }
                : card,
            ),
          );
        }}
        onJumpNode={(nodeId) => lastJump.set(nodeId)}
        onChangeDraft={(text) => draft.set(text)}
        onSend={() => {
          const text = draft().trim();
          if (!text) return;
          userMessages.set([
            ...userMessages(),
            {
              id: `u-${userMessages().length + 1}`,
              at: "14:26",
              text,
              factoryId: "mstar-factory",
              sender: "user",
            },
          ]);
          draft.set("");
        }}
        onQuickChip={(chip) => draft.set(chip)}
      />

      <ContextHandoffModal
        open={contextOpen()}
        assistantName={assistantName()}
        segments={SEGMENTS}
        onClose={() => contextOpen.set(false)}
      />
    </View>
  </Window>
));
