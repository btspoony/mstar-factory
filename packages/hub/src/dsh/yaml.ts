import { dirname } from "node:path";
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

/**
 * Parses a `--dump-config` dump: `!!js` expressions kept as data, keys sorted, this home's paths made
 * relative. A row named by a relative plugin path dumps as `file://<overlay dir>/<name>`, so the
 * overlay's own directory becomes `./` and a snapshot never carries a checkout path.
 */
export function normalizeDump(yamlText: string, dshHome: string, overlayPath?: string): NormalizedTree {
  const overlayDir = overlayPath === undefined ? undefined : dirname(overlayPath);
  return normalize(load(yamlText, { schema: SCHEMA }), dshHome.replace(/\/+$/, ""), overlayDir);
}

/** Two-space JSON with one trailing newline: the only serialized form a snapshot is stored in. */
export function serializeTree(tree: NormalizedTree): string {
  return `${JSON.stringify(tree, null, 2)}\n`;
}

function normalize(value: unknown, dshHome: string, overlayDir: string | undefined): NormalizedValue {
  if (typeof value === "string") return normalizeString(value, dshHome, overlayDir);
  if (Array.isArray(value)) return value.map((item) => normalize(item, dshHome, overlayDir));
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, NormalizedValue> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = normalize((value as Record<string, unknown>)[key], dshHome, overlayDir);
    }
    return sorted;
  }
  return value as null | boolean | number;
}

/**
 * Rewrites the isolated home wherever it appears: standalone, embedded (`prefix <home>/a`), repeated,
 * and inside dsh's `file://` form. A longer name (`<home>-other`) keeps its own path. A plugin the
 * loader resolved against the overlay's directory returns to the relative name the overlay declares.
 */
function normalizeString(value: string, dshHome: string, overlayDir: string | undefined): string {
  const relative = overlayDir === undefined ? value : value.split(`file://${overlayDir}/`).join("./");
  const home = dshHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return relative.replace(new RegExp(`(?<![\\w.-])${home}(?![\\w.-])`, "g"), "$DSH_HOME");
}

