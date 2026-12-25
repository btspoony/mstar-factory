import { Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh/base";
import type {
  ExternalBrainModel,
  ExternalBrainModelCatalog,
  ExternalBrainModelPreference,
} from "../../../../packages/hub/src/external-brain-port.ts";
import { modelDrawerState, type CatalogTier } from "../model-catalog";
import { ModelDrawer } from "./ModelDrawer";

const CATALOG: ExternalBrainModelCatalog = {
  providers: [
    {
      id: "openai",
      kind: "real",
      displayName: "OpenAI",
      isDefault: true,
      models: [
        {
          modelId: "gpt-5.2",
          displayName: "GPT-5.2",
          isDefault: true,
          contextWindow: 200000,
          capabilities: ["文本", "工具调用"],
          reasoningEfforts: ["low", "high"],
        },
        {
          modelId: "gpt-5.2-mini",
          displayName: "GPT-5.2 Mini",
          isDefault: false,
          contextWindow: 128000,
          capabilities: ["文本"],
          reasoningEfforts: ["medium"],
        },
      ],
    },
    {
      id: "claude-host",
      kind: "host_managed",
      displayName: "Claude 宿主账号",
      isDefault: false,
      models: [
        {
          modelId: "sonnet-managed",
          displayName: "Sonnet 托管",
          isDefault: false,
          contextWindow: 200000,
          capabilities: ["文本"],
          reasoningEfforts: ["medium"],
        },
      ],
    },
  ],
  defaultProvider: "deepseek",
  defaultModel: "deepseek-chat",
  customizable: true,
  source: "fixture",
};

const ADVERTISED: readonly ExternalBrainModel[] = [
  {
    modelId: "session-model-a",
    displayName: "Session Model A",
    isDefault: true,
    capabilities: ["文本"],
    reasoningEfforts: [],
  },
  {
    modelId: "session-model-b",
    displayName: "Session Model B",
    isDefault: false,
    capabilities: ["文本"],
    reasoningEfforts: [],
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

mount(() => (
  <Window id="console" title="ModelDrawer test" defaultSize={{ width: 720, height: 560 }} minSize={{ width: 720, height: 560 }}>
    <View class="h-full w-full flex-col bg-surface">
      <View class="gap-1 border-b border-edge bg-surface px-2 py-1">
        <View class="flex-row gap-1">
          <Button testID="scenario-catalog" onPress={() => switchScenario("catalog")} class="px-2 py-1">
            <Text class="text-(length:--text-label) text-ink">catalog</Text>
          </Button>
          <Button testID="scenario-default" onPress={() => switchScenario("default_only")} class="px-2 py-1">
            <Text class="text-(length:--text-label) text-ink">default</Text>
          </Button>
          <Button testID="scenario-session-closed" onPress={() => switchScenario("session_closed")} class="px-2 py-1">
            <Text class="text-(length:--text-label) text-ink">session off</Text>
          </Button>
          <Button testID="scenario-session-open" onPress={() => switchScenario("session_open")} class="px-2 py-1">
            <Text class="text-(length:--text-label) text-ink">session on</Text>
          </Button>
          <Button testID="scenario-unavailable" onPress={() => switchScenario("unavailable")} class="px-2 py-1">
            <Text class="text-(length:--text-label) text-ink">unavailable</Text>
          </Button>
          <Button testID="scenario-catalog-loading" onPress={() => switchScenario("catalog_loading")} class="px-2 py-1">
            <Text class="text-(length:--text-label) text-ink">loading</Text>
          </Button>
          <Button testID="scenario-catalog-error" onPress={() => switchScenario("catalog_error")} class="px-2 py-1">
            <Text class="text-(length:--text-label) text-ink">error</Text>
          </Button>
        </View>
        <View class="flex-row items-center gap-2">
          <Button testID="drawer-reopen" onPress={() => open.set(true)} class="px-2 py-1">
            <Text class="text-(length:--text-label) text-accent">reopen</Text>
          </Button>
          <Text testID="drawer-last-select" class="text-(length:--text-label) text-ink-dim">
            {lastSelected()}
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
            if (pref !== null) selected.set(pref);
          }}
          onClose={() => open.set(false)}
        />
      </View>
    </View>
  </Window>
));
