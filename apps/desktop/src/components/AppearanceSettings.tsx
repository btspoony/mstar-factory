import { Text, View, reduceMotion, signal } from "nsh";
import { Button, Collapsible } from "nsh/base";
import { DEFAULT_APPEARANCE, DESIGNME_LICENSE, DESIGNME_SOURCE, STYLE_NAME } from "../appearance";

/** Settings is informational: Factory Soft dark is fixed, and the notice ships
 * inside the app so the packaged build carries the upstream licence. */
export function AppearanceSettings() {
  const licenseOpen = signal(false);

  return (
    <View testID="appearance-settings" accessibilityLabel="设置 (Settings)" class="gap-3">
      <View class="gap-1">
        <Text class="text-(length:--text-heading) font-semibold text-ink">设置 (Settings)</Text>
        <Text class="text-(length:--text-copy) text-ink-dim">外观与设计来源。Hub、桌宠和首次设置共用这一份固定外观。</Text>
      </View>
      <View testID="appearance-default" class="gap-1 rounded-(--radius-md) border border-accent bg-bubble p-3">
        <View class="flex-row items-center gap-2">
          <Text testID="appearance-family" class="text-(length:--text-copy) font-semibold text-ink">
            {STYLE_NAME}
          </Text>
          <Text class="rounded-(--radius-full) bg-accent px-2 py-1 text-(length:--text-label) font-semibold text-primary-ink">
            默认 / Default
          </Text>
        </View>
        <Text testID="appearance-mode" class="text-(length:--text-copy) text-positive">
          深色 / Dark
        </Text>
        <Text class="text-(length:--text-copy) text-ink-dim">
          圆润控件、一个主色和文字状态。本版本不提供明暗切换，也不保存外观偏好。
        </Text>
      </View>
      <View class="gap-2">
        <Text class="text-(length:--text-copy) font-semibold text-ink">设计来源与许可 / Sources and licence</Text>
        <Text class="text-(length:--text-copy) text-ink-dim">
          Factory Soft 改编自 DesignMe Soft 的交互、形状与状态决策；未包含上游运行时、图片、头像、字体、品牌标记或声音。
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
            accessibilityLabel="完整 MIT 许可"
            expanded={licenseOpen()}
            onPress={() => licenseOpen.set(!licenseOpen())}
            class="min-h-11 self-start rounded-(--radius-sm) border border-edge px-3 py-2 focus-visible:ring-2 focus-visible:ring-focus"
          >
            <Text class="text-(length:--text-copy) text-ink-dim">
              {`${licenseOpen() ? "▾" : "▸"} 完整 MIT 许可 / Full MIT licence`}
            </Text>
          </Button>
        </Collapsible>
        <Text class="text-(length:--text-label) text-ink-faint">
          {`出厂外观：${DEFAULT_APPEARANCE} · 许可全文随应用分发`}
        </Text>
      </View>
    </View>
  );
}
