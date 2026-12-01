import { describe, expect, it } from "vitest";
import { DSH_PIN, satisfiesNodeRange } from "./pin.ts";

describe("satisfiesNodeRange", () => {
  it.each(["24.22.3", "24.99.0", "26.13.1", "27.0.0", "v24.22.3"])("accepts %s", (version) => {
    expect(satisfiesNodeRange(version)).toBe(true);
  });

  it.each(["24.22.2", "25.9.9", "26.13.0", "18.0.0", ""])("rejects %s", (version) => {
    expect(satisfiesNodeRange(version)).toBe(false);
  });

  it.each(["~24.0.0", "24.x"])("refuses the unsupported range %s", (range) => {
    expect(() => satisfiesNodeRange("24.22.3", range)).toThrow("NODE_RANGE_UNSUPPORTED");
  });

  it("derives the default range from the pin", () => {
    expect(DSH_PIN.nodeRange).toBe("^24.22.3 || >=26.13.1");
  });
});
