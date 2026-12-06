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

const githubEvidence: ShipEvidence = {
  source: "github-api",
  prUrl: "https://github.com/org/repo/pull/1",
  mergedAt: "2026-01-01T00:00:00Z",
  mergedBy: "bot",
};

const humanEvidence: ShipEvidence = {
  source: "human-confirmation",
  prUrl: "https://github.com/org/repo/pull/2",
  transcriptRef: "transcript-2",
};

/**
 * Test-owned fixtures keyed exhaustively by the production unions: adding a state or
 * event to the domain fails the typecheck here until this grid gets a row/column.
 */
const fixtureByState: Readonly<Record<CellState, readonly CellState[]>> = {
  QUEUED: ["QUEUED"],
  LANDING: ["LANDING"],
  READY: ["READY"],
  CELL_SETUP_FAILED: ["CELL_SETUP_FAILED"],
  READY_TO_SHIP: ["READY_TO_SHIP"],
  SHIPPED: ["SHIPPED"],
};

const fixtureByEvent: Readonly<Record<CellEvent["type"], readonly CellEvent[]>> = {
  leaseGranted: [{ type: "leaseGranted" }],
  landed: [{ type: "landed" }],
  setupFailed: [{ type: "setupFailed", reason: "clone failed" }],
  gateCommitted: [{ type: "gateCommitted" }],
  shipEvidence: [{ type: "shipEvidence", evidence: githubEvidence }],
};

const states: readonly CellState[] = Object.values(fixtureByState).flat();
const events: readonly CellEvent[] = Object.values(fixtureByEvent).flat();

/** The plan's transition table, written out independently of the production table. */
const expectedLegalEdges: Readonly<Record<`${CellState}+${CellEvent["type"]}`, boolean>> = {
  "QUEUED+leaseGranted": true,
  "QUEUED+landed": false,
  "QUEUED+setupFailed": false,
  "QUEUED+gateCommitted": false,
  "QUEUED+shipEvidence": false,
  "LANDING+leaseGranted": false,
  "LANDING+landed": true,
  "LANDING+setupFailed": true,
  "LANDING+gateCommitted": false,
  "LANDING+shipEvidence": false,
  "READY+leaseGranted": false,
  "READY+landed": false,
  "READY+setupFailed": false,
  "READY+gateCommitted": true,
  "READY+shipEvidence": false,
  "CELL_SETUP_FAILED+leaseGranted": false,
  "CELL_SETUP_FAILED+landed": false,
  "CELL_SETUP_FAILED+setupFailed": false,
  "CELL_SETUP_FAILED+gateCommitted": false,
  "CELL_SETUP_FAILED+shipEvidence": false,
  "READY_TO_SHIP+leaseGranted": false,
  "READY_TO_SHIP+landed": false,
  "READY_TO_SHIP+setupFailed": false,
  "READY_TO_SHIP+gateCommitted": false,
  "READY_TO_SHIP+shipEvidence": true,
  "SHIPPED+leaseGranted": false,
  "SHIPPED+landed": false,
  "SHIPPED+setupFailed": false,
  "SHIPPED+gateCommitted": false,
  "SHIPPED+shipEvidence": false,
};

const legalEdgeCount = Object.values(expectedLegalEdges).filter(Boolean).length;
const refusedEdgeCount = Object.values(expectedLegalEdges).length - legalEdgeCount;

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

function runningFactory(name = "alpha") {
  const created = createFactory({ name });
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error("createFactory failed");
  return created.value;
}

