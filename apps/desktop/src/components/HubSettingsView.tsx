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
import { SectionLabel, SettingsRow, SettingsSection } from "./RepoMountPanel";

export interface HubSettingsViewProps {
  readonly assistantName: string;
  readonly engineName: string;
  readonly catalogTier: string;
  readonly modelSummary: string;
  readonly onRenameAssistant: (nextName: string) => void;
  readonly onChangeEngine: () => void;
  readonly onOpenModel: () => void;
  readonly onOpenFullSettings?: () => void;
  readonly mindcoreLiveConnected?: boolean;
  readonly detailMode?: boolean;
  readonly hcLabelSyncEnabled?: boolean;
  readonly onChangeHcLabelSync?: (enabled: boolean) => void;
  /** Supplying any optional host prop below switches to the unified 760px page. */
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

function StatusRow(props: {
  readonly label: string;
  readonly value: string;
}) {
  return (
    <View class="flex-row items-start gap-2">
      <Text class="w-20 shrink-0 text-(length:--text-label) text-ink-faint">
        {props.label}
      </Text>
      <Text class="min-w-0 flex-1 text-(length:--text-label) text-ink-dim">
        {props.value}
      </Text>
    </View>
  );
}

/**
 * Unified in-shell settings. Existing callers that pass none of the optional
 * host props keep the legacy L1/L2 cards; supplying any of them renders the
 * single 760px centered grouped page aligned to `secondary-onboarding-p1.html`
 * Tab 3, combining engine, model, nickname, appearance, pet, updates, login,
 * advanced `hc label` sync and the DesignMe MIT notice.
 */
export function HubSettingsView(props: HubSettingsViewProps) {
  const editingDraft = signal<string | null>(null);
  const nameError = signal<string | null>(null);
  const savedNotice = signal<string | null>(null);
  const localHcLabelSync = signal(true);
  const advancedOpen = signal(false);
  const nameDraft = () => editingDraft() ?? props.assistantName;
  const detailMode = () => props.detailMode === true;
  const hcLabelSyncOn = () => props.hcLabelSyncEnabled ?? localHcLabelSync();
  const unified = () =>
    props.login !== undefined ||
    props.updater !== undefined ||
    props.onToggleLogin !== undefined ||
    props.petVisible !== undefined ||
    props.onTogglePet !== undefined ||
    props.onMeasureContent !== undefined;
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

  const hcLabelSyncSwitch = () => (
    <Button
      testID="settings-hc-label-sync"
      accessibilityLabel="默认自动同步至 hc label"
      role="switch"
      accessibilityState={{ checked: hcLabelSyncOn() }}
      onPress={toggleHcLabelSync}
      class={`min-h-7 items-center justify-center rounded-(--radius-full) border px-3 py-1 ${FOCUS_RING} ${
        hcLabelSyncOn() ? "border-accent bg-bubble" : "border-edge-strong bg-surface"
      }`}
    >
      <Text
        class={`text-(length:--text-label) font-semibold ${
          hcLabelSyncOn() ? "text-accent" : "text-ink-dim"
        }`}
      >
        {hcLabelSyncOn() ? "开启" : "关闭"}
      </Text>
    </Button>
  );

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
        <Button
          testID="settings-name-save"
          onPress={submitRename}
          class={`min-h-8 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1 ${FOCUS_RING}`}
        >
          <Text class="text-(length:--text-label) font-semibold text-primary-ink">
            保存名字
          </Text>
        </Button>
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
          <SettingsRow testID="settings-login-row">
            <Text class={ROW_LABEL}>开机启动</Text>
            <View class={ROW_BODY}>
              <Text testID="login-state" class="text-(length:--text-copy) text-ink-dim">
                {LOGIN_TEXT[login]}
              </Text>
              <Button
                testID="login"
                accessibilityLabel={toggle.label}
                disabled={!toggle.enabled || props.onToggleLogin === undefined}
                onPress={() => props.onToggleLogin?.()}
                class={`${SECONDARY_BUTTON} disabled:opacity-40`}
              >
                <Text class={SECONDARY_TEXT}>{toggle.label}</Text>
              </Button>
            </View>
          </SettingsRow>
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
            <SectionLabel label="小星与工作台" />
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
                {props.onOpenFullSettings !== undefined ? (
                  <Button
                    testID="settings-open-full"
                    onPress={props.onOpenFullSettings}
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

            <SettingsRow testID="settings-pet-row">
              <Text class={ROW_LABEL}>桌宠浮窗</Text>
              <View class={ROW_BODY}>
                <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-2">
                  <Text
                    testID="settings-pet-shortcut"
                    class="rounded-(--radius-xs) border border-edge bg-surface px-1.5 py-0.5 text-(length:--text-label) text-ink-faint"
                  >
                    ⌥ ⌘ P
                  </Text>
                  <Text class="min-w-0 flex-1 text-(length:--text-label) text-ink-faint">
                    {petOn() ? "已显示 · 再按一次可收起" : "使用快捷键随时唤出小星"}
                  </Text>
                </View>
                <Button
                  testID="settings-pet-toggle"
                  accessibilityLabel="桌宠浮窗"
                  role="switch"
                  accessibilityState={{ checked: petOn() }}
                  onPress={() => props.onTogglePet?.()}
                  class={`min-h-7 items-center justify-center rounded-(--radius-full) border px-3 py-1 ${FOCUS_RING} ${
                    petOn() ? "border-accent bg-bubble" : "border-edge-strong bg-surface"
                  }`}
                >
                  <Text
                    class={`text-(length:--text-label) font-semibold ${
                      petOn() ? "text-accent" : "text-ink-dim"
                    }`}
                  >
                    {petOn() ? "开启" : "关闭"}
                  </Text>
                </Button>
              </View>
            </SettingsRow>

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
          </SettingsSection>

          <SettingsSection testID="settings-system-section">
            <SectionLabel label="系统" />
            {systemRows()}
          </SettingsSection>

          <View
            testID="settings-advanced-section"
            class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3"
          >
            <Button
              testID="settings-advanced-toggle"
              expanded={advancedOpen()}
              onPress={() => advancedOpen.set(!advancedOpen())}
              class={`min-h-8 w-full flex-row items-center justify-between gap-2 rounded-(--radius-sm) bg-surface-raised px-3 py-1 ${FOCUS_RING}`}
            >
              <Text class="min-w-0 flex-1 text-left text-(length:--text-label) font-semibold text-ink-dim">
                高级 / 开发者选项 (L2)
              </Text>
              <Text class="shrink-0 text-(length:--text-label) text-ink-faint">
                {advancedOpen() ? "收起 ▴" : "展开 ▾"}
              </Text>
            </Button>

            {advancedOpen() ? (
              <View testID="settings-advanced-body" class="gap-2">
                <SettingsRow testID="settings-hc-label-sync-row">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text
                      testID="settings-hc-label-sync-label"
                      class="text-(length:--text-copy) font-semibold text-ink"
                    >
                      默认自动同步至 hc label
                    </Text>
                    <Text class="text-(length:--text-label) text-ink-dim">
                      修改 @别名 或职责后，自动写回 mstar.alias / mstar.duty。
                    </Text>
                  </View>
                  {hcLabelSyncSwitch()}
                </SettingsRow>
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

  if (unified()) return renderUnified();

  return (
    <Scroll
      testID="hub-settings-view"
      class="min-h-0 flex-1 bg-surface font-sans"
    >
      <View class="gap-4 p-5 pb-20">
        {/* Header */}
        <View class="gap-1">
          <Text class="text-(length:--text-heading) font-semibold text-ink">
            {detailMode() ? "驱动与设置" : "偏好设置"}
          </Text>
        </View>

        {/* Card 1: Unified Assistant & Pet Persona */}
        <View
          testID="settings-persona-card"
          class="gap-3 rounded-(--radius-md) border border-edge bg-surface-raised p-4"
        >
          <Text class="text-(length:--text-label) font-semibold text-ink-faint">
            {detailMode() ? "统一助手与桌宠人设" : "助手与桌宠昵称"}
          </Text>
          <Text class="text-(length:--text-copy) text-ink-dim">
            {detailMode()
              ? "右侧常驻总助理与左下角 64×64 桌宠是同一个角色，改名会同步更新标题、桌宠气泡与对话发送者标签。"
              : `${props.assistantName}和小桌宠是同一个伙伴，改名字后会一起换。`}
          </Text>

          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-(length:--text-label) text-ink-faint">
              助手名字：
            </Text>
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
            <Button
              testID="settings-name-save"
              onPress={submitRename}
              class={`min-h-8 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1 ${FOCUS_RING}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                保存名字
              </Text>
            </Button>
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
        </View>

        {/* Card 2: Active Driving Engine */}
        <View
          testID="settings-engine-card"
          class="gap-3 rounded-(--radius-md) border border-edge bg-surface-raised p-4"
        >
          <Text class="text-(length:--text-label) font-semibold text-ink-faint">
            {detailMode() ? "当前驱动引擎" : "当前工作方式"}
          </Text>

          {detailMode() ? (
            <>
              <View class="flex-row flex-wrap items-center justify-between gap-2 rounded-(--radius-sm) border border-edge bg-surface px-3 py-2.5">
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text
                    testID="settings-engine-name"
                    class="text-(length:--text-copy) font-semibold text-ink"
                  >
                    {props.engineName}
                  </Text>
                  <Text
                    testID="settings-model-summary"
                    class="text-(length:--text-label) text-ink-faint"
                  >
                    {props.modelSummary}
                  </Text>
                </View>
                <View
                  testID="settings-catalog-tier"
                  class="shrink-0 rounded-(--radius-full) border border-accent bg-bubble px-2.5 py-0.5"
                >
                  <Text class="text-(length:--text-label) font-semibold text-accent">
                    {props.catalogTier}
                  </Text>
                </View>
              </View>

              <View class="flex-row flex-wrap gap-2">
                <Button
                  testID="settings-change-engine"
                  onPress={props.onChangeEngine}
                  class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface px-3 py-1 ${FOCUS_RING}`}
                >
                  <Text class="text-(length:--text-label) font-semibold text-ink">
                    更换驱动引擎
                  </Text>
                </Button>
                <Button
                  testID="settings-open-model"
                  onPress={props.onOpenModel}
                  class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface px-3 py-1 ${FOCUS_RING}`}
                >
                  <Text class="text-(length:--text-label) font-semibold text-ink">
                    模型与 Provider
                  </Text>
                </Button>
              </View>
            </>
          ) : (
            <Text class="text-(length:--text-label) text-ink-dim">
              已按团队推荐安排。
            </Text>
          )}
        </View>

        <View
          testID="settings-sync-card"
          class="gap-3 rounded-(--radius-md) border border-edge bg-surface-raised p-4"
        >
          <View class="flex-row flex-wrap items-center justify-between gap-3">
            <View class="min-w-0 flex-1 gap-1">
              <Text
                testID="settings-hc-label-sync-label"
                class="text-(length:--text-copy) font-semibold text-ink"
              >
                默认自动同步至 hc label
              </Text>
              <Text class="text-(length:--text-label) text-ink-dim">
                修改 @别名 或职责后，自动写回 mstar.alias / mstar.duty。
              </Text>
            </View>
            {hcLabelSyncSwitch()}
          </View>
        </View>

        {/* Card 3: Obsidian Carbon appearance */}
        <View
          testID="settings-appearance-card"
          class="gap-3 rounded-(--radius-md) border border-edge bg-surface-raised p-4"
        >
          <Text class="text-(length:--text-label) font-semibold text-ink-faint">
            外观
          </Text>
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <Text class="text-(length:--text-copy) text-ink">曜石黑</Text>
            <View testID="settings-appearance-swatches" class="flex-row items-center gap-1.5">
              <View class="h-4 w-4 rounded-(--radius-full) border border-edge-strong bg-canvas-bg" />
              <View class="h-4 w-4 rounded-(--radius-full) border border-edge-strong bg-surface" />
              <View class="h-4 w-4 rounded-(--radius-full) border border-edge-strong bg-surface-raised" />
              <View class="h-4 w-4 rounded-(--radius-full) border border-edge-strong bg-edge" />
              <View class="h-4 w-4 rounded-(--radius-full) border border-edge-strong bg-accent" />
            </View>
          </View>
        </View>

        {/* Card 4: Mindcore Cross-platform Multi-process Status */}
        <View
          testID="settings-mindcore-card"
          class="gap-3 rounded-(--radius-md) border border-edge bg-surface-raised p-4"
        >
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <Text class="text-(length:--text-label) font-semibold text-ink-faint">
              {detailMode() ? "Mindcore 0.6.2 跨平台多进程状态" : "项目偏好与经验"}
            </Text>
            <View
              testID="settings-mindcore-status"
              class={`rounded-(--radius-full) border px-2.5 py-0.5 ${
                props.mindcoreLiveConnected
                  ? "border-positive bg-surface"
                  : "border-warn bg-surface"
              }`}
            >
              <Text
                class={`text-(length:--text-label) font-semibold ${
                  props.mindcoreLiveConnected ? "text-positive" : "text-warn"
                }`}
              >
                {memoryStatus()}
              </Text>
            </View>
          </View>

          {detailMode() ? (
            <>
              <View class="gap-1.5 rounded-(--radius-sm) border border-edge bg-surface p-3">
                <StatusRow label="Hub 直连" value="mindcore-nshm（进程内）" />
                <StatusRow
                  label="并发终端"
                  value="mindcore-mcp (stdio) / mindcore-cli · rev 同步"
                />
                <StatusRow label="候选写入" value="capture → promote / absorb · adopt 跨项目" />
                <StatusRow label="支持平台" value="macOS / Linux / Windows" />
              </View>
              <View class="rounded-(--radius-sm) border border-positive bg-surface px-3 py-2">
                <Text class="text-(length:--text-label) text-positive">
                  NSH 桌面端重启后，正在运行的 hc 终端仍可继续访问同一 Factory Mind。
                </Text>
              </View>
            </>
          ) : (
            <View class="rounded-(--radius-sm) border border-edge bg-surface p-3">
              <Text class="text-(length:--text-label) text-ink-dim">
                已记住的偏好与经验会一直保留。
              </Text>
            </View>
          )}
        </View>

        {/* Card 4: Window Boundary & Full Settings */}
        <View
          testID="settings-window-card"
          class="gap-3 rounded-(--radius-md) border border-edge bg-surface-raised p-4"
        >
          <Text class="text-(length:--text-label) font-semibold text-ink-faint">
            {detailMode() ? "启动与窗口边界" : "启动与窗口偏好"}
          </Text>

          <View class="gap-2">
            <View class="rounded-(--radius-sm) border border-edge bg-surface px-3 py-2">
              <Text class="text-(length:--text-label) text-ink-dim">
                启动行为：仅首次无配置进入引导，后续直达总控台。
              </Text>
            </View>
            <View class="rounded-(--radius-sm) border border-edge bg-surface px-3 py-2">
              <Text class="text-(length:--text-label) text-ink-dim">
                {detailMode() ? "两窗口上限：主窗口 + 64×64 桌宠 overlay" : "窗口安排：主窗口加一个小桌宠"}
              </Text>
            </View>
          </View>

          <View class="flex-row flex-wrap">
            <Button
              testID="settings-open-full"
              onPress={() => props.onOpenFullSettings?.()}
              class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface px-3 py-1 ${FOCUS_RING}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-ink">
                系统与更新设置
              </Text>
            </Button>
          </View>
        </View>
      </View>
    </Scroll>
  );
}
