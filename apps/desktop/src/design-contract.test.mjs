import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const sources = () => [
  { path: "App.tsx", text: read("App.tsx") },
  { path: "src/components/ReadinessHull.tsx", text: read("src/components/ReadinessHull.tsx") },
  { path: "src/components/PetDock.tsx", text: read("src/components/PetDock.tsx") },
  { path: "src/components/ForemanConsole.tsx", text: read("src/components/ForemanConsole.tsx") },
  { path: "src/components/AppearanceSettings.tsx", text: read("src/components/AppearanceSettings.tsx") },
  { path: "src/components/SoftStatusPill.tsx", text: read("src/components/SoftStatusPill.tsx") },
  { path: "src/components/SoftAttentionQueue.tsx", text: read("src/components/SoftAttentionQueue.tsx") },
  { path: "src/components/SoftDecisionPrompt.tsx", text: read("src/components/SoftDecisionPrompt.tsx") },
  { path: "src/components/SoftActivity.tsx", text: read("src/components/SoftActivity.tsx") },
  { path: "src/components/SoftComposer.tsx", text: read("src/components/SoftComposer.tsx") },
  { path: "src/components/ModelDrawer.tsx", text: read("src/components/ModelDrawer.tsx") },
  { path: "src/components/EngineSwitcher.tsx", text: read("src/components/EngineSwitcher.tsx") },
  { path: "src/components/RepoMountPanel.tsx", text: read("src/components/RepoMountPanel.tsx") },
  { path: "src/components/SceneRenderer.tsx", text: read("src/components/SceneRenderer.tsx") },
];
const manifest = () => JSON.parse(read("nsh.json"));
const loadTheme = (path) => JSON.parse(readFileSync(resolve(app, path), "utf8"));
const reportWith = ({ config = manifest(), theme = loadTheme(config.theme), designDark = parseDesign(read("../../DESIGN.dark.md")), source = sources() } = {}) =>
  checkDesignContract({
    theme,
    designLight: parseDesign(read("../../DESIGN.md")),
    designDark,
    sources: source,
  });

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
  console.log(formatReport(report));
  assert.deepEqual(report.differences, []);
  assert.equal(report.colors, COLOR_TOKENS.length);
  assert.equal(report.values, COLOR_TOKENS.length * 2);
  assert.equal(report.tokens, SCALAR_TOKENS.length);
  assert.ok(report.references >= report.colors + report.tokens);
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
    assert.ok(report.differences.some((difference) => difference.includes("theme light surface is #000000")));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("rendered Hub and update-error badges meet normal-text contrast in both themes", () => {
  const theme = loadTheme(manifest().theme);
  const hull = sources()[1].text;
  const luminance = (hex) => {
    assert.match(hex, /^#[0-9a-f]{6}$/i);
    const channels = hex.slice(1).match(/../g).map((part) => {
      const value = parseInt(part, 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  };
  for (const id of ["hub-state", "update-error"]) {
    const section = hull.match(new RegExp(`<View class=\"([^\"]*bg-[^\"]*)\">\\s*<Text testID=\"${id}\" class=\"([^\"]*)\"`));
    assert.ok(section, `missing rendered colors for ${id}`);
    const background = section[1].match(/\bbg-([\w-]+)/)?.[1];
    const foreground = section[2].match(/(?:^|\s)text-([a-z][\w-]*)/)?.[1];
    assert.ok(background && foreground, `missing token for ${id}`);
    for (const appearance of ["light", "dark"]) {
      const colors = theme.cssVars[appearance];
      const values = [luminance(colors[foreground]), luminance(colors[background])].sort((a, b) => a - b);
      const ratio = (values[1] + 0.05) / (values[0] + 0.05);
      assert.ok(ratio >= 4.5, `${id} ${appearance}: ${ratio.toFixed(2)}:1`);
    }
  }
});

test("a drifted value, an unnamed token and a raw color are differences", () => {
  const theme = JSON.parse(read("theme.json"));
  theme.cssVars.dark.surface = "#000000";
  const hull = sources()[1].text.replace(/text-accent/g, "text-ink").replace(/ring-accent/g, "ring-ink");
  const report = reportWith({
    theme,
    source: [{ path: "src/components/ReadinessHull.tsx", text: `${hull}\n// #ffffff` }],
  });
  assert.ok(report.differences.some((difference) => difference.includes("theme dark surface is #000000")));
  assert.ok(report.differences.some((difference) => difference.includes("runtime color token accent")));
  assert.ok(report.differences.some((difference) => difference.includes("raw color #ffffff")));
});

test("an unmatched color utility is rejected while non-color utilities pass", () => {
  const hull = sources()[1].text.replace('class="flex-1', 'class="bg-red-500 text-sm ring-2 bg-cover flex-1');
  const report = reportWith({ source: [{ path: "src/components/ReadinessHull.tsx", text: hull }] });
  assert.ok(report.differences.some((difference) => difference.includes("unmatched color utility bg-red-500")));
  assert.ok(!report.differences.some((difference) => difference.includes("text-sm")));
  assert.ok(!report.differences.some((difference) => difference.includes("ring-2")));
  assert.ok(!report.differences.some((difference) => difference.includes("bg-cover")));
});

test("a color present in one appearance only is a difference in both directions", () => {
  const theme = JSON.parse(read("theme.json"));
  theme.cssVars.dark.surface = "#17181c";
  theme.cssVars.dark.extra = "#123456";
  const extra = reportWith({ theme });
  assert.ok(extra.differences.some((difference) => difference.includes("theme dark color extra")));
  assert.ok(extra.differences.some((difference) => difference.includes("theme light is missing color extra")));

  delete theme.cssVars.dark.ink;
  const missing = reportWith({ theme });
  assert.ok(missing.differences.some((difference) => difference.includes("theme dark is missing color ink")));
});

test("an extra color in DESIGN.dark.md alone is a difference", () => {
  const designDark = parseDesign(read("../../DESIGN.dark.md"));
  designDark.colors.extra = "#123456";
  const report = reportWith({ designDark });
  assert.ok(
    report.differences.some((difference) => difference.includes("DESIGN.dark.md color extra has no runtime token")),
  );
});

test("a scalar missing from DESIGN.dark.md is a difference", () => {
  const designDark = parseDesign(read("../../DESIGN.dark.md"));
  delete designDark.rounded.sm;
  const report = reportWith({ designDark });
  assert.ok(report.differences.some((difference) => difference.includes("DESIGN.dark.md token rounded.sm is missing")));
});
