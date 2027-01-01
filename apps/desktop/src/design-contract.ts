/** The design contract of the NSH console: the runtime `theme.json`, the
 * tokens its TSX names, and `DESIGN.md`/`DESIGN.dark.md` must agree. The DOM
 * baseline and its parity comparator are gone; this is the one gate. */

interface Theme {
  readonly cssVars: {
    readonly theme?: Readonly<Record<string, string | number>>;
    readonly light?: Readonly<Record<string, string | number>>;
    readonly dark?: Readonly<Record<string, string | number>>;
  };
}

interface TypeToken {
  readonly fontFamily?: string;
  readonly fontSize?: string;
}

interface DesignDoc {
  readonly colors: Readonly<Record<string, string>>;
  readonly typography: Readonly<Record<string, TypeToken>>;
  readonly rounded: Readonly<Record<string, string>>;
  readonly scalars: Readonly<Record<string, string>>;
}

/** Semantic color token names shared by DESIGN `colors:` and `cssVars.light`/`dark`.
 * Names avoid Tailwind's own palette so runtime tokens win over it. */
export const COLOR_TOKENS = [
  "canvas-bg",
  "chrome-bg",
  "surface",
  "surface-raised",
  "surface-hover",
  "code-bg",
  "bubble",
  "edge",
  "edge-strong",
  "ink-faint",
  "ink-dim",
  "ink",
  "accent",
  "warn",
  "danger",
  "focus",
  "positive",
  "primary-ink",
  "zone-bg",
  "zone-local",
] as const;

interface ScalarToken {
  readonly token: string;
  readonly group: "typography" | "rounded" | "scalars";
  readonly name: string;
  readonly key?: "fontFamily" | "fontSize";
}

export const SCALAR_TOKENS: readonly ScalarToken[] = [
  { token: "font-sans", group: "typography", name: "copy-15", key: "fontFamily" },
  { token: "text-copy", group: "typography", name: "copy-15", key: "fontSize" },
  { token: "text-title", group: "typography", name: "title-18", key: "fontSize" },
  { token: "text-ui", group: "typography", name: "ui-13", key: "fontSize" },
  { token: "text-heading", group: "typography", name: "heading-15", key: "fontSize" },
  { token: "text-label", group: "typography", name: "label-12", key: "fontSize" },
  { token: "radius-xs", group: "scalars", name: "radius-xs" },
  { token: "radius-sm", group: "rounded", name: "sm" },
  { token: "radius-md", group: "rounded", name: "md" },
  { token: "radius-lg", group: "scalars", name: "radius-lg" },
  { token: "radius-full", group: "rounded", name: "full" },
];

interface ContractInput {
  readonly theme: Theme;
  readonly designLight: DesignDoc;
  readonly designDark: DesignDoc;
  readonly sources: readonly { readonly path: string; readonly text: string }[];
  readonly rawColorExemptPaths?: ReadonlySet<string>;
}

