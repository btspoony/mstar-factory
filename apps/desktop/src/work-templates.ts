/**
 * Work templates, canonical 4-card role model, 12 specialist leaf role overrides,
 * Mindcore 5-key env binding, Herdr markdown template parser, and multi-orche launcher.
 */
import { AGENT_CATALOG, agentByEntry } from "./agents-hub-catalog";
import {
  MINDCORE_ENV_KEYS,
  type MindcoreEnvKey,
  type RunSessionRequest,
  type WorkerProfile,
  type WorkerSessionRole,
} from "./factory-exec";
import { CODEX_READINESS_WAIT_MS, DEFAULT_READINESS_WAIT_MS } from "./hc-events";

export const CORE_ROLE_CARDS = ["foreman", "pm", "mgr", "drt"] as const;
export type CoreRoleCardId = (typeof CORE_ROLE_CARDS)[number];

export interface CoreRoleCardDefinition {
  readonly id: CoreRoleCardId;
  readonly sessionRole: Exclude<WorkerSessionRole, "worker" | "gate" | "inspector">;
  readonly label: string;
  readonly summary: string;
}

export const CORE_ROLE_CARD_DEFS: readonly CoreRoleCardDefinition[] = [
  { id: "foreman", sessionRole: "orche", label: "工头", summary: "Factory orchestrator" },
  { id: "pm", sessionRole: "pm", label: "研发", summary: "Delivery & implementation lead" },
  { id: "mgr", sessionRole: "mgr", label: "管理", summary: "Audit & portfolio manager" },
  { id: "drt", sessionRole: "drt", label: "专家", summary: "Direct specialist executor" },
];

export const CANONICAL_LEAF_ROLES = [
  "research",
  "architect",
  "fullstack-dev",
  "frontend-dev",
  "fullstack-dev-2",
  "ops-engineer",
  "code-reviewer",
  "qc-specialist",
  "qc-specialist-2",
  "verifier",
  "prototyper",
  "writing-specialist",
] as const;

export type CanonicalLeafRole = (typeof CANONICAL_LEAF_ROLES)[number];

export const DEFAULT_LEAF_ROLE_MODE = "inherit-plugin" as const;
export type LeafRoleMode = typeof DEFAULT_LEAF_ROLE_MODE | "override";

export type TaskRouteKey =
  | "small-fix"
  | "standard-feature"
  | "large-iteration"
  | "research-audit";

export const TASK_ROUTE_MAP: Readonly<Record<TaskRouteKey, readonly ("pm" | "mgr" | "drt")[]>> = {
  "small-fix": ["drt"],
  "standard-feature": ["pm", "mgr"],
  "large-iteration": ["pm", "mgr"],
  "research-audit": ["mgr"],
};

export interface WorkTemplate {
  readonly id: string;
  readonly name: string;
  readonly templateName?: string;
  readonly defaultEngine: WorkerProfile;
  readonly roleEngines: Readonly<Partial<Record<CoreRoleCardId, WorkerProfile>>>;
  readonly leafRoleMode: LeafRoleMode;
  readonly leafOverrides?: Readonly<Partial<Record<CanonicalLeafRole, WorkerProfile>>>;
  readonly routeOverrides?: Readonly<Partial<Record<TaskRouteKey, readonly ("pm" | "mgr" | "drt")[]>>>;
}

export interface WorkTemplateUiDto {
  readonly id: string;
  readonly name: string;
  readonly cards: readonly {
    readonly id: CoreRoleCardId;
    readonly label: string;
    readonly engine: WorkerProfile;
  }[];
  readonly leafRoleMode: LeafRoleMode;
  readonly leafRoles: readonly {
    readonly role: CanonicalLeafRole;
    readonly engine: WorkerProfile | null;
  }[];
}

