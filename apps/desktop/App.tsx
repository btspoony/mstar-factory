import { effect, mount } from "nsh";
import { Application, Tray, Window, type WindowRef } from "nsh/desktop";
import { ReadinessHull } from "./src/components/ReadinessHull";
import { createLoginControl } from "./src/login";
import { registerShortcut } from "./src/shortcut";

const TITLE = "Morning Star Factory";
const CONSOLE = "console";
const CONSOLE_SHORTCUT = "mod+alt+m";

const login = createLoginControl(Application);

let consoleWindow: WindowRef | null = null;

/** Brings the console to the front: the tray's Open Console and the system's
 * reopen both go through here. */
function openConsole() {
  void login.refresh();
  consoleWindow?.show();
  consoleWindow?.focus();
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
    void login.refresh();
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
        login={login.state}
        shortcut={CONSOLE_SHORTCUT}
        onToggleLogin={login.toggle}
        onHide={() => consoleWindow?.hide()}
        onQuit={() => Application.quit()}
      />
    </Window>
  </>
));
