import { Text, View, mount, signal } from "nsh";
import { Button } from "nsh/base";
import { Window } from "nsh/desktop";
import type { WorkTemplateSnapshot } from "../console-state-ports";
import {
  DEFAULT_ASSISTANT_NAME,
  createDefaultWorkTemplateSnapshot,
} from "../console-state-v3";
import { HubSettingsView } from "./HubSettingsView";
import { WorkTemplatesView } from "./WorkTemplatesView";

const activeTab = signal<"templates" | "settings">("templates");
const snapshot = signal<WorkTemplateSnapshot>(
  createDefaultWorkTemplateSnapshot(),
);
const saveCount = signal(0);
const saveNotice = signal<string | null>(null);
const lastRoleEvent = signal("none");
const lastLeafEvent = signal("none");

const assistantName = signal(DEFAULT_ASSISTANT_NAME);
const mindcoreConnected = signal(false);
const changeEngineCount = signal(0);
const openModelCount = signal(0);
const openFullCount = signal(0);
const renamedLog = signal("none");
const detailMode = signal(false);

const PROBE_BUTTON = "min-h-7 rounded-(--radius-sm) border border-edge bg-surface px-2.5 py-0.5";
const PROBE_TEXT = "text-(length:--text-label) text-ink";
const PROBE_OUTPUT = "text-(length:--text-label) text-ink-faint";

const PROBE_BUTTONS: readonly {
  readonly testID: string;
  readonly label: string;
  readonly onPress: () => void;
}[] = [
  { testID: "tab-templates", label: "模板", onPress: () => activeTab.set("templates") },
  { testID: "tab-settings", label: "设置", onPress: () => activeTab.set("settings") },
  {
    testID: "probe-set-imported",
    label: "模拟导入",
    onPress: () =>
      snapshot.set({
        ...snapshot(),
        importedFiles: [
          "mstar-orche.md -> Foreman 默认模板",
          "cross-qc-codex.md -> 安全审查交叉复核",
        ],
      }),
  },
  { testID: "probe-toggle-mindcore", label: "切换心智连接", onPress: () => mindcoreConnected.set(!mindcoreConnected()) },
];

mount(() => (
  <Window
    id="work-templates-test"
    title="WorkTemplatesView test"
    defaultSize={{ width: 920, height: 760 }}
    minSize={{ width: 640, height: 520 }}
  >
    <View class="h-full w-full flex-col bg-surface">
      <View class="flex-row flex-wrap items-center gap-2 border-b border-edge bg-surface-raised px-3 py-2">
        {PROBE_BUTTONS.map((item) => (
          <Button testID={item.testID} onPress={item.onPress} class={PROBE_BUTTON}>
            <Text class={PROBE_TEXT}>{item.label}</Text>
          </Button>
        ))}
        {[`role:${lastRoleEvent()}`, `leaf:${lastLeafEvent()}`, `saved:${saveCount()}`, `renamed:${renamedLog()}`].map((text) => (
          <Text class={PROBE_OUTPUT}>{text}</Text>
        ))}
        <Button
          testID="toggle-detail-mode"
          onPress={() => detailMode.set(!detailMode())}
          class={PROBE_BUTTON}
        >
          <Text class={PROBE_TEXT}>详情开关</Text>
        </Button>
        <Text class={PROBE_OUTPUT}>
          {`engine:${changeEngineCount()}|model:${openModelCount()}|full:${openFullCount()}`}
        </Text>
      </View>

      {activeTab() === "templates" ? (
        <WorkTemplatesView
          snapshot={snapshot()}
          saveNotice={saveNotice()}
          detailMode={detailMode()}
          onChangeRoleCard={(id, patch) => {
            const current = snapshot();
            lastRoleEvent.set(`${id}:${patch.harness ?? ""}:${patch.model ?? ""}`);
            snapshot.set({
              ...current,
              dirtyCount: current.dirtyCount + 1,
              roleCards: current.roleCards.map((card) =>
                card.id === id ? { ...card, ...patch } : card,
              ),
            });
          }}
          onChangeLeafRole={(role, patch) => {
            const current = snapshot();
            lastLeafEvent.set(
              `${role}:${patch.mode ?? ""}:${patch.harness ?? ""}:${patch.model ?? ""}`,
            );
            snapshot.set({
              ...current,
              dirtyCount: current.dirtyCount + 1,
              leafRoles: current.leafRoles.map((row) =>
                row.role === role ? { ...row, ...patch } : row,
              ),
            });
          }}
          onSave={() => {
            saveCount.set(saveCount() + 1);
            saveNotice.set("已保存模板快照。");
            snapshot.set({ ...snapshot(), dirtyCount: 0 });
          }}
        />
      ) : (
        <HubSettingsView
          assistantName={assistantName()}
          engineName="OMP (oh-my-pi)"
          catalogTier="catalog · 已就绪"
          modelSummary="当前模型：default-high"
          mindcoreLiveConnected={mindcoreConnected()}
          detailMode={detailMode()}
          onRenameAssistant={(nextName) => {
            assistantName.set(nextName);
            renamedLog.set(nextName);
          }}
          onChangeEngine={() => changeEngineCount.set(changeEngineCount() + 1)}
          onOpenModel={() => openModelCount.set(openModelCount() + 1)}
          onOpenFullSettings={() => openFullCount.set(openFullCount() + 1)}
        />
      )}
    </View>
  </Window>
));
