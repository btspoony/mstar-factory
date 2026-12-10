import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { ReadinessHull } from "../../src/components/ReadinessHull";
import { createUpdater, type NativeUpdaterModule, type NshUpdaterApi } from "../../src/updater";

// Mounts with a pending attempt snapshot, then settles it healthily: the
// rollback report must refresh to idle, so the panel never keeps claiming a
// settled attempt is pending with the helper running.
let settled = false;

const updater: NshUpdaterApi = {
  checkForUpdate: () => Promise.resolve(null),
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
  updateStatus: () => {
    const snapshot = settled
      ? {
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
        }
      : {
          status: "pending",
          target: "0.2.0",
          previousVersion: "0.1.0",
          previousBuild: 2,
          backup: "/tmp/mstar/updates/backups/app-1",
          healthVersion: null,
          helperRunning: true,
          cancelled: false,
          failedCopy: null,
          restored: null,
        };
    settled = true;
    return Promise.resolve(JSON.stringify(snapshot));
  },
};

const control = createUpdater({ updater, native });
void control.onAppMount();

const noop = () => {};

mount(() => (
  <Window id="console" defaultSize={{ width: 720, height: 860 }} activate={false}>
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
    />
  </Window>
));
