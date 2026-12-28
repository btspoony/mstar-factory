export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type EdgeSide = "left" | "right" | "top" | "bottom";

export interface RouteNode {
  readonly id: string;
  readonly rect: Rect;
}

export interface SideSlotAssignment {
  readonly fromIndex?: number;
  readonly fromCount?: number;
  readonly toIndex?: number;
  readonly toCount?: number;
}

export interface RouteLinkInput {
  readonly id: string;
  readonly fromRect: Rect;
  readonly toRect: Rect;
  readonly otherNodes: readonly (RouteNode | Rect)[];
  readonly kind?: string;
  readonly fromId?: string;
  readonly toId?: string;
  readonly sideSlots?: SideSlotAssignment;
}

export interface CubicBezierSegment {
  readonly p0: Point;
  readonly p1: Point;
  readonly p2: Point;
  readonly p3: Point;
}

export type RouteKind = "bezier" | "corridor" | "orthogonal_bus";

export interface RouteGeometry {
  readonly kind: RouteKind;
  readonly from: Point;
  readonly to: Point;
  readonly fromSide: EdgeSide;
  readonly toSide: EdgeSide;
  readonly points: readonly Point[];
  readonly segments: readonly CubicBezierSegment[];
  readonly d: string;
  readonly length: number;
}

export interface FacingPorts {
  readonly from: Point;
  readonly to: Point;
  readonly fromSide: EdgeSide;
  readonly toSide: EdgeSide;
}

export interface RouteLabelPlacement {
  readonly point: Point;
  readonly t: number;
  readonly collides: boolean;
}

export const SAFE_MARGIN = 14;
export const BUS_CORNER_RADIUS = 12;
export const CORRIDOR_CORNER_RADIUS = 14;
export const PORT_SPREAD_RATIO = 0.55;
export const PORT_SPREAD_MIN = 0.5 - PORT_SPREAD_RATIO / 2;
export const PORT_SPREAD_MAX = 0.5 + PORT_SPREAD_RATIO / 2;
export const LABEL_T_MIN = 0.36;
export const LABEL_T_MAX = 0.64;

export function expandRect(rect: Rect, margin: number): Rect {
  return {
    x: rect.x - margin,
    y: rect.y - margin,
    width: rect.width + margin * 2,
    height: rect.height + margin * 2,
  };
}

export function rectsOverlap(a: Rect, b: Rect): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

