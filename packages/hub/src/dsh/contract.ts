import { rowsOf } from "./compare.ts";
import type { ProfileId } from "./pin.ts";
import { AGENT_PRESET_REGISTRY, CONSOLE_ROWS, CREDENTIAL_ROWS, PROFILE_PATCHES, type SdkDisposition, type SnapshotGeneration } from "./snapshot.ts";
import type { NormalizedTree, NormalizedValue } from "./yaml.ts";

/** One failing assertion of a boundary rule; `checkContract` stamps the rule name. */
export interface RuleCheck {
  readonly row?: string;
  readonly message: string;
}

export interface Rule {
  readonly name: string;
  check(tree: NormalizedTree): RuleCheck[];
}

export interface RuleViolation extends RuleCheck {
  readonly rule: string;
}

/**
 * The profile's established default model: the `agent-default-model` row's `provider`/`model`.
 * `initialize` must name the same pair the runtime would resolve, so the Hub reads it from the
 * effective composition rather than assuming one.
 */
export function defaultModelOf(tree: NormalizedTree): { readonly provider: string; readonly model: string } | null {
  // A disabled row supplies no default: the runtime would not read its model, so neither may admission.
  const row = rowsOf(tree).find((candidate) => candidate.id === "agent-default-model");
  const config = row === undefined || row.disabled || !isPlainObject(row.config) ? undefined : row.config;
  const provider = config?.["provider"];
  const model = config?.["model"];
  if (typeof provider !== "string" || provider.length === 0) return null;
  if (typeof model !== "string" || model.length === 0) return null;
  return { provider, model };
}

/** One profile's boundary contract: the patch it dumps with and the rules its tree must satisfy. */
export interface ProfileContract {
  readonly id: ProfileId;
  readonly patch: string | null;
  readonly rules: readonly Rule[];
}

export function checkContract(contract: ProfileContract, tree: NormalizedTree): RuleViolation[] {
  return contract.rules.flatMap((rule) => rule.check(tree).map((check) => ({ rule: rule.name, ...check })));
}

/**
 * The three boundary contracts bound to one loaded generation: the SDK closure table and the headless
 * baseline come from the same `snapshots/` generation the snapshot comparison used.
 */
export function contractsFor(generation: SnapshotGeneration): Readonly<Record<ProfileId, ProfileContract>> {
  const headless = new Set(rowsOf(generation.snapshots.headless).map((row) => row.id));
  return {
    headless: {
      id: "headless",
      patch: PROFILE_PATCHES.headless,
      rules: [...FOREMAN_RULES, agentPresetRegistry, sessionTitleLlmDisabled],
    },
    sdk: {
      id: "sdk",
      patch: PROFILE_PATCHES.sdk,
      rules: [
        ...FOREMAN_RULES,
        sdkPresetRegistryOff,
        sdkAdditionsClosed(generation.closure),
        sdkOnlyRowsClassified(headless, generation.closure),
        sdkStartupWaitZero,
      ],
    },
    console: { id: "console", patch: PROFILE_PATCHES.console, rules: [consoleExactFive, consoleNoTurnRows, consoleLoopbackHost] },
  };
}

const L3_TOOL_ROWS = ["tool-bash", "tool-pwsh", "tool-fs", "tool-fs-search", "tool-workflow", "tool-terminal", "tool-cordis"];
const L3_TOOL_PREFIXES = ["tool-subagent"];

/** dsh rows that rewrite admitted history; an episode is rotated, never condensed. */
export const CONDENSATION_ROWS = ["compaction-basic", "command-compact", "tool-result-pruner", "image-offload"] as const;

const CONDENSATION_ROW_SET = new Set<string>(CONDENSATION_ROWS);

const l3ToolRows: Rule = {
  name: "l3-tool-rows-absent-or-disabled",
  check: (tree) =>
    rowsOf(tree)
      .filter((row) => (L3_TOOL_ROWS.includes(row.id) || L3_TOOL_PREFIXES.some((prefix) => row.id.startsWith(prefix))) && !row.disabled)
      .map((row) => ({ row: row.id, message: `row ${row.id} is enabled; an L3 tool stays disabled` })),
};

/** Headless adoption reads the registry's projection, so its registry stays mounted. */
const agentPresetRegistry: Rule = {
  name: "agent-preset-registry-enabled",
  check: (tree) => enabledProblems(tree, [AGENT_PRESET_REGISTRY], "agent-preset-registry"),
};

