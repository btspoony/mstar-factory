import { Scroll, Text, View, type Accessor } from "nsh";
import { Button } from "nsh/base";
import { AppearanceSettings } from "./AppearanceSettings";
import { DecorativeGlyph } from "./OnboardingView";
import type { LoginState } from "../login";
import {
  LOGIN_TEXT,
  loginToggle,
  rollbackText,
  updateAction,
  updateText,
  type HubUpdaterProps,
} from "../readiness";

interface ReadinessHullProps {
  readonly login: Accessor<LoginState>;
  readonly updater: HubUpdaterProps;
  readonly onToggleLogin: () => void;
  /** Whether this Hub shows its Settings view. */
  readonly settingsOpen: Accessor<boolean>;
  readonly onToggleSettings: () => void;
  /** The selected driving engine's official product name. */
  readonly engineName?: string;
  /** Changes the driving engine from the Hub surface. */
  readonly onChangeEngine?: () => void;
  /** Opens the in-settings engine selector when supplied; falls back to onChangeEngine. */
  readonly onOpenEngineSwitcher?: () => void;
  /** The laid-out height of the surface, so the window can follow it. */
  readonly onMeasureContent?: (height: number) => void;
  /** Current model preference summary for the settings entry. */
  readonly modelSummary?: string;
  /** Opens the model preference surface when modelSummary is also supplied. */
  readonly onOpenModel?: () => void;
}

const focusRing = "focus-visible:ring-2 focus-visible:ring-focus";

/** The post-setup Hub: one honest landing and one Settings destination, with no
 * settings, status, update or close control leaking into setup. */
