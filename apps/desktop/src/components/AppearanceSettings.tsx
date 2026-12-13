import { Text, View, reduceMotion, signal } from "nsh";
import { Button, Collapsible } from "nsh/base";
import type { AppearanceController, RequestedAppearance } from "../appearance";

/** The exact upstream notice, kept in-app so it travels with the packaged desktop app. */
export const DESIGNME_LICENSE = `DesignMe · Soft (https://github.com/bydesignme/designme-dev, commit 4af23ba27e97c8df09dd8acde2e8dd5f71e11771)
Adapted into Factory Soft interaction, shape and state decisions for the Morning Star Factory desktop shell. No upstream runtime, photos, avatars, fonts, brand marks or sounds are included.

MIT License

Copyright (c) 2026 DesignMe

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

const MODES: readonly { readonly id: RequestedAppearance; readonly label: string }[] = [
  { id: "dark", label: "深色" },
  { id: "light", label: "浅色" },
  { id: "system", label: "跟随系统" },
];

export interface AppearanceSettingsProps {
  readonly appearance: AppearanceController;
}

/** The one appearance console both the Hub and the Pet entry open. */
export function AppearanceSettings(props: AppearanceSettingsProps) {
  const licenseOpen = signal(false);
  const scheme = () => props.appearance.effectiveScheme();
  const effective = () => (scheme() === "light" ? "浅色" : "深色");
  const status = () => {
    const persistence = props.appearance.persistence();
    if (persistence === "loading") return "正在读取本机偏好… / Reading the local preference…";
    if (persistence === "saved") return "已保存到本机 / Saved on this device";
    const refusal = props.appearance.refusal();
    return refusal ? `仅本次有效 / Session only — ${refusal}` : "尚未保存到本机 / Not saved on this device yet";
  };
  const statusTone = () =>
    props.appearance.persistence() === "saved" ? "text-positive" : props.appearance.refusal() ? "text-danger" : "text-warn";

  return (
    <View testID="appearance-settings" accessibilityLabel="外观 (Appearance)" class="gap-3">
      <View class="gap-1">
        <Text class="text-(length:--text-heading) font-semibold text-ink">外观 (Appearance)</Text>
        <Text class="text-(length:--text-copy) text-ink-dim">Hub、Pet 和首次设置共用同一份本机偏好。</Text>
      </View>
      <View class="gap-1 rounded-(--radius-md) border border-accent bg-bubble p-3">
        <View class="flex-row items-center gap-2">
          <Text testID="appearance-family" class="text-(length:--text-copy) font-semibold text-ink">
            晨星柔光 · Factory Soft
          </Text>
          <Text class="rounded-(--radius-full) bg-accent px-2 py-1 text-(length:--text-label) font-semibold text-primary-ink">
            已选 / Selected
          </Text>
        </View>
        <Text class="text-(length:--text-copy) text-ink-dim">
          圆润控件、一个主色和文字状态；后续主题也必须覆盖相同状态与对比度。
        </Text>
      </View>
      <View
        testID="appearance-modes"
        accessibilityLabel="明暗模式"
        class="flex-row gap-1 rounded-(--radius-md) border border-edge bg-surface-raised p-1"
      >
        {MODES.map((mode) => (
          <View
            testID={`appearance-${mode.id}`}
            role="button"
            accessibilityLabel={`明暗模式：${mode.label}`}
            accessibilityState={{ selected: props.appearance.requestedAppearance() === mode.id }}
            onPress={() => void props.appearance.select(mode.id)}
            class={`min-h-11 flex-1 items-center justify-center rounded-(--radius-sm) border px-3 py-2 focus-visible:ring-2 focus-visible:ring-focus ${
              props.appearance.requestedAppearance() === mode.id ? "border-accent bg-bubble" : "border-edge"
            }`}
          >
            <Text
              class={`text-(length:--text-copy) ${
                props.appearance.requestedAppearance() === mode.id ? "font-semibold text-accent" : "text-ink"
              }`}
            >
              {mode.label}
            </Text>
          </View>
        ))}
      </View>
      <Text testID="appearance-effective" class="text-(length:--text-copy) text-ink-dim">
        {props.appearance.requestedAppearance() === "system"
          ? `跟随系统：当前为${effective()} / Following the system: currently ${scheme()}`
          : `当前为${effective()} / Currently ${scheme()}`}
      </Text>
      <Text testID="appearance-status" class={`text-(length:--text-copy) ${statusTone()}`}>
        {status()}
      </Text>
      <Collapsible
        open={licenseOpen()}
        reveal={!reduceMotion()}
        class="gap-1"
        content={
          <Text testID="appearance-license" class="text-(length:--text-label) leading-[1.6] text-ink-faint">
            {DESIGNME_LICENSE}
          </Text>
        }
      >
        <Button
          testID="appearance-license-toggle"
          accessibilityLabel="设计来源与许可"
          expanded={licenseOpen()}
          onPress={() => licenseOpen.set(!licenseOpen())}
          class="min-h-11 self-start rounded-(--radius-sm) border border-edge px-3 py-2 focus-visible:ring-2 focus-visible:ring-focus"
        >
          <Text class="text-(length:--text-copy) text-ink-dim">设计来源与许可 / Sources and license</Text>
        </Button>
      </Collapsible>
    </View>
  );
}