function sameRect(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function sideNormal(side: EdgeSide): Point {
  if (side === "left") return { x: -1, y: 0 };
  if (side === "right") return { x: 1, y: 0 };
  if (side === "top") return { x: 0, y: -1 };
  return { x: 0, y: 1 };
}

function pointOnSide(rect: Rect, side: EdgeSide, fraction: number): Point {
  if (side === "left") return { x: rect.x, y: rect.y + rect.height * fraction };
  if (side === "right") return { x: rect.x + rect.width, y: rect.y + rect.height * fraction };
  if (side === "top") return { x: rect.x + rect.width * fraction, y: rect.y };
  return { x: rect.x + rect.width * fraction, y: rect.y + rect.height };
}

function slotFraction(index: number, count: number): number {
  if (count <= 1) return 0.5;
  const clampedIndex = Math.min(Math.max(index, 0), count - 1);
  return PORT_SPREAD_MIN + PORT_SPREAD_RATIO * ((clampedIndex + 0.5) / count);
}

export function chooseFacingPorts(
  from: Rect,
  to: Rect,
  sideSlots?: SideSlotAssignment,
): FacingPorts {
  const dx = to.x + to.width / 2 - (from.x + from.width / 2);
  const dy = to.y + to.height / 2 - (from.y + from.height / 2);
  let fromSide: EdgeSide;
  let toSide: EdgeSide;
  if (Math.abs(dx) > Math.abs(dy) * 0.85) {
    fromSide = dx >= 0 ? "right" : "left";
    toSide = dx >= 0 ? "left" : "right";
  } else {
    fromSide = dy >= 0 ? "bottom" : "top";
    toSide = dy >= 0 ? "top" : "bottom";
  }
  return {
    from: pointOnSide(
      from,
      fromSide,
      slotFraction(sideSlots?.fromIndex ?? 0, sideSlots?.fromCount ?? 1),
    ),
    to: pointOnSide(
      to,
      toSide,
      slotFraction(sideSlots?.toIndex ?? 0, sideSlots?.toCount ?? 1),
    ),
    fromSide,
    toSide,
  };
}

export function spreadSidePorts(
  rect: Rect,
  side: EdgeSide,
  peers: readonly Rect[],
): Point[] {
  const ordered = peers.map((peer, index) => ({
    index,
    cx: peer.x + peer.width / 2,
    cy: peer.y + peer.height / 2,
  }));
  const horizontalEdge = side === "top" || side === "bottom";
  ordered.sort((a, b) => {
    const primary = horizontalEdge ? a.cx - b.cx : a.cy - b.cy;
    if (primary !== 0) return primary;
    return horizontalEdge ? a.cy - b.cy : a.cx - b.cx;
  });
  const result: Point[] = new Array(peers.length);
  ordered.forEach((entry, rank) => {
    result[entry.index] = pointOnSide(rect, side, slotFraction(rank, ordered.length));
  });
  return result;
}

function lineParamClip(a: Point, b: Point, rect: Rect): [number, number] | null {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  const p = [-dx, dx, -dy, dy];
  const q = [a.x - rect.x, rect.x + rect.width - a.x, a.y - rect.y, rect.y + rect.height - a.y];
  for (let i = 0; i < 4; i += 1) {
    const pi = p[i]!;
    const qi = q[i]!;
    if (Math.abs(pi) < 1e-12) {
      if (qi < 0) return null;
      continue;
    }
    const r = qi / pi;
    if (pi < 0) {
      if (r > t1) return null;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return null;
      if (r < t1) t1 = r;
    }
  }
  return t0 <= t1 + 1e-9 ? [t0, t1] : null;
}

export function polylineIntersectsRect(points: readonly Point[], rect: Rect): boolean {
  if (points.length === 0) return false;
  if (points.length === 1) {
    const p = points[0]!;
    return p.x >= rect.x && p.x <= rect.x + rect.width && p.y >= rect.y && p.y <= rect.y + rect.height;
  }
  for (let i = 1; i < points.length; i += 1) {
    if (lineParamClip(points[i - 1]!, points[i]!, rect) !== null) return true;
  }
  return false;
}

function segmentClearsInterior(a: Point, b: Point, rect: Rect): boolean {
  const span = lineParamClip(a, b, rect);
  if (span === null || span[1] - span[0] <= 1e-7) return true;
  const tm = (span[0] + span[1]) / 2;
  const mx = a.x + (b.x - a.x) * tm;
  const my = a.y + (b.y - a.y) * tm;
  return !(
    mx > rect.x + 1e-6 &&
    mx < rect.x + rect.width - 1e-6 &&
    my > rect.y + 1e-6 &&
    my < rect.y + rect.height - 1e-6
  );
}

function subdivideCubic(
  p0: Point,
  p1: Point,
  p2: Point,
  p3: Point,
  tolerance: number,
  depth: number,
  out: Point[],
): void {
  const chordX = p3.x - p0.x;
  const chordY = p3.y - p0.y;
  const chordLenSq = chordX * chordX + chordY * chordY;
  const distSq = (p: Point) => {
    if (chordLenSq < 1e-12) return (p.x - p0.x) ** 2 + (p.y - p0.y) ** 2;
    const cross = (p.x - p0.x) * chordY - (p.y - p0.y) * chordX;
    return (cross * cross) / chordLenSq;
  };
  if (depth >= 14 || (distSq(p1) <= tolerance * tolerance && distSq(p2) <= tolerance * tolerance)) {
    out.push(p3);
    return;
  }
  const mid = (u: Point, v: Point): Point => ({ x: (u.x + v.x) / 2, y: (u.y + v.y) / 2 });
  const p01 = mid(p0, p1);
  const p12 = mid(p1, p2);
  const p23 = mid(p2, p3);
  const p012 = mid(p01, p12);
  const p123 = mid(p12, p23);
  const pmid = mid(p012, p123);
  subdivideCubic(p0, p01, p012, pmid, tolerance, depth + 1, out);
  subdivideCubic(pmid, p123, p23, p3, tolerance, depth + 1, out);
}

function pathPolyline(path: RouteGeometry | readonly CubicBezierSegment[]): Point[] {
  const segments = "segments" in path ? path.segments : path;
  const out: Point[] = [];
  segments.forEach((seg, index) => {
    if (index === 0) out.push(seg.p0);
    subdivideCubic(seg.p0, seg.p1, seg.p2, seg.p3, 0.35, 0, out);
  });
  return out;
}

export function pathIntersectsRect(
  path: RouteGeometry | readonly CubicBezierSegment[],
  rect: Rect,
): boolean {
  return polylineIntersectsRect(pathPolyline(path), rect);
}

function evalCubic(seg: CubicBezierSegment, u: number): Point {
  const inv = 1 - u;
  const b0 = inv * inv * inv;
  const b1 = 3 * inv * inv * u;
  const b2 = 3 * inv * u * u;
  const b3 = u * u * u;
  return {
    x: b0 * seg.p0.x + b1 * seg.p1.x + b2 * seg.p2.x + b3 * seg.p3.x,
    y: b0 * seg.p0.y + b1 * seg.p1.y + b2 * seg.p2.y + b3 * seg.p3.y,
  };
}

function derivCubic(seg: CubicBezierSegment, u: number): Point {
  const inv = 1 - u;
  return {
    x:
      3 * inv * inv * (seg.p1.x - seg.p0.x) +
      6 * inv * u * (seg.p2.x - seg.p1.x) +
      3 * u * u * (seg.p3.x - seg.p2.x),
    y:
      3 * inv * inv * (seg.p1.y - seg.p0.y) +
      6 * inv * u * (seg.p2.y - seg.p1.y) +
      3 * u * u * (seg.p3.y - seg.p2.y),
  };
}

const ARC_SAMPLES = 32;

function locateAtFraction(
  segments: readonly CubicBezierSegment[],
  t: number,
): { seg: CubicBezierSegment; u: number } {
  const targetT = Math.min(Math.max(t, 0), 1);
  const tables = segments.map((seg) => {
    const lengths: number[] = [0];
    let prev = seg.p0;
    let sum = 0;
    for (let i = 1; i <= ARC_SAMPLES; i += 1) {
      const point = evalCubic(seg, i / ARC_SAMPLES);
      sum += Math.hypot(point.x - prev.x, point.y - prev.y);
      lengths.push(sum);
      prev = point;
    }
    return { lengths, total: sum };
  });
  const grandTotal = tables.reduce((acc, entry) => acc + entry.total, 0);
  let remaining = targetT * grandTotal;
  for (let i = 0; i < segments.length; i += 1) {
    const { lengths, total } = tables[i]!;
    if (i < segments.length - 1 && remaining > total) {
      remaining -= total;
      continue;
    }
    if (total < 1e-9) return { seg: segments[i]!, u: 0 };
    for (let k = 1; k <= ARC_SAMPLES; k += 1) {
      if (lengths[k]! >= remaining || k === ARC_SAMPLES) {
        const l0 = lengths[k - 1]!;
        const span = lengths[k]! - l0;
        const frac = span > 1e-9 ? (remaining - l0) / span : 0;
        return { seg: segments[i]!, u: (k - 1 + frac) / ARC_SAMPLES };
      }
    }
  }
  return { seg: segments[segments.length - 1]!, u: 1 };
}

export function pointAt(path: RouteGeometry, t: number): Point {
  if (path.segments.length === 0) return path.from;
  const { seg, u } = locateAtFraction(path.segments, t);
  return evalCubic(seg, u);
}

export function tangentAt(path: RouteGeometry, t: number): Point {
  if (path.segments.length === 0) return { x: 1, y: 0 };
  const { seg, u } = locateAtFraction(path.segments, t);
  const deriv = derivCubic(seg, u);
  const len = Math.hypot(deriv.x, deriv.y);
  if (len > 1e-9) return { x: deriv.x / len, y: deriv.y / len };
  const dx = seg.p3.x - seg.p0.x;
  const dy = seg.p3.y - seg.p0.y;
  const chordLen = Math.hypot(dx, dy) || 1;
  return { x: dx / chordLen, y: dy / chordLen };
}

export function tangentAngleAt(path: RouteGeometry, t = 1): number {
  const tangent = tangentAt(path, t);
  return Math.atan2(tangent.y, tangent.x);
}

function formatNum(value: number): string {
  return String(Math.round(value * 100) / 100);
}

function lineSegment(a: Point, b: Point): CubicBezierSegment {
  return {
    p0: a,
    p1: { x: a.x + (b.x - a.x) / 3, y: a.y + (b.y - a.y) / 3 },
    p2: { x: a.x + (2 * (b.x - a.x)) / 3, y: a.y + (2 * (b.y - a.y)) / 3 },
    p3: b,
  };
}

function dedupePoints(points: readonly Point[]): Point[] {
  const out: Point[] = [];
  for (const point of points) {
    const last = out[out.length - 1];
    if (!last || Math.hypot(last.x - point.x, last.y - point.y) > 1e-6) {
      out.push(point);
    }
  }
  return out;
}

function roundedPolylineSegments(
  rawPoints: readonly Point[],
  radius: number,
): CubicBezierSegment[] {
  const pts = dedupePoints(rawPoints);
  if (pts.length < 2) return [];
  const curves: { vertex: Point; start: Point; end: Point }[] = [];
  for (let i = 1; i < pts.length - 1; i += 1) {
    const prev = pts[i - 1]!;
    const vertex = pts[i]!;
    const next = pts[i + 1]!;
    const prevLen = Math.hypot(prev.x - vertex.x, prev.y - vertex.y);
    const nextLen = Math.hypot(next.x - vertex.x, next.y - vertex.y);
    if (prevLen < 1e-6 || nextLen < 1e-6) continue;
    const ux = (prev.x - vertex.x) / prevLen;
    const uy = (prev.y - vertex.y) / prevLen;
    const vx = (next.x - vertex.x) / nextLen;
    const vy = (next.y - vertex.y) / nextLen;
    if (ux * vx + uy * vy > 0.9999) continue;
    const cut = Math.min(radius, prevLen * 0.48, nextLen * 0.48);
    curves.push({
      vertex,
      start: { x: vertex.x + ux * cut, y: vertex.y + uy * cut },
      end: { x: vertex.x + vx * cut, y: vertex.y + vy * cut },
    });
  }

  const segments: CubicBezierSegment[] = [];
  let cursor = pts[0]!;
  for (const { vertex, start, end } of curves) {
    if (Math.hypot(start.x - cursor.x, start.y - cursor.y) > 1e-6) {
      segments.push(lineSegment(cursor, start));
    }
    segments.push({
      p0: start,
      p1: {
        x: start.x + (2 / 3) * (vertex.x - start.x),
        y: start.y + (2 / 3) * (vertex.y - start.y),
      },
      p2: {
        x: end.x + (2 / 3) * (vertex.x - end.x),
        y: end.y + (2 / 3) * (vertex.y - end.y),
      },
      p3: end,
    });
    cursor = end;
  }
  const last = pts[pts.length - 1]!;
  if (Math.hypot(last.x - cursor.x, last.y - cursor.y) > 1e-6) {
    segments.push(lineSegment(cursor, last));
  }
  return segments;
}

function simplifyPolyline(points: readonly Point[]): Point[] {
  const pts = dedupePoints(points);
  if (pts.length < 3) return pts;
  const out: Point[] = [pts[0]!];
  for (let i = 1; i < pts.length - 1; i += 1) {
    const prev = out[out.length - 1]!;
    const curr = pts[i]!;
    const next = pts[i + 1]!;
    const ux = curr.x - prev.x;
    const uy = curr.y - prev.y;
    const vx = next.x - curr.x;
    const vy = next.y - curr.y;
    const cross = Math.abs(ux * vy - uy * vx);
    const scale = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    if (cross > scale * 1e-6) out.push(curr);
  }
  out.push(pts[pts.length - 1]!);
  return out;
}

function routeLength(segments: readonly CubicBezierSegment[]): number {
  let total = 0;
  for (const seg of segments) {
    let prev = seg.p0;
    for (let i = 1; i <= ARC_SAMPLES; i += 1) {
      const next = evalCubic(seg, i / ARC_SAMPLES);
      total += Math.hypot(next.x - prev.x, next.y - prev.y);
      prev = next;
    }
  }
  return total;
}

function buildRoute(
  kind: RouteKind,
  from: Point,
  to: Point,
  fromSide: EdgeSide,
  toSide: EdgeSide,
  points: readonly Point[],
  segments: readonly CubicBezierSegment[],
): RouteGeometry {
  const commands: string[] = [`M ${formatNum(from.x)} ${formatNum(from.y)}`];
  for (const seg of segments) {
    commands.push(
      `C ${formatNum(seg.p1.x)} ${formatNum(seg.p1.y)}, ${formatNum(seg.p2.x)} ${formatNum(seg.p2.y)}, ${formatNum(seg.p3.x)} ${formatNum(seg.p3.y)}`,
    );
  }
  return {
    kind,
    from,
    to,
    fromSide,
    toSide,
    points,
    segments,
    d: commands.join(" "),
    length: routeLength(segments),
  };
}

function obstacleRects(input: RouteLinkInput): Rect[] {
  const rects: Rect[] = [];
  for (const node of input.otherNodes) {
    if ("rect" in node) {
      if (
        (input.fromId !== undefined && node.id === input.fromId) ||
        (input.toId !== undefined && node.id === input.toId)
      ) {
        continue;
      }
      if (sameRect(node.rect, input.fromRect) || sameRect(node.rect, input.toRect)) continue;
      rects.push(node.rect);
    } else {
      if (sameRect(node, input.fromRect) || sameRect(node, input.toRect)) continue;
      rects.push(node);
    }
  }
  return rects;
}

function pointInsideRect(point: Point, rect: Rect): boolean {
  return (
    point.x > rect.x &&
    point.x < rect.x + rect.width &&
    point.y > rect.y &&
    point.y < rect.y + rect.height
  );
}

function shortestVisibilityPath(
  start: Point,
  end: Point,
  corners: readonly Point[],
  boxes: readonly Rect[],
): Point[] {
  const nodes: Point[] = [start, end, ...corners];
  const count = nodes.length;
  const clear = (i: number, j: number): boolean => {
    const a = nodes[i]!;
    const b = nodes[j]!;
    for (const box of boxes) {
      if (!segmentClearsInterior(a, b, box)) return false;
    }
    return true;
  };

  const dist: number[] = new Array(count).fill(Number.POSITIVE_INFINITY);
  const prev: number[] = new Array(count).fill(-1);
  const visited: boolean[] = new Array(count).fill(false);
  dist[0] = 0;

  for (let step = 0; step < count; step += 1) {
    let current = -1;
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < count; i += 1) {
      if (!visited[i] && dist[i]! < best) {
        best = dist[i]!;
        current = i;
      }
    }
    if (current === -1) break;
    if (current === 1) break;
    visited[current] = true;
    for (let next = 0; next < count; next += 1) {
      if (visited[next] || next === current) continue;
      if (!clear(current, next)) continue;
      const a = nodes[current]!;
      const b = nodes[next]!;
      const weight = Math.hypot(b.x - a.x, b.y - a.y);
      if (dist[current]! + weight < dist[next]! - 1e-9) {
        dist[next] = dist[current]! + weight;
        prev[next] = current;
      }
    }
  }

  if (prev[1] === -1 && Math.hypot(end.x - start.x, end.y - start.y) > 1e-6) {
    return [start, end];
  }
  const chain: Point[] = [];
  let cursor = 1;
  while (cursor !== -1) {
    chain.push(nodes[cursor]!);
    if (cursor === 0) break;
    cursor = prev[cursor]!;
  }
  chain.reverse();
  return simplifyPolyline(chain);
}

