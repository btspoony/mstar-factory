import { effect, mount, signal, Text, View } from "nsh";
import { Application, Tray, Window } from "nsh/desktop";
import { registerShortcut, shortcutState } from "../../src/shortcut";

// This app declares no `capabilities.application`, so the tray, the global
// shortcut, start-at-login and quit are refused; each refusal is reported as
// it is instead of a state that only looks healthy.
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
