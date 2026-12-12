import { defaultModelOf, launchComposition } from "./contract.ts";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  checkContract,
  checkLaunchComposition,
  contractsFor,
  overlayRows as parseOverlayRows,
  STAGE1_CLOSED_ROWS,
  type OverlayRow,
  type RuleViolation,
} from "./contract.ts";
import { DSH_PIN } from "./pin.ts";
import type { SdkDisposition, SnapshotGeneration } from "./snapshot.ts";
import { loadOverlay, type NormalizedTree, type NormalizedValue } from "./yaml.ts";

const HEADLESS_IDS = [
  "credentials",
  "authorization",
  "deepseek-account",
  "approval",
  "permission",
  "agent-preset-registry",
  "tool-bash",
  "tool-jobs",
  "tool-registry-native",
  "jobs",
  "system-prompt",
  "session-title-llm",
  "compaction-basic",
  "command-compact",
  "tool-result-pruner",
  "image-offload",
  "mcp-factory",
  "mcp-resources",
];
const SDK_ONLY: Readonly<Record<string, SdkDisposition>> = {
  "sdk-app-startup": "required-enabled",
  "action-cards": "closed",
  "sdk-jsonrpc-server": "required-enabled",
};

function generation(options: { readonly closure?: Readonly<Record<string, SdkDisposition>>; readonly headless?: readonly string[] } = {}): SnapshotGeneration {
  const closure = { ...SDK_ONLY, ...options.closure };
  const headless = options.headless ?? HEADLESS_IDS;
  return {
    snapshots: {
      headless: headless.map((id) => ({ id })),
      sdk: [...headless.map((id) => ({ id })), ...Object.keys(closure).map((id) => ({ id }))],
      console: [],
    },
    closure,
  };
}

const CONTRACTS = contractsFor(generation());
function committedGeneration(): SnapshotGeneration {
  return {
    snapshots: { headless: committedTree("headless"), sdk: committedTree("sdk"), console: committedTree("console") },
    closure: Object.fromEntries(closureFile().rows.map((row) => [row.id, row.disposition])),
  };
}

// Built from the tracked files directly: this file judges the rules, not the loader's lock.
const COMMITTED = contractsFor(committedGeneration());

function committedTree(profile: "headless" | "sdk" | "console"): NormalizedTree {
  const document = JSON.parse(readFileSync(new URL(`./snapshots/${profile}.json`, import.meta.url), "utf8")) as { config: NormalizedTree };
  return document.config;
}

function closureFile(): { pin: string; rows: { id: string; disposition: SdkDisposition }[] } {
  return JSON.parse(readFileSync(new URL("./snapshots/sdk-closure.json", import.meta.url), "utf8")) as never;
}

const SHIPPED_PRESETS = {
  "read-only": { approval: "ask", sandbox: "read-only" },
  "workspace-write": { approval: "ask", sandbox: "workspace-write" },
  "danger-full-access": { approval: "never", sandbox: "danger-full-access" },
};

/** The stage-2 default: no approval prompt, writes confined to the workspace. */
const FACTORY_PRESET = "factory-workspace-write";

type PermissionFixture = {
  presets: Record<string, { approval: string; sandbox: string }>;
  defaultPreset: string;
};

function permissionConfig(): PermissionFixture {
  return {
    presets: { ...structuredClone(SHIPPED_PRESETS), [FACTORY_PRESET]: { approval: "never", sandbox: "workspace-write" } },
    defaultPreset: FACTORY_PRESET,
  };
}

function jsExpr(expression: string): { readonly __jsExpr: string } {
  return { __jsExpr: expression };
}

/** Rewrites the carrier row's config for one negative case; other rows are untouched. */
function withCarrierConfig(
  tree: readonly NormalizedTree[],
  change: (config: Record<string, NormalizedValue>) => Record<string, NormalizedValue>,
): NormalizedTree[] {
  return tree.map((row) => {
    if (typeof row !== "object" || row === null || !("id" in row) || row.id !== "mcp-factory") return row;
    const config = "config" in row ? row.config : undefined;
    if (typeof config !== "object" || config === null || "length" in config) return row;
    // Narrowed to a plain JSON object by the guard above.
    const current = config as Record<string, NormalizedValue>;
    return { ...row, config: change({ ...current }) };
  });
}

const CARRIER_ROW = {
  id: "mcp-factory",
  name: "./factory-carrier-plugin.ts",
  config: {
    transport: "stdio",
    serverName: "factory",
    command: jsExpr("process.execPath"),
    args: [jsExpr("process.env.MSTAR_FACTORY_MCP_ENTRY")],
    env: {
      MSTAR_FACTORY_ID: jsExpr("process.env.MSTAR_FACTORY_ID"),
      MSTAR_FACTORY_DIR: jsExpr("process.env.MSTAR_FACTORY_DIR"),
      MSTAR_FACTORY_READY_DIR: jsExpr("process.env.MSTAR_FACTORY_READY_DIR"),
    },
    cwd: jsExpr("process.env.MSTAR_FACTORY_DIR"),
    startupTimeoutMs: 10000,
    toolCallTimeoutMs: 60000,
    closeTimeoutMs: 5000,
    failOnStartupError: true,
    reconnect: { enabled: false },
    toolLoading: "eager",
    expandTemplates: false,
  },
};

