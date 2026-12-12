import { expect, test } from "nsh/test";
import { hostReadiness } from "./readiness";

test("the host is ready and onboarding slices state the external-first boundary", () => {
  const report = hostReadiness();
  expect(report.host).toBe("ready");
  expect(report.slices.map((slice) => slice.issue)).toEqual([
    "iter-10",
    "I-000296",
    "I-000297",
    "I-000298",
    "I-000299",
    "I-000300",
    "iter-10",
  ]);
  expect(report.slices.map((slice) => slice.id)).toEqual([
    "node-runtime",
    "pet",
    "in-process-bus",
    "terminal-adapter",
    "panic-isolation",
    "mindcore",
    "sign-in",
  ]);
  const external = report.slices.filter((slice) => slice.state === "external-first");
  expect(external.map((slice) => slice.id)).toEqual(["node-runtime", "sign-in"]);
  for (const slice of external) {
    expect(slice.detail.includes("只检查")).toBe(true);
    expect(slice.detail).not.toMatch(/in-app install|onboarding pending/i);
  }
  const unmigrated = report.slices.filter((slice) => slice.state === "not-migrated");
  expect(unmigrated.map((slice) => slice.id)).toEqual([
    "pet",
    "in-process-bus",
    "terminal-adapter",
    "panic-isolation",
    "mindcore",
  ]);
});

test("the report is deterministic and claims no connectivity", () => {
  expect(hostReadiness()).toEqual(hostReadiness());
  const text = JSON.stringify(hostReadiness());
  expect(text).not.toMatch(/hub|connect|online/i);
  expect(text).not.toContain("I-000301");
});
