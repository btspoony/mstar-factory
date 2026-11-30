import { describe, expect, it } from "vitest";
import { createCell } from "./cell.js";
import { createFactory } from "./factory.js";
import { cellId, factoryId, type CellId } from "./ids.js";

describe("cellId", () => {
  it("brands a non-empty string", () => {
    const id: CellId = cellId("cell-a");
    expect(id).toBe("cell-a");
  });

  it("refuses the empty string", () => {
    expect(() => cellId("")).toThrow();
  });
});

describe("createCell", () => {
  it("starts QUEUED with no takeover, failure or ship evidence", () => {
    const factory = createFactory({ name: "alpha" });
    expect(factory.ok).toBe(true);
    if (!factory.ok) return;

    const created = createCell({ factoryId: factory.value.id, repoPath: "/repos/one" });

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.factoryId).toBe(factory.value.id);
    expect(created.value.repoPath).toBe("/repos/one");
    expect(created.value.state).toBe("QUEUED");
    expect(created.value.takeover).toBe("NONE");
    expect(created.value.failureReason).toBeNull();
    expect(created.value.shipEvidence).toBeNull();
  });

  it("belongs to exactly the factory it was created for", () => {
    const one = factoryId("factory-one");
    const two = factoryId("factory-two");

    const created = createCell({ factoryId: one, repoPath: "/repos/one" });

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.factoryId).toBe(one);
    expect(created.value.factoryId).not.toBe(two);
  });

  it("gives each cell its own id", () => {
    const owner = factoryId("factory-one");
    const first = createCell({ factoryId: owner, repoPath: "/repos/one" });
    const second = createCell({ factoryId: owner, repoPath: "/repos/two" });

    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.value.id).not.toBe(second.value.id);
  });
});
