import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  conversationModel,
  conversationState,
  conversationView,
  type ConversationEvent,
  type ConversationView,
} from "../src/conversation.ts";
import type { ConversationFixture, StateRule, StateVariant } from "./fixture.ts";
import {
  compareParity,
  formatParity,
  PROBES,
  type ImplementedState,
  type ParityCounts,
  type ParityReport,
} from "./parity.ts";

const baselineHtml = readFileSync(new URL("./foreman-conversation.html", import.meta.url), "utf8");
const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const designDark = readFileSync(new URL("../../../DESIGN.dark.md", import.meta.url), "utf8");
const fixture = JSON.parse(
  readFileSync(new URL("./foreman-conversation.fixture.json", import.meta.url), "utf8"),
) as ConversationFixture;

/** The view `main.ts` hands to its first event: nothing read, nothing sent. */
const EMPTY: ConversationView = {
  factoryName: null,
  entries: [],
  connection: "ready",
  turn: { inFlight: false, humanSequence: null },
  candidate: null,
  lastOutcome: null,
  dismissedSuccess: false,
  restoredDraft: null,
  hasLoaded: false,
  admissionGeneration: 0,
  arrived: [],
  arrivalsVisible: false,
  unseen: [],
  reconnected: false,
};

function drive(events: readonly ConversationEvent[]): ConversationView {
  return events.reduce(conversationView, EMPTY);
}

/** The copy key whose string the model shows, so the fixture row's status key is compared directly. */
function copyKey(text: string | null): string | null {
  if (text === null) return null;
  for (const [key, copy] of Object.entries(fixture.copy)) if (copy === text) return key;
  return null;
}

function implementedState(row: StateRule, variant: StateVariant | null): ImplementedState {
  const key = variant === null ? row.name : `${row.name}/${variant.status}`;
  const events = PROBES[key] ?? [];
  const model = conversationModel(drive(events), fixture);
  return {
    send: model.controls.sendDisabled ? "off" : "text",
    retry: model.controls.retryVisible
      ? model.controls.retryDisabled
        ? "disabled"
        : "available"
      : "hidden",
    composer: model.controls.composerEditable ? "editable" : "cleared",
    focus: model.focus,
    status: copyKey(model.status?.text ?? null),
  };
}

interface CompareOverrides {
  readonly fixture?: ConversationFixture;
  readonly indexHtml?: string;
  readonly designDark?: string;
  readonly stateFor?: (row: StateRule, variant: StateVariant | null) => ImplementedState;
}

function compare(overrides: CompareOverrides = {}): ParityReport {
  return compareParity({
    baselineHtml,
    fixture: overrides.fixture ?? fixture,
    indexHtml: overrides.indexHtml ?? indexHtml,
    designDark: overrides.designDark ?? designDark,
    stateFor: overrides.stateFor ?? implementedState,
  });
}

function okCounts(report: ParityReport): ParityCounts {
  if (!report.ok) throw new Error(formatParity(report));
  return report.counts;
}

