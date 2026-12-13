import { effect, mount, signal, Text, View } from "nsh";
import { focusedWindow, Window, type WindowRef } from "nsh/desktop";
import { PetDock } from "../../src/components/PetDock";
import { createShortcutRegistration } from "../../src/shortcut";

const HOTKEY = "mod+alt+p";

let petWindow: WindowRef | null = null;
const petShortcut = createShortcutRegistration();
const opens = signal(0);

// Harness-only diagnostics: the worker is the component under test, and the
// production window sizes itself to the worker (App.tsx) instead of this probe.
mount(() => {
  effect(() => {
    petShortcut.register(HOTKEY, () => {
      const win = petWindow;
      if (!win) return;
      if (win.state()?.visible) win.hide();
      else win.show();
    });
  });

  return (
    <Window
      id="pet"
      kind="overlay"
      defaultSize={{ width: 200, height: 180 }}
      pointerEvents="box-none"
      ref={(node) => {
        petWindow = node;
      }}
    >
      <View class="flex-col items-start gap-2 p-2">
        <PetDock onOpenConsole={() => opens.set(opens() + 1)} />
        <Text testID="probe-focus" class="text-(length:--text-label) text-ink-faint">
          {`focused=${focusedWindow()?.id ?? "none"}`}
        </Text>
        <Text testID="probe-opens" class="text-(length:--text-label) text-ink-faint">
          {`Opens: ${opens()}`}
        </Text>
      </View>
    </Window>
  );
});
