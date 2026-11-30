export type FactoryId = string & { readonly __brand: "FactoryId" };
export type CellId = string & { readonly __brand: "CellId" };

export function factoryId(value: string): FactoryId {
  if (value === "") throw new Error("factoryId must not be empty");
  return value as FactoryId;
}

export function cellId(value: string): CellId {
  if (value === "") throw new Error("cellId must not be empty");
  return value as CellId;
}
