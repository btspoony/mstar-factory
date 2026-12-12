import { effect, mount } from "nsh";
import { Application, Tray, Window, type WindowRef } from "nsh/desktop";
import { PetDock } from "./src/components/PetDock";
import { ReadinessHull } from "./src/components/ReadinessHull";
import { createLoginControl } from "./src/login";
import { createShortcutRegistration, registerShortcut } from "./src/shortcut";
import { openHubStore, type HubStore } from "./src/store-nsh";
import { appUpdater } from "./src/updater";

const TITLE = "Morning Star Factory";
const CONSOLE = "console";
const CONSOLE_SHORTCUT = "mod+alt+m";
const PET = "pet";
const PET_SHORTCUT = "mod+alt+p";

const login = createLoginControl(Application);
const petShortcut = createShortcutRegistration();

let consoleWindow: WindowRef | null = null;
let petWindow: WindowRef | null = null;

/** Brings the console to the front: the tray's Open Console and the system's
 * reopen both go through here. */
function openConsole() {
  void login.refresh();
  consoleWindow?.show();
  consoleWindow?.focus();
}

/** Toggles the pet without focusing it: showing an overlay only shows it. */
function togglePet() {
  const win = petWindow;
  if (!win) return;
  if (win.state()?.visible) win.hide();
  else win.show();
}

function Shell() {
  effect(() => {
    Tray.set({
      tooltip: TITLE,
      menu: [
        { label: "打开控制台", onSelect: openConsole },
        { label: "检查更新", onSelect: () => void appUpdater().check() },
        { type: "separator" },
        { label: "退出", onSelect: () => Application.quit() },
      ],
    });
    Application.on("reopen", openConsole);
    registerShortcut(CONSOLE_SHORTCUT, openConsole);
    petShortcut.register(PET_SHORTCUT, togglePet);
    void login.refresh();
    // The app has mounted once the shell renders: settle a pending update
    // attempt (the health file) and read the rollback state for the panel.
    void appUpdater().onAppMount();
    // The app's one handle on the Hub's store lives as long as the mount: an open that resolves
    // after the teardown closes at once, so the handle is closed exactly once.
    let mounted = true;
    let store: HubStore = null;
    void openHubStore().then((handle) => {
      if (mounted) store = handle;
      else handle?.close();
    });
    return () => {
      mounted = false;
      store?.close();
      store = null;
    };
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
        updater={{
          updater: appUpdater().state,
          onCheckUpdate: () => void appUpdater().check(),
          onDownloadUpdate: () => void appUpdater().download(),
          onRestartToUpdate: () => void appUpdater().restart(),
          onSettleUpdate: () => void appUpdater().settle(),
          onWithdrawUpdate: () => void appUpdater().withdraw(),
        }}
        onToggleLogin={login.toggle}
        onHide={() => consoleWindow?.hide()}
        onQuit={() => Application.quit()}
      />
    </Window>
    <Window
      id={PET}
      kind="overlay"
      defaultSize={{ width: 300, height: 160 }}
      pointerEvents="none"
      ref={(node) => {
        petWindow = node;
      }}
    >
      <PetDock shortcut={petShortcut.state} />
    </Window>
  </>
));