/**
 * The SDK profile ships no agent preset roster: an enabled registry that configures no default refuses
 * every session, so the row stays unmounted and the SDK app reads the model-facing rows from the host.
 */
const sdkPresetRegistryOff: Rule = {
  name: "agent-preset-registry-off",
  check: (tree) => {
    const row = rowsOf(tree).find((candidate) => candidate.id === AGENT_PRESET_REGISTRY);
    if (row === undefined) {
      return [{ row: AGENT_PRESET_REGISTRY, message: `agent-preset-registry row ${AGENT_PRESET_REGISTRY} is absent` }];
    }
    return row.disabled ? [] : [{ row: row.id, message: "the sdk profile ships no preset roster, so the registry stays disabled" }];
  },
};

const credentialRows: Rule = {
  name: "credential-rows-enabled",
  check: (tree) => enabledProblems(tree, CREDENTIAL_ROWS, "credential"),
};

const noEvidenceWritableRoot: Rule = {
  name: "no-evidence-writable-root",
  check: (tree) =>
    rowsOf(tree).flatMap((row) => {
      const problems: RuleCheck[] = [];
      if (isPlainObject(row.config)) {
        const roots = row.config["additionalWritableRoots"];
        // A `!!js` scalar stays data, so dsh resolves it at launch instead of the dump granting a root.
        const deferred = isPlainObject(roots) && Object.keys(roots).length === 1 && typeof roots["__jsExpr"] === "string";
        if (roots !== undefined && !deferred) {
          problems.push({ row: row.id, message: `row ${row.id} grants a concrete additionalWritableRoots value` });
        }
      }
      for (const value of stringsOf(row.config)) {
        if (value === "--add-dir" || value.startsWith("--add-dir=")) {
          problems.push({ row: row.id, message: `row ${row.id} passes a --add-dir launch argument` });
        }
      }
      return problems;
    }),
};

/** Every closure row must be present with its frozen disposition; a lost row is a rule failure, not only drift. */
function sdkAdditionsClosed(closure: Readonly<Record<string, SdkDisposition>>): Rule {
  return {
    name: "sdk-additions-closed",
    check: (tree) => {
      const rows = new Map(rowsOf(tree).map((row) => [row.id, row]));
      return Object.entries(closure).flatMap(([id, disposition]) => {
        const row = rows.get(id);
        if (row === undefined) return [{ row: id, message: `closure row ${id} is absent` }];
        if (disposition === "closed" && !row.disabled) return [{ row: id, message: `closure row ${id} must stay disabled` }];
        if (disposition === "required-enabled" && row.disabled) return [{ row: id, message: `closure row ${id} must stay enabled` }];
        return [];
      });
    },
  };
}

/** The sdk-only set is read against this generation's headless baseline, so it cannot drift apart from it. */
function sdkOnlyRowsClassified(headless: ReadonlySet<string>, closure: Readonly<Record<string, SdkDisposition>>): Rule {
  return {
    name: "sdk-only-rows-classified",
    check: (tree) =>
      rowsOf(tree)
        // A disabled row renders nothing, so it is an extra the boundary permits on both profiles.
        .filter((row) => !row.disabled && !headless.has(row.id) && !Object.hasOwn(closure, row.id))
        .map((row) => ({ row: row.id, message: `sdk-only row ${row.id} is not classified in sdk-closure.json` })),
  };
}

const CONSOLE_ROW_SET = new Set<string>(CONSOLE_ROWS);

const consoleExactFive: Rule = {
  name: "console-exact-five",
  check: (tree) => {
    const rows = rowsOf(tree);
    const problems = enabledProblems(tree, CONSOLE_ROWS, "console");
    for (const row of rows) {
      if (!row.disabled && !CONSOLE_ROW_SET.has(row.id)) problems.push({ row: row.id, message: `console row ${row.id} is not one of the five` });
    }
    return problems;
  },
};

const TURN_ROWS = [/^agent/, /^tool-/, /persistence/, /sandbox/];

const consoleNoTurnRows: Rule = {
  name: "console-no-turn-rows",
  check: (tree) =>
    rowsOf(tree)
      // A disabled row renders nothing, so it is not a turn in the console.
      .filter((row) => !row.disabled && TURN_ROWS.some((pattern) => pattern.test(row.id)))
      .map((row) => ({ row: row.id, message: `console row ${row.id} is a turn row` })),
};

