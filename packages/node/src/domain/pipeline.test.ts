import { describe, expect, it } from "vitest";
import type { Cell, CellState, ShipEvidence } from "./cell.js";
import { createFactory } from "./factory.js";
import { cellId, factoryId } from "./ids.js";
import {
  canTransition,
  enterTakeover,
  isActiveCell,
  leaveTakeover,
  requestSleep,
  transition,
  wake,
  type CellEvent,
} from "./pipeline.js";

const apiEvidence: ShipEvidence = {
  source: "github-api",
  prUrl: "https://github.com/org/repo/pull/1",
  mergedAt: "2026-01-01T00:00:00Z",
  mergedBy: "bot",
};

function cellIn(state: CellState, overrides: Partial<Cell> = {}): Cell {
  return {
    id: cellId("cell-1"),
    factoryId: factoryId("factory-1"),
    repoPath: "/repos/one",
    state,
    takeover: "NONE",
    failureReason: null,
    shipEvidence: null,
    ...overrides,
  };
}

const states: readonly CellState[] = [
  "QUEUED",
  "LANDING",
  "READY",
  "CELL_SETUP_FAILED",
  "READY_TO_SHIP",
  "SHIPPED",
];

const events: readonly CellEvent[] = [
  { type: "leaseGranted" },
  { type: "landed" },
  { type: "setupFailed", reason: "clone failed" },
  { type: "gateCommitted" },
  { type: "shipEvidence", evidence: apiEvidence },
];

