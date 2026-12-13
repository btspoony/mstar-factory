import { effect, mount, signal, Text, View } from "nsh";
import { focusedWindow, Window, type WindowRef } from "nsh/desktop";
import { PetDock } from "../../src/components/PetDock";
import { createShortcutRegistration } from "../../src/shortcut";

const HOTKEY = "mod+alt+p";

let petWindow: WindowRef | null = null;
const petShortcut = createShortcutRegistration();
const opens = signal(0);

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
      defaultSize={{ width: 320, height: 190 }}
      pointerEvents="box-none"
      ref={(node) => {
        petWindow = node;
      }}
    >
      <View class="flex-1 gap-2 p-2">
        <PetDock shortcut={petShortcut.state} onOpenConsole={() => opens.set(opens() + 1)} />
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
