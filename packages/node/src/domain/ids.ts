export type FactoryId = string & { readonly __brand: "FactoryId" };
export type CellId = string & { readonly __brand: "CellId" };

/**
 * An id becomes a path segment (A-24: `<root>/factory/<factoryId>/<cellId>`), so anything that
 * could move that segment — a separator, `..`, a NUL — is refused at construction rather than
 * being discovered by a recursive delete later.
 */
export function validSegment(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  if (value === "") throw new Error(`${field} must not be empty`);
  if (value === "." || value === "..") throw new Error(`${field} must not be a relative path segment`);
  if (/[/\\\0]/.test(value)) throw new Error(`${field} must not contain a path separator or NUL`);
  return value;
}

export function factoryId(value: string): FactoryId {
  return validSegment(value, "factoryId") as FactoryId;
}

export function cellId(value: string): CellId {
  return validSegment(value, "cellId") as CellId;
}
