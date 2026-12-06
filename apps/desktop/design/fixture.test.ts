import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  checkFixture,
  parseBaseline,
  renderFixture,
  type ConversationFixture,
  type FixtureCheck,
  type StateRule,
  type UnitNode,
} from "./fixture.ts";

const baselineHtml = readFileSync(
  new URL("./foreman-conversation.html", import.meta.url),
  "utf8",
);

function trackedFixtureText(): string {
  return readFileSync(
    new URL("./foreman-conversation.fixture.json", import.meta.url),
    "utf8",
  );
}

function trackedFixture(): ConversationFixture {
  return JSON.parse(trackedFixtureText()) as ConversationFixture;
}

function failed(result: FixtureCheck): Extract<FixtureCheck, { ok: false }> {
  if (result.ok) throw new Error("expected the fixture check to fail");
  return result;
}

const fixture = parseBaseline(baselineHtml);

function state(name: string): StateRule {
  const found = fixture.states.find((row) => row.name === name);
  if (found === undefined) throw new Error(`missing state: ${name}`);
  return found;
}

function unit(name: string): UnitNode {
  const found = fixture.units.find((node) => node.name === name);
  if (found === undefined) throw new Error(`missing unit: ${name}`);
  return found;
}

describe("parseBaseline", () => {
  it("derives the thirteen copy strings from the COPY object", () => {
    expect(Object.keys(fixture.copy)).toHaveLength(13);
    expect(fixture.copy.empty).toBe(
      "No messages yet. Send Foreman a message to start.",
    );
    expect(fixture.copy.lost).toBe(
      "Connection lost. Your message may have been received. Reconnect before trying again.",
    );
    expect(fixture.counts.copyStrings).toBe(13);
  });

  it("derives the controls from the marked static elements", () => {
    expect(fixture.controls).toEqual({
      close: "Close conversation",
      composerLabel: "Message Foreman",
      send: "Send message",
      retry: "Retry connection",
      newReply: "New reply",
      open: "Open conversation",
    });
    expect(fixture.counts.controls).toBe(6);
    expect(fixture.heading).toEqual({
      template: "Foreman — {factory_display_name}",
      foremanName: "Foreman",
    });
  });

  it("reads the eleven state rows and cross-checks every status key against COPY", () => {
    expect(fixture.states).toHaveLength(11);
    expect(fixture.counts.states).toBe(11);
    expect(fixture.states.map((row) => row.baselineState)).toEqual([
      "empty",
      "loading",
      "sending",
      "thinking",
      "busy",
      "success",
      "pre-failure",
      "post-failure",
      "stale",
      "unavailable",
      "reconnect",
    ]);
    for (const row of fixture.states) {
      if (row.status !== null) expect(fixture.copy).toHaveProperty(row.status);
      for (const variant of row.variants ?? []) {
        if (variant.status !== null) {
          expect(fixture.copy).toHaveProperty(variant.status);
        }
      }
    }
  });

  it("reads the reconnect row's lost variant and cross-checks its status key", () => {
    const variants = state("reconnect").variants;
    expect(variants).toHaveLength(1);
    const variant = variants?.[0];
    if (variant === undefined) throw new Error("missing reconnect variant");
    expect(variant).toEqual({
      when: "a send's settlement is unknown and no connection attempt is in flight",
      status: "lost",
      retry: "available",
    });
    expect(fixture.copy).toHaveProperty(variant.status ?? "");
  });

  it("refuses a variant whose status key is not a COPY key", () => {
    const broken = baselineHtml.replace(
      '"status": "lost", "retry": "available"',
      '"status": "notACopyKey", "retry": "available"',
    );
    expect(broken).not.toBe(baselineHtml);
    expect(() => parseBaseline(broken)).toThrow(/notACopyKey/);
  });

  it("reads units with parent, children and scope", () => {
    expect(fixture.counts.units).toBe(23);
    expect(fixture.counts.productUnits).toBe(21);
    expect(fixture.counts.fixtureOnlyUnits).toBe(2);

    expect(unit("panel").parent).toBeNull();
    expect(unit("panel").tag).toBe("section");
    expect(unit("panel").attrs.role).toBe("dialog");
    expect(unit("panel").children).toEqual([
      "panel-head",
      "status-row",
      "history",
      "new-reply",
      "composer",
    ]);
    expect(unit("composer").children).toEqual([
      "composer-label",
      "input",
      "send",
    ]);
    expect(unit("close").attrs["aria-label"]).toBe("Close conversation");
    expect(unit("card-summary").scope).toBe("fixture-only");
    expect(unit("card-digest").scope).toBe("fixture-only");
    expect(unit("card-summary").parent).toBeNull();
    expect(unit("group-foreman").tag).toBe("template");
  });

  it("reads the thirteen tokens", () => {
    expect(fixture.counts.tokens).toBe(13);
    expect(fixture.tokens.panel).toBe("#17181c");
    expect(fixture.tokens["bubble-user"]).toBe("#2b7fff");
    expect(fixture.tokens.danger).toBe("#e8a33d");
    expect(fixture.tokens.mono).toContain("ui-monospace");
  });

  it("reads both breakpoints", () => {
    expect(fixture.counts.breakpoints).toBe(2);
    expect(fixture.breakpoints).toHaveLength(2);
    expect(fixture.breakpoints).toContainEqual({ kind: "width", expr: "560px" });
    expect(fixture.breakpoints).toContainEqual({
      kind: "motion",
      expr: "no-preference",
    });
  });

  it("reads declared values per unit", () => {
    expect(fixture.counts.declarations).toBeGreaterThan(0);
    expect(Object.keys(fixture.styles).length).toBeGreaterThan(10);
    for (const name of Object.keys(fixture.styles)) {
      expect(fixture.units.some((node) => node.name === name)).toBe(true);
    }
    const panelStyles = fixture.styles.panel ?? {};
    const radius = Object.entries(panelStyles).find(([key]) =>
      key.endsWith("|border-radius"),
    );
    expect(radius?.[1]).toBe("20px");
    expect(
      panelStyles['[data-unit="panel"]|box-shadow'],
    ).toBe("0 24px 70px rgba(0, 0, 0, 0.55)");
  });

  it("marks each template's cloned root without counting the unit twice", () => {
    const clonedRoots = [
      ...baselineHtml.matchAll(/<template [^>]*data-unit="([a-z-]+)"[^>]*><([a-z]+) data-unit="\1"/g),
    ].map((match) => match[1]);
    expect(clonedRoots).toEqual([
      "date-separator",
      "time-separator",
      "group-human",
      "group-foreman",
      "thinking",
      "card-summary",
      "card-digest",
    ]);
    expect(fixture.counts.units).toBe(23);
  });

  it("reads the global and inherited declarations", () => {
    expect(fixture.globals["*|box-sizing"]).toBe("border-box");
    expect(fixture.globals["body|color"]).toBe("var(--ink)");
    expect(fixture.globals["body|font"]).toContain("-apple-system");
    expect(fixture.globals[":focus-visible|outline"]).toContain("var(--bubble-user)");
  });

  it("refuses inherited names as status keys", () => {
    const inheritedRow = baselineHtml.replace(
      '"name": "empty", "baselineState": "empty", "status": "empty"',
      '"name": "empty", "baselineState": "empty", "status": "toString"',
    );
    expect(inheritedRow).not.toBe(baselineHtml);
    expect(() => parseBaseline(inheritedRow)).toThrow(/toString/);

    const inheritedVariant = baselineHtml.replace(
      '"status": "lost", "retry": "available"',
      '"status": "constructor", "retry": "available"',
    );
    expect(inheritedVariant).not.toBe(baselineHtml);
    expect(() => parseBaseline(inheritedVariant)).toThrow(/constructor/);
  });

  it("refuses markup outside the XHTML subset", () => {
    const broken = baselineHtml.replace(
      '<button type="button" data-unit="launcher"',
      '<button type="button" data-unit=launcher',
    );
    expect(broken).not.toBe(baselineHtml);
    expect(() => parseBaseline(broken)).toThrow(/XHTML subset/);
  });

  it("refuses a state row whose status key is not a COPY key", () => {
    const broken = baselineHtml.replace(
      '"name": "empty", "baselineState": "empty", "status": "empty"',
      '"name": "empty", "baselineState": "empty", "status": "missingKey"',
    );
    expect(broken).not.toBe(baselineHtml);
    expect(() => parseBaseline(broken)).toThrow(/missingKey/);
  });
});

