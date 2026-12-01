import type { Charter } from "../domain/charter.js";
import type { Result } from "../domain/errors.js";
import type { CellId, FactoryId } from "../domain/ids.js";

export interface MindcorePort {
  /** Writes a cell's charter snapshot to the factory's tenant; the adapter owns translation. */
  putCharter(input: {
    factoryId: FactoryId;
    cellId: CellId;
    charter: Charter;
  }): Promise<Result<void>>;
}
