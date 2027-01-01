import { Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh/base";
import type {
  ExternalBrainModel,
  ExternalBrainModelCatalog,
  ExternalBrainModelPreference,
} from "../../../../packages/hub/src/external-brain-port.ts";
import { modelDrawerState, type CatalogTier } from "../model-catalog";
import type { ContextSegmentSummary } from "../console-state-v3";
import { ContextHandoffModal } from "./ContextHandoffModal";
import { ModelDrawer } from "./ModelDrawer";

const CATALOG: ExternalBrainModelCatalog = {
  providers: [
    {
      id: "openai", kind: "real", displayName: "OpenAI", isDefault: true,
      models: [
        { modelId: "gpt-5.2", displayName: "GPT-5.2", isDefault: true, contextWindow: 200000, capabilities: ["文本", "工具调用"], reasoningEfforts: ["low", "high"] },
        { modelId: "gpt-5.2-mini", displayName: "GPT-5.2 Mini", isDefault: false, contextWindow: 128000, capabilities: ["文本"], reasoningEfforts: ["medium"] },
      ],
    },
    {
      id: "claude-host", kind: "host_managed", displayName: "Claude 宿主账号", isDefault: false,
      models: [
        { modelId: "sonnet-managed", displayName: "Sonnet 托管", isDefault: false, contextWindow: 200000, capabilities: ["文本"], reasoningEfforts: ["medium"] },
      ],
    },
  ],
  defaultProvider: "deepseek", defaultModel: "deepseek-chat", customizable: true, source: "fixture",
};

const ADVERTISED: readonly ExternalBrainModel[] = [
  { modelId: "session-model-a", displayName: "Session Model A", isDefault: true, capabilities: ["文本"], reasoningEfforts: [] },
  { modelId: "session-model-b", displayName: "Session Model B", isDefault: false, capabilities: ["文本"], reasoningEfforts: [] },
];

const CONTEXT_SEGMENTS: readonly [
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
    badge: "尚未生成",
    badgeTone: "neutral",
    body: "尚未生成交接头，等待达到 0.6E 阈值后后台异步整理。",
    bytes: 0,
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
    body: "来自持久化 hub_inbox 的本轮增量：用户输入原文、L1/L2 事件。",
    bytes: null,
  },
];

type Scenario =
  | "catalog"
  | "catalog_loading"
  | "catalog_error"
  | "default_only"
  | "session_closed"
  | "session_open"
  | "unavailable";

const scenario = signal<Scenario>("catalog");
const open = signal(true);
const selected = signal<ExternalBrainModelPreference | null>({
  provider: "openai",
  modelId: "gpt-5.2",
});
const lastSelected = signal("none");
const retryEnabled = signal(true);
const retryCount = signal(0);
const contextOpen = signal(false);
const contextDetail = signal(false);
const contextBytes = signal<number | null>(0);

function contextSegments(): readonly [
  ContextSegmentSummary,
  ContextSegmentSummary,
  ContextSegmentSummary,
  ContextSegmentSummary,
] {
  return [
    CONTEXT_SEGMENTS[0],
    { ...CONTEXT_SEGMENTS[1], bytes: contextBytes() },
    CONTEXT_SEGMENTS[2],
    CONTEXT_SEGMENTS[3],
  ];
}

function switchScenario(next: Scenario): void {
  scenario.set(next);
  open.set(true);
  if (next === "catalog") selected.set({ provider: "openai", modelId: "gpt-5.2" });
  else selected.set(null);
  lastSelected.set("none");
}

function tierOf(value: Scenario): CatalogTier {
  if (value === "session_closed" || value === "session_open") return "session_advertised";
  if (value === "catalog_loading" || value === "catalog_error") return "catalog";
  return value;
}

const SCENARIO_BUTTONS: readonly {
  readonly testID: string;
  readonly label: string;
  readonly scenario: Scenario;
}[] = [
  { testID: "scenario-catalog", label: "catalog", scenario: "catalog" },
  { testID: "scenario-default", label: "default", scenario: "default_only" },
  { testID: "scenario-session-closed", label: "session off", scenario: "session_closed" },
  { testID: "scenario-session-open", label: "session on", scenario: "session_open" },
  { testID: "scenario-unavailable", label: "unavailable", scenario: "unavailable" },
  { testID: "scenario-catalog-loading", label: "loading", scenario: "catalog_loading" },
  { testID: "scenario-catalog-error", label: "error", scenario: "catalog_error" },
];

mount(() => (
  <Window id="console" title="ModelDrawer test" defaultSize={{ width: 720, height: 560 }} minSize={{ width: 720, height: 560 }}>
    <View class="h-full w-full flex-col bg-surface">
      <View class="gap-1 border-b border-edge bg-surface px-2 py-1">
        <View class="flex-row gap-1">
          {SCENARIO_BUTTONS.map((item) => (
            <Button testID={item.testID} onPress={() => switchScenario(item.scenario)} class="px-2 py-1">
              <Text class="text-(length:--text-label) text-ink">{item.label}</Text>
            </Button>
          ))}
        </View>
        <View class="flex-row items-center gap-2">
          <Button testID="drawer-reopen" onPress={() => open.set(true)} class="px-2 py-1">
            <Text class="text-(length:--text-label) text-accent">reopen</Text>
          </Button>
          <Button testID="toggle-retry" onPress={() => retryEnabled.set(!retryEnabled())} class="px-2 py-1">
            <Text class="text-(length:--text-label) text-ink">{retryEnabled() ? "retry on" : "retry off"}</Text>
          </Button>
          <Button testID="context-open" onPress={() => contextOpen.set(true)} class="px-2 py-1">
            <Text class="text-(length:--text-label) text-ink">context</Text>
          </Button>
          <Button testID="context-detail" onPress={() => contextDetail.set(!contextDetail())} class="px-2 py-1">
            <Text class="text-(length:--text-label) text-ink">{contextDetail() ? "L2" : "L1"}</Text>
          </Button>
          <Button testID="context-bytes" onPress={() => contextBytes.set(contextBytes() === 0 ? 2048 : 0)} class="px-2 py-1">
            <Text class="text-(length:--text-label) text-ink">bytes</Text>
          </Button>
          <Text testID="drawer-last-select" class="text-(length:--text-label) text-ink-dim">
            {lastSelected()}
          </Text>
          <Text testID="drawer-retry-count" class="text-(length:--text-label) text-ink-dim">
            {String(retryCount())}
          </Text>
        </View>
      </View>

      <View class="relative flex-1">
        <ModelDrawer
          open={open()}
          engineName="Claude Code"
          tier={tierOf(scenario())}
          view={modelDrawerState({
            tier: tierOf(scenario()),
            catalog: scenario() === "catalog_loading" || scenario() === "catalog_error" ? null : CATALOG,
            selected: selected(),
            sessionOpen: scenario() === "session_open",
            advertised: ADVERTISED,
            current: ADVERTISED[0],
            loading: scenario() === "catalog_loading",
            error: scenario() === "catalog_error" ? "暂时无法读取模型目录" : null,
          })}
          selected={selected()}
          onSelect={(pref) => {
            lastSelected.set(pref ? JSON.stringify(pref) : "null");
            selected.set(pref);
          }}
          onRetry={
            retryEnabled()
              ? () => {
                  retryCount.set(retryCount() + 1);
                }
              : undefined
          }
          onClose={() => open.set(false)}
        />
        <ContextHandoffModal
          open={contextOpen()}
          assistantName="小星"
          segments={contextSegments()}
          detailMode={contextDetail()}
          onClose={() => contextOpen.set(false)}
        />
      </View>
    </View>
  </Window>
));
