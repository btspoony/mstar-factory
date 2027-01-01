import { mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { ReadinessHull } from "../../src/components/ReadinessHull";
import type { UpdaterState } from "../../src/updater";

const state = signal<UpdaterState>({
  status: "error",
  lock: { appVersion: "0.1.0" },
  updateVersion: "0.2.0",
  received: 100,
  total: 100,
  code: "ERR_REPLACE_FAILED",
  reason: "the bundle could not be replaced",
  rollback: null,
  recovery: "cancel",
  recoveryCode: "WITHDRAW_REFUSED",
  recoveryReason: "the helper is wedged",
});

const noop = () => {};
const settingsOpen = signal(true);

mount(() => (
  <Window id="console" defaultSize={{ width: 720, height: 860 }} activate={false}>
    <ReadinessHull
      login={() => "off"}
      updater={{
        updater: state,
        onCheckUpdate: noop,
        onDownloadUpdate: noop,
        onRestartToUpdate: noop,
        onSettleUpdate: noop,
        onWithdrawUpdate: noop,
      }}
      onToggleLogin={noop}
      settingsOpen={settingsOpen}
      onToggleSettings={() => settingsOpen.set(!settingsOpen())}
    />
  </Window>
));
