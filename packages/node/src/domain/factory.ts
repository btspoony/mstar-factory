import { randomUUID } from "node:crypto";
import { ok, type Result } from "./errors.ts";
import { factoryId, type FactoryId } from "./ids.ts";

export type FactoryRunState = "running" | "sleeping";

export interface Factory {
  readonly id: FactoryId;
  readonly name: string;
  readonly charterPath: string | null;
  readonly runState: FactoryRunState;
}

export function createFactory(input: { name: string; charterPath?: string }): Result<Factory> {
  return ok({
    id: factoryId(randomUUID()),
    name: input.name,
    charterPath: input.charterPath ?? null,
    runState: "running",
  });
}
