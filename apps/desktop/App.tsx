import { computed, effect, mount, signal } from "nsh";
import { Application, Tray, Window, displays, type MenuItem, type WindowRef } from "nsh/desktop";
import statusIcon from "./assets/status-helmet.svg";
import { OnboardingView } from "./src/components/OnboardingView";
import { PetDock } from "./src/components/PetDock";
import { ReadinessHull } from "./src/components/ReadinessHull";
import { createDshBrainAdapter } from "./src/dsh-brain";
import { createDshEngine } from "./src/dsh-engine";
import { createEngineFlow } from "./src/engine-flow";
import { createForemanProfile } from "./src/foreman-profile";
import { createHostProofTransport, nativeRuntimeProbeBridge } from "./src/host-proof-adapter";
import { createLoginControl } from "./src/login";
import { createAppActivation, createOnboardingWindow } from "./src/onboarding-window";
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

// Production ships one engine: DSH owns its own rows, recovery and account journey.
const engines = createEngineFlow({
  engines: [
    createDshEngine({
      transport,
      deadlineMs: CHECK_DEADLINE_MS,
      createForemanProfile,
    }),
  ],
});
const journey = signal(engines.state());
const setupFinished = computed(() => journey().finished);

const PET_SIZE = 64;
const PET_MARGIN = 16;

type BoundsShape = {
  origin: { x: number; y: number };
  size: { width: number; height: number };
};

const consoleWindow = signal<WindowRef | null>(null);
const petWindow = signal<WindowRef | null>(null);
let petPlaced = false;

const windowPolicy = createOnboardingWindow({ hide: () => consoleWindow()?.hide() });
const activation = createAppActivation({ onEdge: (active) => engines.setFocused(active) });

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
  engines.reopenSnapshot();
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

/** The journey's view model after every engine event; entering the Hub resets its Settings branch. */
function applyJourney() {
  const next = engines.state();
  if (next.finished && !journey().finished) settingsOpen.set(false);
  journey.set(next);
}

function Shell() {
  effect(() => {
    Application.on("reopen", openConsole);
    registerShortcut(CONSOLE_SHORTCUT, openConsole);
    petShortcut.register(PET_SHORTCUT, togglePet);
    void login.refresh();
    // The app has mounted once the shell renders: settle a pending update
    // attempt (the health file) and read the rollback state for Settings.
    void appUpdater().onAppMount();
    // Subscribe before starting so the journey's own first busy state is never missed.
    const unsubscribe = engines.subscribe(applyJourney);
    applyJourney();
    engines.start();
    // The app's one handle on the Hub's store lives as long as the mount: the helper closes it on
    // teardown and reports a failed open with its original error.
    const releaseHub = holdHubStore();
    return () => {
      unsubscribe();
      releaseHub();
      windowPolicy.dispose();
      engines.dispose();
    };
  });
  // The tray offers updates only after setup: before it, no update or Settings path exists.
  effect(() => {
    const menu: MenuItem[] = [{ label: "打开控制台", onSelect: openConsole }];
    if (setupFinished()) menu.push({ label: "检查更新", onSelect: () => void appUpdater().check() });
    menu.push({ type: "separator" }, { label: "退出", onSelect: () => Application.quit() });
    Tray.set({ tooltip: TITLE, icon: statusIcon, menu });
  });
  // Application-level activation drives the one recheck after an installation: a Pet press or a
  // redraw reads the same state and is not a return.
  effect(() => {
    activation.follow();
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
        windowPolicy.attach(node);
      }}
      onClosePress={() => windowPolicy.close(engines.state().finished)}
    >
      {setupFinished() ? (
        <ReadinessHull
          login={login.state}
          updater={{
            updater: appUpdater().state,
            onCheckUpdate: () => void appUpdater().check(),
            onDownloadUpdate: () => void appUpdater().download(),
            onRestartToUpdate: () => void appUpdater().restart(),
            onSettleUpdate: () => void appUpdater().settle(),
            onWithdrawUpdate: () => void appUpdater().withdraw(),
          }}
          onToggleLogin={login.toggle}
          settingsOpen={settingsOpen}
          onToggleSettings={() => settingsOpen.set(!settingsOpen())}
          onMeasureContent={(height) => windowPolicy.measureContent(height)}
        />
      ) : (
        <OnboardingView flow={engines} onMeasureContent={(height) => windowPolicy.measureContent(height)} />
      )}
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
