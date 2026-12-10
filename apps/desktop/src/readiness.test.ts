import { expect, test } from "nsh/test";
import { hostReadiness } from "./readiness";

test("the host is ready and every pending slice carries its issue", () => {
  const report = hostReadiness();
  expect(report.host).toBe("ready");
  expect(report.slices.map((slice) => slice.issue)).toEqual([
    "I-000301",
    "I-000295",
    "I-000296",
    "I-000297",
    "I-000298",
    "I-000299",
    "I-000300",
    "I-000301",
  ]);
  expect(report.slices.map((slice) => slice.id)).toEqual([
    "node-runtime",
    "updater",
    "pet",
    "in-process-bus",
    "terminal-adapter",
    "panic-isolation",
    "mindcore",
    "sign-in",
  ]);
  // I-000301 owns the in-app entry (and sign-in); the CLI runtime it installs is delivered.
  const node = report.slices.find((slice) => slice.id === "node-runtime");
  expect(node?.state).toBe("host-pending");
  if (node?.state !== "host-pending") throw new Error("node-runtime must be host-pending");
  expect(node.issue).toBe("I-000301");
  expect(node.detail.includes("CLI runtime ready")).toBe(true);
  expect(node.detail.includes("in-app install/onboarding pending")).toBe(true);
  const unmigrated = report.slices.filter((slice) => slice.state === "not-migrated");
  expect(unmigrated.map((slice) => slice.id)).toEqual([
    "updater",
    "pet",
    "in-process-bus",
    "terminal-adapter",
    "panic-isolation",
    "mindcore",
    "sign-in",
  ]);
});

test("the report is deterministic and claims no connectivity", () => {
  expect(hostReadiness()).toEqual(hostReadiness());
  const text = JSON.stringify(hostReadiness());
  expect(text).not.toMatch(/hub|connect|online/i);
});