function expandOutside(point: Point, center: Point, amount: number): Point {
  const dx = point.x - center.x;
  const dy = point.y - center.y;
  if (Math.abs(dx) > Math.abs(dy)) {
    return { x: point.x + Math.sign(dx || 1) * amount, y: point.y };
  }
  return { x: point.x, y: point.y + Math.sign(dy || 1) * amount };
}

export function routeSmoothArc(input: RouteLinkInput): RouteGeometry {
  const { from, to, fromSide, toSide } = chooseFacingPorts(
    input.fromRect,
    input.toRect,
    input.sideSlots,
  );
  const cards = obstacleRects(input);
  const strictBoxes = cards.map((rect) => expandRect(rect, SAFE_MARGIN));
  const direct: CubicBezierSegment[] = (() => {
    const handle = Math.min(Math.max(Math.hypot(to.x - from.x, to.y - from.y) * 0.5, 36), 240);
    const n0 = sideNormal(fromSide);
    const n3 = sideNormal(toSide);
    return [
      {
        p0: from,
        p1: { x: from.x + n0.x * handle, y: from.y + n0.y * handle },
        p2: { x: to.x + n3.x * handle, y: to.y + n3.y * handle },
        p3: to,
      },
    ];
  })();
  if (!strictBoxes.some((box) => pathIntersectsRect(direct, box))) {
    return buildRoute("bezier", from, to, fromSide, toSide, [from, to], direct);
  }

  // 18px boxes leave headroom so rounded corners still clear the strict 14px margin.
  const searchBoxes = cards
    .map((rect) => expandRect(rect, SAFE_MARGIN + 4))
    .filter((box) => !pointInsideRect(from, box) && !pointInsideRect(to, box));
  const corners: Point[] = [];
  for (const box of searchBoxes) {
    const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    corners.push(
      expandOutside({ x: box.x, y: box.y }, center, 0.5),
      expandOutside({ x: box.x + box.width, y: box.y }, center, 0.5),
      expandOutside({ x: box.x + box.width, y: box.y + box.height }, center, 0.5),
      expandOutside({ x: box.x, y: box.y + box.height }, center, 0.5),
    );
  }
  const n0 = sideNormal(fromSide);
  const n3 = sideNormal(toSide);
  const corridor = shortestVisibilityPath(
    from,
    to,
    [
      { x: from.x + n0.x * 28, y: from.y + n0.y * 28 },
      { x: to.x + n3.x * 28, y: to.y + n3.y * 28 },
      ...corners,
    ],
    searchBoxes,
  );

  const rounded = roundedPolylineSegments(corridor, CORRIDOR_CORNER_RADIUS);
  if (!strictBoxes.some((box) => pathIntersectsRect(rounded, box))) {
    return buildRoute("corridor", from, to, fromSide, toSide, corridor, rounded);
  }
  const straight = roundedPolylineSegments(corridor, 0);
  return buildRoute("corridor", from, to, fromSide, toSide, corridor, straight);
}