const HEADLESS_TREE = [
  { id: "credentials", name: "credentials" },
  { id: "authorization", name: "authorization" },
  { id: "deepseek-account", name: "deepseek-account" },
  { id: "agent-preset-registry", name: "agent-preset-registry" },
  { id: "tool-bash", disabled: true },
  { id: "tool-registry-native", name: "tool-registry-native" },
  { id: "approval", config: { policy: "never" } },
  { id: "permission", config: permissionConfig() },
  { id: "system-prompt", config: { personaPrefix: "You are the factory foreman." } },
  { id: "session-title-llm", disabled: true },
  CARRIER_ROW,
  { disabled: true, id: "mcp-resources", name: "@deepseek-ai/dsh-mcp-resources" },
];

/** The headless tree with the registry unmounted, as the roster-less sdk profile ships it. */
const SDK_BASE = HEADLESS_TREE.map((row) => (row.id === "agent-preset-registry" ? { ...row, disabled: true } : row));

const SDK_TREE = [
  ...SDK_BASE,
  { id: "sdk-app-startup" },
  { id: "action-cards", disabled: true },
  {
    config: {
      maxTokensAsSuccess: jsExpr(
        "process.env.DSH_MAX_TOKENS_AS_SUCCESS === undefined ? true : JSON.parse(process.env.DSH_MAX_TOKENS_AS_SUCCESS)",
      ),
      startupWaitMs: 0,
    },
    id: "sdk-jsonrpc-server",
  },
];

const CONSOLE = [
  { id: "credentials", name: "credentials" },
  { id: "authorization", name: "authorization" },
  { id: "webserver", config: { host: "127.0.0.1", port: 0 } },
  { id: "deepseek-account", name: "deepseek-account" },
  { id: "factory-console-signin", name: "signin" },
];

const names = (violations: RuleViolation[]): string[] => violations.map((violation) => `${violation.rule}:${violation.row ?? ""}`);

describe("default model authority", () => {
  it("reads the effective agent-default-model row of the committed sdk profile", () => {
    expect(defaultModelOf(committedTree("sdk"))).toEqual({ provider: "deepseek-official", model: "deepseek-flash" });
  });

  it("takes an overlay replacement, and refuses a profile that carries none", () => {
    const replaced = launchComposition(committedTree("sdk"), [
      { row: { id: "agent-default-model", config: { provider: "mock", model: "mock-model" } }, insert: null },
    ]);
    expect(defaultModelOf(replaced)).toEqual({ provider: "mock", model: "mock-model" });

    const without = launchComposition(committedTree("sdk"), [
      { row: { id: "agent-default-model", config: { model: "only-a-model" } }, insert: null },
    ]);
    expect(defaultModelOf(without)).toBeNull();
  });

  it("ignores a disabled agent-default-model row", () => {
    const disabled = launchComposition(committedTree("sdk"), [
      {
        row: { id: "agent-default-model", disabled: true, config: { provider: "mock", model: "mock-model" } },
        insert: null,
      },
    ]);
    expect(defaultModelOf(disabled)).toBeNull();
  });
});

