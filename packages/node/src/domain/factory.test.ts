import { describe, expect, it } from "vitest";
import { createFactory, type Factory } from "./factory.js";
import { factoryId, type FactoryId } from "./ids.js";

function factoryOf(input: { name: string; charterPath?: string }): Factory {
  const created = createFactory(input);
  if (!created.ok) throw new Error("createFactory refused");
  return created.value;
}

describe("factoryId", () => {
  it("brands a non-empty string and refuses the empty string", () => {
    const id: FactoryId = factoryId("factory-a");
    expect(id).toBe("factory-a");
    expect(() => factoryId("")).toThrow();
  });
});

describe("createFactory", () => {
  it("starts running with a name and no charter path", () => {
    expect(factoryOf({ name: "alpha" })).toMatchObject({
      name: "alpha",
      runState: "running",
      charterPath: null,
    });
  });

  it("keeps the charter path it was given", () => {
    expect(factoryOf({ name: "alpha", charterPath: "/tmp/charter.md" }).charterPath).toBe(
      "/tmp/charter.md",
    );
  });

  it("gives each factory its own id", () => {
    expect(factoryOf({ name: "alpha" }).id).not.toBe(factoryOf({ name: "beta" }).id);
  });
});
