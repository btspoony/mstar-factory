import type { CanvasRenderingContext2D } from "nsh";

/** The worker's pixel grid: the blocks span left..right and top..bottom from the
 * drawing origin, in the artwork's own units; right and bottom are exclusive. */
export const WORKER_ART = { left: -22, right: 34, top: -8, bottom: 49 } as const;

/**
 * The onboarding scene's worker, reused as the Pet's only visible element so
 * both surfaces share one first-party drawing. `originX`/`originY` are the
 * worker's grid origin; every block sits on an integer pixel.
 */
export function drawWorker(cx: CanvasRenderingContext2D, originX: number, originY: number, lit = false): void {
  const rect = (a: number, b: number, w: number, h: number, color: string) => {
    cx.fillStyle = color;
    cx.fillRect(Math.round(originX + a), Math.round(originY + b), w, h);
  };
  const star = (a: number, b: number, r: number) => {
    rect(a - r, b, 2 * r + 1, 1, "#ffeac5");
    rect(a, b - r - 1, 1, 2 * r + 3, "#fff5cb");
    if (r > 2) rect(a - 1, b - 1, 3, 3, "#fff9df");
  };
  const ink = "#0b1931";
  const blue = "#365a88";
  const steel = "#6387aa";
  const sun = "#ffbb78";

  rect(-19, 24, 38, 21, ink);
  rect(-11, 30, 22, 18, ink);
  rect(-9, 34, 19, 12, "#6b95ba");
  rect(-8, 34, 16, 6, "#e0edf3");
  rect(-17, 33, 6, 10, steel);
  rect(12, 32, 5, 11, "#e4d4af");
  rect(-11, 44, 8, 5, ink);
  rect(4, 44, 8, 5, ink);
  rect(-20, 9, 42, 20, ink);
  rect(-16, 6, 34, 26, ink);
  rect(-17, 10, 36, 17, "#92b5cf");
  rect(-14, 13, 33, 15, "#ecf3ec");
  rect(-10, 13, 27, 13, ink);
  rect(-8, 12, 23, 15, ink);
  rect(-5, 16, 3, 6, "#87e3ff");
  rect(10, 16, 3, 6, "#87e3ff");
  rect(-20, 16, 5, 8, blue);
  rect(-20, 18, 3, 4, sun);
  rect(-18, -1, 36, 13, ink);
  rect(-13, -5, 26, 8, ink);
  rect(-8, -8, 16, 5, ink);
  rect(-15, 1, 31, 7, "#d97734");
  rect(-11, -3, 22, 9, "#ffb94f");
  rect(-7, -6, 13, 12, "#ffcf63");
  rect(0, -5, 3, 8, "#ffe898");
  rect(-22, 6, 45, 6, ink);
  rect(-20, 7, 41, 3, "#ffbc4b");
  rect(-12, 7, 30, 1, "#fff0a9");
  rect(15, 34, 12, 3, "#ffc265");
  rect(22, 37, 8, 3, "#f8984c");
  rect(28, 35, 6, 3, "#ffbe50");
  if (lit) {
    star(-26, -5, 3);
    star(31, 2, 2);
    star(-36, 16, 1);
  }
}
