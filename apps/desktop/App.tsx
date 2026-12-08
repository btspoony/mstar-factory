import { effect, mount, signal, Text, View } from "nsh";
import { Application, Tray, Window, type WindowRef } from "nsh/desktop";
import { hostReadiness } from "./src/readiness";
import { registerShortcut, shortcutState, type ShortcutState } from "./src/shortcut";

const TITLE = "Morning Star Factory";
const CONSOLE = "console";
const CONSOLE_SHORTCUT = "mod+alt+m";

/** What the system reports for start-at-login. Read only: the API is meant to
 * be called when the user turns the app's own setting on or off. */
type LoginState = "pending" | "on" | "off" | "unavailable";

const login = signal<LoginState>("pending");
const readiness = hostReadiness();

let consoleWindow: WindowRef | null = null;

/** Brings the console to the front: the tray's Open Console and the system's
 * reopen both go through here. */
function openConsole() {
  consoleWindow?.show();
  consoleWindow?.focus();
}

/** The user's own start-at-login switch; the system may refuse it. */
function toggleLogin() {
  const next = login() !== "on";
  Application.setLaunchAtLogin(next)
    .then(() => login.set(next ? "on" : "off"))
    .catch(() => login.set("unavailable"));
}

const SHORTCUT_TEXT: Record<ShortcutState, string> = {
  pending: "快捷键:正在向系统注册",
  registered: "快捷键:已注册",
  unavailable: "快捷键:不可用(系统拒绝或超时未响应)",
};

const LOGIN_TEXT: Record<LoginState, string> = {
  pending: "开机启动:读取中",
  on: "开机启动:已开启",
  off: "开机启动:已关闭",
  unavailable: "开机启动:不可用",
};

function Shell() {
  effect(() => {
    Tray.set({
      tooltip: TITLE,
      menu: [
        { label: "打开控制台", onSelect: openConsole },
        { type: "separator" },
        { label: "退出", onSelect: () => Application.quit() },
      ],
    });
    Application.on("reopen", openConsole);
    registerShortcut(CONSOLE_SHORTCUT, openConsole);
    Application.launchAtLogin()
      .then((on) => login.set(on ? "on" : "off"))
      .catch(() => login.set("unavailable"));
  });
  return null;
}

function Console() {
  return (
    <View class="flex-1 gap-3 p-6 bg-background">
      <Text class="text-2xl font-semibold text-foreground">{TITLE}</Text>
      <Text>主机:NSH 已就绪</Text>
      <Text class="text-sm">{`快捷键 ${CONSOLE_SHORTCUT}`}</Text>
      <Text testID="shortcut">{SHORTCUT_TEXT[shortcutState()]}</Text>
      <View testID="login" role="button" accessibilityLabel="开机启动" onPress={toggleLogin}>
        <Text testID="login-state">{LOGIN_TEXT[login()]}</Text>
      </View>
      <Text class="text-sm">运行期未迁移(迁移完成后消失):</Text>
      {readiness.slices.map((slice) => (
        <Text class="text-sm">{`${slice.id} ${slice.issue} 未迁移`}</Text>
      ))}
      <View class="flex-row gap-4 pt-2">
        <View testID="hide" role="button" accessibilityLabel="隐藏控制台" onPress={() => consoleWindow?.hide()}>
          <Text>隐藏控制台</Text>
        </View>
        <View testID="quit" role="button" accessibilityLabel="退出" onPress={() => Application.quit()}>
          <Text>退出</Text>
        </View>
      </View>
    </View>
  );
}

mount(() => (
  <>
    <Shell />
    <Window
      id={CONSOLE}
      title={TITLE}
      defaultSize={{ width: 720, height: 560 }}
      activate={false}
      closeOnPress={false}
      ref={(node) => {
        consoleWindow = node;
      }}
      onClosePress={() => consoleWindow?.hide()}
    >
      <Console />
    </Window>
  </>
));