/** Projects a template into a UI-safe DTO without exposing CLI flags or raw `/skill:*` strings. */
export function toWorkTemplateUiDto(template: WorkTemplate): WorkTemplateUiDto {
  return {
    id: template.id,
    name: template.name,
    cards: CORE_ROLE_CARD_DEFS.map((card) => ({
      id: card.id,
      label: card.label,
      engine: template.roleEngines[card.id] ?? template.defaultEngine,
    })),
    leafRoleMode: template.leafRoleMode,
    leafRoles: CANONICAL_LEAF_ROLES.map((role) => ({
      role,
      engine:
        template.leafRoleMode === "override"
          ? (template.leafOverrides?.[role] ?? null)
          : null,
    })),
  };
}

export interface ResolvedSessionPolicy {
  readonly sessionRole: WorkerSessionRole;
  readonly engine: WorkerProfile;
  readonly keep: true;
  readonly noDaemon: boolean;
  readonly readyWaitMs: number;
  readonly isTemplateRun: boolean;
  readonly extraArgs: readonly string[];
}

export function resolveSessionPolicy(
  template: Pick<WorkTemplate, "templateName">,
  role: CoreRoleCardId | WorkerSessionRole,
  engine: WorkerProfile,
): ResolvedSessionPolicy {
  const sessionRole: WorkerSessionRole = role === "foreman" ? "orche" : role;
  const isCodex = engine === "codex";
  return {
    sessionRole,
    engine,
    keep: true,
    noDaemon: isCodex,
    readyWaitMs: isCodex ? CODEX_READINESS_WAIT_MS : DEFAULT_READINESS_WAIT_MS,
    isTemplateRun: typeof template.templateName === "string" && template.templateName.trim().length > 0,
    extraArgs: isCodex ? ["--no-daemon"] : [],
  };
}

export interface MindcoreEnvBinding {
  readonly authorityRoot: string;
  readonly journalDir: string;
  readonly tenant: string;
  readonly mindId: string;
  readonly principalId: string;
}

export type BuildMindcoreEnvResult =
  | { readonly ok: true; readonly env: Readonly<Record<MindcoreEnvKey, string>> }
  | { readonly ok: false; readonly code: "INVALID_MINDCORE_ENV"; readonly reason: string };

const UNSAFE_ENV_VALUE_RE = /[\u0000\r\n]/;

export function buildMindcoreEnv(binding: MindcoreEnvBinding): BuildMindcoreEnvResult {
  const pairs: readonly [MindcoreEnvKey, string][] = [
    ["MINDCORE_AUTHORITY_ROOT", binding.authorityRoot],
    ["MINDCORE_JOURNAL_DIR", binding.journalDir],
    ["MINDCORE_TENANT", binding.tenant],
    ["MINDCORE_MIND_ID", binding.mindId],
    ["MINDCORE_PRINCIPAL_ID", binding.principalId],
  ];
  const env: Partial<Record<MindcoreEnvKey, string>> = {};
  for (const [key, rawValue] of pairs) {
    if (typeof rawValue !== "string" || rawValue.trim().length === 0) {
      return { ok: false, code: "INVALID_MINDCORE_ENV", reason: `${key} must be a non-empty string` };
    }
    if (UNSAFE_ENV_VALUE_RE.test(rawValue)) {
      return { ok: false, code: "INVALID_MINDCORE_ENV", reason: `${key} contains unsafe control characters` };
    }
    env[key] = rawValue;
  }
  // Double-check closed 5-key contract matches factory-exec SSOT.
  const keys = Object.keys(env);
  if (keys.length !== MINDCORE_ENV_KEYS.length) {
    return { ok: false, code: "INVALID_MINDCORE_ENV", reason: "mindcore env must contain all 5 closed keys" };
  }
  return { ok: true, env: env as Readonly<Record<MindcoreEnvKey, string>> };
}

export interface ParsedHerdrTemplate {
  readonly fileName: string;
  readonly name: string;
  readonly description?: string;
  readonly profile?: string;
  readonly role?: string;
  readonly body: string;
  readonly frontMatter: Readonly<Record<string, unknown>>;
}

function parseScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner.length === 0) return [];
    return inner.split(",").map((part) => parseScalar(part));
  }
  return trimmed;
}

