/**
 * Work templates, canonical 4-card role model, 12 specialist leaf role overrides,
 * Mindcore 5-key env binding, Herdr markdown template parser, and multi-orche launcher.
 */
import { readFile } from "fs/promises";
import { AGENT_CATALOG, agentByEntry } from "./agents-hub-catalog";
import {
  isWorkerProfile,
  MINDCORE_ENV_KEYS,
  type MindcoreEnvKey,
  type RunSessionRequest,
  type WorkerProfile,
  type WorkerSessionRole,
} from "./factory-exec";
import { CODEX_READINESS_WAIT_MS, DEFAULT_READINESS_WAIT_MS } from "./hc-events";

const CORE_ROLE_CARDS = ["foreman", "pm", "mgr", "drt"] as const;
export type CoreRoleCardId = (typeof CORE_ROLE_CARDS)[number];

interface CoreRoleCardDefinition {
  readonly id: CoreRoleCardId;
  readonly sessionRole: Exclude<WorkerSessionRole, "worker" | "gate" | "inspector">;
  readonly label: string;
  readonly summary: string;
}

export const CORE_ROLE_CARD_DEFS: readonly CoreRoleCardDefinition[] = [
  { id: "foreman", sessionRole: "orche", label: "工头", summary: "Factory orchestrator" },
  { id: "pm", sessionRole: "pm", label: "项目经理", summary: "Delivery & implementation lead" },
  { id: "mgr", sessionRole: "mgr", label: "验证管家", summary: "Audit & portfolio manager" },
  { id: "drt", sessionRole: "drt", label: "执行席位", summary: "Direct specialist executor" },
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
type LeafRoleMode = typeof DEFAULT_LEAF_ROLE_MODE | "override";

type TaskRouteKey =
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

export const DEFAULT_WORK_TEMPLATE: WorkTemplate = {
  id: "default",
  name: "默认工作安排",
  defaultEngine: "omp",
  roleEngines: { foreman: "omp", pm: "omp", mgr: "omp", drt: "omp" },
  leafRoleMode: "inherit-plugin",
};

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

interface ResolvedSessionPolicy {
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

interface MindcoreEnvBinding {
  readonly authorityRoot: string;
  readonly journalDir: string;
  readonly tenant: string;
  readonly mindId: string;
  readonly principalId: string;
}

type BuildMindcoreEnvResult =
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

interface ParsedHerdrTemplate {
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

function isCoreRoleCardId(value: unknown): value is CoreRoleCardId {
  return typeof value === "string" && CORE_ROLE_CARDS.some((card) => card === value);
}

function isCanonicalLeafRole(value: unknown): value is CanonicalLeafRole {
  return typeof value === "string" && CANONICAL_LEAF_ROLES.some((role) => role === value);
}

/** Parses the persisted `work-templates.json` envelope; malformed input yields no templates. */
export function parseStoredWorkTemplates(raw: string): WorkTemplate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || !("dto" in parsed)) {
    return [];
  }
  const dto = parsed.dto;
  if (
    typeof dto !== "object" ||
    dto === null ||
    Array.isArray(dto) ||
    !("cards" in dto) ||
    !Array.isArray(dto.cards)
  ) {
    return [];
  }

  const cards: readonly unknown[] = dto.cards;
  const roleEngines: Partial<Record<CoreRoleCardId, WorkerProfile>> = {};
  for (const card of cards) {
    if (
      typeof card !== "object" ||
      card === null ||
      Array.isArray(card) ||
      !("id" in card) ||
      !("engine" in card)
    ) {
      continue;
    }
    const cardId: unknown = card.id;
    const cardEngine: unknown = card.engine;
    if (!isCoreRoleCardId(cardId) || !isWorkerProfile(cardEngine)) continue;
    roleEngines[cardId] = cardEngine;
  }

  const leafOverrides: Partial<Record<CanonicalLeafRole, WorkerProfile>> = {};
  let overrideCount = 0;
  const leafRoles: readonly unknown[] =
    "leafRoles" in dto && Array.isArray(dto.leafRoles) ? dto.leafRoles : [];
  for (const leaf of leafRoles) {
    if (
      typeof leaf !== "object" ||
      leaf === null ||
      Array.isArray(leaf) ||
      !("role" in leaf) ||
      !("engine" in leaf)
    ) {
      continue;
    }
    const leafRole: unknown = leaf.role;
    const leafEngine: unknown = leaf.engine;
    if (!isCanonicalLeafRole(leafRole) || !isWorkerProfile(leafEngine)) continue;
    leafOverrides[leafRole] = leafEngine;
    overrideCount += 1;
  }

  const defaultEngine: WorkerProfile = roleEngines.foreman ?? roleEngines.pm ?? "omp";
  const rawId = "id" in dto ? dto.id : undefined;
  const rawName = "name" in dto ? dto.name : undefined;
  const id = typeof rawId === "string" && rawId.trim().length > 0 ? rawId : "stored";
  const name = typeof rawName === "string" && rawName.trim().length > 0 ? rawName : "工作安排";
  return [
    {
      id,
      name,
      defaultEngine,
      roleEngines,
      leafRoleMode: overrideCount > 0 ? "override" : "inherit-plugin",
      ...(overrideCount > 0 ? { leafOverrides } : {}),
    },
  ];
}

/** Reads and parses a work-templates file; a missing or unreadable file yields no templates. */
export async function readWorkTemplatesFile(
  path: string,
  io?: { readFile(path: string, encoding: "utf8"): Promise<string> },
): Promise<WorkTemplate[]> {
  const reader = io ?? {
    readFile: (filePath: string, encoding: "utf8") => readFile(filePath, encoding),
  };
  try {
    return parseStoredWorkTemplates(await reader.readFile(path, "utf8"));
  } catch {
    return [];
  }
}

/** Appends parsed Herdr markdown templates after the base templates, skipping duplicate ids/names. */
export function mergeHerdrTemplates(
  base: readonly WorkTemplate[],
  herdr: readonly { readonly name: string; readonly content: string }[],
): WorkTemplate[] {
  const merged: WorkTemplate[] = [...base];
  const seenIds = new Set(merged.map((item) => item.id));
  const seenNames = new Set(merged.map((item) => item.name));
  const fallbackEngine = base[0]?.defaultEngine ?? "omp";
  for (const entry of herdr) {
    if (entry.content.trim().length === 0) continue;
    const parsed = parseHerdrTemplateMarkdown(entry.name, entry.content);
    const name = parsed.name;
    const id = `herdr:${name}`;
    if (seenIds.has(id) || seenNames.has(name)) continue;
    const defaultEngine: WorkerProfile = isWorkerProfile(parsed.profile)
      ? parsed.profile
      : fallbackEngine;
    merged.push({
      id,
      name,
      templateName: name,
      defaultEngine,
      roleEngines: { ...(base[0]?.roleEngines ?? {}), foreman: defaultEngine },
      leafRoleMode: "inherit-plugin",
    });
    seenIds.add(id);
    seenNames.add(name);
  }
  return merged;
}

interface EngineValidationEntry {
  readonly role: string;
  readonly engine: string;
  readonly known: boolean;
  readonly available: boolean;
  readonly displayName: string;
}

interface TemplateEngineValidationResult {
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

interface MultiOrcheInstanceInput {
  readonly name?: string;
  readonly principalId: string;
  readonly orderId: string;
  readonly cellId: string;
  readonly dispatchId: string;
  readonly attemptNo?: number | string;
  readonly task: string;
  readonly repoHandle?: string;
  readonly worktreeHandle?: string;
  readonly parentAddress?: string;
  readonly role?: CoreRoleCardId | CanonicalLeafRole;
  readonly engine?: WorkerProfile;
}

/** Resolves an instance's effective engine from its role, template role/leaf maps, then default. */
export function resolveEffectiveRoleEngine(
  template: WorkTemplate,
  role?: CoreRoleCardId | CanonicalLeafRole,
  engine?: WorkerProfile,
): WorkerProfile {
  if (engine !== undefined) return engine;
  const roleId = role ?? "foreman";
  if (isCoreRoleCardId(roleId)) {
    return template.roleEngines[roleId] ?? template.defaultEngine;
  }
  if (template.leafRoleMode === "override") {
    return template.leafOverrides?.[roleId] ?? template.defaultEngine;
  }
  return template.defaultEngine;
}

export interface TeamDivisionGuidanceOptions {
  readonly modelPreference?: { readonly provider?: string; readonly modelId: string } | null;
}

/** Renders the effective team division (roles, engines, model guidance, hc parent attachment). */
export function renderTeamDivisionGuidance(
  template: WorkTemplate,
  options: TeamDivisionGuidanceOptions = {},
): string {
  const lines = [`## 团队分工配置（${template.name}）`];
  for (const card of CORE_ROLE_CARD_DEFS) {
    const engine = resolveEffectiveRoleEngine(template, card.id);
    const catalogEntry = agentByEntry(engine);
    lines.push(
      `- ${card.id}（${card.label} / session_role=${card.sessionRole}）: ${engine}${catalogEntry !== undefined ? ` (${catalogEntry.name})` : ""}`,
    );
  }
  if (template.leafRoleMode === "override" && template.leafOverrides !== undefined) {
    const overrides = CANONICAL_LEAF_ROLES.filter((role) => template.leafOverrides?.[role] !== undefined);
    lines.push(
      overrides.length > 0
        ? `- 叶子角色覆盖: ${overrides.map((role) => `${role}=${template.leafOverrides?.[role]}`).join(", ")}`
        : "- 叶子角色覆盖: override 模式但无显式覆盖",
    );
  } else {
    lines.push("- 叶子角色: inherit-plugin（继承插件默认角色配置）");
  }
  const model = options.modelPreference ?? null;
  if (model !== null && model.modelId.trim().length > 0) {
    const provider = model.provider !== undefined && model.provider.trim().length > 0 ? `${model.provider}/` : "";
    lines.push(`- 模型指引: ${provider}${model.modelId}（来自当前偏好设置）`);
  } else {
    lines.push("- 模型指引: 未设置模型偏好，按各引擎默认模型运行");
  }
  lines.push("- hc 父子挂靠: 当前 orche 作为父终端，pm/mgr/drt 等子终端通过 `hc run --parent <orche-address>` 挂靠同一项目与标签。");
  return lines.join("\n");
}

interface MultiOrcheLaunchInput {
  readonly factoryId: string;
  readonly template: WorkTemplate;
  readonly mindcore: Omit<MindcoreEnvBinding, "principalId">;
  readonly instances: readonly MultiOrcheInstanceInput[];
}

type MultiOrcheLaunchResult =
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

    const roleId = instance.role ?? "foreman";
    const engine = resolveEffectiveRoleEngine(input.template, instance.role, instance.engine);
    const policy = resolveSessionPolicy(
      input.template,
      isCoreRoleCardId(roleId) ? roleId : "worker",
      engine,
    );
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
        session_role: policy.sessionRole,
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
