import type { Charter } from "../domain/charter.ts";
import type { Result } from "../domain/errors.ts";
import type { CellId, FactoryId } from "../domain/ids.ts";

export interface MindcorePort {
  /** Writes a cell's charter snapshot to the factory's tenant; the adapter owns translation. */
  putCharter(input: {
    factoryId: FactoryId;
    cellId: CellId;
    charter: Charter;
  }): Promise<Result<void>>;
}
