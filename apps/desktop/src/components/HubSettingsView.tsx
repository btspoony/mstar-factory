import { Scroll, Text, View, signal, type Accessor } from "nsh";
import { Button, Input } from "nsh/base";
import {
  MAX_ASSISTANT_NAME_LENGTH,
  normalizeAssistantName,
} from "../console-state-v3";
import { STYLE_NAME } from "../appearance";
import type { LoginState } from "../login";
import {
  LOGIN_TEXT,
  loginToggle,
  rollbackText,
  updateAction,
  updateText,
  type HubUpdaterProps,
} from "../readiness";
import { LicenseNotice } from "./AppearanceSettings";
import {
  DisclosureButton,
  SectionLabel,
  SettingsRow,
  SettingsSection,
  ToggleRow,
} from "./ui-primitives";

export interface HubSettingsViewProps {
  readonly assistantName: string;
  readonly engineName: string;
  readonly catalogTier: string;
  readonly modelSummary: string;
  readonly onRenameAssistant: (nextName: string) => void;
  readonly onChangeEngine: () => void;
  readonly onOpenModel: () => void;
  readonly onOpenMemory?: () => void;
  readonly consoleShortcutState?: "pending" | "registered" | "unavailable";
  readonly petShortcutState?: "pending" | "registered" | "unavailable";
  readonly onRetryConsoleShortcut?: () => void;
  readonly onRetryPetShortcut?: () => void;
  readonly mindcoreLiveConnected?: boolean;
  readonly detailMode?: boolean;
  readonly hcLabelSyncEnabled?: boolean;
  readonly onChangeHcLabelSync?: (enabled: boolean) => void;
  readonly login?: Accessor<LoginState>;
  readonly updater?: HubUpdaterProps;
  readonly onToggleLogin?: () => void;
  readonly petVisible?: boolean;
  readonly onTogglePet?: () => void;
  readonly onMeasureContent?: (height: number) => void;
}

const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-focus";
const SECONDARY_BUTTON = `min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface px-3 py-1 ${FOCUS_RING}`;
const SECONDARY_TEXT = "text-(length:--text-label) font-semibold text-ink";
const ROW_LABEL = "w-24 shrink-0 text-(length:--text-label) text-ink-faint";
const ROW_BODY = "min-w-0 flex-1 flex-row flex-wrap items-center justify-between gap-2";

/**
 * Unified in-shell settings: the single 760px centered grouped page aligned to
 * `secondary-onboarding-p1.html` Tab 3, combining engine, model, nickname,
 * appearance, pet, updates, login, advanced `hc label` sync and the DesignMe
 * MIT notice. Optional host props are omitted by isolated callers.
 */
