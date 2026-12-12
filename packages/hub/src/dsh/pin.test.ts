import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { APP_RELEASE_LOCK } from "../release-lock.ts";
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

  it("pins a Node range the locked Node satisfies", () => {
    // The lock names one Node and one range; a re-pin that moves either alone must fail here.
    expect(satisfiesNodeRange(APP_RELEASE_LOCK.node, DSH_PIN.nodeRange)).toBe(true);
  });

  it("uses DSH_PIN.nodeRange as the default range", () => {
    // A behavioral relation, so a re-pin of the single source does not fail this test.
    expect(satisfiesNodeRange("24.22.3")).toBe(satisfiesNodeRange("24.22.3", DSH_PIN.nodeRange));
    expect(satisfiesNodeRange("0.0.1")).toBe(satisfiesNodeRange("0.0.1", DSH_PIN.nodeRange));
    expect(satisfiesNodeRange("0.0.1", DSH_PIN.nodeRange)).toBe(false);
  });
});

describe("the shipped plugin manifest", () => {
  it("carries the lock's dsh version in engines.dsh", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("./profiles/factory-official-plugin/package.json", import.meta.url), "utf8"),
    ) as { engines?: { dsh?: unknown } };

    expect(manifest.engines?.dsh).toBe(DSH_PIN.version);
  });
});

interface WireEvidence {
  readonly pin: string;
  readonly turnEndReasonKinds: readonly string[];
  readonly requests: Readonly<Record<string, readonly { readonly tools?: readonly string[] }[]>>;
}

/** The Phase 0 wire record on the pinned runtime; P22 Task 2 also reads its initialize and prompt shapes. */
function readWireEvidence(): WireEvidence {
  return JSON.parse(
    readFileSync(new URL(`./wire-evidence/sdk-${DSH_PIN.version}.json`, import.meta.url), "utf8"),
  ) as WireEvidence;
}

describe("tracked wire evidence", () => {
  it("the tracked wire evidence names the pin", () => {
    expect(readWireEvidence().pin).toBe(DSH_PIN.version);
  });

  it("tracks one generated SDK evidence file, keyed by the current pin", () => {
    const names = readdirSync(new URL("./wire-evidence/", import.meta.url)).filter((name) => /^sdk-.*\.json$/.test(name));

    expect(names).toEqual([`sdk-${DSH_PIN.version}.json`]);
  });

  it("the tracked wire evidence shows an empty tool table on both foreman surfaces", () => {
    const { requests, turnEndReasonKinds } = readWireEvidence();
    // A request reaches the wire before its turn's outcome is known: the record must prove completion.
    expect(turnEndReasonKinds.length, "no turn end recorded").toBeGreaterThan(0);
    expect(turnEndReasonKinds).toEqual(turnEndReasonKinds.map(() => "completed"));
    for (const surface of ["sdk", "headless"] as const) {
      const bodies = Object.entries(requests)
        .filter(([name]) => name === surface || name.startsWith(`${surface}-`))
        .flatMap(([, samples]) => samples);
      const tables = bodies.map((body) => body.tools ?? []);
      expect(tables.length, `no ${surface} request recorded`).toBeGreaterThan(0);
      expect(tables).toEqual(tables.map(() => []));
    }
  });
});
