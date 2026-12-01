import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONTRACTS, SDK_CLOSURE, checkContract, type RuleViolation } from "./contract.ts";
import { DSH_PIN } from "./pin.ts";
import type { NormalizedTree } from "./yaml.ts";

function committed(profile: "headless" | "sdk" | "console"): NormalizedTree {
  const document = JSON.parse(readFileSync(new URL(`./snapshots/${profile}.json`, import.meta.url), "utf8")) as { config: NormalizedTree };
  return document.config;
}

function closureFile(): { pin: string; rows: { id: string; disposition: "closed" | "required-enabled" }[] } {
  return JSON.parse(readFileSync(new URL("./snapshots/sdk-closure.json", import.meta.url), "utf8")) as never;
}

const HEADLESS = [
  { id: "credentials", name: "credentials" },
  { id: "authorization", name: "authorization" },
  { id: "deepseek-account", name: "deepseek-account" },
  { id: "agent-preset-registry", name: "agent-preset-registry" },
  { id: "tool-bash", disabled: true },
];

const SDK = [...HEADLESS, { id: "sdk-app-startup" }, { id: "action-cards", disabled: true }];

const CONSOLE = [
  { id: "credentials", name: "credentials" },
  { id: "authorization", name: "authorization" },
  { id: "webserver", config: { host: "127.0.0.1", port: 0 } },
  { id: "deepseek-account", name: "deepseek-account" },
  { id: "factory-console-signin", name: "signin" },
];

const names = (violations: RuleViolation[]): string[] => violations.map((violation) => `${violation.rule}:${violation.row ?? ""}`);

describe("headless contract", () => {
  it("passes a minimal compliant tree", () => {
    expect(checkContract(CONTRACTS.headless, HEADLESS)).toEqual([]);
  });

  it("passes the committed headless snapshot", () => {
    expect(checkContract(CONTRACTS.headless, committed("headless"))).toEqual([]);
  });

  it("fails an enabled L3 tool row naming the row", () => {
    const violations = checkContract(CONTRACTS.headless, [...HEADLESS, { id: "tool-subagent-control" }]);
    expect(names(violations)).toEqual(["l3-tool-rows-absent-or-disabled:tool-subagent-control"]);
  });

  it("fails a disabled agent-preset-registry naming the row", () => {
    const tree = HEADLESS.map((row) => (row.id === "agent-preset-registry" ? { ...row, disabled: true } : row));
    expect(names(checkContract(CONTRACTS.headless, tree))).toEqual(["agent-preset-registry-enabled:agent-preset-registry"]);
  });

  it("fails a missing credential row naming the row", () => {
    const tree = HEADLESS.filter((row) => row.id !== "credentials");
    expect(names(checkContract(CONTRACTS.headless, tree))).toEqual(["credential-rows-enabled:credentials"]);
  });

  it("fails a concrete additionalWritableRoots value naming the row", () => {
    const tree = [...HEADLESS, { id: "sandbox-policy", config: { additionalWritableRoots: ["/tmp/evidence"] } }];
    expect(names(checkContract(CONTRACTS.headless, tree))).toEqual(["no-evidence-writable-root:sandbox-policy"]);
  });

  it("fails an --add-dir launch argument naming the row", () => {
    const tree = [...HEADLESS, { id: "headless-startup", config: { args: ["--agents", "--add-dir", "/tmp/evidence"] } }];
    expect(names(checkContract(CONTRACTS.headless, tree))).toEqual(["no-evidence-writable-root:headless-startup"]);
  });

  it("accepts the deferred startup expression for additionalWritableRoots", () => {
    const tree = [...HEADLESS, { id: "sandbox-policy", config: { additionalWritableRoots: { __jsExpr: "ctx.headlessStartup.additionalWritableRoots" } } }];
    expect(checkContract(CONTRACTS.headless, tree)).toEqual([]);
  });
});

describe("sdk contract", () => {
  it("passes a minimal compliant tree", () => {
    expect(checkContract(CONTRACTS.sdk, SDK)).toEqual([]);
  });

  it("passes the committed sdk snapshot", () => {
    expect(checkContract(CONTRACTS.sdk, committed("sdk"))).toEqual([]);
  });

  it("fails a closed addition that is enabled naming the row", () => {
    const tree = SDK.map((row) => (row.id === "action-cards" ? { ...row, disabled: false } : row));
    expect(names(checkContract(CONTRACTS.sdk, tree))).toEqual(["sdk-additions-closed:action-cards"]);
  });

  it("fails a required-enabled addition that is disabled naming the row", () => {
    const tree = SDK.map((row) => (row.id === "sdk-app-startup" ? { ...row, disabled: true } : row));
    expect(names(checkContract(CONTRACTS.sdk, tree))).toEqual(["sdk-additions-closed:sdk-app-startup"]);
  });

  it("fails an sdk-only row the closure table does not classify", () => {
    const violations = checkContract(CONTRACTS.sdk, [...SDK, { id: "mystery-row" }]);
    expect(names(violations)).toEqual(["sdk-only-rows-classified:mystery-row"]);
  });

  it("accepts a headless row the closure table does not classify", () => {
    expect(checkContract(CONTRACTS.sdk, [...SDK, { id: "tool-jobs" }])).toEqual([]);
  });
});

describe("console contract", () => {
  it("passes a minimal compliant tree", () => {
    expect(checkContract(CONTRACTS.console, CONSOLE)).toEqual([]);
  });

  it("passes the committed console snapshot", () => {
    expect(checkContract(CONTRACTS.console, committed("console"))).toEqual([]);
  });

  it("fails a sixth console row naming the row", () => {
    expect(names(checkContract(CONTRACTS.console, [...CONSOLE, { id: "timer" }]))).toEqual(["console-exact-five:timer"]);
  });

  it("fails a disabled console row naming the row", () => {
    const tree = CONSOLE.map((row) => (row.id === "credentials" ? { ...row, disabled: true } : row));
    expect(names(checkContract(CONTRACTS.console, tree))).toEqual(["console-exact-five:credentials"]);
  });

  it("fails a missing console row naming the row", () => {
    const tree = CONSOLE.filter((row) => row.id !== "factory-console-signin");
    expect(names(checkContract(CONTRACTS.console, tree))).toEqual(["console-exact-five:factory-console-signin"]);
  });

  it("fails a turn row naming the row", () => {
    const violations = checkContract(CONTRACTS.console, [...CONSOLE, { id: "tool-todo" }]);
    expect(names(violations)).toEqual(["console-exact-five:tool-todo", "console-no-turn-rows:tool-todo"]);
  });

  it("fails a non-loopback host naming the row", () => {
    const tree = CONSOLE.map((row) => (row.id === "webserver" ? { ...row, config: { host: "0.0.0.0" } } : row));
    expect(names(checkContract(CONTRACTS.console, tree))).toEqual(["console-loopback-host:webserver"]);
  });
});

describe("SDK_CLOSURE", () => {
  it("matches the tracked sdk-closure.json row set and dispositions", () => {
    const file = closureFile();
    expect(Object.keys(SDK_CLOSURE).sort()).toEqual(file.rows.map((row) => row.id).sort());
    expect(SDK_CLOSURE).toEqual(Object.fromEntries(file.rows.map((row) => [row.id, row.disposition])));
  });

  it("is pinned to DSH_PIN.version", () => {
    expect(closureFile().pin).toBe(DSH_PIN.version);
  });
});