const consoleLoopbackHost: Rule = {
  name: "console-loopback-host",
  check: (tree) => {
    const webserver = rowsOf(tree).find((row) => row.id === "webserver");
    const config = webserver !== undefined && isPlainObject(webserver.config) ? webserver.config : undefined;
    const problems: RuleCheck[] = [];
    if (config === undefined || config["host"] !== "127.0.0.1") {
      problems.push({ row: "webserver", message: `webserver host is ${String(config?.["host"])}, expected 127.0.0.1` });
    }
    if (config === undefined || config["port"] !== 0) {
      problems.push({ row: "webserver", message: `webserver port is ${String(config?.["port"])}, expected 0` });
    }
    return problems;
  },
};

const condensationRowsClosed: Rule = {
  name: "condensation-rows-absent-or-disabled",
  check: (tree) =>
    rowsOf(tree)
      .filter((row) => CONDENSATION_ROW_SET.has(row.id) && !row.disabled)
      .map((row) => ({ row: row.id, message: `row ${row.id} is enabled; admitted history is never replaced inside an episode` })),
};

/** Compass D5 / I-000140: the headless one-shot makes no dsh-owned title call; the row must exist and be disabled. */
const sessionTitleLlmDisabled: Rule = {
  name: "session-title-llm-disabled",
  check: (tree) => {
    const row = rowsOf(tree).find((candidate) => candidate.id === "session-title-llm");
    if (row === undefined) return [{ row: "session-title-llm", message: "session-title-llm row is absent" }];
    return row.disabled ? [] : [{ row: "session-title-llm", message: "session-title-llm row is enabled" }];
  },
};

const personaPrefixLiteral: Rule = {
  name: "persona-prefix-literal",
  check: (tree) => {
    const row = rowsOf(tree).find((candidate) => candidate.id === "system-prompt");
    if (row === undefined) return [{ row: "system-prompt", message: "system-prompt row is absent" }];
    if (row.disabled) return [{ row: "system-prompt", message: "system-prompt row is disabled" }];
    const config = isPlainObject(row.config) ? row.config : undefined;
    const prefix = config?.["personaPrefix"];
    if (typeof prefix !== "string") return [{ row: "system-prompt", message: "personaPrefix is not a string" }];
    if (prefix.trim().length === 0) return [{ row: "system-prompt", message: "personaPrefix is empty after trimming" }];
    if (prefix.includes("{{")) return [{ row: "system-prompt", message: "personaPrefix contains a template variable" }];
    return [];
  },
};

/**
 * Stage 1 of the tool surface: these rows stay disabled or absent on both foreman profiles. The
 * mounted `tool-registry-native` row is excluded (D22): it provides the registry every turn needs
 * and registers no model-visible tool of its own.
 */
export const STAGE1_CLOSED_ROWS = [
  "tool-jobs",
  "tool-web",
  "tool-todo",
  "tool-goal",
  "agent-team",
  "tool-agent-team",
  "tool-skill",
  "user-questions",
] as const;

const STAGE1_ROW_SET = new Set<string>(STAGE1_CLOSED_ROWS);

/** A registry mount, not a model-visible tool: stage 1 keeps the registry and closes the tools. */
const STAGE1_REGISTRY_ROW = "tool-registry-native";

const approvalPolicyNever: Rule = {
  name: "approval-policy-never",
  check: (tree) => {
    const row = rowsOf(tree).find((candidate) => candidate.id === "approval");
    if (row === undefined) return [{ row: "approval", message: "approval row is absent" }];
    if (row.disabled) return [{ row: "approval", message: "approval row is disabled" }];
    const policy = isPlainObject(row.config) ? row.config["policy"] : undefined;
    return policy === "never" ? [] : [{ row: "approval", message: `approval policy is ${String(policy)}, expected the literal never` }];
  },
};

/** The stage-2 start every factory session pins: no approval prompt, writes confined to the workspace. */
const FACTORY_PERMISSION_PRESET = "factory-workspace-write";

/**
 * The table the profiles own outright: `--patch` replaces a row's whole `config`, so each profile
 * restates the shipped bundles; a dropped entry would silently shrink the selector.
 */
const PERMISSION_PRESETS: Readonly<Record<string, { readonly approval: string; readonly sandbox: string }>> = {
  "read-only": { approval: "ask", sandbox: "read-only" },
  "workspace-write": { approval: "ask", sandbox: "workspace-write" },
  "danger-full-access": { approval: "never", sandbox: "danger-full-access" },
  [FACTORY_PERMISSION_PRESET]: { approval: "never", sandbox: "workspace-write" },
};