function orthogonalBends(points: readonly Point[]): number {
  let bends = 0;
  for (let i = 1; i < points.length - 1; i += 1) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const c = points[i + 1]!;
    if (Math.abs(a.x - b.x) < 1e-6 !== (Math.abs(b.x - c.x) < 1e-6)) bends += 1;
  }
  return bends;
}

function polylineLength(points: readonly Point[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i += 1) {
    total += Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.y - points[i - 1]!.y);
  }
  return total;
}

export function routeOrthogonalBus(input: RouteLinkInput): RouteGeometry {
  const { from, to, fromSide, toSide } = chooseFacingPorts(
    input.fromRect,
    input.toRect,
    input.sideSlots,
  );
  const cards = obstacleRects(input);
  const searchBoxes = cards
    .map((rect) => expandRect(rect, SAFE_MARGIN + 4))
    .filter((box) => !pointInsideRect(from, box) && !pointInsideRect(to, box));
  const n0 = sideNormal(fromSide);
  const n3 = sideNormal(toSide);
  const s1 = { x: from.x + n0.x * 24, y: from.y + n0.y * 24 };
  const e1 = { x: to.x + n3.x * 24, y: to.y + n3.y * 24 };

  const rawCandidates: Point[][] = [
    [from, s1, { x: s1.x, y: e1.y }, e1, to],
    [from, s1, { x: e1.x, y: s1.y }, e1, to],
    [from, { x: from.x, y: to.y }, to],
    [from, { x: to.x, y: from.y }, to],
  ];
  if (n0.x === 0) {
    const midY = (s1.y + e1.y) / 2;
    rawCandidates.push([from, { x: from.x, y: midY }, { x: to.x, y: midY }, to]);
  }
  if (n0.y === 0) {
    const midX = (s1.x + e1.x) / 2;
    rawCandidates.push([from, { x: midX, y: from.y }, { x: midX, y: to.y }, to]);
  }
  const allY = searchBoxes.flatMap((box) => [box.y, box.y + box.height]);
  const allX = searchBoxes.flatMap((box) => [box.x, box.x + box.width]);
  const busYs = [Math.min(from.y, to.y, ...allY) - 24, Math.max(from.y, to.y, ...allY) + 24];
  const busXs = [Math.min(from.x, to.x, ...allX) - 24, Math.max(from.x, to.x, ...allX) + 24];
  for (const busY of busYs) {
    rawCandidates.push(
      n0.x === 0 && n3.x === 0
        ? [from, s1, { x: s1.x, y: busY }, { x: e1.x, y: busY }, e1, to]
        : [from, { x: from.x, y: busY }, { x: to.x, y: busY }, to],
    );
  }
  for (const busX of busXs) {
    rawCandidates.push(
      n0.y === 0 && n3.y === 0
        ? [from, s1, { x: busX, y: s1.y }, { x: busX, y: e1.y }, e1, to]
        : [from, { x: busX, y: from.y }, { x: busX, y: to.y }, to],
    );
  }

  const isOrthogonal = (pts: readonly Point[]) =>
    pts.every(
      (pt, i) =>
        i === 0 || Math.abs(pt.x - pts[i - 1]!.x) < 1e-6 || Math.abs(pt.y - pts[i - 1]!.y) < 1e-6,
    );
  const isClear = (pts: readonly Point[]) =>
    searchBoxes.every((box) => !polylineIntersectsRect(pts, box));

  let best: Point[] | undefined;
  let bestCost = Number.POSITIVE_INFINITY;
  for (const raw of rawCandidates) {
    const pts = simplifyPolyline(raw);
    if (!isOrthogonal(pts) || !isClear(pts)) continue;
    const cost = polylineLength(pts) + orthogonalBends(pts) * 20;
    if (cost < bestCost - 1e-9) {
      bestCost = cost;
      best = pts;
    }
  }

  if (best === undefined) {
    const xs = new Set<number>([from.x, to.x, s1.x, e1.x]);
    const ys = new Set<number>([from.y, to.y, s1.y, e1.y]);
    for (const box of searchBoxes) {
      xs.add(box.x - 0.5);
      xs.add(box.x + box.width + 0.5);
      ys.add(box.y - 0.5);
      ys.add(box.y + box.height + 0.5);
    }
    const sortedX = [...xs].sort((a, b) => a - b);
    const sortedY = [...ys].sort((a, b) => a - b);
    const gridPoints: Point[] = [];
    const indexByGrid = new Map<string, number>();
    for (const y of sortedY) {
      for (const x of sortedX) {
        indexByGrid.set(`${x},${y}`, gridPoints.length);
        gridPoints.push({ x, y });
      }
    }
    const widthCount = sortedX.length;
    const startIdx = indexByGrid.get(`${from.x},${from.y}`)!;
    const endIdx = indexByGrid.get(`${to.x},${to.y}`)!;
    const gDist: number[] = new Array(gridPoints.length).fill(Number.POSITIVE_INFINITY);
    const gPrev: number[] = new Array(gridPoints.length).fill(-1);
    const gVisited: boolean[] = new Array(gridPoints.length).fill(false);
    gDist[startIdx] = 0;
    const clearGridEdge = (a: Point, b: Point) =>
      searchBoxes.every((box) => !polylineIntersectsRect([a, b], box));

    for (let step = 0; step < gridPoints.length; step += 1) {
      let current = -1;
      let bestVal = Number.POSITIVE_INFINITY;
      for (let i = 0; i < gridPoints.length; i += 1) {
        if (!gVisited[i] && gDist[i]! < bestVal) {
          bestVal = gDist[i]!;
          current = i;
        }
      }
      if (current === -1 || current === endIdx) break;
      gVisited[current] = true;
      const cx = current % widthCount;
      const cy = Math.floor(current / widthCount);
      const neighbors: number[] = [];
      if (cx > 0) neighbors.push(current - 1);
      if (cx < widthCount - 1) neighbors.push(current + 1);
      if (cy > 0) neighbors.push(current - widthCount);
      if (cy < sortedY.length - 1) neighbors.push(current + widthCount);
      for (const next of neighbors) {
        if (gVisited[next]) continue;
        if (!clearGridEdge(gridPoints[current]!, gridPoints[next]!)) continue;
        const cost =
          Math.hypot(
            gridPoints[next]!.x - gridPoints[current]!.x,
            gridPoints[next]!.y - gridPoints[current]!.y,
          ) + (gPrev[current] !== -1 ? 1 : 0);
        if (gDist[current]! + cost < gDist[next]! - 1e-9) {
          gDist[next] = gDist[current]! + cost;
          gPrev[next] = current;
        }
      }
    }
    const chain: Point[] = [];
    let cursor = gPrev[endIdx] !== -1 || startIdx === endIdx ? endIdx : -1;
    while (cursor !== -1) {
      chain.push(gridPoints[cursor]!);
      if (cursor === startIdx) break;
      cursor = gPrev[cursor]!;
    }
    chain.reverse();
    best = chain.length >= 2 ? simplifyPolyline(chain) : [from, to];
  }

  const segments = roundedPolylineSegments(best, BUS_CORNER_RADIUS);
  return buildRoute("orthogonal_bus", from, to, fromSide, toSide, best, segments);
}

