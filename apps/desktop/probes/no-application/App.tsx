import { effect, mount, signal, Text, View } from "nsh";
import { Application, Tray, Window } from "nsh/desktop";
import { registerShortcut, shortcutState } from "../../src/shortcut";

// This app declares no `capabilities.application`, so the tray, the global
// shortcut, start-at-login and quit are refused. NSH 0.8.1 reports the tray
// refusal only as a generic application warning at app start, emitted even
// when Tray.set is not called, so no tray-specific assertion is made here;
// the shortcut, login and quit refusals are observable and asserted.
const login = signal("pending");

function Probe() {
  effect(() => {
    Tray.set({ tooltip: "no-application", menu: [{ label: "Quit", onSelect: () => Application.quit() }] });
    registerShortcut("mod+alt+m", () => {});
    Application.setLaunchAtLogin(true)
      .then(() => login.set("on"))
      .catch(() => login.set("unavailable"));
  });
  return null;
}

mount(() => (
  <Window id="console" defaultSize={{ width: 280, height: 180 }} activate={false}>
    <View class="flex-1 gap-2 p-4">
      <Text>{`shortcut=${shortcutState()}`}</Text>
      <Text>{`login=${login()}`}</Text>
      <Text testID="quit" onPress={() => Application.quit()}>
        quit
      </Text>
      <Probe />
    </View>
  </Window>
));