describe("headless contract", () => {
  it("passes a minimal compliant tree", () => {
    expect(checkContract(CONTRACTS.headless, HEADLESS_TREE)).toEqual([]);
  });

  it("passes the committed headless snapshot", () => {
    expect(checkContract(COMMITTED.headless, committedTree("headless"))).toEqual([]);
  });

  it("fails an enabled L3 tool row naming the row", () => {
    const violations = checkContract(CONTRACTS.headless, [...HEADLESS_TREE, { id: "tool-subagent-control" }]);
    expect(names(violations)).toEqual(["l3-tool-rows-absent-or-disabled:tool-subagent-control", "stage1-closed-rows:tool-subagent-control"]);
  });

  it("fails a disabled agent-preset-registry naming the row", () => {
    const tree = HEADLESS_TREE.map((row) => (row.id === "agent-preset-registry" ? { ...row, disabled: true } : row));
    expect(names(checkContract(CONTRACTS.headless, tree))).toEqual(["agent-preset-registry-enabled:agent-preset-registry"]);
  });

  it("fails an enabled agent-preset-registry on the roster-less sdk profile", () => {
    const tree = SDK_TREE.map((row) => (row.id === "agent-preset-registry" ? { ...row, disabled: false } : row));
    expect(names(checkContract(CONTRACTS.sdk, tree))).toEqual(["agent-preset-registry-off:agent-preset-registry"]);
  });

  it("fails an absent agent-preset-registry on the roster-less sdk profile", () => {
    const tree = SDK_TREE.filter((row) => row.id !== "agent-preset-registry");
    expect(names(checkContract(CONTRACTS.sdk, tree))).toEqual(["agent-preset-registry-off:agent-preset-registry"]);
  });

  it("fails a missing credential row naming the row", () => {
    const tree = HEADLESS_TREE.filter((row) => row.id !== "credentials");
    expect(names(checkContract(CONTRACTS.headless, tree))).toEqual(["credential-rows-enabled:credentials"]);
  });

  it("fails a concrete additionalWritableRoots value naming the row", () => {
    const tree = [...HEADLESS_TREE, { id: "sandbox-policy", config: { additionalWritableRoots: ["/tmp/evidence"] } }];
    expect(names(checkContract(CONTRACTS.headless, tree))).toEqual(["no-evidence-writable-root:sandbox-policy"]);
  });

  it("fails an --add-dir launch argument naming the row", () => {
    const tree = [...HEADLESS_TREE, { id: "headless-startup", config: { args: ["--agents", "--add-dir", "/tmp/evidence"] } }];
    expect(names(checkContract(CONTRACTS.headless, tree))).toEqual(["no-evidence-writable-root:headless-startup"]);
  });

  it("accepts the deferred startup expression for additionalWritableRoots", () => {
    const tree = [...HEADLESS_TREE, { id: "sandbox-policy", config: { additionalWritableRoots: { __jsExpr: "ctx.headlessStartup.additionalWritableRoots" } } }];
    expect(checkContract(CONTRACTS.headless, tree)).toEqual([]);
  });

  it("fails an enabled condensation row naming the row", () => {
    expect(names(checkContract(CONTRACTS.headless, [...HEADLESS_TREE, { id: "compaction-basic" }]))).toEqual([
      "condensation-rows-absent-or-disabled:compaction-basic",
    ]);
  });

  it("passes a disabled condensation row and an absent one", () => {
    expect(checkContract(CONTRACTS.headless, [...HEADLESS_TREE, { id: "image-offload", disabled: true }])).toEqual([]);
    expect(checkContract(CONTRACTS.headless, [...HEADLESS_TREE, { id: "command-compact", disabled: true }])).toEqual([]);
  });

  it("fails a templated personaPrefix naming the row", () => {
    const tree = HEADLESS_TREE.map((row) => (row.id === "system-prompt" ? { ...row, config: { personaPrefix: "You are {{model}}." } } : row));
    expect(names(checkContract(CONTRACTS.headless, tree))).toEqual(["persona-prefix-literal:system-prompt"]);
  });

  it("fails a disabled system-prompt row naming it", () => {
    const tree = HEADLESS_TREE.map((row) => (row.id === "system-prompt" ? { ...row, disabled: true } : row));
    expect(names(checkContract(CONTRACTS.headless, tree))).toEqual(["persona-prefix-literal:system-prompt"]);
  });

  it("fails a blank personaPrefix naming the row", () => {
    const tree = HEADLESS_TREE.map((row) => (row.id === "system-prompt" ? { ...row, config: { personaPrefix: "   " } } : row));
    expect(names(checkContract(CONTRACTS.headless, tree))).toEqual(["persona-prefix-literal:system-prompt"]);
  });

  it("fails a missing system-prompt row naming it", () => {
    const tree = HEADLESS_TREE.filter((row) => row.id !== "system-prompt");
    expect(names(checkContract(CONTRACTS.headless, tree))).toEqual(["persona-prefix-literal:system-prompt"]);
  });

  it("requires a disabled session-title-llm row on the headless contract", () => {
    const absent = HEADLESS_TREE.filter((row) => row.id !== "session-title-llm");
    expect(names(checkContract(CONTRACTS.headless, absent))).toEqual(["session-title-llm-disabled:session-title-llm"]);

    const enabled = HEADLESS_TREE.map((row) => (row.id === "session-title-llm" ? { ...row, disabled: false } : row));
    expect(names(checkContract(CONTRACTS.headless, enabled))).toEqual(["session-title-llm-disabled:session-title-llm"]);

    expect(checkContract(CONTRACTS.headless, HEADLESS_TREE)).toEqual([]);
  });
});

