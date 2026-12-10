import { Text, View, type Accessor } from "nsh";
import type { LoginState } from "../login";
import { hostReadiness, type HostState, type RuntimeSlice } from "../readiness";
import { shortcutState, type ShortcutState } from "../shortcut";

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
  "host-pending": "待宿主接入 / Host pending",
};

export interface ReadinessHullProps {
  readonly login: Accessor<LoginState>;
  readonly shortcut: string;
  readonly onToggleLogin: () => void;
  readonly onHide: () => void;
  readonly onQuit: () => void;
}

/** The whole console: host readiness, the real shortcut state and the runtime
 * slices the native-shell migration has not carried over yet. It claims no
 * Hub connectivity and no service behind a slice. */
export function ReadinessHull(props: ReadinessHullProps) {
  const readiness = hostReadiness();
  return (
    <View class="flex-1 gap-3 p-6 bg-surface font-sans text-(length:--text-copy) text-ink">
      <Text class="text-(length:--text-heading) font-semibold text-ink">{TITLE}</Text>
      <View class="flex-row items-center gap-2">
        <View class="rounded-(--radius-full) bg-bubble px-2 py-1">
          <Text testID="host-state" class="text-(length:--text-label) font-semibold text-ink">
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
          class="mt-2 self-start rounded-(--radius-sm) border border-edge-strong px-3 py-2 focus-visible:ring-2 focus-visible:ring-accent"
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
        <Text class="text-(length:--text-copy) text-ink-dim">运行期未迁移或待宿主接入(接入完成后消失):</Text>
      </View>
      <View class="gap-1">
        {readiness.slices.map((slice) => (
          <Text class="text-(length:--text-copy) text-ink-dim">
            {`${slice.id} ${slice.issue} ${SLICE_STATE[slice.state]}${
              slice.state === "host-pending" ? `:${slice.detail}` : ""
            }`}
          </Text>
        ))}
      </View>
      <View class="flex-row gap-4 pt-2">
        <View
          testID="hide"
          role="button"
          accessibilityLabel="隐藏控制台"
          onPress={props.onHide}
          class="rounded-(--radius-sm) border border-edge px-3 py-2 focus-visible:ring-2 focus-visible:ring-accent"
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
