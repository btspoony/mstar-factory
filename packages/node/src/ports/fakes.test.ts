import { describe, expect, it } from "vitest";
import { cellId, factoryId } from "../domain/ids.js";
import { SPEC_REFACTOR_PRESET } from "../domain/charter.js";
import { fakeForeman, fakeHarness, fakeMindcore } from "./fakes.js";

const ids = { factoryId: factoryId("f1"), cellId: cellId("c1") };

describe("fakeMindcore", () => {
  it("records the charter snapshot and resolves ok", async () => {
    const mindcore = fakeMindcore();

    const result = await mindcore.port.putCharter({ ...ids, charter: SPEC_REFACTOR_PRESET });

    expect(result).toEqual({ ok: true, value: undefined });
    expect(mindcore.calls).toEqual([{ ...ids, charter: SPEC_REFACTOR_PRESET }]);
  });

  it("resolves PORT_FAILURE after failWith instead of throwing", async () => {
    const mindcore = fakeMindcore();
    mindcore.failWith("boom");

    const result = await mindcore.port.putCharter({ ...ids, charter: SPEC_REFACTOR_PRESET });

    expect(result).toEqual({
      ok: false,
      error: { code: "PORT_FAILURE", message: "boom", details: { port: "mindcore" } },
    });
  });

  it("keeps its own port identity when details also carry a port, then recovers", async () => {
    const mindcore = fakeMindcore();
    mindcore.failWith("boom", { port: "other" });

    const failed = await mindcore.port.putCharter({ ...ids, charter: SPEC_REFACTOR_PRESET });
    const recovered = await mindcore.port.putCharter({ ...ids, charter: SPEC_REFACTOR_PRESET });

    expect(failed.ok).toBe(false);
    if (failed.ok) return;
    expect(failed.error.details).toEqual({ port: "mindcore" });
    expect(recovered.ok).toBe(true);
    expect(mindcore.calls).toHaveLength(2);
  });

  it("records the charter values handed over, not a live reference", async () => {
    const mindcore = fakeMindcore();
    const charter = { ...SPEC_REFACTOR_PRESET };

    await mindcore.port.putCharter({ ...ids, charter });
    charter.verifyProfile = "fast";

    expect(mindcore.calls).toEqual([{ ...ids, charter: SPEC_REFACTOR_PRESET }]);
  });
});

describe("fakeForeman", () => {
  it("records the turn input and resolves ok", async () => {
    const foreman = fakeForeman();

    const result = await foreman.port.runTurn(ids);

    expect(result.ok).toBe(true);
    expect(foreman.calls).toEqual([ids]);
  });

  it("resolves PORT_FAILURE with caller details after failWith", async () => {
    const foreman = fakeForeman();
    foreman.failWith("boom", { reason: "offline" });

    const result = await foreman.port.runTurn(ids);

    expect(result).toEqual({
      ok: false,
      error: {
        code: "PORT_FAILURE",
        message: "boom",
        details: { port: "foreman", reason: "offline" },
      },
    });
  });
});

describe("fakeHarness", () => {
  it("records the run input and resolves ok", async () => {
    const harness = fakeHarness();
    const input = { ...ids, worktree: "/tmp/wt", charterPath: "/tmp/wt/CHARTER.md" };

    const result = await harness.port.runCell(input);

    expect(result.ok).toBe(true);
    expect(harness.calls).toEqual([input]);
  });

  it("keeps each recorded call as it was when reused input is mutated", async () => {
    const harness = fakeHarness();
    const input = { ...ids, worktree: "/tmp/wt", charterPath: "/tmp/wt/CHARTER.md" };

    await harness.port.runCell(input);
    input.worktree = "/tmp/other";
    input.cellId = cellId("c2");
    await harness.port.runCell(input);

    expect(harness.calls).toEqual([
      { ...ids, worktree: "/tmp/wt", charterPath: "/tmp/wt/CHARTER.md" },
      { ...ids, cellId: cellId("c2"), worktree: "/tmp/other", charterPath: "/tmp/wt/CHARTER.md" },
    ]);
  });

  it("resolves PORT_FAILURE after failWith", async () => {
    const harness = fakeHarness();
    harness.failWith("boom");

    const result = await harness.port.runCell({
      ...ids,
      worktree: "/tmp/wt",
      charterPath: "/tmp/wt/CHARTER.md",
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("PORT_FAILURE");
    expect(result.error.details).toEqual({ port: "harness" });
  });
});
