import { describe, expect, it } from "vitest";
import { normalizeDump, serializeTree } from "./yaml.ts";

const HOME = "/tmp/dsh-home";

describe("normalizeDump", () => {
  it("keeps a !!js scalar as data", () => {
    const tree = normalizeDump("- id: a\n  config:\n    task: !!js ctx.headlessStartup.task\n", HOME);

    expect(tree).toEqual([{ config: { task: { __jsExpr: "ctx.headlessStartup.task" } }, id: "a" }]);
  });

  it("sorts object keys recursively and keeps array order", () => {
    const tree = normalizeDump("b: 1\na:\n  z: 2\n  y: 3\nrows:\n  - second\n  - first\n", HOME);

    expect(Object.keys(tree as Record<string, unknown>)).toEqual(["a", "b", "rows"]);
    expect(Object.keys((tree as Record<string, Record<string, unknown>>)["a"]!)).toEqual(["y", "z"]);
    expect((tree as Record<string, string[]>)["rows"]).toEqual(["second", "first"]);
  });

  it("rewrites this home's paths to $DSH_HOME and leaves other paths alone", () => {
    const tree = normalizeDump(
      `- name: ${HOME}/profiles/factory-console/signin\n- name: file://${HOME}/profiles/factory-console/signin\n- name: prefix ${HOME}/a and ${HOME}/b\n- name: prefix ${HOME} and suffix\n- name: ${HOME}\n- name: ${HOME}-other/x\n- name: /opt/elsewhere\n`,
      HOME,
    );

    expect(tree).toEqual([
      { name: "$DSH_HOME/profiles/factory-console/signin" },
      { name: "file://$DSH_HOME/profiles/factory-console/signin" },
      { name: "prefix $DSH_HOME/a and $DSH_HOME/b" },
      { name: "prefix $DSH_HOME and suffix" },
      { name: "$DSH_HOME" },
      { name: `${HOME}-other/x` },
      { name: "/opt/elsewhere" },
    ]);
  });

  it("returns a plugin the loader resolved against the overlay's directory to its relative name", () => {
    const tree = normalizeDump(
      `- name: file:///checkout/profiles/factory-carrier-plugin.ts\n- name: file:///checkout/profiles-other/plugin.ts\n`,
      HOME,
      "/checkout/profiles/foreman-sdk.yml",
    );

    expect(tree).toEqual([
      { name: "./factory-carrier-plugin.ts" },
      { name: "file:///checkout/profiles-other/plugin.ts" },
    ]);
  });

  it("serializes with two-space indentation and one trailing newline", () => {
    const text = serializeTree(normalizeDump("- id: a\n", HOME));

    expect(text).toBe('[\n  {\n    "id": "a"\n  }\n]\n');
  });
});
