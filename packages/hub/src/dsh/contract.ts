import { rowsOf } from "./compare.ts";
import type { ProfileId } from "./pin.ts";
import { PROFILE_PATCHES, loadGeneration, type SdkDisposition } from "./snapshot.ts";
import type { NormalizedTree } from "./yaml.ts";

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
 * Row id → disposition, frozen from the tracked `snapshots/sdk-closure.json`. A broken generation is
 * reported by the guard itself; the empty table it leaves behind makes every SDK-only row a violation.
 */
export const SDK_CLOSURE: Readonly<Record<string, SdkDisposition>> = frozenClosure();

function frozenClosure(): Readonly<Record<string, SdkDisposition>> {
  try {
    return loadGeneration().closure;
  } catch {
    return {};
  }
}

let headlessBaseline: ReadonlySet<string> | undefined;

/** The frozen headless row set; an SDK row outside it is an addition the closure table must classify. */
function headlessRows(): ReadonlySet<string> {
  headlessBaseline ??= new Set(rowsOf(loadGeneration().snapshots.headless).map((row) => row.id));
  return headlessBaseline;
}

const L3_TOOL_ROWS = ["tool-bash", "tool-pwsh", "tool-fs", "tool-fs-search", "tool-workflow", "tool-terminal", "tool-cordis"];
const L3_TOOL_PREFIXES = ["tool-subagent"];

const l3ToolRows: Rule = {
  name: "l3-tool-rows-absent-or-disabled",
  check: (tree) =>
    rowsOf(tree)
      .filter((row) => (L3_TOOL_ROWS.includes(row.id) || L3_TOOL_PREFIXES.some((prefix) => row.id.startsWith(prefix))) && !row.disabled)
      .map((row) => ({ row: row.id, message: `row ${row.id} is enabled; an L3 tool stays disabled` })),
};

const agentPresetRegistry: Rule = {
  name: "agent-preset-registry-enabled",
  check: (tree) => enabledProblems(tree, ["agent-preset-registry"], "agent-preset-registry"),
};

const credentialRows: Rule = {
  name: "credential-rows-enabled",
  check: (tree) => enabledProblems(tree, ["credentials", "authorization", "deepseek-account"], "credential"),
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

const sdkAdditionsClosed: Rule = {
  name: "sdk-additions-closed",
  check: (tree) => {
    const rows = new Map(rowsOf(tree).map((row) => [row.id, row]));
    // A lost row is snapshot drift; this rule only judges the disposition of the rows that are there.
    return Object.entries(SDK_CLOSURE).flatMap(([id, disposition]) => {
      const row = rows.get(id);
      if (row === undefined) return [];
      if (disposition === "closed" && !row.disabled) return [{ row: id, message: `closure row ${id} must stay disabled` }];
      if (disposition === "required-enabled" && row.disabled) return [{ row: id, message: `closure row ${id} must stay enabled` }];
      return [];
    });
  },
};

const sdkOnlyRowsClassified: Rule = {
  name: "sdk-only-rows-classified",
  check: (tree) => {
    const baseline = headlessRows();
    return rowsOf(tree)
      .filter((row) => !baseline.has(row.id) && !Object.hasOwn(SDK_CLOSURE, row.id))
      .map((row) => ({ row: row.id, message: `sdk-only row ${row.id} is not classified in sdk-closure.json` }));
  },
};

const CONSOLE_ROWS = ["credentials", "authorization", "webserver", "deepseek-account", "factory-console-signin"];
const CONSOLE_ROW_SET = new Set(CONSOLE_ROWS);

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
      .filter((row) => TURN_ROWS.some((pattern) => pattern.test(row.id)))
      .map((row) => ({ row: row.id, message: `console row ${row.id} is a turn row` })),
};

const consoleLoopbackHost: Rule = {
  name: "console-loopback-host",
  check: (tree) => {
    const webserver = rowsOf(tree).find((row) => row.id === "webserver");
    const host = webserver !== undefined && isPlainObject(webserver.config) ? webserver.config["host"] : undefined;
    return host === "127.0.0.1" ? [] : [{ row: "webserver", message: `webserver host is ${String(host)}, expected 127.0.0.1` }];
  },
};

const FOREMAN_RULES: readonly Rule[] = [l3ToolRows, agentPresetRegistry, credentialRows, noEvidenceWritableRoot];

/** The three normative boundary contracts, one per guard profile. */
export const CONTRACTS: Readonly<Record<ProfileId, ProfileContract>> = {
  headless: { id: "headless", patch: PROFILE_PATCHES.headless, rules: FOREMAN_RULES },
  sdk: { id: "sdk", patch: PROFILE_PATCHES.sdk, rules: [...FOREMAN_RULES, sdkAdditionsClosed, sdkOnlyRowsClassified] },
  console: { id: "console", patch: PROFILE_PATCHES.console, rules: [consoleExactFive, consoleNoTurnRows, consoleLoopbackHost] },
};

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
