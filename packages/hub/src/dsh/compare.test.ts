import { describe, expect, it } from "vitest";
import { compareSnapshot, rowsOf } from "./compare.ts";

const ROWS = [
  { id: "tool-bash", name: "@deepseek-ai/dsh-tool-bash", disabled: true },
  { id: "credentials", name: "@deepseek-ai/dsh-credentials-local", disabled: false },
];

describe("compareSnapshot", () => {
  it("reports no drift for identical trees", () => {
    expect(compareSnapshot(ROWS, structuredClone(ROWS))).toEqual([]);
  });

  it("names the row and the flipped field", () => {
    const found = structuredClone(ROWS);
    found[0]!.disabled = false;

    const drift = compareSnapshot(ROWS, found);

    expect(drift).toHaveLength(1);
    expect(drift[0]!.path).toContain("tool-bash");
    expect(drift[0]!.path).toContain("disabled");
    expect(drift[0]!.expected).toBe(true);
    expect(drift[0]!.found).toBe(false);
  });

  it("reports an added row at its array index", () => {
    const found = [...structuredClone(ROWS), { id: "tool-shell", name: "x", disabled: false }];

    const drift = compareSnapshot(ROWS, found);

    expect(drift).toHaveLength(1);
    expect(drift[0]!.path).toContain("[2]");
    expect(drift[0]!.expected).toBeUndefined();
    expect(drift[0]!.found).toEqual({ id: "tool-shell", name: "x", disabled: false });
  });
});

describe("rowsOf", () => {
  it("reads rows from a dump or from a snapshot document", () => {
    expect(rowsOf(ROWS as never).map((row) => row.id)).toEqual(["tool-bash", "credentials"]);
    expect(rowsOf({ config: ROWS } as never).map((row) => row.id)).toEqual(["tool-bash", "credentials"]);
  });

  it("treats an absent disabled key as enabled", () => {
    expect(rowsOf([{ id: "timer", name: "x" }] as never)).toEqual([
      { id: "timer", name: "x", disabled: false, config: undefined },
    ]);
  });
});
