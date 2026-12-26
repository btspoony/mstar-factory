import { Canvas, Text, View } from "nsh";
import type { PetCue, PetCueKind } from "./scene-ir-contract";
import {
  DEFAULT_PET_SKIN_RENDERER,
  DEFAULT_PET_THEMES,
  type PetSkinRenderer,
  type PetThemeConfig,
} from "./pet-skin";

// Mirrored locally so `probes/pet-overlay` (whose standalone nsh.json does not
// alias `node:crypto` imported by `console-state-v3.ts`) stays self-contained.
const DEFAULT_ASSISTANT_NAME = "小星";
const MAX_ASSISTANT_NAME_LENGTH = 12;

function normalizePetPersonaName(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const clamped = trimmed.slice(0, MAX_ASSISTANT_NAME_LENGTH).trim();
  return clamped.length === 0 ? null : clamped;
}

export interface PetActivity {
  readonly mode: "idle" | "working" | "needs-attention";
  readonly label: string;
  readonly count: number;
  readonly activeWorkers?: number;
  readonly assistantName?: string;
  readonly pendingLabel?: string;
}

interface PetDockProps {
  /** Raises the existing console; it never opens settings or resets navigation. */
  onOpenConsole: () => void;
  /** Live aggregate; absent renders the original idle worker with no badge. */
  activity?: PetActivity;
  /** Unified persona name synced with HubAssistantPanel; defaults to DEFAULT_ASSISTANT_NAME. */
  assistantName?: string;
  /** Scene cue override; absent derives idle/working/needs_control from activity. */
  cue?: PetCue;
  /** Pluggable skin slot; defaults to the pixel worker skin. */
  skinRenderer?: PetSkinRenderer;
  /** Theme palette for the skin; defaults to the original palette. */
  theme?: PetThemeConfig;
}

/** The non-activating Pet: the onboarding worker itself is the only visible
 * element, and the same 64 x 64 target natively drags its window or opens the
 * console on a press (the runtime delivers a press that never moved). */
export function PetDock(props: PetDockProps) {
  const name = () =>
    normalizePetPersonaName(props.assistantName ?? props.activity?.assistantName ?? "") ??
    DEFAULT_ASSISTANT_NAME;
  const isPending = () =>
    props.activity?.mode === "needs-attention" && props.activity.count > 0;
  const effectiveCueKind = (): PetCueKind => {
    if (props.cue !== undefined) return props.cue.kind;
    if (props.activity?.mode === "working") return "working";
    if (props.activity?.mode === "needs-attention") return "needs_control";
    return "idle";
  };
  const accessibilityLabel = () =>
    isPending()
      ? `${name()} · 点击展开总助理并直达待拍板事项`
      : `${name()} · 点击打开控制台`;
  const accessibilityValue = () => {
    if (isPending() && props.activity?.pendingLabel) {
      return { text: props.activity.pendingLabel };
    }
    if ((props.activity?.activeWorkers ?? 0) > 0) {
      return { text: `${props.activity?.activeWorkers} 个 Worker 运行中` };
    }
    if (isPending()) {
      return { text: `${props.activity?.count} 项待拍板` };
    }
    return undefined;
  };

  return (
    <View class="h-16 w-16">
      <Canvas
        testID="pet-worker"
        role="button"
        accessibilityLabel={accessibilityLabel()}
        desktop={{ windowDrag: true }}
        onPress={props.onOpenConsole}
        class="h-16 w-16"
        accessibilityValue={accessibilityValue()}
        draw={(cx, size) => {
          (props.skinRenderer ?? DEFAULT_PET_SKIN_RENDERER).draw(
            cx,
            size,
            effectiveCueKind(),
            props.theme ?? DEFAULT_PET_THEMES[0],
          );
        }}
      />
      {(props.cue !== undefined
        ? effectiveCueKind() === "working" || (props.activity?.activeWorkers ?? 0) > 0
        : props.activity?.mode === "working" || (props.activity?.activeWorkers ?? 0) > 0) ? (
        <View
          testID="pet-working-badge"
          accessibilityLabel="正在忙碌"
          style={{ pointerEvents: "none" }}
          class="absolute left-0 top-0 h-3 w-3 rounded-(--radius-full) border border-surface bg-accent"
        />
      ) : null}
      {isPending() ? (
        <View
          testID="pet-badge"
          style={{ pointerEvents: "none" }}
          class="absolute right-0 top-0 min-w-4 items-center justify-center rounded-(--radius-full) bg-warn px-1"
        >
          <Text class="text-(length:--text-label) font-semibold text-primary-ink">
            {String(props.activity!.count)}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
