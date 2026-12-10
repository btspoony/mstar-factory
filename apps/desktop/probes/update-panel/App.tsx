import { mount, signal } from "nsh";
import { Window } from "nsh/desktop";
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
    status: "rolled-back",
    target: "0.2.0",
    previousVersion: "0.1.0",
    previousBuild: 2,
    helperRunning: false,
    cancelled: false,
    failedCopy: true,
    restored: true,
  },
  recovery: null,
});

const noop = () => {};

mount(() => (
  <Window id="console" defaultSize={{ width: 720, height: 560 }} activate={false}>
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
    />
  </Window>
));
