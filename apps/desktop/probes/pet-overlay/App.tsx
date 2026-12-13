import { effect, mount, signal, Text, View } from "nsh";
import { focusedWindow, Window, type WindowRef } from "nsh/desktop";
import { PetDock } from "../../src/components/PetDock";
import { createShortcutRegistration } from "../../src/shortcut";

const HOTKEY = "mod+alt+p";

let petWindow: WindowRef | null = null;
const petShortcut = createShortcutRegistration();
const presses = signal(0);
const appearances = signal(0);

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
      defaultSize={{ width: 300, height: 160 }}
      pointerEvents="box-none"
      ref={(node) => {
        petWindow = node;
      }}
    >
      <View class="flex-1 gap-2 p-2">
        <PetDock shortcut={petShortcut.state} onOpenAppearance={() => appearances.set(appearances() + 1)} />
        <View
          testID="probe-action"
          role="button"
          accessibilityLabel="Probe action"
          onPress={() => presses.set(presses() + 1)}
          class="self-start rounded-(--radius-sm) border border-edge-strong bg-surface px-2 py-1"
        >
          <Text class="text-(length:--text-label) text-ink">{`Presses: ${presses()}`}</Text>
        </View>
        <Text testID="probe-focus" class="text-(length:--text-label) text-ink-faint">
          {`focused=${focusedWindow()?.id ?? "none"}`}
        </Text>
        <Text testID="probe-appearance" class="text-(length:--text-label) text-ink-faint">
          {`Appearances: ${appearances()}`}
        </Text>
      </View>
    </Window>
  );
});
