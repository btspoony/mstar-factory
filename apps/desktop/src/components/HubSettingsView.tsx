import { Scroll, Text, View, signal } from "nsh";
import { Button, Input } from "nsh/base";
import {
  MAX_ASSISTANT_NAME_LENGTH,
  normalizeAssistantName,
} from "../console-state-v3";

interface HubSettingsViewProps {
  readonly assistantName: string;
  readonly engineName: string;
  readonly catalogTier: string;
  readonly modelSummary: string;
  readonly onRenameAssistant: (nextName: string) => void;
  readonly onChangeEngine: () => void;
  readonly onOpenModel: () => void;
  readonly onOpenFullSettings: () => void;
  readonly mindcoreLiveConnected?: boolean;
  readonly detailMode?: boolean;
}

const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-focus";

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
 * Driving engine & console settings view aligned to `hub-canvas-p2.html@p2`.
 * Keeps persona renaming synchronized with the single-thread assistant and
 * 64x64 pet overlay while linking out to the existing `ReadinessHull` for
 * updates, login, and appearance controls.
 */
export function HubSettingsView(props: HubSettingsViewProps) {
  const editingDraft = signal<string | null>(null);
  const nameError = signal<string | null>(null);
  const savedNotice = signal<string | null>(null);
  const nameDraft = () => editingDraft() ?? props.assistantName;
  const detailMode = () => props.detailMode === true;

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
          <Text class="text-(length:--text-label) text-ink-faint">
            {detailMode()
              ? "仅首次无配置进入引导，后续直达总控台。零凭据托管，不读取或保存任何 API Key。"
              : "调整小星名字、助手偏好与团队工作习惯；不保存任何密钥。"}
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
              已按团队推荐自动安排，无需手动调整。
            </Text>
          )}
        </View>

        {/* Card 3: Mindcore Cross-platform Multi-process Status */}
        <View
          testID="settings-mindcore-card"
          class="gap-3 rounded-(--radius-md) border border-edge bg-surface-raised p-4"
        >
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <Text class="text-(length:--text-label) font-semibold text-ink-faint">
              {detailMode() ? "Mindcore 0.2.0 跨平台多进程状态" : "项目偏好与经验"}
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
                {detailMode()
                  ? props.mindcoreLiveConnected
                    ? "实时连接已就绪"
                    : "等待连接实时 Mindcore"
                  : props.mindcoreLiveConnected
                    ? "实时同步已就绪"
                    : "暂时未实时同步"}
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
                  NSH 桌面端重启不打断正在运行的 hc 终端对同一 Factory Mind 的访问。
                </Text>
              </View>
            </>
          ) : (
            <View class="rounded-(--radius-sm) border border-edge bg-surface p-3">
              <Text class="text-(length:--text-label) text-ink-dim">
                项目已经记住的偏好与经验会保留下来；团队调整或重启后也不用重新交代。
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
              onPress={props.onOpenFullSettings}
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