describe("sdk contract", () => {
  it("passes a minimal compliant tree", () => {
    expect(checkContract(CONTRACTS.sdk, SDK_TREE)).toEqual([]);
  });

  it("passes the committed sdk snapshot", () => {
    expect(checkContract(COMMITTED.sdk, committedTree("sdk"))).toEqual([]);
  });

  it("fails a closed addition that is enabled naming the row", () => {
    const tree = SDK_TREE.map((row) => (row.id === "action-cards" ? { ...row, disabled: false } : row));
    expect(names(checkContract(CONTRACTS.sdk, tree))).toEqual(["sdk-additions-closed:action-cards"]);
  });

  it("fails a required-enabled addition that is disabled naming the row", () => {
    const tree = SDK_TREE.map((row) => (row.id === "sdk-app-startup" ? { ...row, disabled: true } : row));
    expect(names(checkContract(CONTRACTS.sdk, tree))).toEqual(["sdk-additions-closed:sdk-app-startup"]);
  });

  it("fails a missing required-enabled closure row naming it", () => {
    const tree = SDK_TREE.filter((row) => row.id !== "sdk-app-startup");
    expect(names(checkContract(CONTRACTS.sdk, tree))).toEqual(["sdk-additions-closed:sdk-app-startup"]);
  });

  it("fails a missing closed closure row naming it", () => {
    const tree = SDK_TREE.filter((row) => row.id !== "action-cards");
    expect(names(checkContract(CONTRACTS.sdk, tree))).toEqual(["sdk-additions-closed:action-cards"]);
  });

  it("fails an sdk-only row the closure table does not classify", () => {
    const violations = checkContract(CONTRACTS.sdk, [...SDK_TREE, { id: "mystery-row" }]);
    expect(names(violations)).toEqual(["sdk-only-rows-classified:mystery-row"]);
  });

  it("accepts a headless row the closure table does not classify", () => {
    expect(checkContract(CONTRACTS.sdk, [...SDK_TREE, { id: "tool-jobs", disabled: true }])).toEqual([]);
  });

  it("leaves the sdk contract without the session-title-llm rule", () => {
    expect(checkContract(CONTRACTS.sdk, SDK_TREE.filter((row) => row.id !== "session-title-llm"))).toEqual([]);
  });

  it("fails an enabled sdk condensation row naming the row", () => {
    expect(names(checkContract(CONTRACTS.sdk, [...SDK_TREE, { id: "tool-result-pruner" }]))).toEqual([
      "condensation-rows-absent-or-disabled:tool-result-pruner",
      "stage1-closed-rows:tool-result-pruner",
    ]);
  });

  it("fails a templated sdk personaPrefix naming the row", () => {
    const tree = SDK_TREE.map((row) => (row.id === "system-prompt" ? { ...row, config: { personaPrefix: "You are {{model}}." } } : row));
    expect(names(checkContract(CONTRACTS.sdk, tree))).toEqual(["persona-prefix-literal:system-prompt"]);
  });

  it("fails a disabled system-prompt row naming it", () => {
    const tree = SDK_TREE.map((row) => (row.id === "system-prompt" ? { ...row, disabled: true } : row));
    expect(names(checkContract(CONTRACTS.sdk, tree))).toEqual(["persona-prefix-literal:system-prompt"]);
  });

  it("fails a blank personaPrefix naming the row", () => {
    const tree = SDK_TREE.map((row) => (row.id === "system-prompt" ? { ...row, config: { personaPrefix: "   " } } : row));
    expect(names(checkContract(CONTRACTS.sdk, tree))).toEqual(["persona-prefix-literal:system-prompt"]);
  });

  it("binds the closure table and headless baseline to the supplied generation", () => {
    const enabled = [
      ...SDK_BASE,
      { id: "sdk-app-startup" },
      { id: "sdk-jsonrpc-server", config: { startupWaitMs: 0 } },
      { id: "action-cards" },
    ];
    expect(checkContract(contractsFor(generation({ closure: { "action-cards": "required-enabled" } })).sdk, enabled)).toEqual([]);
    expect(names(checkContract(contractsFor(generation({ closure: { "action-cards": "closed" } })).sdk, enabled))).toEqual([
      "sdk-additions-closed:action-cards",
    ]);

    const added = [...SDK_TREE, { id: "new-headless-row" }];
    expect(names(checkContract(CONTRACTS.sdk, added))).toEqual(["sdk-only-rows-classified:new-headless-row"]);
    expect(checkContract(contractsFor(generation({ headless: [...HEADLESS_IDS, "new-headless-row"] })).sdk, added)).toEqual([]);
  });
});

