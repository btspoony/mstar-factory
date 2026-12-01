import { randomUUID } from "node:crypto";
import { ok, type Result } from "./errors.js";
import { cellId, type CellId, type FactoryId } from "./ids.js";

export type CellState =
  | "QUEUED"
  | "LANDING"
  | "READY"
  | "CELL_SETUP_FAILED"
  | "READY_TO_SHIP"
  | "SHIPPED";

export type TakeoverState = "NONE" | "ACTIVE";

export type ShipEvidence =
  | {
      readonly source: "github-api";
      readonly prUrl: string;
      readonly mergedAt: string;
      readonly mergedBy: string;
    }
  | {
      readonly source: "human-confirmation";
      readonly prUrl: string;
      readonly transcriptRef: string;
    };

export interface Cell {
  readonly id: CellId;
  readonly factoryId: FactoryId;
  readonly repoPath: string;
  readonly state: CellState;
  readonly takeover: TakeoverState;
  readonly failureReason: string | null;
  readonly shipEvidence: ShipEvidence | null;
}

export function createCell(input: { factoryId: FactoryId; repoPath: string }): Result<Cell> {
  return ok({
    id: cellId(randomUUID()),
    factoryId: input.factoryId,
    repoPath: input.repoPath,
    state: "QUEUED",
    takeover: "NONE",
    failureReason: null,
    shipEvidence: null,
  });
}
