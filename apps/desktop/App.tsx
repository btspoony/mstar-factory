import { effect, mount, signal } from "nsh";
import { Application, Tray, Window, type WindowRef } from "nsh/desktop";
import { ReadinessHull, type LoginState } from "./src/components/ReadinessHull";
import { registerShortcut } from "./src/shortcut";

const TITLE = "Morning Star Factory";
const CONSOLE = "console";
const CONSOLE_SHORTCUT = "mod+alt+m";

const login = signal<LoginState>("pending");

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
      <ReadinessHull
        login={login}
        onToggleLogin={toggleLogin}
        onHide={() => consoleWindow?.hide()}
        onQuit={() => Application.quit()}
      />
    </Window>
  </>
));
