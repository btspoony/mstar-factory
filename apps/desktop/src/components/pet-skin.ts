import type { CanvasRenderingContext2D } from "nsh";
import type { PetCueKind } from "./scene-ir-contract";
import { WORKER_ART, drawWorker } from "./worker-art";

export interface PetThemeConfig {
  readonly id: string;
  readonly label: string;
  readonly accent: string;
  readonly hat: string;
  readonly body: string;
}

export const DEFAULT_PET_THEMES: readonly PetThemeConfig[] = [
  { id: "default", label: "默认工装", accent: "#87e3ff", hat: "#ffb94f", body: "#6b95ba" },
  { id: "sentinel", label: "夜间哨兵", accent: "#90e1c5", hat: "#55628c", body: "#39496b" },
  { id: "engineer", label: "像素工程师", accent: "#ffd166", hat: "#e85d4a", body: "#4f8a6d" },
];

export interface PetSkinRenderer {
  readonly id: string;
  draw(
    cx: CanvasRenderingContext2D,
    size: { readonly width: number; readonly height: number },
    cue: PetCueKind,
    theme: PetThemeConfig,
  ): void;
}

const BASE_INK = "#0b1931";
const BASE_HAT = "#ffb94f";
const BASE_BODY = "#6b95ba";
const BASE_EYE = "#87e3ff";

/**
 * Pixel skin drawn in the 64x64 PetDock frame. Default theme in `idle` delegates
 * to `drawWorker` without any overlay so existing Pet appearance is unchanged;
 * other cues/themes only repaint integer-grid hat/body/face blocks and props.
 */
export const DEFAULT_PET_SKIN_RENDERER: PetSkinRenderer = {
  id: "pixel-worker-skin",
  draw(cx, size, cue, theme) {
    const artWidth = WORKER_ART.right - WORKER_ART.left;
    const artHeight = WORKER_ART.bottom - WORKER_ART.top;
    const scale = Math.min(size.width, size.height) / 64;

    cx.save();
    cx.translate(
      Math.round((size.width - 64 * scale) / 2),
      Math.round((size.height - 64 * scale) / 2),
    );
    cx.scale(scale, scale);

    const originX = Math.round((64 - artWidth) / 2) - WORKER_ART.left;
    const originY = Math.round((64 - artHeight) / 2) - WORKER_ART.top;
    const rect = (x: number, y: number, w: number, h: number, color: string) => {
      cx.fillStyle = color;
      cx.fillRect(Math.round(originX + x), Math.round(originY + y), w, h);
    };

    const lit = cue === "working" || cue === "collaborating" || cue === "deliverable_ready";
    drawWorker(cx, originX, originY, lit);

    if (theme.hat !== BASE_HAT) {
      rect(-15, 1, 31, 7, theme.hat);
      rect(-11, -3, 22, 9, theme.hat);
      rect(-7, -6, 13, 12, theme.hat);
      rect(-20, 7, 41, 3, theme.hat);
      rect(0, -5, 3, 8, theme.accent);
    }
    if (theme.body !== BASE_BODY) {
      rect(-9, 34, 19, 12, theme.body);
      rect(2, 37, 4, 3, theme.accent);
    }

    if (cue === "idle") {
      if (theme.accent !== BASE_EYE) {
        rect(-5, 16, 3, 6, theme.accent);
        rect(10, 16, 3, 6, theme.accent);
      }
      cx.restore();
      return;
    }

    // Clear the worker's screen face on its own ink fill before painting cue features.
    rect(-10, 13, 27, 13, BASE_INK);
    rect(-8, 12, 23, 15, BASE_INK);

    switch (cue) {
      case "working":
        rect(-5, 18, 4, 3, theme.accent);
        rect(9, 18, 4, 3, theme.accent);
        rect(1, 24, 6, 1, theme.accent);
        rect(22, 20, 3, 12, theme.accent);
        rect(19, 20, 9, 3, theme.hat);
        break;
      case "collaborating":
        rect(-4, 17, 4, 5, theme.accent);
        rect(9, 17, 4, 5, theme.accent);
        rect(1, 23, 7, 2, theme.accent);
        rect(-23, 20, 4, 4, theme.accent);
        rect(-19, 22, 4, 2, theme.hat);
        break;
      case "deliverable_ready":
        rect(-6, 16, 5, 5, theme.accent);
        rect(9, 16, 5, 5, theme.accent);
        rect(0, 23, 9, 2, theme.accent);
        rect(20, 24, 11, 9, theme.hat);
        rect(24, 24, 3, 9, theme.accent);
        rect(20, 28, 11, 2, theme.accent);
        break;
      case "needs_control":
        rect(-6, 15, 5, 8, theme.accent);
        rect(9, 15, 5, 8, theme.accent);
        rect(2, 23, 4, 3, theme.accent);
        rect(-24, -6, 3, 8, theme.hat);
        rect(-24, 4, 3, 3, theme.hat);
        break;
      case "taking_over":
        rect(-6, 18, 5, 4, theme.accent);
        rect(9, 18, 5, 4, theme.accent);
        rect(1, 22, 2, 5, theme.accent);
        rect(5, 22, 2, 5, theme.accent);
        rect(-22, 26, 6, 10, theme.hat);
        rect(-20, 22, 2, 4, theme.hat);
        break;
    }

    cx.restore();
  },
};
