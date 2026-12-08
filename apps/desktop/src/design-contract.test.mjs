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

test("the runtime theme, the hull's token usage and both DESIGN files agree", () => {
  const report = checkDesignContract({
    theme: JSON.parse(read("theme.json")),
    designLight: parseDesign(read("../../DESIGN.md")),
    designDark: parseDesign(read("../../DESIGN.dark.md")),
    sources: sources(),
  });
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
  const report = checkDesignContract({
    theme,
    designLight: parseDesign(read("../../DESIGN.md")),
    designDark: parseDesign(read("../../DESIGN.dark.md")),
    sources: [{ path: "src/components/ReadinessHull.tsx", text: `${hull}\n// #ffffff` }],
  });
  assert.ok(report.differences.some((difference) => difference.includes("theme dark surface is #000000")));
  assert.ok(report.differences.some((difference) => difference.includes("runtime color token accent")));
  assert.ok(report.differences.some((difference) => difference.includes("raw color #ffffff")));
});