export function HubSettingsView(props: HubSettingsViewProps) {
  const editingDraft = signal<string | null>(null);
  const nameError = signal<string | null>(null);
  const savedNotice = signal<string | null>(null);
  const localHcLabelSync = signal(true);
  const advancedOpen = signal(false);
  const nameDraft = () => editingDraft() ?? props.assistantName;
  const nameDirty = () => normalizeAssistantName(nameDraft()) !== props.assistantName;
  const detailMode = () => props.detailMode === true;
  const hcLabelSyncOn = () => props.hcLabelSyncEnabled ?? localHcLabelSync();
  const toggleHcLabelSync = () => {
    const next = !hcLabelSyncOn();
    localHcLabelSync.set(next);
    props.onChangeHcLabelSync?.(next);
  };
  const memoryStatus = () => {
    const connected = props.mindcoreLiveConnected === true;
    if (detailMode()) return connected ? "实时连接已就绪" : "等待连接实时 Mindcore";
    return connected ? "实时同步已就绪" : "暂时未实时同步";
  };
  const memorySummary = () =>
    detailMode() ? `Mindcore 0.6.2 · ${memoryStatus()}` : `已开启 · ${memoryStatus()}`;

  const saveNameButton = () => {
    const dirty = nameDirty();
    return (
      <Button
        testID="settings-name-save"
        disabled={!dirty}
        onPress={submitRename}
        class={`min-h-8 items-center justify-center rounded-(--radius-sm) px-3 py-1 disabled:opacity-40 ${FOCUS_RING} ${
          dirty ? "bg-accent" : "border border-edge-strong bg-surface-hover"
        }`}
      >
        <Text
          class={`text-(length:--text-label) font-semibold ${
            dirty ? "text-primary-ink" : "text-ink-dim"
          }`}
        >
          保存名字
        </Text>
      </Button>
    );
  };

  const submitRename = () => {
    const normalized = normalizeAssistantName(nameDraft());
    if (normalized === null) {
      nameError.set("名字不能为空");
      savedNotice.set(null);
      return;
    }
    editingDraft.set(null);
    nameError.set(null);
    savedNotice.set(`已保存名字：${normalized}`);
    props.onRenameAssistant(normalized);
  };

  const renameFields = () => (
    <>
      <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-2">
        <Input
          testID="settings-name-input"
          accessibilityLabel="助手名字"
          maxLength={MAX_ASSISTANT_NAME_LENGTH}
          value={nameDraft()}
          onChange={(event) => {
            editingDraft.set(event.value);
            if (nameError() !== null) nameError.set(null);
            if (savedNotice() !== null) savedNotice.set(null);
          }}
          onSubmit={submitRename}
          class="min-h-8 w-40 rounded-(--radius-sm) border border-edge-strong bg-surface px-2.5 py-1 text-(length:--text-label) text-ink focus-within:ring-2 focus-within:ring-focus"
        />
        {saveNameButton()}
      </View>
      {nameError() !== null ? (
        <Text
          testID="settings-name-error"
          class="text-(length:--text-label) text-warn"
        >
          {nameError()}
        </Text>
      ) : null}
      {savedNotice() !== null ? (
        <Text
          testID="settings-name-saved"
          class="text-(length:--text-label) text-positive"
        >
          {savedNotice()}
        </Text>
      ) : null}
    </>
  );

  const shortcutNotices = () => {
    const targets = [
      {
        target: "console",
        state: props.consoleShortcutState ?? "registered",
        hint: "替代入口：菜单栏托盘里的「打开控制台」。",
        retry: props.onRetryConsoleShortcut,
      },
      {
        target: "pet",
        state: props.petShortcutState ?? "registered",
        hint: "替代入口：偏好设置里的桌宠浮窗开关，或侧栏的桌宠入口。",
        retry: props.onRetryPetShortcut,
      },
    ] as const;
    return targets
      .filter((item) => item.state === "unavailable")
      .map((item) => (
        <SettingsRow
          testID={`settings-${item.target}-shortcut-row`}
          class="flex-wrap"
        >
          <View class="min-w-0 flex-1 gap-1">
            <Text
              testID={`settings-${item.target}-shortcut-state`}
              class="text-(length:--text-label) font-semibold text-warn"
            >
              快捷键被系统占用，当前不可用
            </Text>
            <Text
              testID={`settings-${item.target}-shortcut-hint`}
              class="text-(length:--text-label) text-ink-dim"
            >
              {item.hint}
            </Text>
          </View>
          <Button
            testID={`settings-${item.target}-shortcut-retry`}
            onPress={() => item.retry?.()}
            class={SECONDARY_BUTTON}
          >
            <Text class={SECONDARY_TEXT}>重新注册</Text>
          </Button>
        </SettingsRow>
      ));
  };

  const petOn = () => props.petVisible === true;
  const liveOn = () => props.mindcoreLiveConnected === true;

  const systemRows = () => {
    const shell = props.updater;
    const updater = shell?.updater();
    const action = updater !== undefined ? updateAction(updater) : null;
    const rollback = updater !== undefined ? rollbackText(updater.rollback) : null;
    const login = props.login?.();
    const toggle = login !== undefined ? loginToggle(login) : null;
    return (
      <>
        {shell !== undefined && updater !== undefined ? (
          <SettingsRow testID="updates" class="flex-wrap">
            <Text class={ROW_LABEL}>应用更新</Text>
            <View class="min-w-0 flex-1 gap-1">
              <View class={ROW_BODY}>
                <Text
                  testID="update-current"
                  class="min-w-0 flex-1 text-(length:--text-label) text-ink-faint"
                >
                  {`当前版本 ${updater.lock?.appVersion ?? "未知"}`}
                </Text>
                {action !== null ? (
                  <Button
                    testID="update-action"
                    accessibilityLabel={action.label}
                    onPress={() => action.run(shell)}
                    class={SECONDARY_BUTTON}
                  >
                    <Text class={SECONDARY_TEXT}>{action.label}</Text>
                  </Button>
                ) : null}
              </View>
              {updater.status === "error" ? (
                <View class="self-start rounded-(--radius-sm) bg-bubble px-2 py-1">
                  <Text testID="update-error" class="text-(length:--text-copy) text-danger">
                    {updateText(updater)}
                  </Text>
                </View>
              ) : (
                <Text testID="update-state" class="text-(length:--text-copy) text-ink-dim">
                  {updateText(updater)}
                </Text>
              )}
              {rollback !== null ? (
                <Text testID="rollback-state" class="text-(length:--text-label) text-warn">
                  {rollback}
                </Text>
              ) : null}
            </View>
          </SettingsRow>
        ) : null}

        {login !== undefined && toggle !== null ? (
          <ToggleRow
            testID="settings-login-row"
            label="开机启动"
            labelClassName={ROW_LABEL}
            stateTestID="login-state"
            state={LOGIN_TEXT[login]}
            actionLabel={toggle.label}
            toggleTestID="login"
            accessibilityLabel={toggle.label}
            checked={login === "on"}
            disabled={!toggle.enabled || props.onToggleLogin === undefined}
            onToggle={() => props.onToggleLogin?.()}
          />
        ) : null}
      </>
    );
  };

  const renderUnified = () => {
    return (
      <Scroll
        testID="hub-settings-view"
        class="min-h-0 flex-1 bg-canvas-bg font-sans"
        contentClass="items-center px-4 py-5"
      >
        <View
          testID="settings-unified-page"
          class="w-full max-w-[760px] gap-4 pb-20"
          onLayout={(event) => props.onMeasureContent?.(event.bounds.size.height)}
        >
          <View class="flex-row flex-wrap items-start justify-between gap-3">
            <View class="min-w-0 flex-1 gap-1">
              <Text class="text-(length:--text-title) font-semibold text-ink">
                {detailMode() ? "驱动与设置" : "偏好设置"}
              </Text>
              <Text class="text-(length:--text-label) text-ink-dim">
                引擎、模型、桌宠与系统更新都在这一个页面里。
              </Text>
            </View>
            <View class="rounded-(--radius-full) bg-bubble px-2.5 py-1">
              <Text testID="hub-state" class="text-(length:--text-label) font-semibold text-positive">
                设置已就绪
              </Text>
            </View>
          </View>

          <SettingsSection testID="settings-workbench-section">
            <SectionLabel label={`${props.assistantName}与工作台`} />
            <SettingsRow testID="settings-engine-row">
              <Text class={ROW_LABEL}>驱动引擎</Text>
              <View class={ROW_BODY}>
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text
                    testID="settings-engine-name"
                    class="text-(length:--text-copy) font-semibold text-ink"
                  >
                    {props.engineName}
                  </Text>
                  {detailMode() ? (
                    <Text
                      testID="settings-catalog-tier"
                      class="text-(length:--text-label) text-ink-faint"
                    >
                      {props.catalogTier}
                    </Text>
                  ) : null}
                </View>
                <Button
                  testID="settings-change-engine"
                  onPress={props.onChangeEngine}
                  class={SECONDARY_BUTTON}
                >
                  <Text class={SECONDARY_TEXT}>更换驱动引擎</Text>
                </Button>
              </View>
            </SettingsRow>

            <SettingsRow testID="settings-model-row">
              <Text class={ROW_LABEL}>模型</Text>
              <View class={ROW_BODY}>
                <Text
                  testID="settings-model-summary"
                  class="min-w-0 flex-1 text-(length:--text-copy) text-ink"
                >
                  {props.modelSummary}
                </Text>
                <Button
                  testID="settings-open-model"
                  onPress={props.onOpenModel}
                  class={SECONDARY_BUTTON}
                >
                  <Text class={SECONDARY_TEXT}>
                    {detailMode() ? "模型与 Provider" : "更换模型"}
                  </Text>
                </Button>
              </View>
            </SettingsRow>

            <SettingsRow testID="settings-name-row" class="flex-wrap">
              <Text class={ROW_LABEL}>助手昵称</Text>
              {renameFields()}
            </SettingsRow>

            <SettingsRow testID="settings-memory-row">
              <Text class={ROW_LABEL}>项目记忆</Text>
              <View class={ROW_BODY}>
                <Text
                  testID="settings-memory-summary"
                  class="min-w-0 flex-1 text-(length:--text-label) text-ink-dim"
                >
                  {memorySummary()}
                </Text>
                {props.onOpenMemory !== undefined ? (
                  <Button
                    testID="settings-open-full"
                    onPress={props.onOpenMemory}
                    class={SECONDARY_BUTTON}
                  >
                    <Text class={SECONDARY_TEXT}>管理偏好</Text>
                  </Button>
                ) : null}
              </View>
            </SettingsRow>
          </SettingsSection>

          <SettingsSection testID="settings-appearance-section">
            <SectionLabel label="外观与快捷键" />
            <SettingsRow testID="settings-appearance-row">
              <Text class={ROW_LABEL}>外观</Text>
              <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-2">
                <Text
                  testID="settings-appearance-family"
                  class="text-(length:--text-copy) text-ink-dim"
                >
                  {STYLE_NAME}
                </Text>
                <Text
                  testID="settings-appearance-mode"
                  class="rounded-(--radius-full) border border-edge bg-surface px-2 py-0.5 text-(length:--text-label) font-semibold text-ink-dim"
                >
                  深色
                </Text>
              </View>
            </SettingsRow>

            <ToggleRow
              testID="settings-pet-row"
              label="桌宠浮窗"
              labelClassName={ROW_LABEL}
              lead={
                <Text
                  testID="settings-pet-shortcut"
                  class="rounded-(--radius-xs) border border-edge bg-surface px-1.5 py-0.5 text-(length:--text-label) text-ink-faint"
                >
                  ⌥ ⌘ P
                </Text>
              }
              stateTestID="settings-pet-state"
              state={petOn() ? "已显示" : "已隐藏"}
              actionLabel={petOn() ? "收起浮窗" : "显示浮窗"}
              toggleTestID="settings-pet-toggle"
              accessibilityLabel="桌宠浮窗"
              checked={petOn()}
              onToggle={() => props.onTogglePet?.()}
            />

            <SettingsRow testID="settings-workbench-row">
              <Text class={ROW_LABEL}>显示工作台</Text>
              <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-2">
                <Text
                  testID="settings-workbench-shortcut"
                  class="rounded-(--radius-xs) border border-edge bg-surface px-1.5 py-0.5 text-(length:--text-label) text-ink-faint"
                >
                  ⌥ ⌘ M
                </Text>
                <Text class="text-(length:--text-label) text-ink-faint">
                  按下即可从任意窗口回到工作台
                </Text>
              </View>
            </SettingsRow>

            {shortcutNotices()}
          </SettingsSection>

          <SettingsSection testID="settings-system-section">
            <SectionLabel label="系统" />
            {systemRows()}
          </SettingsSection>

          <View
            testID="settings-advanced-section"
            class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3"
          >
            <DisclosureButton
              testID="settings-advanced-toggle"
              label="高级 / 开发者选项 (L2)"
              expanded={advancedOpen()}
              onPress={() => advancedOpen.set(!advancedOpen())}
              class="min-h-8 px-3 py-1"
            />

            {advancedOpen() ? (
              <View testID="settings-advanced-body" class="gap-2">
                <ToggleRow
                  testID="settings-hc-label-sync-row"
                  label="默认自动同步至 hc label"
                  labelClassName="text-(length:--text-copy) font-semibold text-ink"
                  labelTestID="settings-hc-label-sync-label"
                  detail="修改 @别名 或职责后，自动写回 mstar.alias / mstar.duty。"
                  stateTestID="settings-hc-sync-state"
                  state={hcLabelSyncOn() ? "已开启" : "已关闭"}
                  actionLabel={hcLabelSyncOn() ? "关闭同步" : "开启同步"}
                  toggleTestID="settings-hc-label-sync"
                  accessibilityLabel="默认自动同步至 hc label"
                  checked={hcLabelSyncOn()}
                  onToggle={toggleHcLabelSync}
                />
                <SettingsRow testID="settings-memory-service-row">
                  <Text class={ROW_LABEL}>记忆服务</Text>
                  <View class={ROW_BODY}>
                    <Text class="min-w-0 flex-1 text-(length:--text-label) text-ink-dim">
                      mindcore-mcp · stdio
                    </Text>
                    <View
                      testID="settings-mindcore-status"
                      class={`rounded-(--radius-full) border px-2.5 py-0.5 ${
                        liveOn() ? "border-positive bg-surface" : "border-warn bg-surface"
                      }`}
                    >
                      <Text
                        class={`text-(length:--text-label) font-semibold ${
                          liveOn() ? "text-positive" : "text-warn"
                        }`}
                      >
                        {memoryStatus()}
                      </Text>
                    </View>
                  </View>
                </SettingsRow>
              </View>
            ) : null}
          </View>

          <View
            testID="settings-license-section"
            class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3"
          >
            <LicenseNotice title="第三方许可 · DesignMe MIT" />
          </View>
        </View>
      </Scroll>
    );
  };

  return renderUnified();
}
