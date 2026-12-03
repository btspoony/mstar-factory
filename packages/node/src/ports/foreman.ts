import type { Result } from "../domain/errors.ts";
import type { CellId, FactoryId } from "../domain/ids.ts";

export interface ForemanPort {
  /** One foreman turn over a landed cell. Callers must not invoke it while `cell.takeover === "ACTIVE"` (A-9). */
  runTurn(input: { factoryId: FactoryId; cellId: CellId }): Promise<Result<{ turn: number }>>;
}
