import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { createAppearanceController } from "../../src/appearance";
import { ReadinessHull } from "../../src/components/ReadinessHull";
import { createUpdater, type NativeUpdaterModule, type NshUpdaterApi, type UpdaterState } from "../../src/updater";

// Models the panel across a healthy settlement: seeded with the pending
// snapshot the controller exposes while the settle runs, the snapshot stays
// until the test drives `settle-now`; then the panel mirrors the controller
// state, which a healthy settle must have cleared. Against the stale
// implementation the mirror keeps the pending line and the test fails.
const SEED: UpdaterState = {
  status: "idle",
  lock: { appVersion: "0.1.0", node: "22.12.0", dsh: "0.9.0" },
  updateVersion: null,
  received: null,
  total: null,
  code: null,
  reason: null,
  rollback: {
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
  },
  recovery: null,
  recoveryCode: null,
  recoveryReason: null,
};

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
    // The attempt is pending until the settle clears it, then idle.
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
const state = signal<UpdaterState>(SEED);
const settleMarker = signal(false);

async function settleNow() {
  await control.onAppMount();
  state.set(control.state());
  settleMarker.set(true);
}

const noop = () => {};
const appearance = createAppearanceController();
const settingsOpen = signal(false);

mount(() => (
  <Window id="console" defaultSize={{ width: 720, height: 860 }} activate={false}>
    <View class="flex-1">
      <ReadinessHull
        login={() => "off"}
        shortcut="mod+alt+m"
        updater={{
          updater: state,
          onCheckUpdate: noop,
          onDownloadUpdate: noop,
          onRestartToUpdate: noop,
          onSettleUpdate: () => void settleNow(),
          onWithdrawUpdate: noop,
        }}
        onToggleLogin={noop}
        onHide={noop}
        onQuit={noop}
        appearance={appearance}
        settingsOpen={settingsOpen}
        onToggleSettings={() => settingsOpen.set(!settingsOpen())}
      />
      <Text testID="settle-marker">{settleMarker() ? "settle-complete" : "settle-running"}</Text>
      <Text testID="settle-now" onPress={() => void settleNow()}>
        settle-now
      </Text>
    </View>
  </Window>
));
