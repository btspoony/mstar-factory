import { Text, View, mount, signal } from "nsh";
import { Button } from "nsh/base";
import { Window } from "nsh/desktop";
import { AGENT_CATALOG } from "../agents-hub-catalog";
import type { WorkTemplateSnapshot } from "../console-state-ports";
import {
  DEFAULT_ASSISTANT_NAME,
  createDefaultWorkTemplateSnapshot,
} from "../console-state-v3";
import type { LoginState } from "../login";
import type { UpdaterState } from "../updater";
import { HubSettingsView } from "./HubSettingsView";
import { WorkTemplatesView } from "./WorkTemplatesView";

const activeTab = signal<"templates" | "settings">("templates");
const snapshot = signal<WorkTemplateSnapshot>(
  createDefaultWorkTemplateSnapshot(),
);
const saveCount = signal(0);
const saveNotice = signal<string | null>(null);
const savedSnapshot = signal<WorkTemplateSnapshot | null>(null);
const discardMode = signal(false);
const discardCount = signal(0);
const templatesVisible = signal(true);
const lastRoleEvent = signal("none");
const lastLeafEvent = signal("none");

const assistantName = signal(DEFAULT_ASSISTANT_NAME);
const mindcoreConnected = signal(false);
const changeEngineCount = signal(0);
const openModelCount = signal(0);
const openMemoryCount = signal(0);
const consoleShortcutState = signal<"pending" | "registered" | "unavailable">("registered");
const petShortcutState = signal<"pending" | "registered" | "unavailable">("registered");
const consoleShortcutRetryCount = signal(0);
const petShortcutRetryCount = signal(0);
const renamedLog = signal("none");
const detailMode = signal(false);
const engineCatalogEnabled = signal(false);
const unifiedSettings = signal(true);
const petVisible = signal(true);
const petToggleCount = signal(0);
const loginState = signal<LoginState>("off");
const loginToggleCount = signal(0);
const checkCount = signal(0);
const withdrawCount = signal(0);
const measuredHeight = signal(0);

