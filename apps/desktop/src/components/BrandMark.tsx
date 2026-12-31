import { Canvas, Path2D, token } from "nsh";

export type BrandMarkTone = "accent" | "ink-dim" | "ink";

export interface BrandMarkShape {
  readonly d: string;
  readonly tone: BrandMarkTone;
}

/** Morning Beacon flat badge on the 20x20 grid from logo-p1.html `#badge-beacon`. */
export const BRAND_MARK_SHAPES: readonly BrandMarkShape[] = [
  { d: "M10 .6 11.4 4 15 5.3 11.4 6.6 10 10 8.6 6.6 5 5.3 8.6 4", tone: "accent" },
  { d: "M1.5 10.4 6.2 7.8V17.5L1.5 15ZM13.8 7.8 18.5 10.4V15L13.8 17.5Z", tone: "ink-dim" },
  { d: "M7.8 12 10 10.8 12.2 12V18.1L10 19.3 7.8 18.1Z", tone: "ink" },
];

const PATH_CACHE = new Map<string, Path2D>();

function cachedPath(d: string): Path2D {
  let path = PATH_CACHE.get(d);
  if (path === undefined) {
    path = new Path2D(d);
    PATH_CACHE.set(d, path);
  }
  return path;
}

export interface BrandMarkProps {
  readonly size?: number;
  readonly testID?: string;
}

/** The Morning Beacon brand badge, drawn from runtime color tokens. */
export function BrandMark(props: BrandMarkProps) {
  const size = props.size ?? 24;
  return (
    <Canvas
      testID={props.testID ?? "brand-mark"}
      role="image"
      accessibilityLabel="Morning Star Factory"
      style={{ width: size, height: size, pointerEvents: "none" }}
      draw={(cx, box) => {
        cx.save();
        cx.scale(box.width / 20, box.height / 20);
        for (const shape of BRAND_MARK_SHAPES) {
          cx.fillStyle = token(shape.tone);
          cx.fill(cachedPath(shape.d));
        }
        cx.restore();
      }}
    />
  );
}