interface ContractReport {
  readonly colors: number;
  readonly values: number;
  readonly tokens: number;
  readonly references: number;
  readonly differences: readonly string[];
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    if ((first === '"' || first === "'") && trimmed.endsWith(first)) return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Reads the YAML frontmatter the DESIGN documents keep their tokens in. */
export function parseDesign(markdown: string): DesignDoc {
  const front = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
  const colors: Record<string, string> = {};
  const typography: Record<string, TypeToken> = {};
  const rounded: Record<string, string> = {};
  const scalars: Record<string, string> = {};
  let section = "";
  let typeName = "";
  for (const line of front.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const text = line.trim();
    if (indent === 0) {
      section = text.match(/^([a-z-]+):/)?.[1] ?? "";
      typeName = "";
      continue;
    }
    if (indent === 2) {
      const match = text.match(/^([\w-]+):\s*(.*)$/);
      if (!match) continue;
      const [, name, value] = match;
      if (section === "colors" && value) colors[name] = unquote(value);
      else if (section === "rounded" && value) rounded[name] = unquote(value);
      else if (section === "scalars" && value) scalars[name] = unquote(value);
      else if (section === "typography") {
        typeName = name;
        typography[name] = {};
      }
      continue;
    }
    const match = indent >= 4 ? text.match(/^(fontFamily|fontSize):\s*(.*)$/) : null;
    if (match && section === "typography" && typeName) {
      const [, key, value] = match;
      typography[typeName] = { ...typography[typeName], [key]: unquote(value) };
    }
  }
  return { colors, typography, rounded, scalars };
}

function scalarValue(doc: DesignDoc, spec: ScalarToken): string | undefined {
  if (spec.group === "rounded") return doc.rounded[spec.name];
  if (spec.group === "scalars") return doc.scalars[spec.name];
  return spec.key ? doc.typography[spec.name]?.[spec.key] : undefined;
}

export function checkDesignContract(input: ContractInput): ContractReport {
  const differences: string[] = [];
  const { theme, designLight, designDark } = input;
  const light = theme.cssVars.light ?? {};
  const dark = theme.cssVars.dark ?? {};
  const runtimeColors: ReadonlySet<string> = new Set(COLOR_TOKENS);
  const scalarTokens: ReadonlySet<string> = new Set(SCALAR_TOKENS.map((spec) => spec.token));
  let colors = 0;
  let values = 0;

  for (const token of COLOR_TOKENS) {
    colors += 1;
    const pairs = [
      ["light", designLight.colors[token], light[token]],
      ["dark", designDark.colors[token], dark[token]],
    ] as const;
    for (const [appearance, expected, actual] of pairs) {
      if (!expected) {
        differences.push(`DESIGN${appearance === "light" ? ".md" : ".dark.md"} color ${token} is missing`);
        continue;
      }
      values += 1;
      if (String(actual ?? "").toLowerCase() !== expected.toLowerCase()) {
        differences.push(
          `theme ${appearance} ${token} is ${actual ?? "missing"}, DESIGN ${token} is ${expected}`,
        );
      }
    }
  }
  for (const name of new Set([...Object.keys(light), ...Object.keys(dark)])) {
    if (!(name in light)) differences.push(`theme light is missing color ${name}`);
    if (!(name in dark)) differences.push(`theme dark is missing color ${name}`);
  }
  for (const name of Object.keys(light)) {
    if (!runtimeColors.has(name)) differences.push(`theme light color ${name} is not a DESIGN token`);
  }
  for (const name of Object.keys(dark)) {
    if (!runtimeColors.has(name)) differences.push(`theme dark color ${name} is not a DESIGN token`);
  }
  for (const [file, doc] of [
    ["DESIGN.md", designLight],
    ["DESIGN.dark.md", designDark],
  ] as const) {
    for (const name of Object.keys(doc.colors)) {
      if (!runtimeColors.has(name)) {
        differences.push(`${file} color ${name} has no runtime token`);
      }
    }
  }

  let tokens = 0;
  const themeScalars = theme.cssVars.theme ?? {};
  for (const spec of SCALAR_TOKENS) {
    tokens += 1;
    const expected = scalarValue(designLight, spec);
    const actual = themeScalars[spec.token];
    if (expected === undefined) {
      differences.push(`DESIGN.md token ${spec.group}.${spec.name} is missing`);
    } else if (String(actual ?? "") !== expected) {
      differences.push(`theme token ${spec.token} is ${actual ?? "missing"}, DESIGN has ${expected}`);
    }
    const darkExpected = scalarValue(designDark, spec);
    if (darkExpected === undefined) {
      differences.push(`DESIGN.dark.md token ${spec.group}.${spec.name} is missing`);
    } else if (darkExpected !== expected) {
      differences.push(
        `DESIGN.dark.md token ${spec.group}.${spec.name} is ${darkExpected}, DESIGN.md has ${expected}`,
      );
    }
  }

  const used: Set<string> = new Set();
  let references = 0;
  const NON_COLOR_UTILITY =
    /^(?:text-(?:sm|md|lg|xl|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|clip|ellipsis)|bg-(?:fixed|local|scroll|cover|contain|auto|none|no-repeat|repeat|repeat-x|repeat-y|clip-[a-z]+|origin-[a-z]+|linear-[a-z-]+|radial-[a-z-]+|conic-[a-z-]+)|border-(?:solid|dashed|dotted|double|hidden|none|collapse|separate|[xytrblse])|ring-(?:inset|offset-\d+))$/;
  for (const source of input.sources) {
    if (source.text.includes("font-sans")) {
      used.add("font-sans");
      references += 1;
    }
    if (!input.rawColorExemptPaths?.has(source.path)) {
      for (const match of source.text.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
        differences.push(`raw color ${match[0]} in ${source.path}`);
      }
    }
    for (const match of source.text.matchAll(/(?<![\w-])(?:bg|text|border|ring|from|via|to)-([a-z][a-z0-9-]*)/g)) {
      if (runtimeColors.has(match[1])) {
        used.add(match[1]);
        references += 1;
      } else if (!NON_COLOR_UTILITY.test(match[0])) {
        differences.push(`unmatched color utility ${match[0]} in ${source.path}`);
      }
    }
    for (const match of source.text.matchAll(/--([a-z][a-z0-9-]*)/g)) {
      if (!scalarTokens.has(match[1]) && !runtimeColors.has(match[1])) {
        differences.push(`unknown runtime token --${match[1]} in ${source.path}`);
        continue;
      }
      used.add(match[1]);
      references += 1;
    }
    for (const match of source.text.matchAll(/\btoken\(\s*["']([a-z][a-z0-9-]*)["']\s*\)/g)) {
      if (runtimeColors.has(match[1])) {
        used.add(match[1]);
        references += 1;
      }
    }
  }
  for (const color of COLOR_TOKENS) {
    if (!used.has(color)) differences.push(`runtime color token --${color} is not used`);
  }
  for (const spec of SCALAR_TOKENS) {
    if (!used.has(spec.token)) differences.push(`runtime token --${spec.token} is not named by a class`);
  }

  return { colors, values, tokens, references, differences };
}

export function formatReport(report: ContractReport): string {
  return [
    `design contract: ${report.colors} colors x 2 appearances (${report.values} values)`,
    `${report.tokens} scalar tokens`,
    `${report.references} TSX token references`,
    `${report.differences.length} differences`,
  ].join(", ");
}
