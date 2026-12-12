import { Canvas, type CanvasPaint } from "nsh";
import type { OnboardingStage } from "../onboarding-flow";

export interface FactorySceneProps {
  readonly stage: OnboardingStage;
  /** Lights the factory windows and stars only after same-cycle verified completion. */
  readonly lit: boolean;
}

/**
 * The retained r2 pixel factory artwork on a native 2D canvas (360 x 142 grid).
 * Static by construction: no entrance animation or frame loop, so reduced motion
 * needs no special case. Stage 2 raises the sun; `lit` lights the factory lamps.
 */
export function FactoryScene(props: FactorySceneProps) {
  return (
    <Canvas
      testID="factory-scene"
      accessibilityElementsHidden
      class="w-full shrink-0"
      style={{ aspectRatio: "360/142" }}
      draw={(cx, size) => {
        const stage = props.stage;
        const lit = props.lit;
        let seed = 537;
        const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
        const rect = (x: number, y: number, w: number, h: number, color: CanvasPaint) => {
          cx.fillStyle = color;
          cx.fillRect(Math.round(x), Math.round(y), w, h);
        };
        const dot = (x: number, y: number, r: number, color: string) => {
          for (let j = -r; j <= r; j++) {
            const a = Math.round(Math.sqrt(r * r - j * j));
            rect(x - a, y + j, 2 * a + 1, 1, color);
          }
        };
        const star = (x: number, y: number, r: number) => {
          rect(x - r, y, 2 * r + 1, 1, "#ffeac5");
          rect(x, y - r - 1, 1, 2 * r + 3, "#fff5cb");
          if (r > 2) rect(x - 1, y - 1, 3, 3, "#fff9df");
        };

        cx.save();
        // The approved 360 x 142 artwork keeps its aspect ratio: uniform scale, centered
        // letterbox, and the sky gradient fills the frame behind it.
        const scale = Math.min(size.width / 360, size.height / 142);
        const top = (size.height - 142 * scale) / 2;
        const skyStops = [stage === 2 ? "#194879" : "#102548", "#294c86", "#618bc0", "#ffac91", "#ffe2ab"];
        // The letterbox bands keep the content's own sky at the same height, so no seam shows.
        const backdrop = cx.createLinearGradient(0, top, 0, top + 142 * scale);
        skyStops.forEach((value, i) => backdrop.addColorStop([0, 0.34, 0.59, 0.83, 1][i], value));
        cx.fillStyle = backdrop;
        cx.fillRect(0, 0, size.width, size.height);
        cx.translate((size.width - 360 * scale) / 2, top);
        cx.scale(scale, scale);
        const sky = cx.createLinearGradient(0, 0, 0, 142);
        skyStops.forEach((value, i) => sky.addColorStop([0, 0.34, 0.59, 0.83, 1][i], value));
        rect(0, 0, 360, 142, sky);
        for (let i = 0; i < 110; i++) rect(rand() * 360, rand() * 68, 1, 1, rand() > 0.45 ? "#b2daff" : "#7298c8");
        const glow = cx.createRadialGradient(177, 39, 0, 177, 39, 25);
        glow.addColorStop(0, "#ffeaad88");
        glow.addColorStop(1, "#ffc56600");
        rect(152, 14, 50, 50, glow);
        star(177, 39, 7);
        star(251, 24, 2);
        star(312, 43, 2);
        star(77, 50, 2);
        star(135, 29, 1);
        star(188, 30, 1);
        dot(226, stage === 2 ? 77 : 94, 22, "#ffe3af");
        for (let i = 0; i < 24; i++) {
          const x = rand() * 380 - 35;
          const y = 55 + rand() * 39;
          rect(x, y, (rand() * 48) | 0, 1, "#f3c1ad88");
          rect(x + 10, y + 2, (rand() * 24) | 0, 1, "#ffc9ab66");
        }
        for (let j = 0; j < 3; j++) {
          for (let x = 0; x < 360; x += 2) {
            const y = 86 + j * 12 + 9 * Math.sin(0.045 * x + 3 * j) + 4 * Math.sin(0.12 * x) + rand() * 3;
            rect(x, y, 2, 55, ["#526e9d", "#324d78", "#1d355b"][j]);
          }
        }
        const ink = "#0b1931";
        const shade = "#172d51";
        const blue = "#365a88";
        const steel = "#6387aa";
        const sun = "#ffbb78";
        const lamp = lit ? "#ffe6a5" : "#81bbdf";
        for (let i = 0; i < 55; i++) {
          const x = rand() * 360;
          const y = 95 + rand() * 18;
          rect(x, y, (5 + rand() * 8) | 0, 25, "#243e65");
          rect(x + 1, y + 2, 1, 1, sun);
        }
        const chimney = (x: number, y: number, w: number) => {
          rect(x, y, w, 115 - y, ink);
          rect(x + 2, y, w - 4, 112 - y, blue);
          rect(x + w - 3, y, 2, 108 - y, sun);
          for (let i = 0; i < 2; i++) rect(x + 1, y + 5 + i * 9, w - 2, 4, "#d57455");
          rect(x - 2, y, w + 4, 3, ink);
          rect(x - 1, y, w + 2, 1, steel);
          rect(x + 2, y - 2, 2, 2, "#ff9166");
          for (let j = 0; j < 11; j++) {
            dot(x + 3 + j * j * 0.35, y - j * 2 - 6, 2 + ((j / 2) | 0), "#a3bddc45");
          }
        };
        chimney(276, 56, 10);
        chimney(301, 68, 8);
        for (let i = 0; i < 3; i++) {
          const x = 236 + i * 28;
          rect(x, 92, 30, 36, ink);
          for (let k = 0; k < 14; k++) {
            rect(x + 2 * k, 92 - k, 2, k + 6, shade);
            rect(x + k * 2, 91 - k, 2, 1, sun);
          }
          rect(x + 3, 98, 24, 28, blue);
          for (let j = 0; j < 4; j++) {
            rect(x + 5 + j * 5, 101, 4, 10, ink);
            rect(x + 5 + j * 5, 102, 3, 7, j === 1 && !lit ? steel : lamp);
            rect(x + 5 + j * 5, 105, 3, 1, shade);
          }
        }
        for (let j = 0; j < 3; j++) {
          rect(318, 92 + j * 9, 45, 5, ink);
          rect(319, 93 + j * 9, 45, 2, steel);
        }
        for (let x = 0; x < 361; x++) {
          const y = 114 + Math.floor(4 * Math.sin(x * 0.019));
          rect(x, y, 1, 40, shade);
          if (x % 8 === 0) rect(x, y, 2, 1, sun);
        }
        const pine = (x: number, y: number, h: number) => {
          rect(x, y, 2, h, ink);
          for (let j = 0; j < 4; j++) {
            for (let a = 0; a < h * 0.35; a++) {
              const w = (a * 0.45) | 0;
              rect(x - w, y + a + j * h * 0.21, 2 * w + 1, 1, ink);
            }
          }
        };
        for (let i = 0; i < 42; i++) {
          const x = rand() * 360;
          const h = 10 + rand() * (x > 220 ? 16 : 36);
          pine(x, 140 - h * 0.79, h);
        }
        pine(15, 71, 63);
        pine(39, 88, 50);
        pine(349, 80, 57);
        rect(0, 128, 360, 14, ink);
        for (let i = 0; i < 55; i++) rect(rand() * 360, 130 + rand() * 10, (rand() * 15) | 0, 1, "#1b3151");

        // The console's small factory guide, built on an integer grid.
        const bx = 141;
        const by = 80;
        const block = (a: number, b: number, w: number, h: number, col: string) => rect(bx + a, by + b, w, h, col);
        block(-19, 24, 38, 21, ink);
        block(-11, 30, 22, 18, ink);
        block(-9, 34, 19, 12, "#6b95ba");
        block(-8, 34, 16, 6, "#e0edf3");
        block(-17, 33, 6, 10, steel);
        block(12, 32, 5, 11, "#e4d4af");
        block(-11, 44, 8, 5, ink);
        block(4, 44, 8, 5, ink);
        block(-20, 9, 42, 20, ink);
        block(-16, 6, 34, 26, ink);
        block(-17, 10, 36, 17, "#92b5cf");
        block(-14, 13, 33, 15, "#ecf3ec");
        block(-10, 13, 27, 13, ink);
        block(-8, 12, 23, 15, ink);
        block(-5, 16, 3, 6, "#87e3ff");
        block(10, 16, 3, 6, "#87e3ff");
        block(-20, 16, 5, 8, blue);
        block(-20, 18, 3, 4, sun);
        block(-18, -1, 36, 13, ink);
        block(-13, -5, 26, 8, ink);
        block(-8, -8, 16, 5, ink);
        block(-15, 1, 31, 7, "#d97734");
        block(-11, -3, 22, 9, "#ffb94f");
        block(-7, -6, 13, 12, "#ffcf63");
        block(0, -5, 3, 8, "#ffe898");
        block(-22, 6, 45, 6, ink);
        block(-20, 7, 41, 3, "#ffbc4b");
        block(-12, 7, 30, 1, "#fff0a9");
        block(15, 34, 12, 3, "#ffc265");
        block(22, 37, 8, 3, "#f8984c");
        block(28, 35, 6, 3, "#ffbe50");
        if (lit) {
          star(115, 75, 3);
          star(172, 82, 2);
          star(105, 96, 1);
        }
        for (let i = 0; i < 16; i++) rect(rand() * 360, 124 + rand() * 15, 3, 1, "#e7a068");
        cx.restore();
      }}
    />
  );
}
