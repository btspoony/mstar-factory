// Deterministic Tier-2 fixture generator: derives design-system/tokens.fixture.json
// from the DESIGN.md / DESIGN.dark.md frontmatter. No timestamps or environment input.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixturePath = join(root, "design-system/tokens.fixture.json");

function parseScalar(raw) {
  const trimmed = raw.trim();
  const quoted = /^"([^"]*)"$/.exec(trimmed) ?? /^'([^']*)'$/.exec(trimmed);
  if (quoted) return quoted[1];
  const cut = trimmed.split(/\s+#/)[0].trim();
  if (/^-?\d+(?:\.\d+)?$/.test(cut)) return Number(cut);
  if (/^(?:true|false)$/.test(cut)) return cut === "true";
  return cut;
}

// Reads the map subset of YAML frontmatter the fixture contract cares about,
// matching mstar-harness's scalar coercion so fixture strings line up with the lint.
export function parseFrontmatter(markdown) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!match) throw new Error("DESIGN frontmatter is missing");
  const lines = match[1]
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#"))
    .map((line) => ({ indent: line.length - line.trimStart().length, text: line.trim() }));

  function parseBlock(start, indent) {
    const map = {};
    let i = start;
    while (i < lines.length && lines[i].indent >= indent) {
      if (lines[i].indent > indent || lines[i].text.startsWith("-")) {
        i += 1;
        continue;
      }
      const entry = /^([^:]+):(.*)$/.exec(lines[i].text);
      if (entry === null) {
        i += 1;
        continue;
      }
      const key = String(parseScalar(entry[1]));
      const rest = entry[2].trim();
      if (rest === "") {
        if (i + 1 < lines.length && lines[i + 1].indent > indent) {
          const [child, next] = parseBlock(i + 1, lines[i + 1].indent);
          map[key] = child;
          i = next;
        } else {
          map[key] = "";
          i += 1;
        }
      } else {
        map[key] = parseScalar(rest);
        i += 1;
      }
    }
    return [map, i];
  }

  return parseBlock(0, lines[0].indent)[0];
}

function requireMap(parent, key, context) {
  const value = parent[key];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${context}.${key} must be a map`);
  }
  return value;
}

function stringMap(entries, context) {
  const out = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined || value === null || value === "" || typeof value === "object") {
      throw new Error(`${context}.${key} must be a concrete scalar`);
    }
    out[key] = String(value);
  }
  return out;
}

export function buildFixture(lightText, darkText) {
  const light = parseFrontmatter(lightText);
  const dark = parseFrontmatter(darkText);

  const typography = {};
  for (const [name, token] of Object.entries(requireMap(light, "typography", "DESIGN.md"))) {
    const props = stringMap(token, `DESIGN.md.typography.${name}`);
    for (const [suffix, prop] of [
      ["family", "fontFamily"],
      ["size", "fontSize"],
      ["weight", "fontWeight"],
      ["line", "lineHeight"],
      ["tracking", "letterSpacing"],
    ]) {
      if (props[prop] === undefined) {
        throw new Error(`DESIGN.md.typography.${name}.${prop} is missing`);
      }
      typography[`typo-${name}-${suffix}`] = props[prop];
    }
  }

  const spacing = {};
  for (const [key, value] of Object.entries(requireMap(light, "spacing", "DESIGN.md"))) {
    if (key === "base") continue;
    if (value === "" || typeof value === "object") throw new Error(`DESIGN.md.spacing.${key} must be a px length`);
    spacing[`spacing-${key}`] = String(value);
  }

  const rounded = requireMap(light, "rounded", "DESIGN.md");
  for (const key of ["sm", "md", "full"]) {
    if (rounded[key] === undefined) throw new Error(`DESIGN.md.rounded.${key} is missing`);
  }
  const geometry = requireMap(light, "geometry", "DESIGN.md");
  const controlHeights = requireMap(geometry, "controlHeights", "DESIGN.md.geometry");
  const rowHeights = requireMap(geometry, "rowHeights", "DESIGN.md.geometry");
  if (geometry.tabHeight === undefined) throw new Error("DESIGN.md.geometry.tabHeight is missing");

  return {
    themes: {
      light: {
        colors: stringMap(requireMap(light, "colors", "DESIGN.md"), "DESIGN.md.colors"),
        typography,
        spacing,
        rounded: {
          "radius-control": String(rounded.sm),
          "radius-container": String(rounded.md),
          "radius-pill": String(rounded.full),
        },
        geometry: {
          ...Object.fromEntries(
            Object.entries(stringMap(controlHeights, "DESIGN.md.geometry.controlHeights")).map(([key, value]) => [
              `control-h-${key}`,
              value,
            ]),
          ),
          ...Object.fromEntries(
            Object.entries(stringMap(rowHeights, "DESIGN.md.geometry.rowHeights")).map(([key, value]) => [
              `row-h-${key}`,
              value,
            ]),
          ),
          "tab-h": String(geometry.tabHeight),
        },
      },
      dark: {
        colors: stringMap(requireMap(dark, "colors", "DESIGN.dark.md"), "DESIGN.dark.md.colors"),
      },
    },
  };
}

export function renderFixture() {
  const fixture = buildFixture(
    readFileSync(join(root, "DESIGN.md"), "utf8"),
    readFileSync(join(root, "DESIGN.dark.md"), "utf8"),
  );
  return `${JSON.stringify(fixture, null, 2)}\n`;
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (mode === "--write") {
    writeFileSync(fixturePath, renderFixture());
    console.log("design-system/tokens.fixture.json regenerated from DESIGN.md / DESIGN.dark.md");
  } else if (mode === "--check") {
    const expected = renderFixture();
    const actual = existsSync(fixturePath) ? readFileSync(fixturePath, "utf8") : null;
    if (actual !== expected) {
      console.error(
        actual === null
          ? "design-system/tokens.fixture.json is missing; run `node design-system/sync-tokens-fixture.mjs --write`"
          : "design-system/tokens.fixture.json is stale; run `node design-system/sync-tokens-fixture.mjs --write`",
      );
      process.exit(1);
    }
    console.log("design-system/tokens.fixture.json is in sync with DESIGN.md / DESIGN.dark.md");
  } else {
    console.error("usage: node design-system/sync-tokens-fixture.mjs --write|--check");
    process.exit(2);
  }
}