/**
 * Read-only parser for `~/.config/herdr-core/templates/*.md` files with YAML front matter.
 */
export function parseHerdrTemplateMarkdown(
  fileName: string,
  content: string,
): ParsedHerdrTemplate {
  const normalized = content.replace(/\r\n/g, "\n");
  const frontMatter: Record<string, unknown> = {};
  let body = normalized;

  if (normalized.startsWith("---\n")) {
    const closingIdx = normalized.indexOf("\n---\n", 4);
    if (closingIdx !== -1) {
      const yamlBlock = normalized.slice(4, closingIdx);
      body = normalized.slice(closingIdx + 5).trimStart();
      let activeListKey: string | null = null;
      for (const rawLine of yamlBlock.split("\n")) {
        const line = rawLine.trimEnd();
        const trimmed = line.trim();
        if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
        if (trimmed.startsWith("- ") && activeListKey !== null) {
          const current = frontMatter[activeListKey];
          if (Array.isArray(current)) {
            current.push(parseScalar(trimmed.slice(2)));
          }
          continue;
        }
        const colonIdx = trimmed.indexOf(":");
        if (colonIdx === -1) continue;
        const key = trimmed.slice(0, colonIdx).trim();
        const valuePart = trimmed.slice(colonIdx + 1).trim();
        if (key.length === 0) continue;
        if (valuePart.length === 0) {
          frontMatter[key] = [];
          activeListKey = key;
        } else {
          frontMatter[key] = parseScalar(valuePart);
          activeListKey = null;
        }
      }
    }
  }

  const fallbackName = fileName.replace(/^.*[\\/]/, "").replace(/\.md$/i, "");
  const name =
    typeof frontMatter.name === "string" && frontMatter.name.trim().length > 0
      ? frontMatter.name.trim()
      : fallbackName;

  return {
    fileName,
    name,
    ...(typeof frontMatter.description === "string" ? { description: frontMatter.description } : {}),
    ...(typeof frontMatter.profile === "string"
      ? { profile: frontMatter.profile }
      : typeof frontMatter.engine === "string"
        ? { profile: frontMatter.engine }
        : {}),
    ...(typeof frontMatter.role === "string" ? { role: frontMatter.role } : {}),
    body: body.trim(),
    frontMatter,
  };
}

export interface EngineValidationEntry {
  readonly role: string;
  readonly engine: string;
  readonly known: boolean;
  readonly available: boolean;
  readonly displayName: string;
}

export interface TemplateEngineValidationResult {
  readonly ok: boolean;
  readonly catalogSize: number;
  readonly missingFromCatalog: readonly string[];
  readonly unavailable: readonly string[];
  readonly checked: readonly EngineValidationEntry[];
}

export function validateTemplateEngines(
  template: WorkTemplate,
  availableEntries?: readonly string[],
): TemplateEngineValidationResult {
  const availableSet =
    availableEntries !== undefined
      ? new Set(availableEntries.map((entry) => entry.trim().toLowerCase()))
      : null;

  const checks: { readonly role: string; readonly engine: string }[] = CORE_ROLE_CARD_DEFS.map(
    (card) => ({
      role: card.id,
      engine: template.roleEngines[card.id] ?? template.defaultEngine,
    }),
  );

  if (template.leafRoleMode === "override" && template.leafOverrides !== undefined) {
    for (const role of CANONICAL_LEAF_ROLES) {
      const override = template.leafOverrides[role];
      if (override !== undefined) {
        checks.push({ role, engine: override });
      }
    }
  }

  const missing = new Set<string>();
  const unavailable = new Set<string>();
  const checked: EngineValidationEntry[] = checks.map(({ role, engine }) => {
    const entry = agentByEntry(engine);
    const known = entry !== undefined;
    const available = availableSet === null ? known : known && availableSet.has(engine.toLowerCase());
    if (!known) missing.add(engine);
    if (!available) unavailable.add(engine);
    return {
      role,
      engine,
      known,
      available,
      displayName: entry?.name ?? engine,
    };
  });

  return {
    ok: missing.size === 0 && unavailable.size === 0,
    catalogSize: AGENT_CATALOG.length,
    missingFromCatalog: [...missing],
    unavailable: [...unavailable],
    checked,
  };
}