const permissionPreset: Rule = {
  name: "permission-preset",
  check: (tree) => {
    const row = rowsOf(tree).find((candidate) => candidate.id === "permission");
    if (row === undefined) return [{ row: "permission", message: "permission row is absent" }];
    if (row.disabled) return [{ row: "permission", message: "permission row is disabled" }];
    const presets = isPlainObject(row.config) ? row.config["presets"] : undefined;
    if (!isPlainObject(presets)) return [{ row: "permission", message: "permission row carries no preset table" }];
    const problems: RuleCheck[] = [];
    for (const [name, spec] of Object.entries(PERMISSION_PRESETS)) {
      const bundle = presets[name];
      const approval = isPlainObject(bundle) ? bundle["approval"] : undefined;
      const sandbox = isPlainObject(bundle) ? bundle["sandbox"] : undefined;
      // The dumped tree is untrusted shape: a one-element sequence stringifies to its entry, so each
      // field is compared as normalized data and only the diagnostic falls back to text.
      if (approval !== spec.approval || sandbox !== spec.sandbox) {
        problems.push({
          row: "permission",
          message: `preset ${name} is ${JSON.stringify(approval)}/${JSON.stringify(sandbox)}, expected ${spec.approval}/${spec.sandbox}`,
        });
      }
    }
    const preset = isPlainObject(row.config) ? row.config["defaultPreset"] : undefined;
    if (preset !== FACTORY_PERMISSION_PRESET) {
      problems.push({ row: "permission", message: `default preset is ${String(preset)}, expected the literal ${FACTORY_PERMISSION_PRESET}` });
    }
    return problems;
  },
};

/** The `jobs` row is enforced here, not through STAGE1_CLOSED_ROWS, so one regression yields one diagnostic. */
const jobsUnmounted: Rule = {
  name: "jobs-unmounted",
  check: (tree) =>
    rowsOf(tree)
      .filter((row) => row.id === "jobs" && !row.disabled)
      .map((row) => ({ row: row.id, message: "row jobs is enabled; stage 1 mounts no background job" })),
};

const stage1ClosedRows: Rule = {
  name: "stage1-closed-rows",
  check: (tree) =>
    rowsOf(tree)
      .filter((row) => !row.disabled && row.id !== STAGE1_REGISTRY_ROW && (STAGE1_ROW_SET.has(row.id) || row.id.startsWith("tool-")))
      .map((row) => ({ row: row.id, message: `row ${row.id} is enabled; stage 1 mounts no tool` })),
};

/** D22: the registry is infrastructure the pinned runtime needs to start any turn; it must be mounted. */
const toolRegistryMounted: Rule = {
  name: "tool-registry-mounted",
  check: (tree) => enabledProblems(tree, [STAGE1_REGISTRY_ROW], "tool-registry"),
};

/** The one supervision row both profiles mount; `--patch` replaces a row's whole config. */
export const FACTORY_CARRIER_ROW = "mcp-factory";
/**
 * The row names the Hub-owned plugin, not the client package: the pinned Loader requires a literal
 * name and anchors a relative one against the patch file's directory, so this file ships beside the
 * profile overlays. The plugin is the only thing that mounts the pinned MCP client.
 */
export const FACTORY_CARRIER_PLUGIN = "./factory-carrier-plugin.ts";
const FACTORY_CARRIER_FIELDS: Readonly<Record<string, unknown>> = {
  transport: "stdio",
  serverName: "factory",
  startupTimeoutMs: 10_000,
  toolCallTimeoutMs: 60_000,
  closeTimeoutMs: 5_000,
  failOnStartupError: true,
  toolLoading: "eager",
  expandTemplates: false,
};
const CARRIER_ENV = ["MSTAR_FACTORY_ID", "MSTAR_FACTORY_DIR", "MSTAR_FACTORY_READY_DIR"] as const;
/** Every key the carrier row may carry; anything else could change the one-tool roster. */
const CARRIER_CONFIG_KEYS: ReadonlySet<string> = new Set([
  ...Object.keys(FACTORY_CARRIER_FIELDS),
  "command",
  "args",
  "env",
  "cwd",
  "reconnect",
]);

