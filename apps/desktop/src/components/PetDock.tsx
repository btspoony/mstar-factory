import { Canvas } from "nsh";
import { WORKER_ART, drawWorker } from "./worker-art";

export interface PetDockProps {
  /** Raises the existing console; it never opens settings or resets navigation. */
  onOpenConsole: () => void;
}

/** The non-activating Pet: the onboarding worker itself is the only visible
 * element, and the same 64 x 64 target natively drags its window or opens the
 * console on a press (the runtime delivers a press that never moved). */
export function PetDock(props: PetDockProps) {
  const width = WORKER_ART.right - WORKER_ART.left;
  const height = WORKER_ART.bottom - WORKER_ART.top;
  return (
    <Canvas
      testID="pet-worker"
      role="button"
      accessibilityLabel="打开控制台"
      desktop={{ windowDrag: true }}
      onPress={props.onOpenConsole}
      class="h-16 w-16"
      draw={(cx, size) => {
        const scale = Math.min(size.width, size.height) / 64;
        cx.save();
        cx.translate((size.width - 64 * scale) / 2, (size.height - 64 * scale) / 2);
        cx.scale(scale, scale);
        // Center the art in the 64-unit box on whole pixels, so the pixels stay crisp.
        drawWorker(cx, Math.round((64 - width) / 2) - WORKER_ART.left, Math.round((64 - height) / 2) - WORKER_ART.top);
        cx.restore();
      }}
    />
  );
}
