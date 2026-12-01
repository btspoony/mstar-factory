import type { NormalizedTree } from "./yaml.ts";

export interface Drift {
  /** Where the two trees differ; an array element is named by its row id when both sides have one. */
  readonly path: string;
  readonly expected: unknown;
  readonly found: unknown;
}

export interface Row {
  readonly id: string;
  readonly disabled: boolean;
  readonly name: string;
  readonly config: unknown;
}

/** Deep diff of two normalized trees: empty means the composition is identical. */
export function compareSnapshot(expected: NormalizedTree, found: NormalizedTree): Drift[] {
  return diff(expected, found, "");
}

/** The dump's row list; also accepts a snapshot document, whose `config` is that list. */
export function rowsOf(tree: NormalizedTree): Row[] {
  const list: readonly unknown[] =
    Array.isArray(tree)
      ? tree
      : tree !== null && typeof tree === "object" && "config" in tree && Array.isArray(tree.config)
        ? tree.config
        : [];
  return list.flatMap((row) => {
    if (row === null || typeof row !== "object" || !("id" in row) || typeof row.id !== "string") return [];
    return [
      {
        id: row.id,
        disabled: "disabled" in row && row.disabled === true,
        name: "name" in row && typeof row.name === "string" ? row.name : "",
        config: "config" in row ? row.config : undefined,
      },
    ];
  });
}

function diff(expected: unknown, found: unknown, path: string): Drift[] {
  if (Array.isArray(expected) && Array.isArray(found)) {
    const drift: Drift[] = [];
    for (let index = 0; index < Math.max(expected.length, found.length); index++) {
      const both = expected[index] !== undefined && found[index] !== undefined;
      const label = (both ? (rowId(expected[index]) ?? rowId(found[index])) : undefined) ?? String(index);
      drift.push(...diff(expected[index], found[index], `${path}[${label}]`));
    }
    return drift;
  }
  if (
    typeof expected === "object" &&
    expected !== null &&
    !Array.isArray(expected) &&
    typeof found === "object" &&
    found !== null &&
    !Array.isArray(found)
  ) {
    const keys = new Set([...Object.keys(expected), ...Object.keys(found)]);
    return [...keys].flatMap((key) =>
      diff(Reflect.get(expected, key), Reflect.get(found, key), path.length === 0 ? key : `${path}.${key}`),
    );
  }
  return Object.is(expected, found) ? [] : [{ path, expected, found }];
}

function rowId(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || !("id" in value)) return undefined;
  return typeof value.id === "string" ? value.id : undefined;
}