function isJsExpression(value: unknown, expression: string): boolean {
  return isPlainObject(value) && Object.keys(value).length === 1 && value["__jsExpr"] === expression;
}

const factoryCarrierRow: Rule = {
  name: "factory-carrier-row",
  check: (tree) => {
    const row = rowsOf(tree).find((candidate) => candidate.id === FACTORY_CARRIER_ROW);
    if (row === undefined) return [{ row: FACTORY_CARRIER_ROW, message: `${FACTORY_CARRIER_ROW} row is absent` }];
    const problems: RuleCheck[] = [];
    if (row.disabled) problems.push({ row: row.id, message: "the factory carrier row is disabled" });
    if (row.name !== FACTORY_CARRIER_PLUGIN) {
      problems.push({ row: row.id, message: `name is ${row.name}, expected ${FACTORY_CARRIER_PLUGIN}` });
    }
    const config = isPlainObject(row.config) ? row.config : undefined;
    if (config === undefined) {
      problems.push({ row: row.id, message: "the factory carrier row carries no config" });
      return problems;
    }
    for (const key of Object.keys(config)) {
      if (!CARRIER_CONFIG_KEYS.has(key)) {
        problems.push({ row: row.id, message: `config carries the unknown key ${key}` });
      }
    }
    for (const [field, value] of Object.entries(FACTORY_CARRIER_FIELDS)) {
      if (config[field] !== value) {
        problems.push({ row: row.id, message: `${field} is ${JSON.stringify(config[field])}, expected ${JSON.stringify(value)}` });
      }
    }
    if (!isJsExpression(config["command"], "process.execPath")) {
      problems.push({ row: row.id, message: "command is not the deferred process.execPath" });
    }
    const args = config["args"];
    if (!Array.isArray(args) || args.length !== 1 || !isJsExpression(args[0], "process.env.MSTAR_FACTORY_MCP_ENTRY")) {
      problems.push({ row: row.id, message: "args is not the one deferred MSTAR_FACTORY_MCP_ENTRY" });
    }
    const env = isPlainObject(config["env"]) ? config["env"] : undefined;
    if (
      env === undefined ||
      Object.keys(env).length !== CARRIER_ENV.length ||
      !CARRIER_ENV.every((name) => isJsExpression(env[name], `process.env.${name}`))
    ) {
      problems.push({ row: row.id, message: "env is not the exact three deferred factory values" });
    }
    if (!isJsExpression(config["cwd"], "process.env.MSTAR_FACTORY_DIR")) {
      problems.push({ row: row.id, message: "cwd is not the deferred factory directory" });
    }
    const reconnect = isPlainObject(config["reconnect"]) ? config["reconnect"] : undefined;
    if (reconnect === undefined || Object.keys(reconnect).length !== 1 || reconnect["enabled"] !== false) {
      problems.push({ row: row.id, message: "reconnect is not exactly disabled" });
    }
    return problems;
  },
};

/** The base resource row's three helper tools would join the model-visible roster. */
const mcpResourcesClosed: Rule = {
  name: "mcp-resources-closed",
  check: (tree) => {
    const row = rowsOf(tree).find((candidate) => candidate.id === "mcp-resources");
    if (row === undefined) return [{ row: "mcp-resources", message: "mcp-resources row is absent" }];
    return row.disabled ? [] : [{ row: "mcp-resources", message: "mcp-resources row is enabled" }];
  },
};

/** Exactly one model-visible MCP server: any other enabled `mcp-*` row would add a second roster. */
const noOtherMcpRows: Rule = {
  name: "no-other-mcp-rows",
  check: (tree) =>
    rowsOf(tree)
      .filter(
        (row) =>
          row.id.startsWith("mcp-") &&
          row.id !== FACTORY_CARRIER_ROW &&
          row.id !== "mcp-resources" &&
          !row.disabled,
      )
      .map((row) => ({ row: row.id, message: `row ${row.id} is enabled; only ${FACTORY_CARRIER_ROW} provides tools` })),
};

/** The receipt gate is the readiness authority; the post-settlement manager wait is not. */
const sdkStartupWaitZero: Rule = {
  name: "sdk-startup-wait-zero",
  check: (tree) => {
    const row = rowsOf(tree).find((candidate) => candidate.id === "sdk-jsonrpc-server");
    if (row === undefined) return [{ row: "sdk-jsonrpc-server", message: "sdk-jsonrpc-server row is absent" }];
    if (row.disabled) return [{ row: row.id, message: "sdk-jsonrpc-server row is disabled" }];
    const config = isPlainObject(row.config) ? row.config : undefined;
    return config?.["startupWaitMs"] === 0
      ? []
      : [{ row: row.id, message: `startupWaitMs is ${String(config?.["startupWaitMs"])}, expected 0` }];
  },
};

