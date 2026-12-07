import { JSON_SCHEMA, defineScalarTag, load } from "js-yaml";

export type NormalizedValue =
  | null
  | boolean
  | number
  | string
  | readonly NormalizedValue[]
  | { readonly [key: string]: NormalizedValue };

/** A normalized `--dump-config` tree, or a snapshot document wrapping one. */
export type NormalizedTree = NormalizedValue;

/** A `!!js` scalar survives normalization as data, so a snapshot never loses an expression. */
const JS_EXPRESSION = defineScalarTag<{ readonly __jsExpr: string }>("tag:yaml.org,2002:js", {
  resolve: (source) => ({ __jsExpr: source }),
  identify: () => false,
});

const SCHEMA = JSON_SCHEMA.withTags(JS_EXPRESSION);

/** Parses a profile overlay with the same `!!js` schema; throws when the YAML is missing or invalid. */
export function loadOverlay(yamlText: string): NormalizedValue {
  // js-yaml has no generic result type; the schema above fixes the parsed shape.
  return load(yamlText, { schema: SCHEMA }) as NormalizedValue;
}

/** Parses a `--dump-config` dump: `!!js` expressions kept as data, keys sorted, this home's paths made relative. */
export function normalizeDump(yamlText: string, dshHome: string): NormalizedTree {
  return normalize(load(yamlText, { schema: SCHEMA }), dshHome.replace(/\/+$/, ""));
}

/** Two-space JSON with one trailing newline: the only serialized form a snapshot is stored in. */
export function serializeTree(tree: NormalizedTree): string {
  return `${JSON.stringify(tree, null, 2)}\n`;
}

function normalize(value: unknown, dshHome: string): NormalizedValue {
  if (typeof value === "string") return normalizeString(value, dshHome);
  if (Array.isArray(value)) return value.map((item) => normalize(item, dshHome));
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, NormalizedValue> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = normalize((value as Record<string, unknown>)[key], dshHome);
    }
    return sorted;
  }
  return value as null | boolean | number;
}

/**
 * Rewrites the isolated home wherever it appears: standalone, embedded (`prefix <home>/a`), repeated,
 * and inside dsh's `file://` form. A longer name (`<home>-other`) keeps its own path.
 */
function normalizeString(value: string, dshHome: string): string {
  const home = dshHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return value.replace(new RegExp(`(?<![\\w.-])${home}(?![\\w.-])`, "g"), "$DSH_HOME");
}

