import { effect, mount, signal } from "nsh";
import { Application, Tray, Window, displays, type WindowRef } from "nsh/desktop";
import statusIcon from "./assets/status-helmet.svg";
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

const settingsOpen = signal(false);

const onboardingFlow = createOnboardingFlow({
  node: createExternalNodeController({ transport, reference: EXTERNAL_REFERENCE, deadlineMs: CHECK_DEADLINE_MS }),
  dsh: createExternalDshController({ transport, reference: EXTERNAL_REFERENCE, deadlineMs: CHECK_DEADLINE_MS }),
  account: createCycleBoundAccountController({ transport, deadlineMs: CHECK_DEADLINE_MS }),
  reference: () => EXTERNAL_REFERENCE,
});

const PET_SIZE = 64;
const PET_MARGIN = 16;

type BoundsShape = {
  origin: { x: number; y: number };
  size: { width: number; height: number };
};

const consoleWindow = signal<WindowRef | null>(null);
const petWindow = signal<WindowRef | null>(null);
let petPlaced = false;

const overlaps = (a: BoundsShape, b: BoundsShape) =>
  a.origin.x < b.origin.x + b.size.width &&
  b.origin.x < a.origin.x + a.size.width &&
  a.origin.y < b.origin.y + b.size.height &&
  b.origin.y < a.origin.y + a.size.height;

/** The host opens the Pet at the display centre, which can sit over the console.
 * Before any user input, move it once to a free corner of the console's visible
 * display: NSH's own state, no permission, and no follow-up snapping. */
function settlePetPlacement() {
  if (petPlaced) return;
  const pet = petWindow()?.state();
  const consoleState = consoleWindow()?.state();
  const display = consoleState?.display ?? displays().find((item) => item.primary) ?? displays()[0];
  if (!pet || !consoleState || !display) return;
  petPlaced = true;
  if (!overlaps(pet.bounds, consoleState.bounds)) return;
  const { origin: visible, size } = display.visibleBounds;
  const corners = [
    { x: visible.x + size.width - PET_SIZE - PET_MARGIN, y: visible.y + size.height - PET_SIZE - PET_MARGIN },
    { x: visible.x + PET_MARGIN, y: visible.y + size.height - PET_SIZE - PET_MARGIN },
    { x: visible.x + size.width - PET_SIZE - PET_MARGIN, y: visible.y + PET_MARGIN },
    { x: visible.x + PET_MARGIN, y: visible.y + PET_MARGIN },
  ];
  const origin = corners.find(
    (corner) => !overlaps({ origin: corner, size: { width: PET_SIZE, height: PET_SIZE } }, consoleState.bounds),
  );
  // A console covering every corner keeps the host's placement rather than guessing.
  if (origin) petWindow()?.setBounds({ origin });
}

/** Brings the console to the front: the tray's Open Console and the system's
 * reopen both go through here. */
function openConsole() {
  void login.refresh();
  onboardingFlow.reopenSnapshot();
  consoleWindow()?.show();
  consoleWindow()?.focus();
}

/** Toggles the pet without focusing it: showing an overlay only shows it. */
function togglePet() {
  const win = petWindow();
  if (!win) return;
  if (win.state()?.visible) win.hide();
  else win.show();
}

function Shell() {
  effect(() => {
    Tray.set({
      tooltip: TITLE,
      icon: statusIcon,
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
  effect(() => {
    settlePetPlacement();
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
      minSize={{ width: 720, height: 560 }}
      closeOnPress={false}
      ref={(node) => {
        consoleWindow.set(node);
      }}
      onClosePress={() => consoleWindow()?.hide()}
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
        onHide={() => consoleWindow()?.hide()}
        onQuit={() => Application.quit()}
        onboarding={<OnboardingView flow={onboardingFlow} />}
        settingsOpen={settingsOpen}
        onToggleSettings={() => settingsOpen.set(!settingsOpen())}
      />
    </Window>
    <Window
      id={PET}
      kind="overlay"
      defaultSize={{ width: 64, height: 64 }}
      pointerEvents="box-none"
      ref={(node) => {
        petWindow.set(node);
      }}
    >
      <PetDock onOpenConsole={openConsole} />
    </Window>
  </>
));