/** The raw row mappings of a dump or snapshot document; `rowsOf` drops the fields a merge must keep. */
function rawRows(tree: NormalizedTree): Record<string, NormalizedValue>[] {
  const list: readonly unknown[] = Array.isArray(tree)
    ? tree
    : isPlainObject(tree) && Array.isArray(tree["config"])
      ? (tree["config"] as readonly unknown[])
      : [];
  return list.filter(
    (row): row is Record<string, NormalizedValue> => isPlainObject(row) && typeof row["id"] === "string",
  );
}

/**
 * The composition a launch actually produces: the frozen base profile plus the live overlay's
 * declarations. An insert appends (or overrides an id the base already dumps), a normal patch
 * replaces fields only on an existing row, and — matching dsh — a patch naming a missing row is
 * skipped rather than added.
 */
export function launchComposition(base: NormalizedTree, overlayRows: readonly OverlayRow[]): NormalizedTree {
  const rows = new Map<string, Record<string, NormalizedValue>>();
  const order: string[] = [];
  for (const row of rawRows(base)) {
    const id = row["id"] as string;
    if (!rows.has(id)) order.push(id);
    rows.set(id, row);
  }
  for (const entry of overlayRows) {
    const id = entry.row["id"] as string;
    const existing = rows.get(id);
    if (existing === undefined && entry.insert === null) continue;
    if (existing === undefined) order.push(id);
    rows.set(id, { ...existing, ...entry.row });
  }
  const merged: NormalizedValue[] = [];
  for (const id of order) merged.push(rows.get(id) as Record<string, NormalizedValue>);
  return merged;
}

/** Where an overlay declaration inserts its rows: `null` means a normal patch position. */
export interface InsertDeclaration {
  /** The wrapper's target group id, or `null` for a root insert (dsh appends to the tree). */
  readonly targetId: string | null;
}

/** One live overlay declaration: the row itself and its insertion target, if any. */
export interface OverlayRow {
  readonly row: Record<string, NormalizedValue>;
  readonly insert: InsertDeclaration | null;
}

/**
 * The raw row declarations of one overlay document. An `insert:` wrapper's target and rows are
 * kept: a row moved into a normal patch position, an insert retargeted at another group, or a
 * target dsh cannot resolve are different launch compositions even when the row's fields are
 * identical, because dsh would patch a row or skip the insertion instead of adding it.
 */
export function overlayRows(overlay: NormalizedValue): OverlayRow[] | null {
  if (!Array.isArray(overlay)) return null;
  const rows: OverlayRow[] = [];
  for (const entry of overlay) {
    if (!isPlainObject(entry)) return null;
    const insert = entry["insert"];
    if (Array.isArray(insert)) {
      const target = entry["id"];
      if (target !== undefined && (typeof target !== "string" || target.length === 0)) return null;
      const declaration: InsertDeclaration = { targetId: typeof target === "string" ? target : null };
      for (const row of insert) {
        if (!isPlainObject(row) || typeof row["id"] !== "string") return null;
        rows.push({ row: row as Record<string, NormalizedValue>, insert: declaration });
      }
      continue;
    }
    if (typeof entry["id"] !== "string") return null;
    rows.push({ row: entry as Record<string, NormalizedValue>, insert: null });
  }
  return rows;
}

/** Structural equality for normalized JSON data (key order does not matter). */
function equalValue(left: NormalizedValue, right: NormalizedValue): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => equalValue(item, right[index] as NormalizedValue))
    );
  }
  if (isPlainObject(left) || isPlainObject(right)) {
    if (!isPlainObject(left) || !isPlainObject(right)) return false;
    const keys = Object.keys(left);
    return (
      keys.length === Object.keys(right).length &&
      keys.every((key) => equalValue(left[key] as NormalizedValue, right[key] as NormalizedValue))
    );
  }
  return Object.is(left, right);
}

/** dsh inserts into a target only when the tree already has that group with a row list. */
function isGroupRow(row: Record<string, NormalizedValue>): boolean {
  return row["group"] === true && Array.isArray(row["config"]);
}