describe("transition grid", () => {
  it("covers every state and event in the union exactly once", () => {
    expect(new Set(states).size).toBe(states.length);
    expect(new Set(events.map((event) => event.type)).size).toBe(events.length);
    expect(Object.keys(expectedLegalEdges)).toHaveLength(states.length * events.length);
  });

  it("accepts exactly the five legal edges", () => {
    const observedLegal: string[] = [];

    for (const state of states) {
      for (const event of events) {
        const key = `${state}+${event.type}` as const;
        const expected = expectedLegalEdges[key];
        const result = transition(cellIn(state), event);

        expect(canTransition(state, event.type), key).toBe(expected);
        expect(result.ok, key).toBe(expected);
        if (expected) observedLegal.push(key);
      }
    }

    expect(observedLegal).toHaveLength(legalEdgeCount);
    expect(observedLegal).toHaveLength(5);
  });

  it("refuses all 25 illegal edges with INVALID_TRANSITION", () => {
    let refused = 0;

    for (const state of states) {
      for (const event of events) {
        const key = `${state}+${event.type}` as const;
        if (expectedLegalEdges[key]) continue;
        refused += 1;

        const result = transition(cellIn(state), event);
        expect(result.ok, key).toBe(false);
        if (result.ok) continue;
        expect(result.error.code).toBe("INVALID_TRANSITION");
        expect(result.error.details).toMatchObject({ from: state, event: event.type });
      }
    }

    expect(refused).toBe(refusedEdgeCount);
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

  it("READY_TO_SHIP + shipEvidence ships with GitHub proof", () => {
    const result = transition(cellIn("READY_TO_SHIP"), { type: "shipEvidence", evidence: githubEvidence });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.state).toBe("SHIPPED");
    expect(result.value.shipEvidence).toEqual({
      source: "github-api",
      prUrl: "https://github.com/org/repo/pull/1",
      mergedAt: "2026-01-01T00:00:00Z",
      mergedBy: "bot",
    });
  });

  it("READY_TO_SHIP + shipEvidence ships with human confirmation", () => {
    const result = transition(cellIn("READY_TO_SHIP"), { type: "shipEvidence", evidence: humanEvidence });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.state).toBe("SHIPPED");
    expect(result.value.shipEvidence).toEqual({
      source: "human-confirmation",
      prUrl: "https://github.com/org/repo/pull/2",
      transcriptRef: "transcript-2",
    });
  });

  it("refuses ship evidence from an unknown source", () => {
    const bogus = { source: "carrier-pigeon", prUrl: "x" } as unknown as ShipEvidence;
    const result = transition(cellIn("READY_TO_SHIP"), { type: "shipEvidence", evidence: bogus });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("INVALID_TRANSITION");
    expect(result.error.details).toMatchObject({ from: "READY_TO_SHIP", event: "shipEvidence" });
  });

  it("owns GitHub proof after the caller rewrites its object", () => {
    const callerEvidence = {
      source: "github-api" as const,
      prUrl: "https://github.com/org/repo/pull/1",
      mergedAt: "2026-01-01T00:00:00Z",
      mergedBy: "bot",
    };

    const result = transition(cellIn("READY_TO_SHIP"), { type: "shipEvidence", evidence: callerEvidence });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.shipEvidence).not.toBe(callerEvidence);

    callerEvidence.prUrl = "https://github.com/org/repo/pull/999";
    callerEvidence.mergedBy = "intruder";

    expect(result.value.shipEvidence).toEqual({
      source: "github-api",
      prUrl: "https://github.com/org/repo/pull/1",
      mergedAt: "2026-01-01T00:00:00Z",
      mergedBy: "bot",
    });
  });

  it("owns human confirmation after the caller rewrites its object", () => {
    const callerEvidence = {
      source: "human-confirmation" as const,
      prUrl: "https://github.com/org/repo/pull/2",
      transcriptRef: "transcript-2",
    };

    const result = transition(cellIn("READY_TO_SHIP"), { type: "shipEvidence", evidence: callerEvidence });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.shipEvidence).not.toBe(callerEvidence);

    callerEvidence.prUrl = "https://github.com/org/repo/pull/999";
    callerEvidence.transcriptRef = "transcript-forged";

    expect(result.value.shipEvidence).toEqual({
      source: "human-confirmation",
      prUrl: "https://github.com/org/repo/pull/2",
      transcriptRef: "transcript-2",
    });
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
  it("releases an ACTIVE takeover in READY", () => {
    const result = leaveTakeover(cellIn("READY", { takeover: "ACTIVE" }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.takeover).toBe("NONE");
    expect(result.value.state).toBe("READY");
  });

  it("releases an ACTIVE takeover after the cell advanced to READY_TO_SHIP", () => {
    const advanced = transition(cellIn("READY", { takeover: "ACTIVE" }), { type: "gateCommitted" });
    expect(advanced.ok).toBe(true);
    if (!advanced.ok) return;

    const result = leaveTakeover(advanced.value);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.state).toBe("READY_TO_SHIP");
    expect(result.value.takeover).toBe("NONE");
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
  it("refuses while a QUEUED cell of the factory is pending", () => {
    const factory = runningFactory();
    const queued = cellIn("QUEUED", { id: cellId("cell-queued"), factoryId: factory.id });

    const result = requestSleep(factory, [queued], []);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("SLEEP_PRECONDITION");
    expect(result.error.details).toMatchObject({ activeCells: [queued.id], pendingIntentIds: [] });
  });

  it("refuses while pending intents exist even with no active cells", () => {
    const factory = runningFactory();

    const result = requestSleep(factory, [], [{ intentId: "intent-1" }, { intentId: "intent-2" }]);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("SLEEP_PRECONDITION");
    expect(result.error.details).toMatchObject({
      activeCells: [],
      pendingIntentIds: ["intent-1", "intent-2"],
    });
  });

  it("reports active cells and pending intents together", () => {
    const factory = runningFactory();
    const queued = cellIn("QUEUED", { id: cellId("cell-queued"), factoryId: factory.id });

    const result = requestSleep(factory, [queued], [{ intentId: "intent-1" }]);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("SLEEP_PRECONDITION");
    expect(result.error.details).toMatchObject({
      activeCells: [queued.id],
      pendingIntentIds: ["intent-1"],
    });
  });

  it("sleeps when the target factory has no active cells", () => {
    const factory = runningFactory();
    const result = requestSleep(
      factory,
      [
        cellIn("SHIPPED", { id: cellId("cell-2"), factoryId: factory.id }),
        cellIn("CELL_SETUP_FAILED", { id: cellId("cell-3"), factoryId: factory.id }),
      ],
      [],
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.runState).toBe("sleeping");
    expect(result.value.id).toBe(factory.id);
  });

  it("sleeps when only another factory owns the active cells", () => {
    const factory = runningFactory("alpha");
    const otherFactory = runningFactory("beta");
    expect(otherFactory.id).not.toBe(factory.id);

    const foreignQueued = cellIn("QUEUED", { id: cellId("cell-foreign"), factoryId: otherFactory.id });
    const ownShipped = cellIn("SHIPPED", { id: cellId("cell-own"), factoryId: factory.id });

    const result = requestSleep(factory, [foreignQueued, ownShipped], []);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.runState).toBe("sleeping");
  });

  it("reports only the target factory's active cells", () => {
    const factory = runningFactory("alpha");
    const otherFactory = runningFactory("beta");

    const foreignQueued = cellIn("QUEUED", { id: cellId("cell-foreign"), factoryId: otherFactory.id });
    const ownReady = cellIn("READY", { id: cellId("cell-own"), factoryId: factory.id });

    const result = requestSleep(factory, [foreignQueued, ownReady], []);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("SLEEP_PRECONDITION");
    expect(result.error.details).toMatchObject({ activeCells: [ownReady.id] });
  });

  it("refuses when the factory is already asleep", () => {
    const factory = runningFactory();
    const sleeping = requestSleep(factory, [], []);
    expect(sleeping.ok).toBe(true);
    if (!sleeping.ok) return;

    const result = requestSleep(sleeping.value, [], []);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("SLEEP_PRECONDITION");
  });
});

describe("untyped input", () => {
  /* A registry or config file can hand over a value that outlived the compiler's union. */
  const foreignState = "PAUSED" as unknown as CellState;
  const foreignEvent = "rebase" as unknown as CellEvent["type"];

  it("refuses an unknown state instead of throwing", () => {
    expect(canTransition(foreignState, "leaseGranted")).toBe(false);

    const result = transition(cellIn(foreignState), { type: "leaseGranted" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("INVALID_TRANSITION");
  });

  it("refuses an unknown event type", () => {
    expect(canTransition("QUEUED", foreignEvent)).toBe(false);
  });
});

describe("wake", () => {
  it("wakes a sleeping factory", () => {
    const factory = runningFactory();
    const sleeping = requestSleep(factory, [], []);
    expect(sleeping.ok).toBe(true);
    if (!sleeping.ok) return;

    const result = wake(sleeping.value);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.runState).toBe("running");
  });

  it("refuses to wake a running factory", () => {
    const factory = runningFactory();
    const result = wake(factory);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("INVALID_TRANSITION");
    expect(result.error.details).toMatchObject({ from: "running", event: "wake" });
  });
});
