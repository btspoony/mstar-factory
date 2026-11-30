import { describe, expect, it } from "vitest";
import { createFactory } from "./factory.js";
import { factoryId, type FactoryId } from "./ids.js";

describe("factoryId", () => {
  it("brands a non-empty string", () => {
    const id: FactoryId = factoryId("factory-a");
    expect(id).toBe("factory-a");
  });

  it("refuses the empty string", () => {
    expect(() => factoryId("")).toThrow();
  });
});

describe("createFactory", () => {
  it("starts running with a name and no charter path", () => {
    const created = createFactory({ name: "alpha" });

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.name).toBe("alpha");
    expect(created.value.runState).toBe("running");
    expect(created.value.charterPath).toBeNull();
    expect(created.value.id).toEqual(expect.any(String));
  });

  it("keeps the charter path it was given", () => {
    const created = createFactory({ name: "alpha", charterPath: "/tmp/charter.md" });

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.charterPath).toBe("/tmp/charter.md");
  });

  it("gives each factory its own id", () => {
    const first = createFactory({ name: "alpha" });
    const second = createFactory({ name: "beta" });

    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.value.id).not.toBe(second.value.id);
  });
});
