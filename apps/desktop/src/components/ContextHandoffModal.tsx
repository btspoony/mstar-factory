import { Scroll, Text, View, effect, keymap } from "nsh";
import { Button } from "nsh/base";
import type { ContextSegmentSummary } from "../console-state-v3";

export interface ContextHandoffModalProps {
  readonly open: boolean;
  readonly assistantName: string;
  readonly segments: readonly [
    ContextSegmentSummary,
    ContextSegmentSummary,
    ContextSegmentSummary,
    ContextSegmentSummary,
  ];
  readonly onClose: () => void;
}

const focusRing = "focus-visible:ring-2 focus-visible:ring-focus";

function badgeClasses(tone: ContextSegmentSummary["badgeTone"]): {
  readonly wrap: string;
  readonly text: string;
} {
  if (tone === "done") {
    return { wrap: "border-positive bg-surface-raised", text: "text-positive" };
  }
  if (tone === "running") {
    return { wrap: "border-accent bg-bubble", text: "text-accent" };
  }
  return { wrap: "border-edge bg-surface-raised", text: "text-ink-dim" };
}

/** 4-segment context assembly & 0.6E async handoff header dialog. */
export function ContextHandoffModal(props: ContextHandoffModalProps) {
  effect(() => {
    if (!props.open) return;
    return keymap.bind("escape", () => props.onClose());
  });

  return (
    <>
      {props.open ? (
        <View
          testID="context-handoff-backdrop"
          class="absolute left-0 right-0 top-0 bottom-0 items-center justify-center p-4"
        >
          <View
            accessibilityElementsHidden
            class="absolute left-0 right-0 top-0 bottom-0 bg-surface opacity-75"
          />
          <View
            testID="context-handoff-modal"
            role="dialog"
            accessibilityLabel="4 段上下文装配与 0.6E 异步交接头"
            class="max-h-[86%] w-full max-w-[560px] flex-col overflow-hidden rounded-(--radius-lg) border border-edge-strong bg-surface-raised"
          >
            <View class="shrink-0 flex-row items-start justify-between gap-3 border-b border-edge bg-surface px-4 py-3">
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-(length:--text-heading) font-semibold text-ink">
                  4 段上下文装配与 0.6E 异步交接头
                </Text>
                <Text class="text-(length:--text-label) text-ink-faint">
                  {`无硬截断 · 后台异步软压缩 · 零虚构费用 · ${props.assistantName}`}
                </Text>
              </View>
              <Button
                testID="context-modal-close"
                accessibilityLabel="关闭窗口"
                onPress={props.onClose}
                class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface-raised px-2.5 py-1 ${focusRing}`}
              >
                <Text class="text-(length:--text-label) text-ink-dim">关闭 ✕</Text>
              </Button>
            </View>

            <Scroll class="w-full" contentClass="gap-3 p-4">
              {props.segments.map((segment) => {
                const tone = badgeClasses(segment.badgeTone);
                return (
                  <View
                    testID={`context-segment-${segment.index}`}
                    class="gap-1.5 rounded-(--radius-md) border border-edge bg-surface p-3"
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="min-w-0 flex-1 text-(length:--text-copy) font-semibold text-ink">
                        {segment.title}
                      </Text>
                      <View class={`shrink-0 rounded-(--radius-full) border px-2 py-0.5 ${tone.wrap}`}>
                        <Text class={`text-(length:--text-label) font-semibold ${tone.text}`}>
                          {segment.badge}
                        </Text>
                      </View>
                    </View>
                    <Text class="text-(length:--text-label) text-ink-dim">
                      {segment.body}
                    </Text>
                    {segment.bytes !== null ? (
                      <Text class="text-(length:--text-label) text-ink-faint">
                        {`交接头体积：${segment.bytes} B`}
                      </Text>
                    ) : null}
                  </View>
                );
              })}
            </Scroll>
          </View>
        </View>
      ) : null}
    </>
  );
}
