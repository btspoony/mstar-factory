import { Scroll, Text, View, reduceMotion, signal, type Accessor, type JSX } from "nsh";
import { Button, Collapsible } from "nsh/base";
import { AppearanceSettings } from "./AppearanceSettings";
import type { LoginState } from "../login";
import { hostReadiness, type HostState, type RuntimeSlice } from "../readiness";
import { shortcutState, type ShortcutState } from "../shortcut";
import type { RollbackStatus, UpdaterState } from "../updater";
import {
  ONBOARDING_ACTION_TEXT,
  ONBOARDING_BAR_TEXT,
  ONBOARDING_DIVIDER,
  ONBOARDING_FOCUS,
  ONBOARDING_PANEL,
} from "./OnboardingView";

const TITLE = "Morning Star Factory";

const HOST_TEXT: Record<HostState, { badge: string; detail: string }> = {
  ready: { badge: "Host ready", detail: "主机:NSH 已就绪" },
};

const SHORTCUT_TEXT: Record<ShortcutState, string> = {
  pending: "快捷键:正在向系统注册",
  registered: "快捷键:已注册",
  unavailable: "快捷键:不可用(系统拒绝或超时未响应)",
};

const LOGIN_TEXT: Record<LoginState, string> = {
  pending: "开机启动:读取中",
  applying: "开机启动:正在应用",
  on: "开机启动:已开启",
  off: "开机启动:已关闭",
  unavailable: "开机启动:不可用",
};

const SLICE_STATE: Record<RuntimeSlice["state"], string> = {
  "not-migrated": "未迁移 / Not migrated",
  "external-first": "外部优先接入 / External-first check",
};

/** What the update line says, per state; every refusal names its code. */
function updateText(updater: UpdaterState): string {
  switch (updater.status) {
    case "idle":
      return updater.updateVersion
        ? `更新:已就绪,可立即重启安装 / Ready: restart to install ${updater.updateVersion}`
        : "更新:尚未检查 / Updates: not checked yet";
    case "checking":
      return "更新:正在检查 / Updates: checking…";
    case "available":
      return `更新:发现新版本 ${updater.updateVersion} / Update available: ${updater.updateVersion}`;
    case "downloading": {
      const total = updater.total ? ` / ${updater.total}` : "";
      return `更新:正在下载 ${updater.received ?? 0}${total} 字节 / Downloading: ${updater.received ?? 0}${total} bytes`;
    }
    case "ready":
      return "更新:已下载并校验,重启后完成安装 / Downloaded and verified: restart to install";
    case "deferred":
      return `更新:已就绪,但 Hub 有活动工作,完成后可安装 / Ready, but active work defers it (${updater.code ?? "HUB_ACTIVE_WORK"})`;
    case "installing":
      return "更新:正在安装,即将重启 / Installing: the app will restart now";
    case "verifying":
      return "更新:已提交安装,正在校验回滚点 / Install committed, verifying the rollback point";
    case "error": {
      const withdrawal =
        updater.recovery === "cancel" && updater.recoveryCode != null
          ? `;撤回失败 ${updater.recoveryCode}${updater.recoveryReason ? ` — ${updater.recoveryReason}` : ""} / withdrawal failed: ${updater.recoveryCode}`
          : "";
      return `更新:失败 ${updater.code ?? "UPDATE_FAILED"} — ${updater.reason ?? "未知原因 / Unknown reason"}${withdrawal}`;
    }
  }
}

/** The one action a state offers; busy states offer none. */
function updateAction(
  updater: UpdaterState,
): { label: string; hint: string; run: (updater: ShellUpdaterProps) => void } | null {
  if (updater.status === "error") {
    if (updater.recovery === "settle") {
      return { label: "重试完成更新", hint: "重试完成更新", run: (shell) => void shell.onSettleUpdate() };
    }
    if (updater.recovery === "cancel") {
      return { label: "重试撤回", hint: "重试撤回安装", run: (shell) => void shell.onWithdrawUpdate() };
    }
    return { label: "检查更新", hint: "检查更新", run: (shell) => void shell.onCheckUpdate() };
  }
  switch (updater.status) {
    case "idle":
      return { label: "检查更新", hint: "检查更新", run: (shell) => void shell.onCheckUpdate() };
    case "available":
      return { label: "下载更新", hint: "下载更新", run: (shell) => void shell.onDownloadUpdate() };
    case "ready":
    case "deferred":
      return { label: "立即重启安装", hint: "立即重启安装更新", run: (shell) => void shell.onRestartToUpdate() };
    default:
      return null;
  }
}

