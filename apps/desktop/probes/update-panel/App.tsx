import { mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { createAppearanceController } from "../../src/appearance";
import { ReadinessHull } from "../../src/components/ReadinessHull";
import type { UpdaterState } from "../../src/updater";

// Renders the console's update panel with the state a restored trial
// reports, so the persistent rollback line is asserted where a headless
// app cannot drive a real rollback helper.
const state = signal<UpdaterState>({
  status: "idle",
  lock: { appVersion: "0.1.0", node: "22.12.0", dsh: "0.9.0" },
  updateVersion: null,
  received: null,
  total: null,
  code: null,
  reason: null,
  rollback: {
    // The real updateStatus() contract after the helper restores: the
    // marker is gone, so the versions are null; failedCopy is the path
    // string the rollback record kept, restored is normally true.
    status: "rolled-back",
    target: null,
    previousVersion: null,
    previousBuild: null,
    backup: null,
    healthVersion: null,
    helperRunning: false,
    cancelled: false,
    failedCopy: "/tmp/mstar/updates/App.app.failed-1",
    restored: true,
  },
  recovery: null,
  recoveryCode: null,
  recoveryReason: null,
});

const noop = () => {};
const appearance = createAppearanceController();
const settingsOpen = signal(false);

mount(() => (
  <Window id="console" defaultSize={{ width: 720, height: 860 }} activate={false}>
    <ReadinessHull
      login={() => "off"}
      shortcut="mod+alt+m"
      updater={{
        updater: state,
        onCheckUpdate: noop,
        onDownloadUpdate: noop,
        onRestartToUpdate: noop,
        onSettleUpdate: noop,
        onWithdrawUpdate: noop,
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