export function ReadinessHull(props: ReadinessHullProps) {
  const engineName = props.engineName ?? "驱动引擎";
  const engineCard = (prefix: "hub" | "settings") => {
    const onChangeEngine =
      prefix === "settings" ? (props.onOpenEngineSwitcher ?? props.onChangeEngine) : props.onChangeEngine;
    return (
      <View
        testID={`${prefix}-engine`}
        class="gap-2 rounded-(--radius-md) border border-edge bg-surface-raised p-3"
      >
        <Text class="text-(length:--text-label) text-ink-dim">当前驱动引擎</Text>
        <Text testID={`${prefix}-engine-name`} class="text-(length:--text-copy) font-semibold text-ink">
          {engineName}
        </Text>
        {onChangeEngine ? (
          <Button
            testID={`${prefix}-change-engine`}
            accessibilityLabel="更换驱动引擎"
            onPress={onChangeEngine}
            class={`min-h-11 self-start items-center justify-center rounded-(--radius-sm) border border-edge-strong px-3 py-2 ${focusRing}`}
          >
            <Text class="text-(length:--text-copy) text-ink">更换驱动引擎</Text>
          </Button>
        ) : null}
      </View>
    );
  };

  const hub = (
    <View testID="hub" class="gap-4">
      <View class="gap-2">
        <Text class="text-(length:--text-heading) font-semibold text-ink">晨星工厂</Text>
        <View class="flex-row flex-wrap items-center gap-2">
          <View class="rounded-(--radius-full) bg-bubble px-2 py-1">
            <Text testID="hub-state" class="text-(length:--text-label) font-semibold text-positive">
              设置已完成
            </Text>
          </View>
        </View>
      </View>
      {engineCard("hub")}
      <Button
        testID="hub-settings"
        accessibilityLabel="打开设置"
        onPress={props.onToggleSettings}
        class={`min-h-11 self-start items-center justify-center rounded-(--radius-sm) border border-edge-strong px-4 py-2 ${focusRing}`}
      >
        <Text class="text-(length:--text-copy) text-ink">打开设置</Text>
      </Button>
    </View>
  );

  const settings = () => {
    const updater = props.updater.updater();
    const action = updateAction(updater);
    const rollback = rollbackText(updater.rollback);
    const login = props.login();
    const toggle = loginToggle(login);
    return (
      <View testID="settings-view" class="gap-4">
        <View class="gap-2">
          <Button
            testID="settings-back"
            accessibilityLabel="返回 Hub"
            onPress={props.onToggleSettings}
            class={`min-h-9 self-start items-center justify-center rounded-(--radius-sm) border border-edge px-3 py-1 ${focusRing}`}
          >
            <Text class="text-(length:--text-label) text-ink-dim">
              <DecorativeGlyph glyph="‹ " />返回
            </Text>
          </Button>
          <Text testID="settings-title" class="text-(length:--text-heading) font-semibold text-ink">
            设置
          </Text>
        </View>

        {engineCard("settings")}

        {props.modelSummary !== undefined && props.onOpenModel ? (
          <View testID="settings-model-card" class="gap-2 rounded-(--radius-md) border border-edge bg-surface-raised p-3">
            <Text class="text-(length:--text-label) text-ink-dim">模型偏好</Text>
            <Text class="text-(length:--text-copy) font-semibold text-ink">{props.modelSummary}</Text>
            <Button
              testID="settings-model"
              accessibilityLabel="模型与 Provider"
              onPress={props.onOpenModel}
              class={`min-h-11 self-start items-center justify-center rounded-(--radius-sm) border border-edge-strong px-3 py-2 ${focusRing}`}
            >
              <Text class="text-(length:--text-copy) text-ink">模型与 Provider</Text>
            </Button>
          </View>
        ) : null}

        <View testID="updates" class="gap-2 rounded-(--radius-lg) border border-edge bg-surface-raised p-3">
          <Text class="text-(length:--text-copy) font-semibold text-ink">应用更新</Text>
          <Text testID="update-current" class="text-(length:--text-label) text-ink-dim">
            {`当前版本 ${updater.lock?.appVersion ?? "未知"}`}
          </Text>
          {updater.status === "error" ? (
            <View class="rounded-(--radius-sm) bg-bubble px-2 py-1">
              <Text testID="update-error" class="text-(length:--text-copy) text-danger">
                {updateText(updater)}
              </Text>
            </View>
          ) : (
            <Text testID="update-state" class="text-(length:--text-copy) text-ink-dim">
              {updateText(updater)}
            </Text>
          )}
          {rollback ? (
            <Text testID="rollback-state" class="text-(length:--text-copy) text-warn">
              {rollback}
            </Text>
          ) : null}
          {action ? (
            <Button
              testID="update-action"
              accessibilityLabel={action.label}
              onPress={() => action.run(props.updater)}
              class={`mt-1 min-h-11 self-start items-center justify-center rounded-(--radius-sm) border border-edge-strong px-3 py-2 ${focusRing}`}
            >
              <Text class="text-(length:--text-copy) text-ink">{action.label}</Text>
            </Button>
          ) : null}
        </View>

        <View class="gap-2 rounded-(--radius-md) border border-edge bg-surface-raised p-3">
          <Text class="text-(length:--text-copy) font-semibold text-ink">开机启动</Text>
          <Text testID="login-state" class="text-(length:--text-copy) text-ink-dim">
            {LOGIN_TEXT[login]}
          </Text>
          <Button
            testID="login"
            accessibilityLabel={toggle.label}
            disabled={!toggle.enabled}
            onPress={props.onToggleLogin}
            class={`min-h-11 self-start items-center justify-center rounded-(--radius-sm) border border-edge-strong px-3 py-2 disabled:opacity-40 ${focusRing}`}
          >
            <Text class="text-(length:--text-copy) text-ink">{toggle.label}</Text>
          </Button>
        </View>

        <AppearanceSettings />
      </View>
    );
  };

  return (
    <View class="flex-1 bg-surface font-sans text-(length:--text-copy) text-ink">
      <Scroll testID="hub-scroll" class="flex-1">
        <View class="gap-4 p-5" onLayout={(event) => props.onMeasureContent?.(event.bounds.size.height)}>
          {props.settingsOpen() ? settings() : hub}
        </View>
      </Scroll>
    </View>
  );
}