/**
 * Structural problems in the live patch itself, including declarations the normative set does not
 * name: a duplicate row id, a normal patch whose target row the pinned base does not carry, and an
 * insert whose target is not a group with a row list. dsh applies declarations sequentially, so a
 * target is resolved against the base plus the declarations before it — never against the final
 * composition, where a group declared later would falsely satisfy an earlier insert.
 */
function liveProblems(base: NormalizedTree, rows: readonly OverlayRow[]): RuleViolation[] {
  const problems: RuleViolation[] = [];
  const baseRows = rawRows(base);
  const known = new Set(baseRows.map((row) => row["id"] as string));
  const groups = new Set(baseRows.filter(isGroupRow).map((row) => row["id"] as string));
  // The row each declaration leaves behind: a patch merges onto the base row or onto the earlier
  // declaration of the same id, so a later insert sees the shape dsh would apply.
  const shapes = new Map(baseRows.map((row) => [row["id"] as string, row]));
  const seen = new Set<string>();
  for (const entry of rows) {
    const id = entry.row["id"] as string;
    if (seen.has(id)) {
      problems.push({
        rule: "overlay-well-formed",
        row: id,
        message: `the launch overlay declares row ${id} more than once`,
      });
    }
    seen.add(id);
    if (entry.insert === null) {
      if (!known.has(id)) {
        problems.push({
          rule: "overlay-well-formed",
          row: id,
          message: `the launch overlay patches row ${id}, which the pinned base does not carry`,
        });
      }
      const merged = { ...shapes.get(id), ...entry.row };
      shapes.set(id, merged);
      // The patch decides the row's shape for later inserts: it can start being a group, stop being
      // one, or lose its row list, and the sequential check must follow all three.
      if (isGroupRow(merged)) groups.add(id);
      else groups.delete(id);
      continue;
    }
    if (entry.insert.targetId !== null && !groups.has(entry.insert.targetId)) {
      problems.push({
        rule: "overlay-well-formed",
        row: id,
        message: `the insert target ${entry.insert.targetId} for row ${id} does not resolve to a group with a row list before this declaration`,
      });
    }
    known.add(id);
    shapes.set(id, entry.row);
    if (isGroupRow(entry.row)) groups.add(id);
  }
  return problems;
}

/** The model rows of one pinned base that a live overlay may reconfigure: the default and `llm` rows. */
const MODEL_ROW = /^agent-default-model$|^llm(-|$)/;
/** A model row may supply only these top-level fields; `name` (the executable plugin) is refused. */
const MODEL_ROW_FIELDS: Readonly<Record<string, true>> = { id: true, config: true, disabled: true };
/** The default-model row selects a route: its config carries exactly the provider and model. */
const DEFAULT_MODEL_FIELDS: Readonly<Record<string, true>> = { provider: true, model: true };

/**
 * A live declaration outside the normative set must be a disabled extra row, or the permitted config
 * surface of a model row the pinned base already carries. Every other enabled id — an added plugin, a
 * reconfigured pinned row — could mount a capability the boundary never reviewed. A model row may not
 * carry another field, and the default-model row may not carry another config key.
 */
function unclassifiedRows(
  base: NormalizedTree,
  normativeRows: readonly OverlayRow[],
  liveRows: readonly OverlayRow[],
): RuleViolation[] {
  const pinned = new Set(rawRows(base).map((row) => row["id"] as string));
  const normative = new Set(normativeRows.map((entry) => entry.row["id"] as string));
  return liveRows.flatMap((entry) => {
    const id = entry.row["id"] as string;
    if (normative.has(id) || entry.row["disabled"] === true) return [];
    if (!pinned.has(id)) {
      return [
        {
          rule: "overlay-classified-rows",
          row: id,
          message: `the launch overlay enables row ${id}, which no pinned profile row declares`,
        },
      ];
    }
    if (!MODEL_ROW.test(id)) {
      return [
        {
          rule: "overlay-classified-rows",
          row: id,
          message: `the launch overlay reconfigures row ${id}, which the pinned profile does not patch`,
        },
      ];
    }
    const problems: RuleViolation[] = [];
    for (const field of Object.keys(entry.row)) {
      if (Object.hasOwn(MODEL_ROW_FIELDS, field)) continue;
      problems.push({
        rule: "overlay-classified-rows",
        row: id,
        message: `the launch overlay sets ${field} on model row ${id}`,
      });
    }
    if (id === "agent-default-model" && isPlainObject(entry.row["config"])) {
      for (const key of Object.keys(entry.row["config"])) {
        if (Object.hasOwn(DEFAULT_MODEL_FIELDS, key)) continue;
        problems.push({
          rule: "overlay-classified-rows",
          row: id,
          message: `the launch overlay sets ${key} on the default model row`,
        });
      }
    }
    return problems;
  });
}

