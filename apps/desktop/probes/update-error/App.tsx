import { mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { createAppearanceController } from "../../src/appearance";
import { ReadinessHull } from "../../src/components/ReadinessHull";
import type { UpdaterState } from "../../src/updater";

// Renders the console's update panel with the state an install failure
// leaves when the native withdrawal is refused too: both refusals must be
// visible, the install error as the main line and the withdrawal refusal
// beside it, with the 重试撤回 recovery action.
const state = signal<UpdaterState>({
  status: "error",
  lock: { appVersion: "0.1.0", node: "22.12.0", dsh: "0.9.0" },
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
