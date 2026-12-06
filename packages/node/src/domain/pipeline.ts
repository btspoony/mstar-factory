import type { Cell, CellState, ShipEvidence } from "./cell.ts";
import { err, ok, type Result } from "./errors.ts";
import type { Factory } from "./factory.ts";
import type { CellId } from "./ids.ts";

export type CellEvent =
  | { readonly type: "leaseGranted" }
  | { readonly type: "landed" }
  | { readonly type: "setupFailed"; readonly reason: string }
  | { readonly type: "gateCommitted" }
  | { readonly type: "shipEvidence"; readonly evidence: ShipEvidence };

const legalEvents: Readonly<Record<CellState, readonly CellEvent["type"][]>> = {
  QUEUED: ["leaseGranted"],
  LANDING: ["landed", "setupFailed"],
  READY: ["gateCommitted"],
  CELL_SETUP_FAILED: [],
  READY_TO_SHIP: ["shipEvidence"],
  SHIPPED: [],
};

function refuse(from: CellState, event: CellEvent["type"]): Result<never> {
  return err("INVALID_TRANSITION", "That event is not allowed from this cell state", {
    from,
    event,
  });
}

/** All ShipEvidence fields are primitives, so a shallow copy detaches the cell's proof. */
function snapshotEvidence(evidence: ShipEvidence): ShipEvidence {
  return evidence.source === "github-api"
    ? {
        source: evidence.source,
        prUrl: evidence.prUrl,
        mergedAt: evidence.mergedAt,
        mergedBy: evidence.mergedBy,
      }
    : { source: evidence.source, prUrl: evidence.prUrl, transcriptRef: evidence.transcriptRef };
}

export function canTransition(from: CellState, eventType: CellEvent["type"]): boolean {
  return legalEvents[from]?.includes(eventType) ?? false;
}

export function transition(cell: Cell, event: CellEvent): Result<Cell> {
  if (!canTransition(cell.state, event.type)) return refuse(cell.state, event.type);

  switch (event.type) {
    case "leaseGranted":
      return ok({ ...cell, state: "LANDING" });
    case "landed":
      return ok({ ...cell, state: "READY" });
    case "setupFailed":
      return ok({ ...cell, state: "CELL_SETUP_FAILED", failureReason: event.reason });
    case "gateCommitted":
      return ok({ ...cell, state: "READY_TO_SHIP" });
    case "shipEvidence": {
      const { evidence } = event;
      if (evidence.source !== "github-api" && evidence.source !== "human-confirmation") {
        return refuse(cell.state, event.type);
      }
      return ok({ ...cell, state: "SHIPPED", shipEvidence: snapshotEvidence(evidence) });
    }
  }
}

export function isActiveCell(cell: Cell): boolean {
  return cell.state !== "CELL_SETUP_FAILED" && cell.state !== "SHIPPED";
}

function takeoverGuard(cell: Cell): Result<never> {
  return err("TAKEOVER_GUARD", "Cell cannot change takeover in its current state", {
    cellId: cell.id,
    state: cell.state,
    takeover: cell.takeover,
  });
}

export function enterTakeover(cell: Cell): Result<Cell> {
  if (cell.state !== "READY" || cell.takeover !== "NONE") return takeoverGuard(cell);
  return ok({ ...cell, takeover: "ACTIVE" });
}

export function leaveTakeover(cell: Cell): Result<Cell> {
  if (cell.takeover !== "ACTIVE") return takeoverGuard(cell);
  return ok({ ...cell, takeover: "NONE" });
}

export function requestSleep(
  factory: Factory,
  cells: readonly Cell[],
  pendingIntents: readonly { readonly intentId: string }[],
): Result<Factory> {
  const activeCells: CellId[] = [];
  for (const cell of cells) {
    if (cell.factoryId === factory.id && isActiveCell(cell)) activeCells.push(cell.id);
  }
  const pendingIntentIds = pendingIntents.map((intent) => intent.intentId);

  if (factory.runState !== "running" || activeCells.length > 0 || pendingIntentIds.length > 0) {
    return err("SLEEP_PRECONDITION", "Factory has active cells, pending intents, or is not running", {
      activeCells,
      pendingIntentIds,
    });
  }
  return ok({ ...factory, runState: "sleeping" });
}

export function wake(factory: Factory): Result<Factory> {
  if (factory.runState !== "sleeping") {
    return err("INVALID_TRANSITION", "Only a sleeping factory can wake", {
      from: factory.runState,
      event: "wake",
    });
  }
  return ok({ ...factory, runState: "running" });
}
