import { Canvas, Text, View } from "nsh";
import { WORKER_ART, drawWorker } from "./worker-art";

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

export interface PetDockProps {
  /** Raises the existing console; it never opens settings or resets navigation. */
  onOpenConsole: () => void;
  /** Live aggregate; absent renders the original idle worker with no badge. */
  activity?: PetActivity;
  /** Unified persona name synced with HubAssistantPanel; defaults to DEFAULT_ASSISTANT_NAME. */
  assistantName?: string;
}

/** The non-activating Pet: the onboarding worker itself is the only visible
 * element, and the same 64 x 64 target natively drags its window or opens the
 * console on a press (the runtime delivers a press that never moved). */
export function PetDock(props: PetDockProps) {
  const width = WORKER_ART.right - WORKER_ART.left;
  const height = WORKER_ART.bottom - WORKER_ART.top;
  const name = () =>
    normalizePetPersonaName(props.assistantName ?? props.activity?.assistantName ?? "") ??
    DEFAULT_ASSISTANT_NAME;
  const isPending = () =>
    props.activity?.mode === "needs-attention" && props.activity.count > 0;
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
          const scale = Math.min(size.width, size.height) / 64;
          cx.save();
          cx.translate((size.width - 64 * scale) / 2, (size.height - 64 * scale) / 2);
          cx.scale(scale, scale);
          // Center the art in the 64-unit box on whole pixels, so the pixels stay crisp.
          drawWorker(
            cx,
            Math.round((64 - width) / 2) - WORKER_ART.left,
            Math.round((64 - height) / 2) - WORKER_ART.top,
            props.activity?.mode === "working" || (props.activity?.activeWorkers ?? 0) > 0,
          );
          cx.restore();
        }}
      />
      {isPending() ? (
        <View
          testID="pet-badge"
          style={{ pointerEvents: "none" }}
          class="absolute right-0 top-0 min-w-4 items-center justify-center rounded-(--radius-full) bg-danger px-1"
        >
          <Text class="text-(length:--text-label) font-semibold text-primary-ink">
            {String(props.activity!.count)}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
