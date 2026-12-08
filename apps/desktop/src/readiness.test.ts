import { expect, test } from "nsh/test";
import { hostReadiness } from "./readiness";

test("the host is ready and every unmigrated slice carries its issue", () => {
  const report = hostReadiness();
  expect(report.host).toBe("ready");
  expect(report.slices.map((slice) => slice.issue)).toEqual([
    "I-000294",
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
  for (const slice of report.slices) expect(slice.state).toBe("not-migrated");
});

test("the report is deterministic and claims no connectivity", () => {
  expect(hostReadiness()).toEqual(hostReadiness());
  const text = JSON.stringify(hostReadiness());
  expect(text).not.toMatch(/hub|connect|online/i);
});
