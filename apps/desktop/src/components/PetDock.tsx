import { Image, Text, View, type Accessor, type ImageAsset } from "nsh";
import type { ShortcutState } from "../shortcut";

export interface PetDockProps {
  shortcut: Accessor<ShortcutState>;
  /** The packaged app mark; probes without a bundled copy get the plain plate. */
  mark?: ImageAsset;
  /** Raises the existing console; it never opens settings or resets navigation. */
  onOpenConsole: () => void;
}

/** The non-activating Pet overlay: the card's header is the native drag
 * surface, its action raises the console with a single click. Pointers on the
 * transparent margins pass through to the app below. */
export function PetDock(props: PetDockProps) {
  return (
    <View style={{ pointerEvents: "box-none" }} class="flex-1 items-start justify-end p-2 font-sans">
      <View
        testID="pet-dock"
        desktop={{ windowDrag: true }}
        class="w-full rounded-(--radius-lg) border border-edge bg-surface p-3"
      >
        <View testID="pet-drag" class="flex-row items-center gap-3">
          {props.mark ? (
            <Image src={props.mark} style={{ width: 40, height: 40 }} accessibilityElementsHidden />
          ) : (
            <View accessibilityElementsHidden style={{ width: 40, height: 40 }} class="rounded-(--radius-sm) bg-bubble" />
          )}
          <View class="flex-1 gap-1">
            <Text class="text-(length:--text-copy) font-semibold text-ink">Morning Star</Text>
            <Text class="text-(length:--text-label) text-ink-dim">晨星工厂 · 拖动移动</Text>
          </View>
          <Text accessibilityElementsHidden class="text-(length:--text-heading) text-ink-faint">
            ⠿
          </Text>
        </View>
        <View
          testID="pet-open"
          role="button"
          accessibilityLabel="打开控制台"
          onPress={props.onOpenConsole}
          class="mt-2 min-h-11 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-2 focus-visible:ring-2 focus-visible:ring-focus"
        >
          <Text class="text-(length:--text-copy) font-semibold text-primary-ink">打开控制台</Text>
        </View>
        {props.shortcut() === "unavailable" ? (
          <Text testID="pet-shortcut-unavailable" class="mt-1 text-(length:--text-label) text-danger">
            Shortcut unavailable
          </Text>
        ) : null}
      </View>
    </View>
  );
}
