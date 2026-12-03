import type { Result } from "../domain/errors.ts";
import type { CellId, FactoryId } from "../domain/ids.ts";

export interface HarnessPort {
  /** Runs the agent in a landed worktree and resolves on process exit; the gate commits afterwards (A-13). */
  runCell(input: {
    factoryId: FactoryId;
    cellId: CellId;
    worktree: string;
    charterPath: string;
  }): Promise<Result<{ exitCode: number }>>;
}
