import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  COLOR_TOKENS,
  SCALAR_TOKENS,
  checkDesignContract,
  formatReport,
  parseDesign,
} from "./design-contract.ts";

const app = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (path) => readFileSync(join(app, path), "utf8");
// Pixel-art TSX exemption: raw hex literals are allowed only for palette artwork.
// Related pixel-art `.ts` modules (`src/components/pet-skin.ts`, `src/components/worker-art.ts`)
// are outside the `.tsx` component scan.
const PIXEL_ART_RAW_COLOR_EXEMPT = new Set(["src/components/FactoryScene.tsx"]);
function collectProductionTsx(dir, prefix = "") {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectProductionTsx(full, rel));
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".tsx") &&
      !entry.name.endsWith(".test.tsx") &&
      !entry.name.endsWith(".test-entry.tsx")
    ) {
      results.push(rel);
    }
  }
  return results.sort();
}
const PRODUCTION_TSX_PATHS = [
  "App.tsx",
  ...collectProductionTsx(join(app, "src"), "src"),
];
const sources = () => PRODUCTION_TSX_PATHS.map((path) => ({ path, text: read(path) }));
const sourceByPath = (path) => {
  const found = sources().find((entry) => entry.path === path);
  assert.ok(found, `missing production source ${path}`);
  return found;
};
const manifest = () => JSON.parse(read("nsh.json"));
const loadTheme = (path) => JSON.parse(readFileSync(resolve(app, path), "utf8"));
const designLight = () => parseDesign(read("../../DESIGN.md"));
const designDark = () => parseDesign(read("../../DESIGN.dark.md"));
const hasDifference = (report, fragment) => report.differences.some((difference) => difference.includes(fragment));
const FORBIDDEN_COMPAT_REEXPORTS = new Set(["DecorativeGlyph", "MiniIcon", "engineIcon"]);
// Parses every export form (declarations, brace clauses, star re-exports, default) so a boundary
// guard cannot pass vacuously when a module switches export syntax.
function exportedSymbols(source) {
  const starReexports = [...source.matchAll(/^\s*export\s+\*\s*(?:as\s+[\w$]+\s*)?from\s*["']([^"']+)["']/gm)].map((match) => match[1]);
  const exported = [];
  const referenced = [];
  for (const match of source.matchAll(/^\s*export\s*\{([^}]*)\}/gm)) {
    for (const raw of match[1].split(",")) {
      const spec = raw.trim().replace(/^type\s+/, "");
      if (!spec) continue;
      const parts = spec.split(/\s+as\s+/).map((part) => part.trim());
      referenced.push(...parts);
      exported.push(parts[parts.length - 1]);
    }
  }
  for (const match of source.matchAll(/^\s*export\s+(?:async\s+)?(?:function|const|let|var|class|interface|type|enum)\s+([\w$]+)/gm)) {
    exported.push(match[1]);
  }
  if (/^\s*export\s+default\b/m.test(source)) exported.push("default");
  return { starReexports, exported: [...new Set(exported)], referenced };
}
function exportBoundaryViolations(source, expected) {
  const { starReexports, exported, referenced } = exportedSymbols(source);
  const violations = [];
  for (const specifier of starReexports) {
    violations.push(`export * from "${specifier}" is a star re-export`);
  }
  for (const name of referenced) {
    if (FORBIDDEN_COMPAT_REEXPORTS.has(name)) {
      violations.push(`re-exports forbidden symbol ${name}`);
    }
  }
  const expectedNames = [...expected].sort();
  const actualNames = [...exported].sort();
  if (JSON.stringify(actualNames) !== JSON.stringify(expectedNames)) {
    violations.push(`exported symbols are [${actualNames.join(", ")}], expected [${expectedNames.join(", ")}]`);
  }
  return violations;
}
const reportWith = ({
  config = manifest(),
  theme = loadTheme(config.theme),
  designDark: dark = designDark(),
  source = sources(),
  rawColorExemptPaths = PIXEL_ART_RAW_COLOR_EXEMPT,
} = {}) => checkDesignContract({ theme, designLight: designLight(), designDark: dark, sources: source, rawColorExemptPaths });
const parseHexColor = (hex) => {
  assert.match(hex, /^#[0-9a-f]{6}([0-9a-f]{2})?$/i, `invalid color ${hex}`);
  const channel = (start) => parseInt(hex.slice(start, start + 2), 16);
  return { r: channel(1), g: channel(3), b: channel(5), a: hex.length === 9 ? channel(7) / 255 : 1 };
};
const compositeOver = (foreground, background) => {
  const top = parseHexColor(foreground);
  const bottom = parseHexColor(background);
  assert.equal(bottom.a, 1, `background ${background} must be opaque`);
  const blend = (near, far) => Math.round(near * top.a + far * (1 - top.a));
  return { r: blend(top.r, bottom.r), g: blend(top.g, bottom.g), b: blend(top.b, bottom.b), a: 1 };
};
const relativeLuminance = ({ r, g, b }) => {
  const linear = (value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };
  return linear(r) * 0.2126 + linear(g) * 0.7152 + linear(b) * 0.0722;
};
const contrastRatio = (foreground, background) => {
  assert.equal(foreground.a, 1, `contrast foreground must be opaque, got alpha ${foreground.a}`);
  assert.equal(background.a, 1, `contrast background must be opaque, got alpha ${background.a}`);
  const values = [relativeLuminance(foreground), relativeLuminance(background)].sort((a, b) => a - b);
  return (values[1] + 0.05) / (values[0] + 0.05);
};

function checkManifest(config) {
  assert.equal(config.appearance, "dark", "nsh.json appearance must start dark");
  return reportWith({ config });
}

test("the packaged manifest keeps the fixed dark appearance, the regular Dock and a branded icon", () => {
  const config = manifest();
  assert.equal(config.appearance, "dark");
  assert.equal(config.macos.activationPolicy, "regular");
  assert.equal(config.icon, "assets/app-icon.png");
  assert.ok(existsSync(join(app, config.icon)), `${config.icon} ships with the app`);
});

test("the runtime theme, the hull's token usage and both DESIGN files agree", () => {
  const report = checkManifest(manifest());
  console.log(`${formatReport(report)}, ${PRODUCTION_TSX_PATHS.length} production TSX files`);
  assert.deepEqual(report.differences, []);
  assert.equal(report.colors, COLOR_TOKENS.length);
  assert.equal(report.values, COLOR_TOKENS.length * 2);
  assert.equal(report.tokens, SCALAR_TOKENS.length);
  assert.ok(report.references >= report.colors + report.tokens);
});

test("auto-discovery covers >= 23 production TSX files and scopes raw-color exemptions strictly", () => {
  assert.ok(
    PRODUCTION_TSX_PATHS.length >= 23,
    `expected >= 23 production TSX files, got ${PRODUCTION_TSX_PATHS.length}`,
  );
  for (const required of [
    "App.tsx",
    "src/components/HubAssistantPanel.tsx",
    "src/components/L2DecisionCard.tsx",
    "src/openui/OpenUISurfaceRenderer.tsx",
    "src/openui/presets.tsx",
  ]) {
    assert.ok(PRODUCTION_TSX_PATHS.includes(required), `auto-discovery must include ${required}`);
  }
  const nonExemptRawHex = reportWith({
    source: [
      ...sources(),
      { path: "src/components/NonExemptSample.tsx", text: "const bad = '#abcdef';" },
    ],
  });
  assert.ok(hasDifference(nonExemptRawHex, "raw color #abcdef in src/components/NonExemptSample.tsx"));

  const exemptRawHex = reportWith({
    source: [
      ...sources().filter((entry) => entry.path !== "src/components/FactoryScene.tsx"),
      {
        path: "src/components/FactoryScene.tsx",
        text: `${sourceByPath("src/components/FactoryScene.tsx").text}\n// #123456`,
      },
    ],
  });
  assert.equal(hasDifference(exemptRawHex, "raw color #123456"), false);

  const exemptBadUtility = reportWith({
    source: [
      ...sources().filter((entry) => entry.path !== "src/components/FactoryScene.tsx"),
      {
        path: "src/components/FactoryScene.tsx",
        text: `${sourceByPath("src/components/FactoryScene.tsx").text}\n<View class="bg-red-500" />`,
      },
    ],
  });
  assert.ok(hasDifference(exemptBadUtility, "unmatched color utility bg-red-500 in src/components/FactoryScene.tsx"));
});

test("the system-only appearance and a different configured theme are checked", () => {
  const config = manifest();
  assert.throws(() => checkManifest({ ...config, appearance: "system" }), /appearance/);
  const directory = mkdtempSync(join(tmpdir(), "nsh-theme-"));
  try {
    const alternate = join(directory, "theme.json");
    const theme = loadTheme(config.theme);
    theme.cssVars.light.surface = "#000000";
    writeFileSync(alternate, JSON.stringify(theme));
    const report = checkManifest({ ...config, theme: alternate });
    assert.ok(hasDifference(report, "theme light surface is #000000"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("rendered Settings and ReadinessHull status and update-error badges meet normal-text contrast in both themes", () => {
  const theme = loadTheme(manifest().theme);
  for (const path of ["src/components/HubSettingsView.tsx", "src/components/ReadinessHull.tsx"]) {
    const source = sourceByPath(path).text;
    for (const id of ["hub-state", "update-error"]) {
      const section = source.match(new RegExp(`<View class="([^"]*bg-[^"]*)">\\s*<Text testID="${id}" class="([^"]*)"`));
      assert.ok(section, `missing rendered colors for ${id} in ${path}`);
      const background = section[1].match(/\bbg-([\w-]+)/)?.[1];
      const foreground = section[2].match(/(?:^|\s)text-([a-z][\w-]*)/)?.[1];
      assert.ok(background && foreground, `missing token for ${id} in ${path}`);
      for (const appearance of ["light", "dark"]) {
        const colors = theme.cssVars[appearance];
        const ratio = contrastRatio(parseHexColor(colors[foreground]), parseHexColor(colors[background]));
        assert.ok(ratio >= 4.5, `${id} ${path} ${appearance}: ${ratio.toFixed(2)}:1`);
      }
    }
  }
});

test("every text token meets WCAG AA normal-text contrast on every surface in both themes", () => {
  const theme = loadTheme(manifest().theme);
  const foregrounds = ["ink", "ink-dim", "ink-faint"];
  const solidBackgrounds = ["canvas-bg", "chrome-bg", "surface", "surface-raised", "surface-hover", "code-bg", "bubble"];
  const compositedBackgrounds = ["zone-bg", "zone-local"];
  for (const appearance of ["light", "dark"]) {
    const colors = theme.cssVars[appearance];
    for (const foreground of foregrounds) {
      const foregroundColor = parseHexColor(colors[foreground]);
      for (const background of solidBackgrounds) {
        const ratio = contrastRatio(foregroundColor, parseHexColor(colors[background]));
        assert.ok(ratio >= 4.5, `${appearance} ${foreground} on ${background}: ${ratio.toFixed(2)}:1`);
      }
      for (const background of compositedBackgrounds) {
        const ratio = contrastRatio(foregroundColor, compositeOver(colors[background], colors["canvas-bg"]));
        assert.ok(ratio >= 4.5, `${appearance} ${foreground} on ${background} over canvas-bg: ${ratio.toFixed(2)}:1`);
      }
    }
  }
});

test("contrastRatio rejects translucent colors instead of silently ignoring alpha", () => {
  assert.throws(
    () => contrastRatio(parseHexColor("#ffffff80"), parseHexColor("#000000")),
    /contrast foreground must be opaque/,
  );
  assert.throws(
    () => contrastRatio(parseHexColor("#ffffff"), parseHexColor("#ffffff80")),
    /contrast background must be opaque/,
  );
});

test("a drifted value, an unknown token and a raw color are differences", () => {
  const theme = loadTheme("theme.json");
  theme.cssVars.dark.surface = "#000000";
  const hull = sourceByPath("src/components/ReadinessHull.tsx").text.replace(/text-positive/g, "text-carbon-drift");
  const report = reportWith({
    theme,
    source: [{ path: "src/components/ReadinessHull.tsx", text: `${hull}\n// #ffffff` }],
  });
  assert.ok(hasDifference(report, "theme dark surface is #000000"));
  assert.ok(hasDifference(report, "unmatched color utility text-carbon-drift"));
  assert.ok(hasDifference(report, "raw color #ffffff"));
});

test("the Obsidian Carbon dark palette and paired light tokens match OD-D", () => {
  const expectedDark = {
    "canvas-bg": "#090a0d", "chrome-bg": "#0d0e12", surface: "#121318",
    "surface-raised": "#171920", "surface-hover": "#1f222b", "code-bg": "#0e1015",
    edge: "#22252d", "edge-strong": "#313540", ink: "#f2f4f7",
    "ink-dim": "#b4b9c4", "ink-faint": "#858b9a", accent: "#a9d5ff",
    "primary-ink": "#0c1829", "zone-bg": "#101116e0", "zone-local": "#14161cf0",
    warn: "#ffcb93", danger: "#ff9c9c", focus: "#ffcb91", positive: "#90e1c5",
  };
  const theme = loadTheme(manifest().theme);
  for (const [token, value] of Object.entries(expectedDark)) {
    assert.equal(theme.cssVars.dark[token], value, `dark ${token}`);
  }
  const expectedTokens = [...COLOR_TOKENS].sort();
  for (const appearance of ["light", "dark"]) {
    assert.deepEqual(Object.keys(theme.cssVars[appearance]).sort(), expectedTokens);
  }
  const light = designLight();
  const dark = designDark();
  for (const token of COLOR_TOKENS) {
    assert.equal(dark.colors[token], theme.cssVars.dark[token], `DESIGN.dark ${token}`);
    assert.equal(light.colors[token], theme.cssVars.light[token], `DESIGN.md ${token}`);
  }
});

test("new Obsidian Carbon tokens reject drift in theme.json and either DESIGN file", () => {
  const theme = loadTheme(manifest().theme);
  theme.cssVars.dark["surface-hover"] = "#223950";
  theme.cssVars.light["code-bg"] = "#11243d";
  const themeDrift = reportWith({ theme });
  assert.ok(hasDifference(themeDrift, "theme dark surface-hover is #223950"));
  assert.ok(hasDifference(themeDrift, "theme light code-bg is #11243d"));

  const dark = designDark();
  dark.colors["zone-bg"] = "#00000080";
  const darkDocDrift = reportWith({ designDark: dark });
  assert.ok(hasDifference(darkDocDrift, "theme dark zone-bg is #101116e0, DESIGN zone-bg is #00000080"));
});

test("new Obsidian Carbon color utilities and CSS variables are recognized", () => {
  const base = sourceByPath("src/components/ReadinessHull.tsx").text;
  const sample = {
    path: "src/components/ObsidianConsumer.tsx",
    text: `${base}\n<View class="bg-canvas-bg bg-chrome-bg bg-code-bg bg-surface-hover text-ink border-edge-strong" style="background: var(--zone-bg); fill: var(--zone-local)" />\n`,
  };
  const report = reportWith({ source: [...sources(), sample] });
  assert.deepEqual(report.differences, []);

  const unknownVar = reportWith({
    source: [...sources(), { path: "src/components/BadVar.tsx", text: `${base}\n// var(--blue-wash)\n` }],
  });
  assert.ok(hasDifference(unknownVar, "unknown runtime token --blue-wash"));
});

test("an unmatched color utility is rejected while non-color utilities pass", () => {
  const hull = sourceByPath("src/components/ReadinessHull.tsx").text.replace('class="flex-1', 'class="bg-red-500 text-sm ring-2 bg-cover flex-1');
  const report = reportWith({ source: [{ path: "src/components/ReadinessHull.tsx", text: hull }] });
  assert.ok(hasDifference(report, "unmatched color utility bg-red-500"));
  assert.ok(!hasDifference(report, "text-sm"));
  assert.ok(!hasDifference(report, "ring-2"));
  assert.ok(!hasDifference(report, "bg-cover"));
});

test("token() calls count as color usage and unused color tokens fail closed", () => {
  const report = reportWith({
    source: [{ path: "src/components/TokenConsumer.tsx", text: `token("zone-bg") token('accent')` }],
  });
  assert.ok(!hasDifference(report, "--zone-bg is not used"));
  assert.ok(!hasDifference(report, "--accent is not used"));
  assert.ok(hasDifference(report, "--canvas-bg is not used"));
});

test("a color present in one appearance only is a difference in both directions", () => {
  const theme = loadTheme("theme.json");
  theme.cssVars.dark.surface = "#17181c";
  theme.cssVars.dark.extra = "#123456";
  const extra = reportWith({ theme });
  assert.ok(hasDifference(extra, "theme dark color extra"));
  assert.ok(hasDifference(extra, "theme light is missing color extra"));

  delete theme.cssVars.dark.ink;
  const missing = reportWith({ theme });
  assert.ok(hasDifference(missing, "theme dark is missing color ink"));
});

test("an extra color in DESIGN.dark.md alone is a difference", () => {
  const dark = designDark();
  dark.colors.extra = "#123456";
  const report = reportWith({ designDark: dark });
  assert.ok(hasDifference(report, "DESIGN.dark.md color extra has no runtime token"));
});

test("a scalar missing from DESIGN.dark.md is a difference", () => {
  const dark = designDark();
  delete dark.rounded.sm;
  const report = reportWith({ designDark: dark });
  assert.ok(hasDifference(report, "DESIGN.dark.md token rounded.sm is missing"));
});

test("the hierarchy scalars text-title, text-ui and radius-xs match theme.json and both DESIGN files", () => {
  const theme = loadTheme("theme.json");
  assert.equal(theme.cssVars.theme["text-title"], "18px");
  assert.equal(theme.cssVars.theme["text-ui"], "13px");
  assert.equal(theme.cssVars.theme["radius-xs"], "8px");
  for (const [doc, file] of [
    [designLight(), "DESIGN.md"],
    [designDark(), "DESIGN.dark.md"],
  ]) {
    assert.equal(doc.typography["title-18"].fontSize, "18px", `${file} title-18`);
    assert.equal(doc.typography["ui-13"].fontSize, "13px", `${file} ui-13`);
    assert.equal(doc.scalars["text-title"], "18px", `${file} scalars.text-title`);
    assert.equal(doc.scalars["text-ui"], "13px", `${file} scalars.text-ui`);
    assert.equal(doc.scalars["radius-xs"], "8px", `${file} scalars.radius-xs`);
    assert.equal(doc.scalars["radius-lg"], "22px", `${file} scalars.radius-lg`);
  }
  const specs = Object.fromEntries(SCALAR_TOKENS.map((spec) => [spec.token, spec]));
  assert.deepEqual(specs["text-title"], { token: "text-title", group: "typography", name: "title-18", key: "fontSize" });
  assert.deepEqual(specs["text-ui"], { token: "text-ui", group: "typography", name: "ui-13", key: "fontSize" });
  assert.deepEqual(specs["radius-xs"], { token: "radius-xs", group: "scalars", name: "radius-xs" });
  assert.deepEqual(specs["radius-lg"], { token: "radius-lg", group: "scalars", name: "radius-lg" });
});

test("a scalars-map token rejects DESIGN drift and a missing dark declaration", () => {
  const drift = designDark();
  drift.scalars["radius-xs"] = "10px";
  assert.ok(hasDifference(reportWith({ designDark: drift }), "DESIGN.dark.md token scalars.radius-xs is 10px"));

  const missing = designDark();
  delete missing.scalars["radius-xs"];
  assert.ok(hasDifference(reportWith({ designDark: missing }), "DESIGN.dark.md token scalars.radius-xs is missing"));
});

test("the three hierarchy scalars are referenced by OnboardingView and fail closed when unused", () => {
  const onboarding = sourceByPath("src/components/OnboardingView.tsx").text;
  for (const shorthand of [
    "text-(length:--text-title)",
    "text-(length:--text-ui)",
    "rounded-(--radius-xs)",
  ]) {
    assert.ok(onboarding.includes(shorthand), `OnboardingView must reference ${shorthand}`);
  }
  // Every production source drops --text-title, so the runtime token is genuinely unnamed.
  const source = sources().map((entry) => ({
    path: entry.path,
    text: entry.text.replaceAll("--text-title", "--text-heading"),
  }));
  const report = reportWith({ source });
  assert.ok(hasDifference(report, "runtime token --text-title is not named by a class"));
});

test("component modules keep a one-way boundary: primitives import only nsh, switcher never imports onboarding, onboarding drops compat re-exports", () => {
  const importSpecifiers = (path) => {
    const matches = [...sourceByPath(path).text.matchAll(/^\s*import(?:\s+[^;]*?\sfrom)?\s+["']([^"']+)["']/gm)];
    assert.ok(matches.length > 0, `${path} must declare imports`);
    return matches.map((match) => match[1]);
  };

  const primitives = importSpecifiers("src/components/ui-primitives.tsx");
  for (const specifier of primitives) {
    assert.ok(
      specifier === "nsh" || specifier === "nsh/base",
      `ui-primitives.tsx must import only nsh or nsh/base, found ${specifier}`,
    );
  }

  const switcher = importSpecifiers("src/components/EngineSwitcher.tsx");
  assert.ok(!switcher.includes("./OnboardingView"), "EngineSwitcher.tsx must not import ./OnboardingView");
  assert.ok(switcher.includes("./ui-primitives"), "EngineSwitcher.tsx must import ./ui-primitives");
  assert.ok(switcher.includes("../agents-hub-engine"), "EngineSwitcher.tsx must import ../agents-hub-engine");

  for (const [path, expected] of [
    ["src/components/OnboardingView.tsx", ["onboardingSceneState", "OnboardingView"]],
    ["src/components/EngineSwitcher.tsx", ["EngineSwitcher"]],
  ]) {
    const violations = exportBoundaryViolations(sourceByPath(path).text, expected);
    assert.deepEqual(violations, [], `${path} export boundary violated: ${violations.join("; ")}`);
  }
});

test("the export-boundary guard catches synthetic star and compat re-exports", () => {
  const expected = ["onboardingSceneState", "OnboardingView"];
  const clean = "export function onboardingSceneState() {}\nexport function OnboardingView() {}\n";
  assert.deepEqual(exportBoundaryViolations(clean, expected), []);

  const star = exportBoundaryViolations(`${clean}export * from "./ui-primitives";\n`, expected);
  assert.equal(star.length, 1, `star re-export must be rejected: ${star.join("; ")}`);
  assert.ok(star[0].includes('export * from "./ui-primitives"'));

  const compat = exportBoundaryViolations(`${clean}export { DecorativeGlyph } from "./ui-primitives";\n`, expected);
  assert.ok(compat.some((v) => v.includes("DecorativeGlyph")), `compat re-export must be rejected: ${compat.join("; ")}`);

  const alias = exportBoundaryViolations(`${clean}export { MiniIcon as Icon } from "./ui-primitives";\n`, expected);
  assert.ok(alias.some((v) => v.includes("MiniIcon")), `aliased compat re-export must be rejected: ${alias.join("; ")}`);

  const extra = exportBoundaryViolations(`${clean}export function engineIcon() {}\n`, expected);
  assert.ok(extra.some((v) => v.includes("engineIcon")), `unexpected export must be rejected: ${extra.join("; ")}`);
});