describe("transition table", () => {
  it("accepts exactly the five legal edges", () => {
    for (const state of states) {
      for (const event of events) {
        const result = transition(cellIn(state), event);
        const legal = canTransition(state, event.type);
        expect(result.ok, `${state} + ${event.type}`).toBe(legal);
      }
    }

    const legalEdges = states.flatMap((state) =>
      events.filter((event) => canTransition(state, event.type)).map((event) => `${state}+${event.type}`),
    );
    expect(legalEdges).toEqual([
      "QUEUED+leaseGranted",
      "LANDING+landed",
      "LANDING+setupFailed",
      "READY+gateCommitted",
      "READY_TO_SHIP+shipEvidence",
    ]);
  });

  it("refuses all 25 illegal edges with INVALID_TRANSITION", () => {
    let refused = 0;
    for (const state of states) {
      for (const event of events) {
        if (canTransition(state, event.type)) continue;
        refused += 1;
        const result = transition(cellIn(state), event);
        expect(result.ok).toBe(false);
        if (result.ok) continue;
        expect(result.error.code).toBe("INVALID_TRANSITION");
        expect(result.error.details).toMatchObject({ from: state, event: event.type });
      }
    }
    expect(refused).toBe(25);
  });

  it("QUEUED + leaseGranted lands the cell", () => {
    const result = transition(cellIn("QUEUED"), { type: "leaseGranted" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.state).toBe("LANDING");
    expect(result.value.takeover).toBe("NONE");
  });

  it("LANDING + landed makes the cell READY", () => {
    const result = transition(cellIn("LANDING"), { type: "landed" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.state).toBe("READY");
  });

  it("LANDING + setupFailed records the reason", () => {
    const result = transition(cellIn("LANDING"), { type: "setupFailed", reason: "clone failed" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.state).toBe("CELL_SETUP_FAILED");
    expect(result.value.failureReason).toBe("clone failed");
  });

  it("READY + gateCommitted moves the cell to READY_TO_SHIP", () => {
    const result = transition(cellIn("READY"), { type: "gateCommitted" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.state).toBe("READY_TO_SHIP");
  });

  it("READY_TO_SHIP + shipEvidence records the evidence and ships", () => {
    const result = transition(cellIn("READY_TO_SHIP"), { type: "shipEvidence", evidence: apiEvidence });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.state).toBe("SHIPPED");
    expect(result.value.shipEvidence).toEqual(apiEvidence);
  });

  it("refuses ship evidence from an unknown source", () => {
    const bogus = { source: "carrier-pigeon", prUrl: "x" } as unknown as ShipEvidence;
    const result = transition(cellIn("READY_TO_SHIP"), { type: "shipEvidence", evidence: bogus });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("INVALID_TRANSITION");
    expect(result.error.details).toMatchObject({ from: "READY_TO_SHIP", event: "shipEvidence" });
  });

  it("does not mutate takeover when the state changes", () => {
    const result = transition(cellIn("READY", { takeover: "ACTIVE" }), { type: "gateCommitted" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.takeover).toBe("ACTIVE");
  });

  it("leaves the source cell untouched", () => {
    const original = cellIn("QUEUED");
    transition(original, { type: "leaseGranted" });
    expect(original.state).toBe("QUEUED");
  });
});

describe("isActiveCell", () => {
  it("counts every state except setup failure and shipment", () => {
    expect(states.filter((state) => isActiveCell(cellIn(state)))).toEqual([
      "QUEUED",
      "LANDING",
      "READY",
      "READY_TO_SHIP",
    ]);
  });
});

describe("enterTakeover", () => {
  it("activates takeover on a READY cell without touching its state", () => {
    const result = enterTakeover(cellIn("READY"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.takeover).toBe("ACTIVE");
    expect(result.value.state).toBe("READY");
  });

  it.each(["QUEUED", "LANDING", "CELL_SETUP_FAILED", "READY_TO_SHIP", "SHIPPED"] as const)(
    "refuses a %s cell",
    (state) => {
      const result = enterTakeover(cellIn(state));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe("TAKEOVER_GUARD");
      expect(result.error.details).toMatchObject({ cellId: "cell-1", state, takeover: "NONE" });
    },
  );

  it("refuses a READY cell already under takeover", () => {
    const result = enterTakeover(cellIn("READY", { takeover: "ACTIVE" }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("TAKEOVER_GUARD");
  });
});

describe("leaveTakeover", () => {
  it("releases an ACTIVE takeover", () => {
    const result = leaveTakeover(cellIn("READY", { takeover: "ACTIVE" }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.takeover).toBe("NONE");
    expect(result.value.state).toBe("READY");
  });

  it("refuses when no takeover is active", () => {
    const result = leaveTakeover(cellIn("READY"));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("TAKEOVER_GUARD");
    expect(result.error.details).toMatchObject({ cellId: "cell-1", state: "READY", takeover: "NONE" });
  });
});

describe("requestSleep", () => {
  it("refuses while a QUEUED cell is pending", () => {
    const factory = createFactory({ name: "alpha" });
    expect(factory.ok).toBe(true);
    if (!factory.ok) return;

    const queued = cellIn("QUEUED");
    const result = requestSleep(factory.value, [queued]);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("SLEEP_PRECONDITION");
    expect(result.error.details).toMatchObject({ activeCells: [queued.id] });
  });

  it("sleeps when every cell is finished or failed", () => {
    const factory = createFactory({ name: "alpha" });
    expect(factory.ok).toBe(true);
    if (!factory.ok) return;

    const result = requestSleep(factory.value, [
      cellIn("SHIPPED", { id: cellId("cell-2") }),
      cellIn("CELL_SETUP_FAILED", { id: cellId("cell-3") }),
    ]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.runState).toBe("sleeping");
    expect(result.value.id).toBe(factory.value.id);
  });

  it("refuses when the factory is already asleep", () => {
    const factory = createFactory({ name: "alpha" });
    expect(factory.ok).toBe(true);
    if (!factory.ok) return;

    const sleeping = requestSleep(factory.value, []);
    expect(sleeping.ok).toBe(true);
    if (!sleeping.ok) return;

    const result = requestSleep(sleeping.value, []);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("SLEEP_PRECONDITION");
  });
});

describe("wake", () => {
  it("wakes a sleeping factory", () => {
    const factory = createFactory({ name: "alpha" });
    expect(factory.ok).toBe(true);
    if (!factory.ok) return;

    const sleeping = requestSleep(factory.value, []);
    expect(sleeping.ok).toBe(true);
    if (!sleeping.ok) return;

    const result = wake(sleeping.value);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.runState).toBe("running");
  });

  it("refuses to wake a running factory", () => {
    const factory = createFactory({ name: "alpha" });
    expect(factory.ok).toBe(true);
    if (!factory.ok) return;

    const result = wake(factory.value);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("INVALID_TRANSITION");
    expect(result.error.details).toMatchObject({ from: "running", event: "wake" });
  });
});