describe("checkFixture", () => {
  it("checkFixture reports drift with the owed counts", () => {
    const tracked = trackedFixtureText();
    const changed = baselineHtml.replace(
      "No messages yet. Send Foreman a message to start.",
      "No messages yet. Start by sending Foreman a message.",
    );
    expect(changed).not.toBe(baselineHtml);
    const result = failed(checkFixture(changed, tracked));
    expect(result.reason).toBe("drift");
    expect(result.owed).toEqual(trackedFixture().counts);
  });

  it("checkFixture reports drift when a global declaration changes", () => {
    const changed = baselineHtml.replace(
      "font: 14.5px/1.5 -apple-system",
      "font: 15px/1.5 -apple-system",
    );
    expect(changed).not.toBe(baselineHtml);
    const result = failed(checkFixture(changed, trackedFixtureText()));
    expect(result.reason).toBe("drift");
    expect(result.owed).toEqual(trackedFixture().counts);
  });

  it("checkFixture reports the tracked owed counts after a count-changing edit", () => {
    const tracked = trackedFixtureText();
    const changed = baselineHtml.replace(/^[ \t]*\{ "name": "empty".*\n/m, "");
    expect(changed).not.toBe(baselineHtml);
    expect(parseBaseline(changed).counts.states).toBe(10);

    const result = failed(checkFixture(changed, tracked));
    expect(result.reason).toBe("drift");
    if (result.owed === "unknown") throw new Error("expected tracked owed counts");
    expect(result.owed.states).toBe(11);
    expect(result.owed).toEqual(trackedFixture().counts);
  });

  it("checkFixture reports a missing baseline with the owed counts", () => {
    const result = failed(checkFixture(null, trackedFixtureText()));
    expect(result.reason).toBe("baseline-missing");
    expect(result.owed).toEqual(trackedFixture().counts);
  });

  it("checkFixture reports owed unknown with neither file", () => {
    const result = failed(checkFixture(null, null));
    expect(result.reason).toBe("baseline-missing");
    expect(result.owed).toBe("unknown");
  });

  it("renderFixture is stable for the same input", () => {
    const tracked = trackedFixtureText();
    const rendered = renderFixture(parseBaseline(baselineHtml));
    expect(rendered).toBe(renderFixture(fixture));
    expect(rendered).toBe(tracked);
  });
});