export interface MultiOrcheInstanceInput {
  readonly name?: string;
  readonly principalId: string;
  readonly orderId: string;
  readonly cellId: string;
  readonly dispatchId: string;
  readonly attemptNo?: number;
  readonly task: string;
  readonly repoHandle?: string;
  readonly worktreeHandle?: string;
  readonly parentAddress?: string;
  readonly engine?: WorkerProfile;
}

export interface MultiOrcheLaunchInput {
  readonly factoryId: string;
  readonly template: WorkTemplate;
  readonly mindcore: Omit<MindcoreEnvBinding, "principalId">;
  readonly instances: readonly MultiOrcheInstanceInput[];
}

export type MultiOrcheLaunchResult =
  | { readonly ok: true; readonly specs: readonly RunSessionRequest[] }
  | { readonly ok: false; readonly code: "INVALID_INPUT" | "INVALID_MINDCORE_ENV"; readonly reason: string };

/**
 * Builds `RunSessionRequest` specs for multiple concurrent `orche` worktrees sharing one
 * `factory_id` and one Factory Mind (`mindId`), each with a unique `principalId`.
 */
export function buildMultiOrcheLaunchSpecs(input: MultiOrcheLaunchInput): MultiOrcheLaunchResult {
  if (input.factoryId.trim().length === 0) {
    return { ok: false, code: "INVALID_INPUT", reason: "factoryId is required" };
  }
  if (input.instances.length === 0) {
    return { ok: false, code: "INVALID_INPUT", reason: "at least one orchestrator instance is required" };
  }

  const seenPrincipals = new Set<string>();
  const seenDispatches = new Set<string>();
  const specs: RunSessionRequest[] = [];

  for (const instance of input.instances) {
    if (instance.repoHandle === undefined && instance.worktreeHandle === undefined) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        reason: `instance ${instance.principalId} requires repoHandle or worktreeHandle`,
      };
    }
    if (seenPrincipals.has(instance.principalId)) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        reason: `duplicate principalId: ${instance.principalId}`,
      };
    }
    if (seenDispatches.has(instance.dispatchId)) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        reason: `duplicate dispatchId: ${instance.dispatchId}`,
      };
    }
    seenPrincipals.add(instance.principalId);
    seenDispatches.add(instance.dispatchId);

    const envResult = buildMindcoreEnv({
      ...input.mindcore,
      principalId: instance.principalId,
    });
    if (!envResult.ok) {
      return envResult;
    }

    const engine = instance.engine ?? input.template.roleEngines.foreman ?? input.template.defaultEngine;
    const policy = resolveSessionPolicy(input.template, "foreman", engine);
    const useTemplate = policy.isTemplateRun && input.template.templateName !== undefined;

    specs.push({
      ...(instance.repoHandle !== undefined ? { repoHandle: instance.repoHandle } : {}),
      ...(instance.worktreeHandle !== undefined ? { worktreeHandle: instance.worktreeHandle } : {}),
      ...(useTemplate ? { templateName: input.template.templateName } : { workerProfile: engine }),
      task: instance.task,
      labels: {
        factory_id: input.factoryId,
        order_id: instance.orderId,
        cell_id: instance.cellId,
        dispatch_id: instance.dispatchId,
        session_role: "orche",
        attempt_no: String(instance.attemptNo ?? 1),
      },
      ...(instance.name !== undefined ? { name: instance.name } : {}),
      ...(instance.parentAddress !== undefined ? { parentAddress: instance.parentAddress } : {}),
      keep: policy.keep,
      ...(useTemplate || policy.extraArgs.length === 0 ? {} : { extraArgs: policy.extraArgs }),
      // `hc run <template>` cannot be wrapped with `env K=V`; omit mindcoreEnv on template runs.
      ...(useTemplate ? {} : { mindcoreEnv: envResult.env }),
    });
  }

  return { ok: true, specs };
}