describe("compareParity", () => {
  it("structure: every product unit of the fixture is declared by the implementation, in order and nesting", () => {
    const report = compare();
    console.log(formatParity(report));
    expect(report.differences.filter((difference) => difference.layer === "structure")).toEqual([]);
    const counts = okCounts(report);
    expect(counts.structure.units).toBe(fixture.units.length);
    expect(counts.structure.product).toBe(
      fixture.units.filter((unit) => unit.scope === "product").length,
    );
  });

  it("structure: fixture-only cards are counted and never required", () => {
    const report = compare();
    console.log(formatParity(report));
    const counts = okCounts(report);
    expect(counts.structure.fixtureOnly).toBe(2);
    expect(
      report.differences.some(
        (difference) => difference.unit === "card-summary" || difference.unit === "card-digest",
      ),
    ).toBe(false);
  });

  it("appearance: declared values, tokens and breakpoints match", () => {
    const report = compare();
    console.log(formatParity(report));
    expect(
      report.differences.filter(
        (difference) =>
          difference.layer === "appearance" && !difference.detail.includes("DESIGN.dark.md"),
      ),
    ).toEqual([]);
    const counts = okCounts(report);
    expect(counts.appearance.declarations).toBeGreaterThan(0);
    expect(counts.appearance.tokens).toBe(13);
    expect(counts.appearance.breakpoints).toBe(2);
    expect(counts.appearance.documentTokens).toBe(11);
  });

  it("appearance: DESIGN.dark.md colors match the tokens through the name map", () => {
    const report = compare();
    console.log(formatParity(report));
    expect(
      report.differences.filter((difference) => difference.detail.includes("DESIGN.dark.md")),
    ).toEqual([]);

    const brokenDark = designDark.replace('background-100: "#17181c"', 'background-100: "#000000"');
    expect(brokenDark).not.toBe(designDark);
    const broken = compare({ designDark: brokenDark });
    console.log(formatParity(broken));
    expect(broken.ok).toBe(false);
    expect(
      broken.differences.some(
        (difference) =>
          difference.layer === "appearance" &&
          difference.unit === "panel" &&
          difference.detail.includes("DESIGN.dark.md"),
      ),
    ).toBe(true);
  });

  it("behaviour: the eleven state rows and the lost variant match the implementation state model", () => {
    const report = compare();
    console.log(formatParity(report));
    expect(report.differences.filter((difference) => difference.layer === "behaviour")).toEqual([]);
    const counts = okCounts(report);
    expect(counts.behaviour.states).toBe(11);
    expect(counts.behaviour.rules).toBe(60);
    for (const row of fixture.states) {
      expect(conversationState(drive(PROBES[row.name] ?? []))).toBe(row.name);
      for (const variant of row.variants ?? []) {
        expect(conversationState(drive(PROBES[`${row.name}/${variant.status}`] ?? []))).toBe(
          row.name,
        );
      }
    }
  });

  it("a reported difference names its layer, unit and detail", () => {
    const wrong: ImplementedState = {
      send: "text",
      retry: "hidden",
      composer: "editable",
      focus: "none",
      status: null,
    };
    const report = compare({ stateFor: () => wrong });
    console.log(formatParity(report));
    expect(report.ok).toBe(false);
    const difference = report.differences.find(
      (entry) => entry.layer === "behaviour" && entry.unit === "stale",
    );
    expect(difference).toBeDefined();
    expect(difference?.detail).toMatch(/expected .+, declared .+/);
  });

  it("behaviour: a row's focus policy is compared, so a divergent fixture row fails", () => {
    const states = fixture.states.map((row) =>
      row.name === "busy" ? { ...row, focus: "composer" as const } : row,
    );
    const report = compare({ fixture: { ...fixture, states } });
    console.log(formatParity(report));
    expect(report.ok).toBe(false);
    expect(
      report.differences.some(
        (difference) =>
          difference.layer === "behaviour" &&
          difference.unit === "busy" &&
          difference.detail.includes("focus: expected composer, declared draft"),
      ),
    ).toBe(true);
  });

  it("a missing baseline fails with the owed counts", () => {
    const missing = compareParity({
      baselineHtml: null,
      fixture,
      indexHtml,
      designDark,
      stateFor: implementedState,
    });
    console.log(formatParity(missing));
    expect(missing.ok).toBe(false);
    if (missing.ok || missing.reason !== "baseline-missing") {
      throw new Error("expected a missing-baseline report");
    }
    expect(missing.owed).toEqual(fixture.counts);
    const text = formatParity(missing);
    expect(text).toContain("baseline missing: owed");
    expect(text).toContain(`units ${fixture.counts.units}`);

    const unknown = compareParity({
      baselineHtml: null,
      fixture: null,
      indexHtml,
      designDark,
      stateFor: implementedState,
    });
    if (unknown.ok || unknown.reason !== "baseline-missing") {
      throw new Error("expected a missing-baseline report");
    }
    expect(unknown.owed).toBe("unknown");
  });

  it("structure: the ordered product roots are compared, so swapping the launcher and panel roots fails", () => {
    const units = [...fixture.units];
    const [first, second] = units;
    if (first === undefined || second === undefined) throw new Error("the fixture has fewer than two roots");
    units[0] = second;
    units[1] = first;
    const report = compare({ fixture: { ...fixture, units } });
    console.log(formatParity(report));
    expect(report.ok).toBe(false);
    expect(
      report.differences.some(
        (difference) =>
          difference.layer === "structure" &&
          difference.unit === "panel" &&
          difference.detail.includes("root order"),
      ),
    ).toBe(true);
  });

  it("appearance: a declaration moved to the other host fails even when selector and value normalize the same", () => {
    const wrongScope = indexHtml.replaceAll(
      '#conversation [data-unit="panel-head"]',
      '#foreman-conversation [data-unit="panel-head"]',
    );
    expect(wrongScope).not.toBe(indexHtml);
    const report = compare({ indexHtml: wrongScope });
    console.log(formatParity(report));
    expect(report.ok).toBe(false);
    expect(
      report.differences.some(
        (difference) =>
          difference.layer === "appearance" &&
          difference.unit === "panel-head" &&
          difference.detail.includes("scope"),
      ),
    ).toBe(true);
  });

  it("appearance: a host ID compounded onto a descendant unit fails the ancestor relationship", () => {
    const sameElement = indexHtml.replace(
      '#conversation [data-unit="panel-head"]',
      '#conversation[data-unit="panel-head"]',
    );
    expect(sameElement).not.toBe(indexHtml);
    const report = compare({ indexHtml: sameElement });
    console.log(formatParity(report));
    expect(report.ok).toBe(false);
    expect(
      report.differences.some(
        (difference) =>
          difference.layer === "appearance" &&
          difference.unit === "panel-head" &&
          difference.detail.includes("scope"),
      ),
    ).toBe(true);
  });

  it("appearance: an added media condition fails even when the width and motion breakpoints still match", () => {
    const added = indexHtml.replace(
      "</style>",
      '      @media (orientation: landscape) {\n        #conversation[data-unit="panel"] { height: 100px; }\n      }\n    </style>',
    );
    expect(added).not.toBe(indexHtml);
    const report = compare({ indexHtml: added });
    console.log(formatParity(report));
    expect(report.ok).toBe(false);
    expect(
      report.differences.some(
        (difference) =>
          difference.layer === "appearance" && difference.detail.includes("orientation: landscape"),
      ),
    ).toBe(true);
  });

  it("appearance: removing the panel's inherited color or font fails the fixture globals comparison", () => {
    const comment = "        /* The baseline body's inherited foreground and typography, scoped to the panel. */\n";
    const colorRemoved = indexHtml.replace(`${comment}        color: var(--ink);\n`, comment);
    expect(colorRemoved).not.toBe(indexHtml);
    const noColor = compare({ indexHtml: colorRemoved });
    console.log(formatParity(noColor));
    expect(noColor.ok).toBe(false);
    expect(
      noColor.differences.some(
        (difference) =>
          difference.layer === "appearance" && difference.detail.includes("global body|color"),
      ),
    ).toBe(true);

    const fontRemoved = indexHtml.replace(
      '        font: 14.5px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif;\n',
      "",
    );
    expect(fontRemoved).not.toBe(indexHtml);
    const noFont = compare({ indexHtml: fontRemoved });
    console.log(formatParity(noFont));
    expect(
      noFont.differences.some(
        (difference) =>
          difference.layer === "appearance" && difference.detail.includes("global body|font"),
      ),
    ).toBe(true);
  });

  it("appearance: a token moved to the hidden panel rule fails because it is unavailable on the visible panel", () => {
    const moved = indexHtml
      .replace("        --panel: #17181c;\n", "")
      .replace(
        '      #conversation[data-unit="panel"][hidden],\n      #foreman-conversation[data-unit="launcher"][hidden] {\n        display: none;\n      }',
        '      #conversation[data-unit="panel"][hidden],\n      #foreman-conversation[data-unit="launcher"][hidden] {\n        display: none;\n        --panel: #17181c;\n      }',
      );
    expect(moved).not.toBe(indexHtml);
    const report = compare({ indexHtml: moved });
    console.log(formatParity(report));
    expect(report.ok).toBe(false);
    expect(
      report.differences.some(
        (difference) =>
          difference.layer === "appearance" &&
          difference.detail.includes("token --panel") &&
          difference.detail.includes("unconditional"),
      ),
    ).toBe(true);
  });

  it("appearance: a token declared only on a pseudo-classed host rule fails", () => {
    const hovered = indexHtml
      .replace("        --panel: #17181c;\n", "")
      .replace(
        '      #foreman-conversation[data-unit="launcher"]:hover {',
        '      #conversation[data-unit="panel"]:hover {\n        --panel: #17181c;\n      }\n      #foreman-conversation[data-unit="launcher"]:hover {',
      );
    expect(hovered).not.toBe(indexHtml);
    const report = compare({ indexHtml: hovered });
    console.log(formatParity(report));
    expect(report.ok).toBe(false);
    expect(
      report.differences.some(
        (difference) =>
          difference.layer === "appearance" &&
          difference.detail.includes("token --panel") &&
          difference.detail.includes("unconditional"),
      ),
    ).toBe(true);
  });

  it("appearance: inherited globals moved into a conditional host rule no longer reach the visible host", () => {
    const declarations =
      '        color: var(--ink);\n        font: 14.5px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif;\n';
    const conditional = indexHtml
      .replace(declarations, "")
      .replace(
        '      #foreman-conversation[data-unit="launcher"][hidden] {\n        display: none;\n      }',
        '      #foreman-conversation[data-unit="launcher"][hidden] {\n        display: none;\n      }\n      #conversation[data-unit="panel"][hidden] {\n        color: var(--ink);\n        font: 14.5px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif;\n      }',
      );
    expect(conditional).not.toBe(indexHtml);
    const report = compare({ indexHtml: conditional });
    console.log(formatParity(report));
    expect(report.ok).toBe(false);
    for (const global of ["global body|color", "global body|font"]) {
      expect(
        report.differences.some(
          (difference) => difference.layer === "appearance" && difference.detail.includes(global),
        ),
      ).toBe(true);
    }
  });

  it("appearance: inherited globals placed inside an at-rule do not reach the visible host", () => {
    const font =
      '        font: 14.5px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif;\n';
    const moved = indexHtml.replace(font, "");
    expect(moved).not.toBe(indexHtml);

    const inMedia = moved.replace(
      '      @media (max-width: 560px) {\n        #conversation[data-unit="panel"] {\n          height: min(600px, 86vh);',
      `      @media (max-width: 560px) {\n        #conversation[data-unit="panel"] {\n${font}          height: min(600px, 86vh);`,
    );
    const inSupports = moved.replace(
      "</style>",
      `      @supports not (display: block) {\n        #conversation[data-unit="panel"] {\n${font}        }\n      }\n    </style>`,
    );
    for (const [name, html] of [
      ["media", inMedia],
      ["supports", inSupports],
    ] as const) {
      expect(html, name).not.toBe(indexHtml);
      const report = compare({ indexHtml: html });
      console.log(formatParity(report));
      expect(report.ok, name).toBe(false);
      const difference = report.differences.find(
        (entry) => entry.layer === "appearance" && entry.detail.includes("global body|font"),
      );
      expect(difference, name).toBeDefined();
      expect(difference?.detail, name).toContain("unconditionally");
    }
  });

  it("appearance: a conflicting conditional font override fails while the correct base font stays", () => {
    const variants = [
      {
        name: "panel rule",
        html: indexHtml.replace(
          '      @media (max-width: 560px) {\n        #conversation[data-unit="panel"] {\n',
          '      @media (max-width: 560px) {\n        #conversation[data-unit="panel"] {\n          font: 10px/1 monospace;\n',
        ),
      },
      {
        name: "bare host",
        html: indexHtml.replace(
          "      @media (max-width: 560px) {\n",
          '      @media (max-width: 560px) {\n        #conversation {\n          font: 10px/1 monospace;\n        }\n',
        ),
      },
    ];
    for (const { name, html } of variants) {
      expect(html, name).not.toBe(indexHtml);
      const report = compare({ indexHtml: html });
      console.log(formatParity(report));
      expect(report.ok, name).toBe(false);
      const difference = report.differences.find(
        (entry) =>
          entry.layer === "appearance" &&
          entry.detail.includes("font") &&
          entry.detail.includes("not in the baseline"),
      );
      expect(difference, name).toBeDefined();
      expect(difference?.unit, name).toBe("panel");
    }
  });

  it("appearance: equivalent selectors match in both comparison directions", () => {
    const spaced =
      '@media (prefers-reduced-motion: no-preference) [data-unit="thinking"] .thinking-dots i|animation';
    const compact = '@media (prefers-reduced-motion: no-preference) [data-unit="thinking"] .thinking-dots>i|animation';
    const styles = Object.fromEntries(
      Object.entries(fixture.styles).map(([unit, bucket]) => [
        unit,
        Object.fromEntries(
          Object.entries(bucket).map(([key, value]) => [key.replace(spaced, compact), value]),
        ),
      ]),
    );
    expect(Object.values(styles).some((bucket) => Object.hasOwn(bucket, compact))).toBe(true);
    const compactHtml = indexHtml.replace(
      'prefers-reduced-motion: no-preference) {\n        #conversation [data-unit="thinking"] .thinking-dots i {',
      'prefers-reduced-motion: no-preference) {\n        #conversation [data-unit="thinking"] .thinking-dots>i {',
    );
    expect(compactHtml).not.toBe(indexHtml);
    const report = compare({ fixture: { ...fixture, styles }, indexHtml: compactHtml });
    console.log(formatParity(report));
    expect(report.differences.filter((difference) => difference.layer === "appearance")).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("appearance: an at-rule condition is preserved while its selector still normalizes", () => {
    const dotRule =
      '      @media (prefers-reduced-motion: no-preference) {\n        #conversation [data-unit="thinking"] .thinking-dots i {\n          animation: blink 1.2s infinite;\n        }';
    const dotKey = '@media (prefers-reduced-motion: no-preference) [data-unit="thinking"] .thinking-dots i|animation';
    const baselineKey = '@scope (body#conversation) [data-unit="thinking"] .thinking-dots > i|animation';
    const declaredKey = '@scope (body) [data-unit="thinking"] .thinking-dots > i|animation';
    // The fixture scopes the dots to `body#conversation`, which no element matches.
    const styles = Object.fromEntries(
      Object.entries(fixture.styles).map(([unit, bucket]) => [
        unit,
        Object.fromEntries(
          Object.entries(bucket).map(([name, value]) => [name === dotKey ? baselineKey : name, value]),
        ),
      ]),
    );
    const scoped =
      '      @scope (body) {\n        #conversation [data-unit="thinking"] .thinking-dots>i {\n          animation: blink 1.2s infinite;\n        }\n      }\n      @media (prefers-reduced-motion: no-preference) {';

    // A different scope root still declares the same selector: collapsing the condition would accept it.
    const mismatched = indexHtml.replace(dotRule, scoped);
    expect(mismatched).not.toBe(indexHtml);
    const report = compare({ fixture: { ...fixture, styles }, indexHtml: mismatched });
    console.log(formatParity(report));
    expect(report.ok).toBe(false);
    const details = report.differences.map((difference) => difference.detail);
    expect(details).toContain(`${baselineKey}: expected blink 1.2s infinite, not declared`);
    expect(details).toContain(`${declaredKey}: not in the baseline`);

    // Under the same scope root, equivalent combinator spacing still matches in both directions.
    const matched = compare({
      fixture: { ...fixture, styles },
      indexHtml: mismatched.replace("@scope (body) {", "@scope (body#conversation) {"),
    });
    console.log(formatParity(matched));
    expect(matched.ok).toBe(true);
  });

  it("appearance: an at-rule condition is split whatever the whitespace around it", () => {
    const dotRule =
      '      @media (prefers-reduced-motion: no-preference) {\n        #conversation [data-unit="thinking"] .thinking-dots i {\n          animation: blink 1.2s infinite;\n        }';
    const dotKey = '@media (prefers-reduced-motion: no-preference) [data-unit="thinking"] .thinking-dots i|animation';
    const baselineKey = '@scope  (body#conversation) [data-unit="thinking"] .thinking-dots > i|animation';
    const declaredKey = '@scope  (body) [data-unit="thinking"] .thinking-dots > i|animation';
    // The fixture scopes the dots to `body#conversation`; two spaces before the root must not hide it.
    const styles = Object.fromEntries(
      Object.entries(fixture.styles).map(([unit, bucket]) => [
        unit,
        Object.fromEntries(
          Object.entries(bucket).map(([name, value]) => [name === dotKey ? baselineKey : name, value]),
        ),
      ]),
    );
    const scoped =
      '      @scope  (body) {\n        #conversation [data-unit="thinking"] .thinking-dots>i {\n          animation: blink 1.2s infinite;\n        }\n      }\n      @media (prefers-reduced-motion: no-preference) {';

    const mismatched = indexHtml.replace(dotRule, scoped);
    expect(mismatched).not.toBe(indexHtml);
    const report = compare({ fixture: { ...fixture, styles }, indexHtml: mismatched });
    console.log(formatParity(report));
    expect(report.ok).toBe(false);
    const details = report.differences.map((difference) => difference.detail);
    expect(details).toContain(`${baselineKey}: expected blink 1.2s infinite, not declared`);
    expect(details).toContain(`${declaredKey}: not in the baseline`);

    const matched = compare({
      fixture: { ...fixture, styles },
      indexHtml: mismatched.replace("@scope  (body) {", "@scope  (body#conversation) {"),
    });
    console.log(formatParity(matched));
    expect(matched.ok).toBe(true);
  });

  it("appearance: a function-form at-rule prelude is context, not selector text", () => {
    const dotRule =
      '      @media (prefers-reduced-motion: no-preference) {\n        #conversation [data-unit="thinking"] .thinking-dots i {\n          animation: blink 1.2s infinite;\n        }';
    const dotKey = '@media (prefers-reduced-motion: no-preference) [data-unit="thinking"] .thinking-dots i|animation';
    const baselineKey =
      '@supports  selector(body#conversation) @scope  (body#conversation) [data-unit="thinking"] .thinking-dots > i|animation';
    const declaredKey =
      '@supports  selector(body#conversation) @scope  (body) [data-unit="thinking"] .thinking-dots > i|animation';
    const styles = Object.fromEntries(
      Object.entries(fixture.styles).map(([unit, bucket]) => [
        unit,
        Object.fromEntries(
          Object.entries(bucket).map(([name, value]) => [name === dotKey ? baselineKey : name, value]),
        ),
      ]),
    );
    const scoped = (root: string): string =>
      `      @supports  selector(body#conversation) {\n        @scope  (${root}) {\n          #conversation [data-unit="thinking"] .thinking-dots>i {\n            animation: blink 1.2s infinite;\n          }\n        }\n      }\n      @media (prefers-reduced-motion: no-preference) {`;

    // The identical function-form condition matches in both directions, function form included.
    const matched = compare({
      fixture: { ...fixture, styles },
      indexHtml: indexHtml.replace(dotRule, scoped("body#conversation")),
    });
    console.log(formatParity(matched));
    expect(matched.ok).toBe(true);

    // A different scope root under the identical function-form condition still declares the selector.
    const mismatched = indexHtml.replace(dotRule, scoped("body"));
    expect(mismatched).not.toBe(indexHtml);
    const report = compare({ fixture: { ...fixture, styles }, indexHtml: mismatched });
    console.log(formatParity(report));
    expect(report.ok).toBe(false);
    const details = report.differences.map((difference) => difference.detail);
    expect(details).toContain(`${baselineKey}: expected blink 1.2s infinite, not declared`);
    expect(details).toContain(`${declaredKey}: not in the baseline`);
  });

  it("appearance: a quoted parenthesis in a function-form condition keeps the context", () => {
    const dotRule =
      '      @media (prefers-reduced-motion: no-preference) {\n        #conversation [data-unit="thinking"] .thinking-dots i {\n          animation: blink 1.2s infinite;\n        }';
    const dotKey = '@media (prefers-reduced-motion: no-preference) [data-unit="thinking"] .thinking-dots i|animation';
    const scoped = (condition: string): string =>
      `      ${condition} {\n        #conversation [data-unit="thinking"] .thinking-dots>i {\n          animation: blink 1.2s infinite;\n        }\n      }\n      @media (prefers-reduced-motion: no-preference) {`;
    const withDotKey = (replacement: string): ConversationFixture["styles"] =>
      Object.fromEntries(
        Object.entries(fixture.styles).map(([unit, bucket]) => [
          unit,
          Object.fromEntries(
            Object.entries(bucket).map(([name, value]) => [name === dotKey ? replacement : name, value]),
          ),
        ]),
      );

    // The same condition — a quoted parenthesis and an escaped quote — matches in both directions.
    const quoted = '@supports selector([data-label="("])';
    const quotedKey = `${quoted} [data-unit="thinking"] .thinking-dots > i|animation`;
    const matched = compare({
      fixture: { ...fixture, styles: withDotKey(quotedKey) },
      indexHtml: indexHtml.replace(dotRule, scoped(quoted)),
    });
    console.log(formatParity(matched));
    expect(matched.ok).toBe(true);

    const escaped = '@supports selector([data-label="a\\"("])';
    const escapedKey = `${escaped} [data-unit="thinking"] .thinking-dots > i|animation`;
    const escapedMatch = compare({
      fixture: { ...fixture, styles: withDotKey(escapedKey) },
      indexHtml: indexHtml.replace(dotRule, scoped(escaped)),
    });
    console.log(formatParity(escapedMatch));
    expect(escapedMatch.ok).toBe(true);

    // An escaped quote or parenthesis outside a string is part of the condition, not a delimiter.
    const tagQuote = '@supports selector(.tag\\")';
    const tagParen = "@supports selector(.tag\\()";
    const tagKey = (condition: string): string =>
      `${condition} [data-unit="thinking"] .thinking-dots > i|animation`;
    for (const condition of [tagQuote, tagParen]) {
      const match = compare({
        fixture: { ...fixture, styles: withDotKey(tagKey(condition)) },
        indexHtml: indexHtml.replace(dotRule, scoped(condition)),
      });
      console.log(formatParity(match));
      expect(match.ok, condition).toBe(true);
    }

    // Different escaped values are still different conditions.
    const escapeReport = compare({
      fixture: { ...fixture, styles: withDotKey(tagKey(tagQuote)) },
      indexHtml: indexHtml.replace(dotRule, scoped(tagParen)),
    });
    console.log(formatParity(escapeReport));
    expect(escapeReport.ok).toBe(false);
    const escapeDetails = escapeReport.differences.map((difference) => difference.detail);
    expect(escapeDetails).toContain(`${tagKey(tagQuote)}: expected blink 1.2s infinite, not declared`);
    expect(escapeDetails).toContain(`${tagKey(tagParen)}: not in the baseline`);

    // A different quoted value is still a different condition.
    const other = '@supports selector([data-label=")"])';
    const otherKey = `${other} [data-unit="thinking"] .thinking-dots > i|animation`;
    const report = compare({
      fixture: { ...fixture, styles: withDotKey(quotedKey) },
      indexHtml: indexHtml.replace(dotRule, scoped(other)),
    });
    console.log(formatParity(report));
    expect(report.ok).toBe(false);
    const details = report.differences.map((difference) => difference.detail);
    expect(details).toContain(`${quotedKey}: expected blink 1.2s infinite, not declared`);
    expect(details).toContain(`${otherKey}: not in the baseline`);
  });

  it("appearance: a pseudo-classed host rule cannot carry an inherited global", () => {
    const hovered = indexHtml
      .replace("        color: var(--ink);\n", "")
      .replace(
        '      #foreman-conversation[data-unit="launcher"]:hover {',
        '      #conversation[data-unit="panel"]:hover {\n        color: var(--ink);\n      }\n      #foreman-conversation[data-unit="launcher"]:hover {',
      );
    expect(hovered).not.toBe(indexHtml);
    const report = compare({ indexHtml: hovered });
    console.log(formatParity(report));
    expect(report.ok).toBe(false);
    expect(
      report.differences.some(
        (difference) =>
          difference.layer === "appearance" && difference.detail.includes("global body|color"),
      ),
    ).toBe(true);
  });

  it("structure: static control copy, placeholder and English tags are enforced from the fixture", () => {
    const changed = indexHtml.replace(">Retry connection</button>", ">Retry now</button>");
    expect(changed).not.toBe(indexHtml);
    const copyReport = compare({ indexHtml: changed });
    console.log(formatParity(copyReport));
    expect(copyReport.ok).toBe(false);
    expect(
      copyReport.differences.some(
        (difference) =>
          difference.layer === "structure" &&
          difference.unit === "control retry" &&
          difference.detail.includes("copy"),
      ),
    ).toBe(true);

    const untagged = indexHtml.replace(
      'data-copy="retry" type="button" hidden lang="en">',
      'data-copy="retry" type="button" hidden>',
    );
    expect(untagged).not.toBe(indexHtml);
    const langReport = compare({ indexHtml: untagged });
    console.log(formatParity(langReport));
    expect(
      langReport.differences.some(
        (difference) =>
          difference.layer === "structure" &&
          difference.unit === "control retry" &&
          difference.detail.includes("lang"),
      ),
    ).toBe(true);

    const placeholder = indexHtml.replace('placeholder="Message Foreman"', 'placeholder="Message"');
    expect(placeholder).not.toBe(indexHtml);
    const placeholderReport = compare({ indexHtml: placeholder });
    console.log(formatParity(placeholderReport));
    expect(
      placeholderReport.differences.some(
        (difference) =>
          difference.layer === "structure" && difference.detail.includes("placeholder"),
      ),
    ).toBe(true);
  });

  it("structure: the composer textarea carries its own English tag and a real label association", () => {
    const untagged = indexHtml.replace(
      'placeholder="Message Foreman" lang="en"',
      'placeholder="Message Foreman"',
    );
    expect(untagged).not.toBe(indexHtml);
    const langReport = compare({ indexHtml: untagged });
    console.log(formatParity(langReport));
    expect(
      langReport.differences.some(
        (difference) =>
          difference.layer === "structure" &&
          difference.unit === "control composerLabel" &&
          difference.detail.includes("lang"),
      ),
    ).toBe(true);

    const unlinked = indexHtml.replace('for="conversation-input"', 'for="message-input"');
    expect(unlinked).not.toBe(indexHtml);
    const labelReport = compare({ indexHtml: unlinked });
    console.log(formatParity(labelReport));
    expect(
      labelReport.differences.some(
        (difference) =>
          difference.layer === "structure" &&
          difference.unit === "control composerLabel" &&
          difference.detail.includes("label"),
      ),
    ).toBe(true);

    const relabeled = indexHtml.replace(
      'for="conversation-input" class="sr-only" lang="en">Message Foreman</label>',
      'for="conversation-input" class="sr-only" lang="en">Message</label>',
    );
    expect(relabeled).not.toBe(indexHtml);
    const copyReport = compare({ indexHtml: relabeled });
    console.log(formatParity(copyReport));
    expect(
      copyReport.differences.some(
        (difference) =>
          difference.layer === "structure" &&
          difference.unit === "control composerLabel" &&
          difference.detail.includes("label: expected"),
      ),
    ).toBe(true);
  });

  it("structure: an inert commented label cannot satisfy the composer association", () => {
    const comment = '          <!-- <label for="conversation-input">Message Foreman</label> -->\n';
    const commented = indexHtml
      .replace('for="conversation-input"', 'for="message-input"')
      .replace(
        '          <label data-unit="composer-label"',
        `${comment}          <label data-unit="composer-label"`,
      );
    expect(commented).not.toBe(indexHtml);
    const report = compare({ indexHtml: commented });
    console.log(formatParity(report));
    expect(report.ok).toBe(false);
    expect(
      report.differences.some(
        (difference) =>
          difference.layer === "structure" &&
          difference.unit === "control composerLabel" &&
          difference.detail.includes("label: expected"),
      ),
    ).toBe(true);
  });

  it("structure: a cloned template root repeats the unit marker and keeps the baseline tag", () => {
    const unmarked = indexHtml.replace(
      '<template data-unit="group-human"><li data-unit="group-human">',
      '<template data-unit="group-human"><li>',
    );
    expect(unmarked).not.toBe(indexHtml);
    const markerReport = compare({ indexHtml: unmarked });
    console.log(formatParity(markerReport));
    expect(markerReport.ok).toBe(false);
    expect(
      markerReport.differences.some(
        (difference) =>
          difference.layer === "structure" &&
          difference.unit === "template group-human" &&
          difference.detail.includes("data-unit"),
      ),
    ).toBe(true);

    const retagged = indexHtml.replace(
      '<template data-unit="group-human"><li data-unit="group-human"><div class="bubble"></div></li></template>',
      '<template data-unit="group-human"><section data-unit="group-human"><div class="bubble"></div></section></template>',
    );
    expect(retagged).not.toBe(indexHtml);
    const tagReport = compare({ indexHtml: retagged });
    console.log(formatParity(tagReport));
    expect(
      tagReport.differences.some(
        (difference) =>
          difference.layer === "structure" &&
          difference.unit === "template group-human" &&
          difference.detail.includes("tag"),
      ),
    ).toBe(true);
  });

  it("structure: a leading comment does not change the cloned template root", () => {
    const commented = indexHtml.replace(
      '<template data-unit="group-human"><li data-unit="group-human">',
      '<template data-unit="group-human"><!-- Group layout --><li data-unit="group-human">',
    );
    expect(commented).not.toBe(indexHtml);
    const report = compare({ indexHtml: commented });
    console.log(formatParity(report));
    expect(report.differences.filter((difference) => difference.layer === "structure")).toEqual([]);

    const unmarked = commented.replace('<li data-unit="group-human">', "<li>");
    expect(unmarked).not.toBe(commented);
    const markerReport = compare({ indexHtml: unmarked });
    expect(
      markerReport.differences.some(
        (difference) =>
          difference.layer === "structure" &&
          difference.unit === "template group-human" &&
          difference.detail.includes("data-unit"),
      ),
    ).toBe(true);
  });

  it("the --check tail prints the three count lines and exits 1 on a difference or a missing baseline", () => {
    const root = copyTree();
    try {
      const ok = runCheck(root);
      const okOutput = `${ok.stdout}${ok.stderr}`;
      console.log(okOutput);
      expect(ok.status).toBe(0);
      expect(okOutput.match(/^parity (?:structure|appearance|behaviour):/gm)?.length ?? 0).toBe(3);

      const baselinePath = join(root, "apps/desktop/design/foreman-conversation.html");
      rmSync(baselinePath);
      const missing = runCheck(root);
      const missingOutput = `${missing.stdout}${missing.stderr}`;
      console.log(missingOutput);
      expect(missing.status).toBe(1);
      expect(missingOutput).toContain("baseline missing: owed");

      copyFileSync(new URL("./foreman-conversation.html", import.meta.url), baselinePath);
      const indexPath = join(root, "apps/desktop/index.html");
      const html = readFileSync(indexPath, "utf8");
      const broken = html.replace("border-radius: 20px;", "border-radius: 21px;");
      expect(broken).not.toBe(html);
      writeFileSync(indexPath, broken);
      const difference = runCheck(root);
      const differenceOutput = `${difference.stdout}${difference.stderr}`;
      console.log(differenceOutput);
      expect(difference.status).toBe(1);
      expect(differenceOutput).toContain("parity appearance: compared");
      expect(differenceOutput).toContain("panel");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function runCheck(root: string): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [join(root, "apps/desktop/design/parity.ts"), "--check"], {
    encoding: "utf8",
  });
}

/** A copy of the files the CLI loads, so a failure path can damage only the copy. */
function copyTree(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mstar-parity-")));
  const design = join(root, "apps/desktop/design");
  const src = join(root, "apps/desktop/src");
  mkdirSync(design, { recursive: true });
  mkdirSync(src, { recursive: true });
  writeFileSync(join(root, "package.json"), '{ "type": "module" }\n');
  const files: readonly (readonly [URL, string])[] = [
    [new URL("./parity.ts", import.meta.url), join(design, "parity.ts")],
    [new URL("./fixture.ts", import.meta.url), join(design, "fixture.ts")],
    [
      new URL("./foreman-conversation.fixture.json", import.meta.url),
      join(design, "foreman-conversation.fixture.json"),
    ],
    [new URL("./foreman-conversation.html", import.meta.url), join(design, "foreman-conversation.html")],
    [new URL("../index.html", import.meta.url), join(root, "apps/desktop/index.html")],
    [new URL("../src/conversation.ts", import.meta.url), join(src, "conversation.ts")],
    [new URL("../src/timeline.ts", import.meta.url), join(src, "timeline.ts")],
    [new URL("../../../DESIGN.dark.md", import.meta.url), join(root, "DESIGN.dark.md")],
  ];
  for (const [from, to] of files) copyFileSync(from, to);
  return root;
}
