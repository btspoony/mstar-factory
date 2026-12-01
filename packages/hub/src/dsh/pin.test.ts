import { describe, expect, it } from "vitest";
import { DSH_PIN, satisfiesNodeRange } from "./pin.ts";

describe("satisfiesNodeRange", () => {
  // Fixed boundary examples belong to this supplied range, not to the mutable pin.
  const RANGE = "^24.22.3 || >=26.13.1";

  it.each(["24.22.3", "24.99.0", "26.13.1", "27.0.0", "v24.22.3"])("accepts %s in the supplied range", (version) => {
    expect(satisfiesNodeRange(version, RANGE)).toBe(true);
  });

  it.each(["24.22.2", "25.9.9", "26.13.0", "18.0.0", ""])("rejects %s in the supplied range", (version) => {
    expect(satisfiesNodeRange(version, RANGE)).toBe(false);
  });

  it.each(["~24.0.0", "24.x"])("refuses the unsupported range %s", (range) => {
    expect(() => satisfiesNodeRange("24.22.3", range)).toThrow("NODE_RANGE_UNSUPPORTED");
  });

  it("evaluates a supplied range instead of a copy of the current one", () => {
    expect(satisfiesNodeRange("24.22.3", "^24.22.3 || >=26.13.1")).toBe(true);
    expect(satisfiesNodeRange("25.0.0", "^24.22.3 || >=26.13.1")).toBe(false);
    expect(satisfiesNodeRange("27.0.0", "^24.0.0 || >=26.13.1")).toBe(true);
  });

  it("uses DSH_PIN.nodeRange as the default range", () => {
    // A behavioral relation, so a re-pin of the single source does not fail this test.
    expect(satisfiesNodeRange("24.22.3")).toBe(satisfiesNodeRange("24.22.3", DSH_PIN.nodeRange));
    expect(satisfiesNodeRange("0.0.1")).toBe(satisfiesNodeRange("0.0.1", DSH_PIN.nodeRange));
    expect(satisfiesNodeRange("0.0.1", DSH_PIN.nodeRange)).toBe(false);
  });
});
