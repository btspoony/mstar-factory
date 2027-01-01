import { Text, View, reduceMotion, signal } from "nsh";
import { Button, Collapsible } from "nsh/base";
import { DESIGNME_LICENSE, STYLE_NAME } from "../appearance";
import { DecorativeGlyph } from "./OnboardingView";

const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-focus";

/** The DesignMe MIT notice disclosed in place; the text ships inside the
 * packaged app rather than in repository-only documentation. */
export function LicenseNotice(props: { readonly title?: string }) {
  const licenseOpen = signal(false);
  const title = props.title ?? "查看 MIT 许可";

  return (
    <View class="gap-2">
      <Collapsible
        open={licenseOpen()}
        reveal={!reduceMotion()}
        class="gap-2"
        content={
          <Text testID="appearance-license" class="text-(length:--text-label) leading-[1.7] text-ink-dim">
            {DESIGNME_LICENSE}
          </Text>
        }
      >
        <Button
          testID="appearance-license-toggle"
          accessibilityLabel="MIT 许可全文"
          expanded={licenseOpen()}
          onPress={() => licenseOpen.set(!licenseOpen())}
          class={`min-h-11 self-start items-center justify-center rounded-(--radius-sm) border border-edge px-3 py-2 ${FOCUS_RING}`}
        >
          <View class="flex-row items-center gap-1">
            <DecorativeGlyph
              glyph={licenseOpen() ? "▾" : "▸"}
              class="text-(length:--text-copy) text-ink-dim"
            />
            <Text class="text-(length:--text-copy) text-ink-dim">{title}</Text>
          </View>
        </Button>
      </Collapsible>
    </View>
  );
}

/** The appearance section of the Hub's Settings: Factory Soft dark is fixed,
 * shown as one non-interactive style name plus its fixed deep-dark tag. */
export function AppearanceSettings() {
  return (
    <View testID="appearance-settings" accessibilityLabel="外观" class="gap-3">
      <Text class="text-(length:--text-copy) font-semibold text-ink">外观</Text>
      <View testID="appearance-default" class="gap-1 rounded-(--radius-md) border border-edge bg-surface-raised p-3">
        <View class="flex-row flex-wrap items-center gap-2">
          <Text testID="appearance-family" class="text-(length:--text-copy) font-semibold text-ink">
            {STYLE_NAME}
          </Text>
          <Text
            testID="appearance-mode"
            class="rounded-(--radius-full) border border-edge bg-surface px-2 py-0.5 text-(length:--text-label) font-semibold text-ink-dim"
          >
            深色
          </Text>
        </View>
      </View>
      <LicenseNotice />
    </View>
  );
}
