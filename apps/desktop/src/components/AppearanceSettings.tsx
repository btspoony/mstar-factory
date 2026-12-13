import { Text, View, reduceMotion, signal } from "nsh";
import { Button, Collapsible } from "nsh/base";
import { DESIGNME_LICENSE, DESIGNME_SOURCE, STYLE_NAME } from "../appearance";

/** The appearance section of the Hub's Settings: Factory Soft dark is fixed,
 * and the notice ships inside the app so the packaged build carries it. */
export function AppearanceSettings() {
  const licenseOpen = signal(false);

  return (
    <View testID="appearance-settings" accessibilityLabel="外观" class="gap-3">
      <Text class="text-(length:--text-copy) font-semibold text-ink">外观</Text>
      <View testID="appearance-default" class="gap-1 rounded-(--radius-md) border border-accent bg-bubble p-3">
        <View class="flex-row flex-wrap items-center gap-2">
          <Text testID="appearance-family" class="text-(length:--text-copy) font-semibold text-ink">
            {STYLE_NAME}
          </Text>
          <Text class="rounded-(--radius-full) bg-accent px-2 py-1 text-(length:--text-label) font-semibold text-primary-ink">
            默认
          </Text>
        </View>
        <Text testID="appearance-mode" class="text-(length:--text-copy) text-ink">
          深色
        </Text>
        <Text class="text-(length:--text-copy) text-ink-dim">圆润控件、一个主色，状态由文字表达。</Text>
      </View>
      <View class="gap-2">
        <Text class="text-(length:--text-copy) font-semibold text-ink">设计来源与许可</Text>
        <Text class="text-(length:--text-copy) text-ink-dim">
          Factory Soft 的交互、形状与状态决策改编自 DesignMe Soft。
        </Text>
        <Text testID="appearance-source" class="text-(length:--text-label) text-ink-faint">
          {DESIGNME_SOURCE}
        </Text>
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
            class="min-h-11 self-start rounded-(--radius-sm) border border-edge px-3 py-2 focus-visible:ring-2 focus-visible:ring-focus"
          >
            <Text class="text-(length:--text-copy) text-ink-dim">
              {`${licenseOpen() ? "▾" : "▸"} 查看 MIT 许可`}
            </Text>
          </Button>
        </Collapsible>
        <Text class="text-(length:--text-label) text-ink-faint">许可全文随应用分发。</Text>
      </View>
    </View>
  );
}