export function placeRouteLabel(
  path: RouteGeometry,
  labelSize: { readonly width: number; readonly height: number },
  obstacles: readonly Rect[],
  otherLabels: readonly Rect[] = [],
): RouteLabelPlacement {
  const boxAt = (t: number): { point: Point; rect: Rect } => {
    const point = pointAt(path, t);
    return {
      point,
      rect: {
        x: point.x - labelSize.width / 2,
        y: point.y - labelSize.height / 2,
        width: labelSize.width,
        height: labelSize.height,
      },
    };
  };
  const isFree = (rect: Rect): boolean => {
    for (const obstacle of obstacles) {
      if (rectsOverlap(rect, obstacle)) return false;
    }
    for (const other of otherLabels) {
      if (rectsOverlap(rect, other)) return false;
    }
    return true;
  };

  const midpoint = boxAt(0.5);
  if (isFree(midpoint.rect)) {
    return { point: midpoint.point, t: 0.5, collides: false };
  }

  const candidates: number[] = [];
  const step = 0.005;
  for (let k = 1; k <= 64; k += 1) {
    for (const t of [0.5 - k * step, 0.5 + k * step]) {
      if (t >= LABEL_T_MIN - 1e-9 && t <= LABEL_T_MAX + 1e-9) {
        candidates.push(Math.min(Math.max(t, LABEL_T_MIN), LABEL_T_MAX));
      }
    }
  }

  let fallback: { point: Point; t: number; score: number } | undefined;
  for (const t of candidates) {
    const candidate = boxAt(t);
    if (isFree(candidate.rect)) {
      return { point: candidate.point, t, collides: false };
    }
    let overlapArea = 0;
    for (const other of [...obstacles, ...otherLabels]) {
      const w = Math.max(0, Math.min(candidate.rect.x + candidate.rect.width, other.x + other.width) - Math.max(candidate.rect.x, other.x));
      const h = Math.max(0, Math.min(candidate.rect.y + candidate.rect.height, other.y + other.height) - Math.max(candidate.rect.y, other.y));
      overlapArea += w * h;
    }
    if (fallback === undefined || overlapArea < fallback.score - 1e-6) {
      fallback = { point: candidate.point, t, score: overlapArea };
    }
  }
  if (fallback !== undefined) {
    return { point: fallback.point, t: fallback.t, collides: true };
  }
  return { point: midpoint.point, t: 0.5, collides: true };
}
