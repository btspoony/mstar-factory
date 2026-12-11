import { Text, View, type Accessor } from "nsh";
import type { ShortcutState } from "../shortcut";

export interface PetDockProps {
  shortcut: Accessor<ShortcutState>;
}

/** The static Pet overlay card: app-local status only, with no factory
 * identity, connection claim or animation. */
export function PetDock(props: PetDockProps) {
  return (
    <View
      testID="pet-dock"
      accessible
      accessibilityLabel="Morning Star Pet dock"
      class="flex-row items-center gap-3 self-start rounded-(--radius-lg) border border-edge bg-surface px-4 py-3 font-sans"
    >
      <View accessibilityElementsHidden>
        <Text class="text-(length:--text-heading) font-semibold text-ink">M</Text>
      </View>
      <View class="gap-1">
        <Text class="text-(length:--text-copy) font-semibold text-ink">Morning Star</Text>
        <Text class="text-(length:--text-copy) text-ink-dim">Console ready</Text>
        {props.shortcut() === "unavailable" ? (
          <Text testID="pet-shortcut-unavailable" class="text-(length:--text-label) text-danger">
            Shortcut unavailable
          </Text>
        ) : null}
      </View>
    </View>
  );
}
