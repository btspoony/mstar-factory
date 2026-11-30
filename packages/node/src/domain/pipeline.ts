import type { Cell, CellState, ShipEvidence } from "./cell.js";
import { err, ok, type Result } from "./errors.js";
import type { Factory } from "./factory.js";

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
  return err("INVALID_TRANSITION", `Cannot apply ${event} to a cell in ${from}`, { from, event });
}

export function canTransition(from: CellState, eventType: CellEvent["type"]): boolean {
  return legalEvents[from].includes(eventType);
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
      return ok({ ...cell, state: "SHIPPED", shipEvidence: evidence });
    }
  }
}

export function isActiveCell(cell: Cell): boolean {
  return cell.state !== "CELL_SETUP_FAILED" && cell.state !== "SHIPPED";
}

function takeoverGuard(cell: Cell): Result<never> {
  return err("TAKEOVER_GUARD", `Cell ${cell.id} cannot change takeover`, {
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

export function requestSleep(factory: Factory, cells: readonly Cell[]): Result<Factory> {
  const activeCells = cells.filter(isActiveCell).map((cell) => cell.id);
  if (factory.runState !== "running" || activeCells.length > 0) {
    return err("SLEEP_PRECONDITION", `Factory ${factory.id} cannot sleep`, { activeCells });
  }
  return ok({ ...factory, runState: "sleeping" });
}

export function wake(factory: Factory): Result<Factory> {
  if (factory.runState !== "sleeping") {
    return err("INVALID_TRANSITION", `Cannot wake a factory in ${factory.runState}`, {
      from: factory.runState,
      event: "wake",
    });
  }
  return ok({ ...factory, runState: "running" });
}