const IDLE_UPDATER: UpdaterState = {
  status: "idle",
  lock: { appVersion: "0.1.0" },
  updateVersion: null,
  received: null,
  total: null,
  code: null,
  reason: null,
  rollback: null,
  recovery: null,
  recoveryCode: null,
  recoveryReason: null,
};
const ERROR_UPDATER: UpdaterState = {
  ...IDLE_UPDATER,
  status: "error",
  code: "ERR_REPLACE_FAILED",
  reason: "the bundle could not be replaced",
  recovery: "cancel",
};
const updaterState = signal<UpdaterState>(IDLE_UPDATER);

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
  {
    testID: "probe-toggle-unified-settings",
    label: "统一设置开关",
    onPress: () => unifiedSettings.set(!unifiedSettings()),
  },
  {
    testID: "probe-toggle-updater-error",
    label: "更新错误态",
    onPress: () => updaterState.set(updaterState().status === "error" ? IDLE_UPDATER : ERROR_UPDATER),
  },
  {
    testID: "probe-toggle-dirty",
    label: "脏态",
    onPress: () => {
      const current = snapshot();
      saveNotice.set(null);
      if (current.dirtyCount > 0) {
        snapshot.set(createDefaultWorkTemplateSnapshot());
        return;
      }
      snapshot.set({
        ...current,
        dirtyCount: 1,
        roleCards: current.roleCards.map((card) =>
          card.id === "foreman" ? { ...card, harness: "Codex" } : card,
        ),
      });
    },
  },
  {
    testID: "probe-unmount-templates",
    label: "卸载模板",
    onPress: () => templatesVisible.set(false),
  },
  {
    testID: "probe-mount-dirty",
    label: "脏挂载",
    onPress: () => {
      const defaults = createDefaultWorkTemplateSnapshot();
      savedSnapshot.set(defaults);
      snapshot.set({
        ...createDefaultWorkTemplateSnapshot(),
        dirtyCount: 1,
        roleCards: defaults.roleCards.map((card) =>
          card.id === "foreman" ? { ...card, harness: "Codex" } : card,
        ),
      });
      templatesVisible.set(true);
    },
  },
  {
    testID: "probe-discard-mode",
    label: "弃改回调",
    onPress: () => discardMode.set(!discardMode()),
  },
  {
    testID: "probe-toggle-engine-catalog",
    label: "实时目录",
    onPress: () => engineCatalogEnabled.set(!engineCatalogEnabled()),
  },
  {
    testID: "probe-console-shortcut-unavailable",
    label: "控失",
    onPress: () => consoleShortcutState.set("unavailable"),
  },
  {
    testID: "probe-pet-shortcut-unavailable",
    label: "宠失",
    onPress: () => petShortcutState.set("unavailable"),
  },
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
        {[`role:${lastRoleEvent()}`, `leaf:${lastLeafEvent()}`, `saved:${saveCount()}`, `renamed:${renamedLog()}`, `discard:${discardCount()}`].map((text) => (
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
          {`engine:${changeEngineCount()}|model:${openModelCount()}|memory:${openMemoryCount()}`}
        </Text>
        <Text class={PROBE_OUTPUT}>
          {`pet:${petToggleCount()}|login:${loginToggleCount()}|checks:${checkCount()}|withdraw:${withdrawCount()}|measured:${measuredHeight()}|updater:${updaterState().status}`}
        </Text>
        <Text class={PROBE_OUTPUT}>
          {`shortcut:console=${consoleShortcutState()}|pet=${petShortcutState()}|consoleRetry:${consoleShortcutRetryCount()}|petRetry:${petShortcutRetryCount()}`}
        </Text>
      </View>

      {activeTab() === "templates" && templatesVisible() ? (
        <WorkTemplatesView
          snapshot={snapshot()}
          {...(engineCatalogEnabled() ? { engineCatalog: AGENT_CATALOG } : {})}
          savedSnapshot={savedSnapshot()}
          saveNotice={saveNotice()}
          detailMode={detailMode()}
          {...(discardMode()
            ? {
                onDiscardChanges: () => {
                  discardCount.set(discardCount() + 1);
                  snapshot.set({ ...snapshot(), dirtyCount: 0 });
                },
              }
            : {})}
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
      ) : activeTab() === "templates" ? null : unifiedSettings() ? (
        <HubSettingsView
          assistantName={assistantName()}
          engineName="OMP (oh-my-pi)"
          catalogTier="catalog · 已就绪"
          modelSummary="当前模型：default-high"
          mindcoreLiveConnected={mindcoreConnected()}
          detailMode={detailMode()}
          login={loginState}
          updater={{
            updater: updaterState,
            onCheckUpdate: () => {
              checkCount.set(checkCount() + 1);
              updaterState.set({ ...IDLE_UPDATER, status: "checking" });
            },
            onDownloadUpdate: () => {},
            onRestartToUpdate: () => {},
            onSettleUpdate: () => {},
            onWithdrawUpdate: () => {
              withdrawCount.set(withdrawCount() + 1);
              updaterState.set(IDLE_UPDATER);
            },
          }}
          onToggleLogin={() => {
            loginToggleCount.set(loginToggleCount() + 1);
            loginState.set(loginState() === "on" ? "off" : "on");
          }}
          petVisible={petVisible()}
          onTogglePet={() => {
            petToggleCount.set(petToggleCount() + 1);
            petVisible.set(!petVisible());
          }}
          onMeasureContent={(height) => measuredHeight.set(Math.round(height))}
          onRenameAssistant={(nextName) => {
            assistantName.set(nextName);
            renamedLog.set(nextName);
          }}
          onChangeEngine={() => changeEngineCount.set(changeEngineCount() + 1)}
          onOpenModel={() => openModelCount.set(openModelCount() + 1)}
          onOpenMemory={() => openMemoryCount.set(openMemoryCount() + 1)}
          consoleShortcutState={consoleShortcutState()}
          petShortcutState={petShortcutState()}
          onRetryConsoleShortcut={() => consoleShortcutRetryCount.set(consoleShortcutRetryCount() + 1)}
          onRetryPetShortcut={() => petShortcutRetryCount.set(petShortcutRetryCount() + 1)}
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
          onOpenMemory={() => openMemoryCount.set(openMemoryCount() + 1)}
        />
      )}
    </View>
  </Window>
));
