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

mount(() => (
  <Window
    id="work-templates-test"
    title="WorkTemplatesView test"
    defaultSize={{ width: 920, height: 760 }}
    minSize={{ width: 640, height: 520 }}
  >
    <View class="h-full w-full flex-col bg-surface">
      <View class="flex-row flex-wrap items-center gap-2 border-b border-edge bg-surface-raised px-3 py-2">
        <Button
          testID="tab-templates"
          onPress={() => activeTab.set("templates")}
          class="min-h-7 rounded-(--radius-sm) border border-edge bg-surface px-2.5 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">模板</Text>
        </Button>
        <Button
          testID="tab-settings"
          onPress={() => activeTab.set("settings")}
          class="min-h-7 rounded-(--radius-sm) border border-edge bg-surface px-2.5 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">设置</Text>
        </Button>
        <Button
          testID="probe-set-imported"
          onPress={() =>
            snapshot.set({
              ...snapshot(),
              importedFiles: [
                "mstar-orche.md -> Foreman 默认模板",
                "cross-qc-codex.md -> 安全审查交叉复核",
              ],
            })
          }
          class="min-h-7 rounded-(--radius-sm) border border-edge bg-surface px-2.5 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">模拟导入</Text>
        </Button>
        <Button
          testID="probe-toggle-mindcore"
          onPress={() => mindcoreConnected.set(!mindcoreConnected())}
          class="min-h-7 rounded-(--radius-sm) border border-edge bg-surface px-2.5 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">切换心智连接</Text>
        </Button>

        <Text class="text-(length:--text-label) text-ink-faint">
          {`role:${lastRoleEvent()}`}
        </Text>
        <Text class="text-(length:--text-label) text-ink-faint">
          {`leaf:${lastLeafEvent()}`}
        </Text>
        <Text class="text-(length:--text-label) text-ink-faint">
          {`saved:${saveCount()}`}
        </Text>
        <Text class="text-(length:--text-label) text-ink-faint">
          {`renamed:${renamedLog()}`}
        </Text>
        <Button
          testID="toggle-detail-mode"
          onPress={() => detailMode.set(!detailMode())}
          class="min-h-7 rounded-(--radius-sm) border border-edge bg-surface px-2.5 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">详情开关</Text>
        </Button>
        <Text class="text-(length:--text-label) text-ink-faint">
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
