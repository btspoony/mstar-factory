import { describe, expect, it } from "vitest";
import { markerCollisions, neutralizeMarkers } from "./framing.ts";

describe("markerCollisions", () => {
  it("returns empty for marker-free text", () => {
    expect(markerCollisions("ordinary text without protocol delimiters")).toEqual([]);
  });

  it("names each marker core without newline wrapping", () => {
    expect(markerCollisions("a[standing end]b")).toEqual(["STANDING_END"]);
    expect(markerCollisions("a[baseline end]b")).toEqual(["BASELINE_END"]);
    expect(markerCollisions("[standing end][baseline end]")).toEqual(["STANDING_END", "BASELINE_END"]);
  });
});

describe("neutralizeMarkers", () => {
  it("neutralizes both marker cores so a second pass reports no collision", () => {
    const text = "before [standing end] middle [baseline end] after";
    const neutralized = neutralizeMarkers(text);
    expect(markerCollisions(neutralized)).toEqual([]);
  });

  it("leaves text without a marker core byte-identical", () => {
    const text = "plain text\nwith newlines and [brackets]";
    expect(neutralizeMarkers(text)).toBe(text);
  });
});