function rollbackText(rollback: RollbackStatus): string {
  const restored =
    rollback.restored === null
      ? "结果未知 / outcome unknown"
      : rollback.restored
        ? "已恢复 / restored"
        : "恢复未完成 / restore incomplete";
  const failedCopy =
    rollback.failedCopy != null ? `,失败副本 ${rollback.failedCopy} / failed copy: ${rollback.failedCopy}` : "";
  if (rollback.status === "rolled-back") {
    const from = rollback.previousVersion != null ? `到 ${rollback.previousVersion} / to ${rollback.previousVersion}` : "";
    const trial =
      rollback.target != null
        ? `试用 ${rollback.target} 失败 / trial of ${rollback.target} failed`
        : "试用更新失败 / the trial update failed";
    return `回滚:${trial},已回退${from} — ${restored}${failedCopy} / Rollback: ${trial}, rolled back${from} — ${restored}${failedCopy}`;
  }
  const target = rollback.target ?? "未知 / unknown";
  const previous = rollback.previousVersion ?? "未知 / unknown";
  const facts = [
    rollback.helperRunning ? "helper 运行中 / helper running" : null,
    rollback.cancelled ? "已取消 / cancelled" : null,
    rollback.restored === false ? "恢复未完成 / restore incomplete" : null,
  ]
    .filter(Boolean)
    .join(", ");
  return `回滚:${rollback.status} ${target} → ${previous}${facts ? `(${facts})` : ""} / Rollback: ${rollback.status} ${target} → ${previous}`;
}

export interface ShellUpdaterProps {
  readonly updater: Accessor<UpdaterState>;
  readonly onCheckUpdate: () => void;
  readonly onDownloadUpdate: () => void;
  readonly onRestartToUpdate: () => void;
  readonly onSettleUpdate: () => void;
  readonly onWithdrawUpdate: () => void;
}

export interface ReadinessHullProps {
  readonly login: Accessor<LoginState>;
  readonly shortcut: string;
  readonly updater: ShellUpdaterProps;
  readonly onToggleLogin: () => void;
  readonly onHide: () => void;
  readonly onQuit: () => void;
  /** The external-first onboarding surface; shell status and updates stay one tap away. */
  readonly onboarding?: JSX.Element;
  /** Whether the fixed settings surface is open in this console. */
  readonly settingsOpen: Accessor<boolean>;
  readonly onToggleSettings: () => void;
}

/** The whole console: the onboarding surface keeps r3's edge-to-edge dark panel,
 * with host status, shortcut, start-at-login and updates in a collapsed drawer. */
