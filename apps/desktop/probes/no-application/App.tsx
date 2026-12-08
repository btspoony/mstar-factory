import { effect, mount, signal, Text, View } from "nsh";
import { Application, Tray, Window } from "nsh/desktop";
import { registerShortcut, shortcutState } from "../../src/shortcut";

// This app declares no `capabilities.application`, so the tray, the global
// shortcut, start-at-login and quit are refused. NSH 0.8.1 has no tray
// read-back and reports the tray refusal only as a native warning, so the
// refusal is observed through the same capability's rejecting API; nothing
// here claims a visual tray absence.
const login = signal("pending");
const applicationGrant = signal("pending");

function Probe() {
  effect(() => {
    Tray.set({ tooltip: "no-application", menu: [{ label: "Quit", onSelect: () => Application.quit() }] });
    registerShortcut("mod+alt+m", () => {});
    Application.setLaunchAtLogin(true)
      .then(() => {
        login.set("on");
        applicationGrant.set("granted");
      })
      .catch((error: unknown) => {
        const refusal = error as { code?: string; permission?: string };
        login.set("unavailable");
        applicationGrant.set(`${refusal.code}:${refusal.permission}`);
      });
  });
  return null;
}

mount(() => (
  <Window id="console" defaultSize={{ width: 280, height: 180 }} activate={false}>
    <View class="flex-1 gap-2 p-4">
      <Text>{`shortcut=${shortcutState()}`}</Text>
      <Text>{`login=${login()}`}</Text>
      <Text>{`application=${applicationGrant()}`}</Text>
      <Text testID="quit" onPress={() => Application.quit()}>
        quit
      </Text>
      <Probe />
    </View>
  </Window>
));