describe("console contract", () => {
  it("passes a minimal compliant tree", () => {
    expect(checkContract(CONTRACTS.console, CONSOLE)).toEqual([]);
  });

  it("passes the committed console snapshot", () => {
    expect(checkContract(COMMITTED.console, committedTree("console"))).toEqual([]);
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

  it("ignores a disabled turn row, which renders nothing", () => {
    expect(checkContract(CONTRACTS.console, [...CONSOLE, { id: "tool-todo", disabled: true }])).toEqual([]);
  });

  it("fails a non-loopback host naming the row", () => {
    const tree = CONSOLE.map((row) => (row.id === "webserver" ? { ...row, config: { host: "0.0.0.0", port: 0 } } : row));
    expect(names(checkContract(CONTRACTS.console, tree))).toEqual(["console-loopback-host:webserver"]);
  });

  it("fails a console port other than 0 naming the row", () => {
    const tree = CONSOLE.map((row) => (row.id === "webserver" ? { ...row, config: { host: "127.0.0.1", port: 8080 } } : row));
    expect(checkContract(CONTRACTS.console, tree)).toEqual([
      { rule: "console-loopback-host", row: "webserver", message: "webserver port is 8080, expected 0" },
    ]);
  });
});

describe("factory carrier contract", () => {
  const foremen = [
    ["headless", CONTRACTS.headless, HEADLESS_TREE],
    ["sdk", CONTRACTS.sdk, SDK_TREE],
  ] as const;

  for (const [profile, contract, tree] of foremen) {
    describe(profile, () => {
      it("fails an absent carrier row naming it", () => {
        const rows = tree.filter((row) => row.id !== "mcp-factory");
        expect(names(checkContract(contract, rows))).toEqual(["factory-carrier-row:mcp-factory"]);
      });

      it("fails a carrier row with a different startup bound", () => {
        const rows = withCarrierConfig(tree, (config) => ({ ...config, startupTimeoutMs: 5000 }));
        expect(names(checkContract(contract, rows))).toEqual(["factory-carrier-row:mcp-factory"]);
      });

      it("fails a carrier row whose env is not the exact three values", () => {
        const rows = withCarrierConfig(tree, (config) => ({
          ...config,
          env: { MSTAR_FACTORY_ID: jsExpr("process.env.MSTAR_FACTORY_ID") },
        }));
        expect(names(checkContract(contract, rows))).toEqual(["factory-carrier-row:mcp-factory"]);
      });

      it("fails a carrier row that reconnects", () => {
        const rows = withCarrierConfig(tree, (config) => ({ ...config, reconnect: { enabled: true } }));
        expect(names(checkContract(contract, rows))).toEqual(["factory-carrier-row:mcp-factory"]);
      });

      it("fails a carrier row carrying an unknown config key", () => {
        const rows = withCarrierConfig(tree, (config) => ({ ...config, toolLoadingMode: "lazy" }));
        expect(names(checkContract(contract, rows))).toEqual(["factory-carrier-row:mcp-factory"]);
      });

      it("fails an enabled mcp-resources row", () => {
        const rows = tree.map((row) => (row.id === "mcp-resources" ? { ...row, disabled: false } : row));
        expect(names(checkContract(contract, rows))).toEqual(["mcp-resources-closed:mcp-resources"]);
      });

      it("fails a second enabled MCP server", () => {
        expect(names(checkContract(contract, [...tree, { id: "mcp-manager" }]))).toContain("no-other-mcp-rows:mcp-manager");
      });

      it("passes the committed snapshot", () => {
        const committed = profile === "headless" ? COMMITTED.headless : COMMITTED.sdk;
        expect(checkContract(committed, committedTree(profile))).toEqual([]);
      });
    });
  }

  it("requires the sdk manager wait to stay 0", () => {
    const rows = SDK_TREE.map((row) =>
      row.id === "sdk-jsonrpc-server" ? { ...row, config: { startupWaitMs: 5000 } } : row,
    );
    expect(names(checkContract(CONTRACTS.sdk, rows))).toEqual(["sdk-startup-wait-zero:sdk-jsonrpc-server"]);
  });
});

describe("stage-1 roster", () => {
  const foremen = [
    ["headless", CONTRACTS.headless, HEADLESS_TREE],
    ["sdk", CONTRACTS.sdk, SDK_TREE],
  ] as const;

  for (const [profile, contract, tree] of foremen) {
    describe(profile, () => {
      it("fails an approval row whose policy is not the literal never", () => {
        const rows = tree.map((row) => (row.id === "approval" ? { ...row, config: { policy: "ask" } } : row));
        expect(names(checkContract(contract, rows))).toEqual(["approval-policy-never:approval"]);
      });

      it("fails a factory preset that drops back to an approval prompt", () => {
        const config = permissionConfig();
        config.presets[FACTORY_PRESET] = { approval: "ask", sandbox: "workspace-write" };
        const rows = tree.map((row) => (row.id === "permission" ? { ...row, config } : row));
        expect(names(checkContract(contract, rows))).toEqual(["permission-preset:permission"]);
      });

      it("fails a factory preset that widens the sandbox to danger-full-access", () => {
        const config = permissionConfig();
        config.presets[FACTORY_PRESET] = { approval: "never", sandbox: "danger-full-access" };
        const rows = tree.map((row) => (row.id === "permission" ? { ...row, config } : row));
        expect(names(checkContract(contract, rows))).toEqual(["permission-preset:permission"]);
      });

      it("fails a factory preset whose field is a one-element sequence", () => {
        for (const field of ["approval", "sandbox"] as const) {
          const config = permissionConfig();
          (config.presets as Record<string, Record<string, unknown>>)[FACTORY_PRESET]![field] = [config.presets[FACTORY_PRESET]![field]];
          const rows = tree.map((row) => (row.id === "permission" ? { ...row, config } : row));
          expect(names(checkContract(contract, rows))).toEqual(["permission-preset:permission"]);
        }
      });

      it("fails a permission table that loses a shipped preset", () => {
        const config = permissionConfig();
        delete config.presets["read-only"];
        const rows = tree.map((row) => (row.id === "permission" ? { ...row, config } : row));
        expect(names(checkContract(contract, rows))).toEqual(["permission-preset:permission"]);
      });

      it("fails a default preset other than the factory preset", () => {
        const config = permissionConfig();
        config.defaultPreset = "workspace-write";
        const rows = tree.map((row) => (row.id === "permission" ? { ...row, config } : row));
        expect(names(checkContract(contract, rows))).toEqual(["permission-preset:permission"]);
      });

      it("fails an absent or disabled permission row", () => {
        const absent = tree.filter((row) => row.id !== "permission");
        expect(names(checkContract(contract, absent))).toEqual(["permission-preset:permission"]);
        const disabled = tree.map((row) => (row.id === "permission" ? { ...row, disabled: true } : row));
        expect(names(checkContract(contract, disabled))).toEqual(["permission-preset:permission"]);
      });

      it("fails a disabled approval row", () => {
        const rows = tree.map((row) => (row.id === "approval" ? { ...row, disabled: true } : row));
        expect(names(checkContract(contract, rows))).toEqual(["approval-policy-never:approval"]);
      });

      it("fails an enabled jobs row", () => {
        expect(names(checkContract(contract, [...tree, { id: "jobs" }]))).toEqual(["jobs-unmounted:jobs"]);
      });

      it("fails each enabled stage-1 closed row naming the row", () => {
        for (const id of STAGE1_CLOSED_ROWS) {
          expect(names(checkContract(contract, [...tree, { id }]))).toContain(`stage1-closed-rows:${id}`);
        }
      });

      it("passes a tree where every stage-1 row is absent", () => {
        expect(checkContract(contract, tree)).toEqual([]);
      });

      it("passes the mounted tool-registry-native row", () => {
        expect(checkContract(contract, tree)).toEqual([]);
      });

      it("fails a disabled tool-registry-native row", () => {
        const rows = tree.map((row) => (row.id === "tool-registry-native" ? { ...row, disabled: true } : row));
        expect(names(checkContract(contract, rows))).toEqual(["tool-registry-mounted:tool-registry-native"]);
      });

      it("fails an absent tool-registry-native row", () => {
        const rows = tree.filter((row) => row.id !== "tool-registry-native");
        expect(names(checkContract(contract, rows))).toEqual(["tool-registry-mounted:tool-registry-native"]);
      });

      it("fails an enabled tool- row outside the closed list", () => {
        expect(names(checkContract(contract, [...tree, { id: "tool-mystery" }]))).toContain("stage1-closed-rows:tool-mystery");
      });
    });
  }
});

describe("generation closure", () => {
  it("matches the tracked sdk-closure.json row set and dispositions", () => {
    const file = closureFile();
    const closure = committedGeneration().closure;
    expect(Object.keys(closure).sort()).toEqual(file.rows.map((row) => row.id).sort());
    expect(closure).toEqual(Object.fromEntries(file.rows.map((row) => [row.id, row.disposition])));
  });

  it("is pinned to DSH_PIN.version", () => {
    expect(closureFile().pin).toBe(DSH_PIN.version);
  });
});

/** The row declarations a tracked overlay file carries, with `insert:` semantics preserved. */
function overlayRows(name: string): OverlayRow[] {
  const overlay = loadOverlay(readFileSync(new URL(`./profiles/${name}`, import.meta.url), "utf8"));
  const rows = parseOverlayRows(overlay);
  if (rows === null) throw new Error(`${name} is not a valid overlay`);
  return rows;
}

describe("launch composition", () => {
  const normative = (profile: "headless" | "sdk"): OverlayRow[] => overlayRows(`foreman-${profile}.yml`);

  it("passes the tracked overlays over the committed snapshots", () => {
    for (const profile of ["headless", "sdk"] as const) {
      const rows = normative(profile);
      expect(
        names(checkContract(COMMITTED[profile], committedTree(profile))),
        profile,
      ).toEqual([]);
      expect(
        names(checkLaunchComposition(COMMITTED[profile], committedTree(profile), rows, rows)),
        profile,
      ).toEqual([]);
    }
  });

  it("fails a native closure the overlay alone reopens", () => {
    const rows = normative("headless").map((entry) =>
      entry.row["id"] === "tool-bash" ? { ...entry, row: { ...entry.row, disabled: false } } : entry,
    );
    expect(
      names(checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows)),
    ).toContain("l3-tool-rows-absent-or-disabled:tool-bash");
  });

  it("fails a live patch that omits a normatively declared row", () => {
    const rows = normative("headless").filter((entry) => entry.row["id"] !== "tool-bash");
    expect(
      names(checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows)),
    ).toContain("overlay-supplies-normative-rows:tool-bash");
  });

  it("fails a live patch that drops a required disabled flag", () => {
    const rows = normative("headless").map((entry) =>
      entry.row["id"] === "tool-bash" ? { ...entry, row: { id: "tool-bash" } } : entry,
    );
    expect(
      names(checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows)),
    ).toContain("overlay-supplies-normative-rows:tool-bash");
  });

  it("fails a live patch that drops a required carrier config field", () => {
    const rows = normative("headless").map((entry) => {
      if (entry.row["id"] !== "mcp-factory") return entry;
      const config = { ...(entry.row["config"] as Record<string, NormalizedValue>) };
      delete config["toolCallTimeoutMs"];
      return { ...entry, row: { ...entry.row, config } };
    });
    expect(
      names(checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows)),
    ).toContain("overlay-supplies-normative-rows:mcp-factory");
  });

  it("fails a normative insert row moved into a normal patch position", () => {
    const rows = normative("headless").map((entry) =>
      entry.row["id"] === "mcp-factory" ? { ...entry, insert: null } : entry,
    );
    expect(
      names(checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows)),
    ).toContain("overlay-supplies-normative-rows:mcp-factory");
  });

  it("fails a normative patch row moved into an insert", () => {
    const rows = normative("headless").map((entry) =>
      entry.row["id"] === "tool-bash" ? { ...entry, insert: { targetId: null } } : entry,
    );
    expect(
      names(checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows)),
    ).toContain("overlay-supplies-normative-rows:tool-bash");
  });

  it("fails a retargeted insert", () => {
    const rows = normative("headless").map((entry) =>
      entry.row["id"] === "mcp-factory" ? { ...entry, insert: { targetId: "mcp-resources" } } : entry,
    );
    expect(
      names(checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows)),
    ).toContain("overlay-supplies-normative-rows:mcp-factory");
  });

  it("fails an insert target that does not resolve to a group", () => {
    const rows = normative("headless").map((entry) =>
      entry.row["id"] === "mcp-factory" ? { ...entry, insert: { targetId: "missing-group" } } : entry,
    );
    const violations = checkLaunchComposition(
      COMMITTED.headless,
      committedTree("headless"),
      rows,
      rows,
    );
    expect(
      violations.some(
        (violation) =>
          violation.rule === "overlay-well-formed" &&
          violation.row === "mcp-factory" &&
          violation.message.includes("does not resolve to a group"),
      ),
    ).toBe(true);
  });

  it("accepts a well-formed extra root insert", () => {
    const rows = [
      ...normative("headless"),
      { row: { id: "extra-row", disabled: true }, insert: { targetId: null } },
    ];
    expect(
      names(checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows)),
    ).toEqual([]);
  });

  it("fails an extra live insert with a missing target", () => {
    const rows = [
      ...normative("headless"),
      { row: { id: "extra-row", disabled: true }, insert: { targetId: "missing-group" } },
    ];
    expect(
      names(checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows)),
    ).toContain("overlay-well-formed:extra-row");
  });

  it("fails an extra live insert whose target is not a group", () => {
    const rows = [
      ...normative("headless"),
      { row: { id: "extra-row", disabled: true }, insert: { targetId: "mcp-resources" } },
    ];
    expect(
      names(checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows)),
    ).toContain("overlay-well-formed:extra-row");
  });

  it("fails an extra live patch naming a row the base does not carry", () => {
    const rows = [...normative("headless"), { row: { id: "ghost-row", disabled: true }, insert: null }];
    expect(
      names(checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows)),
    ).toContain("overlay-well-formed:ghost-row");
  });

  it("fails a live row declared twice", () => {
    const carrier = normative("headless").find((entry) => entry.row["id"] === "mcp-factory");
    if (carrier === undefined) throw new Error("the tracked overlay carries no carrier row");
    const rows = [...normative("headless"), carrier];
    expect(
      names(checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows)),
    ).toContain("overlay-well-formed:mcp-factory");
  });

  it("fails an insert that targets a group declared later in the same patch", () => {
    const rows = [
      ...normative("headless"),
      { row: { id: "early-row", disabled: true }, insert: { targetId: "late-group" } },
      { row: { id: "late-group", group: true, config: [] }, insert: { targetId: null } },
    ];
    expect(
      names(checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows)),
    ).toContain("overlay-well-formed:early-row");
  });

  it("accepts an insert that targets a group declared earlier in the same patch", () => {
    const rows = [
      ...normative("headless"),
      { row: { id: "late-group", group: true, config: [], disabled: true }, insert: { targetId: null } },
      { row: { id: "early-row", disabled: true }, insert: { targetId: "late-group" } },
    ];
    expect(
      names(checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows)),
    ).toEqual([]);
  });

  it("accepts an insert into a base row a normal patch turned into a group", () => {
    // `settings` is a base row the normative overlay never declares, so a live patch converts it in
    // place; that patch must register it, or the insert below is refused for a target dsh resolves.
    const rows = [
      ...normative("headless"),
      { row: { id: "settings", group: true, config: [] }, insert: null },
      { row: { id: "converted-child", disabled: true }, insert: { targetId: "settings" } },
    ];
    const violations = names(
      checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows),
    );
    // The classification rule separately refuses reconfiguring a pinned row this profile never
    // patches; the sequential check still resolves the insert against the group the patch leaves.
    expect(violations).toContain("overlay-classified-rows:settings");
    expect(violations).not.toContain("overlay-well-formed:converted-child");
  });

  it("refuses an insert into a row a later normal patch stops being a group", () => {
    // Sequential application: the insert is judged against the declarations before it only, so a
    // patch that demotes the row afterwards cannot make an earlier insert resolve.
    const rows = [
      ...normative("headless"),
      { row: { id: "demoted-group", group: true, config: [] }, insert: { targetId: null } },
      { row: { id: "demoted-group", group: false }, insert: null },
      { row: { id: "after-demotion", disabled: true }, insert: { targetId: "demoted-group" } },
    ];
    const violations = names(
      checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows),
    );
    // The row is declared twice, and the insert after the demotion is unresolvable.
    expect(violations).toContain("overlay-well-formed:demoted-group");
    expect(violations).toContain("overlay-well-formed:after-demotion");
  });

  it("refuses an insert into a patched row whose row list is no longer an array", () => {
    // `config` replaced by a non-array is not a group with a row list, whatever the flag says.
    const rows = [
      ...normative("headless"),
      { row: { id: "settings", group: true, config: [] }, insert: null },
      { row: { id: "settings", config: { rows: [] } }, insert: null },
      { row: { id: "after-config", disabled: true }, insert: { targetId: "settings" } },
    ];
    expect(
      names(checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows)),
    ).toContain("overlay-well-formed:after-config");
  });

  it("fails an enabled extra plugin row on both profiles", () => {
    for (const profile of ["headless", "sdk"] as const) {
      const rows = [
        ...normative(profile),
        { row: { id: "mcp-extra", name: "@deepseek-ai/dsh-mcp-extra" }, insert: { targetId: null } },
      ];
      expect(
        names(checkLaunchComposition(COMMITTED[profile], committedTree(profile), normative(profile), rows)),
        profile,
      ).toContain("overlay-classified-rows:mcp-extra");
    }
  });

  it("fails an enabled insert of a new id outside the plugin boundary", () => {
    const rows = [
      ...normative("headless"),
      { row: { id: "plugin-extra", name: "@deepseek-ai/dsh-extra" }, insert: { targetId: null } },
    ];
    expect(
      names(checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows)),
    ).toContain("overlay-classified-rows:plugin-extra");
  });

  it("fails an enabled reconfigure of a pinned row the profile does not patch", () => {
    const rows = [...normative("sdk"), { row: { id: "timer", config: { tickMs: 1 } }, insert: null }];
    expect(
      names(checkLaunchComposition(COMMITTED.sdk, committedTree("sdk"), normative("sdk"), rows)),
    ).toContain("overlay-classified-rows:timer");
  });

  it("fails a field added to a normative row", () => {
    const rows = normative("headless").map((entry) =>
      entry.row["id"] === "system-prompt" ? { ...entry, row: { ...entry.row, disabled: false } } : entry,
    );
    expect(
      names(checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows)),
    ).toContain("overlay-supplies-normative-rows:system-prompt");
  });

  it("accepts permitted model changes and disabled extra rows on both profiles", () => {
    for (const profile of ["headless", "sdk"] as const) {
      const rows = [
        ...normative(profile),
        { row: { id: "agent-default-model", config: { provider: "mock", model: "mock-model" } }, insert: null },
        { row: { id: "unused-extra", disabled: true }, insert: { targetId: null } },
      ];
      expect(
        names(checkLaunchComposition(COMMITTED[profile], committedTree(profile), normative(profile), rows)),
        profile,
      ).toEqual([]);
    }
    // The provider surface stays configurable on the model row the pinned base already carries.
    const providers = [
      ...normative("sdk"),
      { row: { id: "llm-pi-ai", config: { providers: { mock: { api: "openai-completions" } } } }, insert: null },
    ];
    expect(
      names(checkLaunchComposition(COMMITTED.sdk, committedTree("sdk"), normative("sdk"), providers)),
    ).toEqual([]);
  });

  it("fails a model row that names another plugin", () => {
    for (const profile of ["headless", "sdk"] as const) {
      const rows = [
        ...normative(profile),
        { row: { id: "llm-pi-ai", name: "@deepseek-ai/dsh-extra" }, insert: null },
      ];
      expect(
        names(checkLaunchComposition(COMMITTED[profile], committedTree(profile), normative(profile), rows)),
        profile,
      ).toContain("overlay-classified-rows:llm-pi-ai");
    }
  });

  it("fails an inserted llm row the pinned base does not carry", () => {
    const rows = [
      ...normative("headless"),
      { row: { id: "llm-rogue", name: "@deepseek-ai/dsh-extra" }, insert: { targetId: null } },
    ];
    expect(
      names(checkLaunchComposition(COMMITTED.headless, committedTree("headless"), normative("headless"), rows)),
    ).toContain("overlay-classified-rows:llm-rogue");
  });

  it("fails a default-model row that carries another config key", () => {
    const rows = [
      ...normative("sdk"),
      {
        row: { id: "agent-default-model", config: { provider: "mock", model: "mock-model", temperature: 0 } },
        insert: null,
      },
    ];
    expect(
      names(checkLaunchComposition(COMMITTED.sdk, committedTree("sdk"), normative("sdk"), rows)),
    ).toContain("overlay-classified-rows:agent-default-model");
  });

  it("fails an empty live patch on both profiles", () => {
    for (const profile of ["headless", "sdk"] as const) {
      const violations = checkLaunchComposition(
        COMMITTED[profile],
        committedTree(profile),
        normative(profile),
        [],
      );
      expect(names(violations), profile).toContain("overlay-supplies-normative-rows:mcp-factory");
    }
  });
});
