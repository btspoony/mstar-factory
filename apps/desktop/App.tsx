import { effect, mount, signal } from "nsh";
import { Application, Tray, Window, type WindowRef } from "nsh/desktop";
import { createAppearanceController } from "./src/appearance";
import { OnboardingView } from "./src/components/OnboardingView";
import { PetDock } from "./src/components/PetDock";
import { ReadinessHull } from "./src/components/ReadinessHull";
import { createDshBrainAdapter } from "./src/dsh-brain";
import { createExternalDshController } from "./src/dsh-check-controller";
import { EXTERNAL_REFERENCE } from "./src/external-guidance";
import { createHostProofTransport, nativeRuntimeProbeBridge } from "./src/host-proof-adapter";
import { createLoginControl } from "./src/login";
import { createExternalNodeController } from "./src/node-check-controller";
import { createCycleBoundAccountController, createOnboardingFlow } from "./src/onboarding-flow";
import { createShortcutRegistration, registerShortcut } from "./src/shortcut";
import { holdHubStore } from "./src/store-nsh";
import { appUpdater } from "./src/updater";

const TITLE = "Morning Star Factory";
const CONSOLE = "console";
const CONSOLE_SHORTCUT = "mod+alt+m";
const PET = "pet";
const PET_SHORTCUT = "mod+alt+p";

const login = createLoginControl(Application);
const petShortcut = createShortcutRegistration();
const bridge = nativeRuntimeProbeBridge();
const brain = createDshBrainAdapter((request) => bridge.accountCheck(request.attempt, request.runtimeId));
const transport = createHostProofTransport({ brain, bridge });
const CHECK_DEADLINE_MS = 35_000;

const appearance = createAppearanceController();
void appearance.ready;
const settingsOpen = signal(false);

const onboardingFlow = createOnboardingFlow({
  node: createExternalNodeController({ transport, reference: EXTERNAL_REFERENCE, deadlineMs: CHECK_DEADLINE_MS }),
  dsh: createExternalDshController({ transport, reference: EXTERNAL_REFERENCE, deadlineMs: CHECK_DEADLINE_MS }),
  account: createCycleBoundAccountController({ transport, deadlineMs: CHECK_DEADLINE_MS }),
  reference: () => EXTERNAL_REFERENCE,
});

let consoleWindow: WindowRef | null = null;
let petWindow: WindowRef | null = null;

/** Brings the console to the front: the tray's Open Console and the system's
 * reopen both go through here. */
function openConsole() {
  void login.refresh();
  onboardingFlow.reopenSnapshot();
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
    // The app's one handle on the Hub's store lives as long as the mount: the helper closes it on
    // teardown and reports a failed open with its original error.
    return holdHubStore();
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
        onboarding={<OnboardingView flow={onboardingFlow} />}
        appearance={appearance}
        settingsOpen={settingsOpen}
        onToggleSettings={() => settingsOpen.set(!settingsOpen())}
      />
    </Window>
    <Window
      id={PET}
      kind="overlay"
      defaultSize={{ width: 300, height: 160 }}
      pointerEvents="box-none"
      ref={(node) => {
        petWindow = node;
      }}
    >
      <PetDock
        shortcut={petShortcut.state}
        onOpenAppearance={() => {
          settingsOpen.set(true);
          openConsole();
        }}
      />
    </Window>
  </>
));
