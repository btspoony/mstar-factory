import { mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { createAppearanceController } from "../../src/appearance";
import { ReadinessHull } from "../../src/components/ReadinessHull";
import { createUpdater, type NativeUpdaterModule, type NshUpdaterApi } from "../../src/updater";

// Drives the real updater controller with fake NSH and native modules, so
// the console panel's action is pressed through check, download and restart
// without a data directory, a network or a real rollback helper.
const updater: NshUpdaterApi = {
  checkForUpdate: () =>
    Promise.resolve({ version: "0.2.0", url: "https://example.test/a.zip", canInstall: true, shell: false }),
  downloadUpdate: () => Promise.resolve(),
  installAndRestart: () => Promise.resolve(),
};

const native: NativeUpdaterModule = {
  releaseLock: () => Promise.resolve(JSON.stringify({ appVersion: "0.1.0", node: "22.12.0", dsh: "0.9.0" })),
  hubStatus: () => Promise.resolve(JSON.stringify({ status: "idle", reachable: false })),
  prepareUpdate: () => Promise.resolve(JSON.stringify({ status: "prepared" })),
  beginInstall: () => Promise.resolve(JSON.stringify({ status: "begun" })),
  completeUpdate: () => Promise.resolve(JSON.stringify({ status: "cleared" })),
  cancelUpdate: () => Promise.resolve(JSON.stringify({ status: "cancelled" })),
  updateStatus: () =>
    Promise.resolve(
      JSON.stringify({
        status: "idle",
        target: null,
        previousVersion: null,
        previousBuild: null,
        backup: null,
        healthVersion: null,
        helperRunning: false,
        cancelled: false,
        failedCopy: null,
        restored: null,
      }),
    ),
};

const control = createUpdater({ updater, native });
void control.onAppMount();

const noop = () => {};
const appearance = createAppearanceController();
const settingsOpen = signal(false);

mount(() => (
  <Window id="console" defaultSize={{ width: 720, height: 560 }} activate={false}>
    <ReadinessHull
      login={() => "off"}
      shortcut="mod+alt+m"
      updater={{
        updater: control.state,
        onCheckUpdate: () => void control.check(),
        onDownloadUpdate: () => void control.download(),
        onRestartToUpdate: () => void control.restart(),
        onSettleUpdate: () => void control.settle(),
        onWithdrawUpdate: () => void control.withdraw(),
      }}
      onToggleLogin={noop}
      onHide={noop}
      onQuit={noop}
      appearance={appearance}
      settingsOpen={settingsOpen}
      onToggleSettings={() => settingsOpen.set(!settingsOpen())}
    />
  </Window>
));
