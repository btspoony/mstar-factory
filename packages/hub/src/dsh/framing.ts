/** The two protocol markers the composer inserts; the admission count expects each exactly once. */
export type ProtocolMarker = "STANDING_END" | "BASELINE_END";

/** The marker core without newline wrapping; this is what caller text must never contain. */
const MARKER_CORES: Readonly<Record<ProtocolMarker, string>> = {
  STANDING_END: "[standing end]",
  BASELINE_END: "[baseline end]",
};

/** Markers whose core (`[standing end]`, `[baseline end]`) occurs in `text`; empty when it is marker-free. */
export function markerCollisions(text: string): readonly ProtocolMarker[] {
  return (Object.keys(MARKER_CORES) as readonly ProtocolMarker[]).filter((marker) =>
    text.includes(MARKER_CORES[marker]),
  );
}

/** Rewrites every marker core in caller text with a full-width `]` (U+FF3D), so `markerCollisions` returns empty. */
export function neutralizeMarkers(text: string): string {
  return text.replaceAll("[standing end]", "[standing end］").replaceAll("[baseline end]", "[baseline end］");
}