export function ReadinessHull(props: ReadinessHullProps) {
  const readiness = hostReadiness();
  const shellOpen = signal(props.onboarding === undefined);
  const showPanel = () => shellOpen() || props.settingsOpen();

  const openShell = () => {
    if (props.settingsOpen()) {
      props.onToggleSettings();
      shellOpen.set(true);
      return;
    }
    shellOpen.set(!shellOpen());
  };

  // Both non-onboarding destinations keep this toolbar, so Settings always has a way back.
  const shellToolbar = () => (
    <View class="flex-row items-center gap-2">
      <Button
        testID="shell-details"
        accessibilityLabel="控制台与更新"
        expanded={showPanel()}
        onPress={openShell}
        class="min-h-9 rounded-(--radius-sm) border border-edge px-3 py-1 focus-visible:ring-2 focus-visible:ring-focus"
      >
        <Text class="text-(length:--text-label) text-ink-dim">{`${showPanel() ? "▾" : "▸"} 控制台与更新`}</Text>
      </Button>
    </View>
  );

  const shellPanel = () => (
    <>
      <View class="gap-2 rounded-(--radius-md) border border-edge bg-surface-raised p-3">
        <Text class="text-(length:--text-label) font-semibold text-ink">设置 (Settings)</Text>
        <Text class="text-(length:--text-copy) text-ink-dim">
          外观固定为 Factory Soft 深色，不提供切换或偏好保存；设计来源与完整 MIT 许可在此查看。
        </Text>
        <View
          testID="settings-open"
          role="button"
          accessibilityLabel="打开设置"
          onPress={props.onToggleSettings}
          class="min-h-11 self-start items-center justify-center rounded-(--radius-sm) border border-edge-strong px-3 py-2 focus-visible:ring-2 focus-visible:ring-focus"
        >
          <Text class="text-(length:--text-copy) text-ink">打开设置</Text>
        </View>
      </View>
      <View class="flex-row items-center gap-2">
        <View class="rounded-(--radius-full) bg-bubble px-2 py-1">
          <Text testID="host-state" class="text-(length:--text-label) font-semibold text-positive">
            {HOST_TEXT[readiness.host].badge}
          </Text>
        </View>
        <Text class="text-(length:--text-copy) text-ink-dim">{HOST_TEXT[readiness.host].detail}</Text>
      </View>
      <Text class="text-(length:--text-label) text-ink-faint">{`快捷键 ${props.shortcut}`}</Text>
      <View class="rounded-(--radius-md) border border-edge bg-surface-raised p-3">
        <Text
          testID="shortcut"
          class={`text-(length:--text-copy) ${shortcutState() === "unavailable" ? "text-danger" : "text-ink-dim"}`}
        >
          {SHORTCUT_TEXT[shortcutState()]}
        </Text>
        <View
          testID="login"
          role="button"
          accessibilityLabel="开机启动"
          disabled={props.login() !== "on" && props.login() !== "off"}
          onPress={props.onToggleLogin}
          class="mt-2 self-start rounded-(--radius-sm) border border-edge-strong px-3 py-2 focus-visible:ring-2 focus-visible:ring-focus"
        >
          <Text testID="login-state" class="text-(length:--text-copy) text-ink">
            {LOGIN_TEXT[props.login()]}
          </Text>
        </View>
      </View>
      <View class="rounded-(--radius-lg) border border-warn bg-bubble p-3">
        <Text testID="migration" class="text-(length:--text-label) font-semibold text-ink">
          宿主接入未完成 (Host integration incomplete)
        </Text>
        <Text class="text-(length:--text-copy) text-ink-dim">运行期未迁移或待宿主接入(接入完成后消失;更新已接入):</Text>
      </View>
      <View class="gap-1">
        {readiness.slices.map((slice) => (
          <Text class="text-(length:--text-copy) text-ink-dim">
            {`${slice.id} ${slice.issue} ${SLICE_STATE[slice.state]}${
              slice.state === "external-first" ? `:${slice.detail}` : ""
            }`}
          </Text>
        ))}
      </View>
      <View class="rounded-(--radius-lg) border border-edge bg-surface-raised p-3">
        <Text testID="updates" class="text-(length:--text-label) font-semibold text-ink">
          更新 (Updates)
        </Text>
        <Text testID="update-current" class="text-(length:--text-copy) text-ink-dim">
          {`当前 / Current: ${props.updater.updater().lock?.appVersion ?? "未知 / Unknown"}`}
        </Text>
        <Text testID="update-lock" class="text-(length:--text-copy) text-ink-dim">
          {`锁定 / Lock: Node ${props.updater.updater().lock?.node ?? "?"}, dsh ${props.updater.updater().lock?.dsh ?? "?"}`}
        </Text>
        <Text
          testID="update-state"
          class={`text-(length:--text-copy) ${props.updater.updater().status === "error" ? "text-danger" : "text-ink-dim"}`}
        >
          {updateText(props.updater.updater())}
        </Text>
        {(() => {
          const rollback = props.updater.updater().rollback;
          return rollback ? (
            <Text testID="rollback-state" class="text-(length:--text-copy) text-warn">
              {rollbackText(rollback)}
            </Text>
          ) : null;
        })()}
        <View class="mt-2 flex-row gap-3">
          {(() => {
            const action = updateAction(props.updater.updater());
            return action ? (
              <View
                testID="update-action"
                role="button"
                accessibilityLabel={action.hint}
                onPress={() => action.run(props.updater)}
                class="self-start rounded-(--radius-sm) border border-edge-strong px-3 py-2 focus-visible:ring-2 focus-visible:ring-focus"
              >
                <Text class="text-(length:--text-copy) text-ink">{action.label}</Text>
              </View>
            ) : null;
          })()}
        </View>
      </View>
    </>
  );

  if (props.onboarding) {
    return (
      <View class={`flex-1 flex-col font-sans ${ONBOARDING_PANEL}`}>
        <View class="flex-1">{props.onboarding}</View>
        {showPanel() ? (
          props.settingsOpen() ? (
            <Scroll testID="settings-panel" class="max-h-[280px] min-h-[150px] shrink-0 bg-surface" contentClass="gap-3 p-4">
              <AppearanceSettings />
            </Scroll>
          ) : (
            <Scroll testID="settings-panel" class="max-h-[280px] min-h-[150px] shrink-0 bg-surface" contentClass="gap-3 p-4">
              {shellPanel()}
            </Scroll>
          )
        ) : null}
        <View class={`flex-row flex-wrap items-center gap-2 border-t px-6 py-2 ${ONBOARDING_DIVIDER}`}>
          <Button
            testID="shell-details"
            accessibilityLabel="控制台与更新"
            expanded={showPanel()}
            onPress={openShell}
            class={`min-h-9 rounded-[12px] px-2 ${ONBOARDING_FOCUS}`}
          >
            <Text class={`text-[13px] ${ONBOARDING_BAR_TEXT}`}>{`${showPanel() ? "▾" : "▸"} 控制台与更新`}</Text>
          </Button>
          <View class="flex-1" />
          <View
            testID="hide"
            role="button"
            accessibilityLabel="隐藏控制台"
            onPress={props.onHide}
            class={`rounded-[12px] px-3 py-2 ${ONBOARDING_FOCUS}`}
          >
            <Text class={`text-[13px] ${ONBOARDING_ACTION_TEXT}`}>隐藏控制台</Text>
          </View>
          <View
            testID="quit"
            role="button"
            accessibilityLabel="退出"
            onPress={props.onQuit}
            class={`rounded-[12px] px-3 py-2 ${ONBOARDING_FOCUS}`}
          >
            <Text class={`text-[13px] ${ONBOARDING_ACTION_TEXT}`}>退出</Text>
          </View>
        </View>
      </View>
    );
  }

  return (
    <View class="flex-1 bg-surface font-sans text-(length:--text-copy) text-ink">
      {props.settingsOpen() ? (
        <Scroll class="flex-1" contentClass="gap-3 p-5">
          <Text class="text-(length:--text-heading) font-semibold text-ink">{TITLE}</Text>
          {shellToolbar()}
          <AppearanceSettings />
        </Scroll>
      ) : (
        <Scroll class="flex-1" contentClass="gap-3 p-5">
          <Text class="text-(length:--text-heading) font-semibold text-ink">{TITLE}</Text>
          {shellToolbar()}
          <Collapsible
            open={showPanel()}
            reveal={!reduceMotion()}
            class="gap-3"
            content={shellPanel()}
          />
        </Scroll>
      )}
      <View class="flex-row gap-4 border-t border-edge px-6 py-3">
        <View
          testID="hide"
          role="button"
          accessibilityLabel="隐藏控制台"
          onPress={props.onHide}
          class="rounded-(--radius-sm) border border-edge px-3 py-2 focus-visible:ring-2 focus-visible:ring-focus"
        >
          <Text>隐藏控制台</Text>
        </View>
        <View
          testID="quit"
          role="button"
          accessibilityLabel="退出"
          onPress={props.onQuit}
          class="rounded-(--radius-sm) border border-edge px-3 py-2 focus-visible:ring-2 focus-visible:ring-warn"
        >
          <Text>退出</Text>
        </View>
      </View>
    </View>
  );
}
