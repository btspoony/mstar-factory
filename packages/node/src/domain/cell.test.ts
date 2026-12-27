import { describe, expect, it } from "vitest";
import { createCell, type Cell } from "./cell.js";
import { cellId, factoryId, type CellId, type FactoryId } from "./ids.js";

function cellOf(owner: FactoryId, repoPath = "/repos/one"): Cell {
  const created = createCell({ factoryId: owner, repoPath });
  if (!created.ok) throw new Error("createCell refused");
  return created.value;
}

describe("cellId", () => {
  it("brands a non-empty string and refuses the empty string", () => {
    const id: CellId = cellId("cell-a");
    expect(id).toBe("cell-a");
    expect(() => cellId("")).toThrow();
  });
});

describe("createCell", () => {
  it("starts QUEUED with no takeover, failure or ship evidence", () => {
    const owner = factoryId("factory-one");

    expect(cellOf(owner, "/repos/one")).toMatchObject({
      factoryId: owner,
      repoPath: "/repos/one",
      state: "QUEUED",
      takeover: "NONE",
      failureReason: null,
      shipEvidence: null,
    });
  });

  it("gives each cell its own id", () => {
    const owner = factoryId("factory-one");

    expect(cellOf(owner).id).not.toBe(cellOf(owner, "/repos/two").id);
  });
});
