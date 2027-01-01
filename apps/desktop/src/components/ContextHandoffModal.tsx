import { Scroll, Text, View, effect, keymap } from "nsh";
import { Button } from "nsh/base";
import type { ContextSegmentSummary } from "../console-state-v3";
import { ModalScrim } from "./ModelDrawer";
import { DecorativeGlyph } from "./RepoMountPanel";

interface ContextHandoffModalProps {
  readonly open: boolean;
  readonly assistantName: string;
  readonly segments: readonly [
    ContextSegmentSummary,
    ContextSegmentSummary,
    ContextSegmentSummary,
    ContextSegmentSummary,
  ];
  // Track 2 ForemanConsole must pass detailMode={detailMode()} per the Shared Optional Prop Contract.
  readonly detailMode?: boolean;
  readonly onClose: () => void;
}

interface ContextOverviewRow {
  readonly glyph: string;
  readonly title: string;
  readonly badge: string;
  readonly body: string;
}

function overviewRow(segment: ContextSegmentSummary): ContextOverviewRow {
  if (segment.index === 1) {
    return { glyph: "◎", title: "工作方式", badge: "已载入", body: "保留你的汇报要求和团队分工。" };
  }
  if (segment.index === 2) {
    const missing = segment.bytes === null || segment.bytes === 0;
    return {
      glyph: "▤",
      title: "交接摘要",
      badge: missing ? "—" : "已整理",
      body: missing ? "对话还不长，暂时无需整理摘要。" : "已整理最近的上下文交接。",
    };
  }
  if (segment.index === 3) {
    const turns = /(\d+)\s*轮/.exec(segment.badge);
    return {
      glyph: "◇",
      title: "最近的对话",
      badge: turns !== null ? `${turns[1]} 轮` : "保留中",
      body: "近期对话和你已确认的决定会原样保留。",
    };
  }
  const delta = /(\d+)\s*条/.exec(segment.badge);
  return {
    glyph: "→",
    title: "本轮新增",
    badge: delta !== null ? `${delta[1]} 条` : "实时",
    body: "你刚发的消息和最新的项目进展。",
  };
}

function handoffSizeLabel(bytes: number | null): string {
  return bytes === null || bytes === 0 ? "交接头体积：—" : `交接头体积：${bytes} B`;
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
  const detailMode = () => props.detailMode === true;
  effect(() => {
    if (!props.open) return;
    return keymap.bind("escape", () => props.onClose());
  });

  return (
    <>
      {props.open ? (
        <View class="absolute left-0 right-0 top-0 bottom-0 items-center justify-center p-4">
          <ModalScrim testID="context-handoff-backdrop" onPress={props.onClose} />
          <View
            testID="context-handoff-modal"
            role="dialog"
            accessibilityLabel={detailMode() ? "4 段上下文装配与 0.6E 异步交接头" : "当前上下文概览"}
            class="max-h-[86%] w-full max-w-[560px] flex-col overflow-hidden rounded-(--radius-lg) border border-edge-strong bg-surface-raised"
          >
            <View class="shrink-0 flex-row items-start justify-between gap-3 border-b border-edge bg-surface px-4 py-3">
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-(length:--text-heading) font-semibold text-ink">
                  当前上下文概览
                </Text>
                <Text class="text-(length:--text-label) text-ink-faint">
                  {props.assistantName}
                </Text>
              </View>
              <Button
                testID="context-modal-close"
                accessibilityLabel="关闭窗口"
                onPress={props.onClose}
                class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface-raised px-2.5 py-1 ${focusRing}`}
              >
                <View class="flex-row items-center gap-1">
                  <Text class="text-(length:--text-label) text-ink-dim">关闭</Text>
                  <DecorativeGlyph
                    glyph="✕"
                    class="text-(length:--text-label) text-ink-dim"
                  />
                </View>
              </Button>
            </View>

            <Scroll testID="context-handoff-scroll" class="min-h-0 shrink" contentClass="gap-3 p-4">
              {!detailMode() ? (
                <Text class="text-(length:--text-copy) text-ink-dim">
                  {`${props.assistantName}会接着最近的对话继续工作。`}
                </Text>
              ) : null}
              {detailMode()
                ? props.segments.map((segment) => {
                    const tone = badgeClasses(segment.badgeTone);
                    return (
                      <View
                        testID={`context-segment-${segment.index}`}
                        class="min-h-11 gap-1.5 rounded-(--radius-md) border border-edge bg-surface p-3"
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
                        {segment.index === 2 ? (
                          <Text class="text-(length:--text-label) text-ink-faint">
                            {handoffSizeLabel(segment.bytes)}
                          </Text>
                        ) : null}
                      </View>
                    );
                  })
                : props.segments.map((segment) => {
                    const row = overviewRow(segment);
                    return (
                      <View
                        testID={`context-segment-${segment.index}`}
                        class="min-h-11 flex-row items-start gap-3 rounded-(--radius-md) border border-edge bg-surface px-3 py-2"
                      >
                        <DecorativeGlyph
                          glyph={row.glyph}
                          class="text-(length:--text-label) text-ink-faint"
                        />
                        <View class="min-w-0 flex-1 gap-1">
                          <View class="flex-row items-center justify-between gap-2">
                            <Text class="text-(length:--text-copy) font-semibold text-ink">
                              {row.title}
                            </Text>
                            <Text class="text-(length:--text-label) text-ink-dim">{row.badge}</Text>
                          </View>
                          <Text class="text-(length:--text-label) text-ink-dim">{row.body}</Text>
                        </View>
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
