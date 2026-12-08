import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
];
const reportWith = ({ theme = JSON.parse(read("theme.json")), designDark = parseDesign(read("../../DESIGN.dark.md")), source = sources() } = {}) =>
  checkDesignContract({
    theme,
    designLight: parseDesign(read("../../DESIGN.md")),
    designDark,
    sources: source,
  });

test("the runtime theme, the hull's token usage and both DESIGN files agree", () => {
  const report = reportWith();
  console.log(formatReport(report));
  assert.deepEqual(report.differences, []);
  assert.equal(report.colors, COLOR_TOKENS.length);
  assert.equal(report.values, COLOR_TOKENS.length * 2);
  assert.equal(report.tokens, SCALAR_TOKENS.length);
  assert.ok(report.references >= report.colors + report.tokens);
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