/**
 * The complete profile boundary for one live launch. The frozen snapshot is a dump of the pinned
 * bundle *with the normative patch applied*, so it cannot stand in for the unpatched base: a row the
 * live patch drops would be silently restored by the snapshot. Rows the normative patch never
 * declares are unaffected by any patch, so the frozen state is their pinned base; every row it does
 * declare must be supplied by the live patch with the same field values, no added fields, and the
 * same insert declaration. Every live declaration is also checked for well-formedness and for being
 * on the pinned or normative boundary, and the composition is checked against the full contract.
 */
export function checkLaunchComposition(
  contract: ProfileContract,
  snapshot: NormalizedTree,
  normativeRows: readonly OverlayRow[],
  liveRows: readonly OverlayRow[],
): RuleViolation[] {
  const composition = launchComposition(snapshot, liveRows);
  const live = new Map(liveRows.map((entry) => [entry.row["id"] as string, entry]));
  const problems: RuleViolation[] = liveProblems(snapshot, liveRows);
  for (const required of normativeRows) {
    const id = required.row["id"] as string;
    const found = live.get(id);
    if (found === undefined) {
      problems.push({
        rule: "overlay-supplies-normative-rows",
        row: id,
        message: `the launch overlay omits row ${id}, so the pinned bundle state would apply`,
      });
      continue;
    }
    const message =
      required.insert === null && found.insert !== null
        ? `the launch overlay inserts row ${id} instead of patching it`
        : required.insert !== null && found.insert === null
          ? `the launch overlay patches row ${id} instead of inserting it`
          : required.insert !== null &&
              found.insert !== null &&
              required.insert.targetId !== found.insert.targetId
            ? `the launch overlay inserts row ${id} at a different target`
            : null;
    if (message !== null) problems.push({ rule: "overlay-supplies-normative-rows", row: id, message });
    for (const [field, value] of Object.entries(required.row)) {
      if (field === "id") continue;
      const supplied = found.row[field];
      if (supplied === undefined) {
        problems.push({
          rule: "overlay-supplies-normative-rows",
          row: id,
          message: `the launch overlay omits ${field} on row ${id}`,
        });
      } else if (!equalValue(value as NormalizedValue, supplied as NormalizedValue)) {
        problems.push({
          rule: "overlay-supplies-normative-rows",
          row: id,
          message: `the launch overlay changes ${field} on row ${id}`,
        });
      }
    }
    // A field the normative row does not declare is a capability the boundary never reviewed; the
    // values it does declare are compared structurally, so a nested addition is caught above.
    for (const field of Object.keys(found.row)) {
      if (field === "id" || Object.hasOwn(required.row, field)) continue;
      problems.push({
        rule: "overlay-supplies-normative-rows",
        row: id,
        message: `the launch overlay adds ${field} to row ${id}`,
      });
    }
  }
  return [...problems, ...unclassifiedRows(snapshot, normativeRows, liveRows), ...checkContract(contract, composition)];
}

const FOREMAN_RULES: readonly Rule[] = [
  l3ToolRows,
  credentialRows,
  noEvidenceWritableRoot,
  condensationRowsClosed,
  personaPrefixLiteral,
  approvalPolicyNever,
  permissionPreset,
  jobsUnmounted,
  stage1ClosedRows,
  toolRegistryMounted,
  factoryCarrierRow,
  mcpResourcesClosed,
  noOtherMcpRows,
];

function enabledProblems(tree: NormalizedTree, ids: readonly string[], kind: string): RuleCheck[] {
  const rows = new Map(rowsOf(tree).map((row) => [row.id, row]));
  return ids.flatMap((id) => {
    const row = rows.get(id);
    if (row === undefined) return [{ row: id, message: `${kind} row ${id} is absent` }];
    return row.disabled ? [{ row: id, message: `${kind} row ${id} is disabled` }] : [];
  });
}

function stringsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsOf);
  if (isPlainObject(value)) return Object.values(value).flatMap(stringsOf);
  return [];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
