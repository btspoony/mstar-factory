/**
 * Typed UI port and adapter seams separating Track V3 presentation components
 * from Track V2 backend bridges (`work-templates`, `mstar-view-bridge`, interactive
 * `hc` takeover, and Mindcore candidate persistence).
 *
 * All default adapters wire cleanly to the merged Track V2 modules and
 * `SingleProcessHub` outlets without fabricating OS process launches, fake progress,
 * or unverified backend outcomes.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "fs/promises";
import { openUrl as nshOpenUrl } from "nsh";
import type { FactoryId } from "../../../packages/node/src/domain/ids.ts";
import type { SceneExchangeRecordIR } from "./components/scene-ir-contract";
import type { MindcoreHandlePort } from "../../../packages/hub/src/mindcore-port.ts";
import { appDataPaths } from "./app-data";
import type {
  AllHcTerminals,
  FactoryExecResult,
  HcTerminalDetail,
  HerdrFocusResult,
  HerdrTemplatesResult,
  WorkerProfile,
} from "./factory-exec";
import { isValidExactBundle } from "./mstar-view-bridge";
import type { SingleProcessHub } from "./single-process-hub";
import {
  CANONICAL_LEAF_ROLES,
  toWorkTemplateUiDto,
  validateTemplateEngines,
  type CanonicalLeafRole,
  type CoreRoleCardId,
  type WorkTemplate,
  type WorkTemplateUiDto,
} from "./work-templates";

export type ConsoleViewId = "canvas" | "repos" | "memory" | "team" | "list" | "settings";

export type RoleCardId = CoreRoleCardId;

/** Exact 12 canonical mstar-harness leaf roles aligned 1:1 with V2 `CANONICAL_LEAF_ROLES`. */
export type CanonicalLeafRoleId = CanonicalLeafRole;

export interface RoleCardConfig {
  readonly id: RoleCardId;
  readonly title: string;
  readonly badge: string;
  readonly harness: string;
  readonly model: string;
  readonly note: string;
}

export interface LeafRoleOverride {
  readonly role: CanonicalLeafRoleId;
  readonly zh: string;
  readonly mode: "plugin" | "override";
  readonly harness: string;
  readonly model: string;
}

export interface WorkTemplateSnapshot {
  readonly roleCards: readonly RoleCardConfig[];
  readonly leafRoles: readonly LeafRoleOverride[];
  readonly importedFiles: readonly string[];
  readonly dirtyCount: number;
}

/**
 * Result of a V3 UI port action.
 * `ok: true` strictly indicates the requested action succeeded in its current layer.
 * `connected: false` / `persisted: false` explicitly distinguish in-memory session
 * staging from live V2 backend persistence.
 */
export interface PortActionResult {
  readonly ok: boolean;
  readonly connected: boolean;
  readonly persisted?: boolean;
  readonly url?: string;
  readonly message: string;
}

/**
 * UI port for loading and saving the 4-card work arrangement template.
 * Deliberately excludes low-level flags (`hc --keep`) and raw slash commands.
 */
export interface WorkTemplatesUiPort {
  load(): Promise<WorkTemplateSnapshot>;
  save(next: WorkTemplateSnapshot): Promise<PortActionResult>;
}

export interface MStarViewOpenRequest {
  readonly factoryId: string;
  readonly nodeId: string;
  readonly label?: string;
  readonly planId?: string;
  readonly deeplinkPath?: string;
  readonly bundleId?: string;
  readonly repoHandle?: string;
  readonly file?: string;
}

export interface MStarViewDecideRequest {
  readonly factoryId: string;
  readonly nodeId: string;
  readonly decisionId: string;
  readonly optionId: string;
  readonly bundle?: string;
  readonly key?: string;
  readonly revision?: string | number;
  readonly action?: string;
  readonly kind?: string;
  readonly supersedes?: string;
  readonly humanConfirmed?: boolean;
  readonly source?: "owner_click";
}

export interface MStarViewUiPort {
  open(request: MStarViewOpenRequest): Promise<PortActionResult>;
  recordDecision(request: MStarViewDecideRequest): Promise<PortActionResult>;
}

export interface HerdrTakeoverRequest {
  readonly factoryId: string;
  readonly nodeId: string;
  readonly address: string;
}

export interface HerdrUiPort {
  focus(request: HerdrTakeoverRequest): Promise<PortActionResult>;
}

export interface MindcoreCandidateItem {
  readonly id: string;
  readonly principal: string;
  readonly source: string;
  readonly kind: string;
  readonly text: string;
  readonly status: "pending" | "promoted" | "dropped";
}

export interface MindcoreNodeSnapshot {
  readonly id: string;
  readonly factoryId: string;
  readonly label: string;
  readonly rev: number;
  readonly cognitionCount: number;
  readonly cognitionNotes: readonly string[];
  readonly candidates: readonly MindcoreCandidateItem[];
  readonly liveConnected: boolean;
}

export interface MindcoreCandidateResult extends PortActionResult {
  readonly snapshot: MindcoreNodeSnapshot | null;
}

export interface MindcoreAdoptPreview {
  readonly sourceMindId: string;
  readonly records: readonly {
    readonly id: string;
    readonly kind: "record" | "entry";
    readonly text: string;
  }[];
}

export interface MindcoreCandidateUiPort {
  review(
    factoryId: string,
    candidateId: string,
    action: "promote" | "drop",
  ): Promise<MindcoreCandidateResult>;
  absorbAll(factoryId: string): Promise<MindcoreCandidateResult>;
  adoptPreview?(
    factoryId: string,
    sourceFactoryId: string,
  ): Promise<PortActionResult & { readonly preview?: MindcoreAdoptPreview }>;
  adopt?(
    factoryId: string,
    sourceMindId: string,
    item: { readonly recordId?: string; readonly entryId?: string },
  ): Promise<PortActionResult>;
}

export interface ExternalOpenUiPort {
  open(url: string): Promise<PortActionResult>;
}

export interface HcObservationUiPort {
  listAllHcTerminals(): Promise<{
    readonly ok: boolean;
    readonly machines: readonly { readonly name: string; readonly state: string }[];
    readonly terminals: readonly {
      readonly address: string;
      readonly name: string | null;
      readonly state: string | null;
      readonly where: string | null;
    }[];
    readonly message: string;
  }>;
  getHcTerminalDetail(address: string): Promise<{
    readonly ok: boolean;
    readonly createdMs: number | null;
    readonly message: string;
  }>;
  listHerdrTemplates(): Promise<{
    readonly ok: boolean;
    readonly templates: readonly { readonly name: string; readonly content: string }[];
    readonly message: string;
  }>;
}

/** Reserved thin no-op slot contract consumed by Track V4 dynamic surfaces. */
export interface DynamicSurfaceContext {
  readonly view: ConsoleViewId;
  readonly selectedFactoryId: string | null;
  readonly selectedNodeId: string | null;
  readonly assistantName: string;
}

export interface DynamicSurfaceSlotProps {
  readonly context: DynamicSurfaceContext;
  readonly className?: string;
}

export interface V3UiPorts {
  readonly templates: WorkTemplatesUiPort;
  readonly mstarView: MStarViewUiPort;
  readonly herdr: HerdrUiPort;
  readonly mindcore: MindcoreCandidateUiPort;
  readonly openUrl?: ExternalOpenUiPort;
  readonly hcObservation?: HcObservationUiPort;
}

/**
 * Filesystem seam for `work-templates.json`, enabling atomic persistence in desktop
 * runtime and deterministic in-memory verification under headless `nsh test`.
 */
export interface WorkTemplateStorageIo {
  mkdir(path: string, options: { readonly recursive: boolean }): Promise<void>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  writeFile(path: string, data: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
}

const NSH_WORK_TEMPLATE_IO: WorkTemplateStorageIo = {
  mkdir: (path, options) => mkdir(path, options),
  readFile: (path, encoding) => readFile(path, encoding),
  writeFile: (path, data) => writeFile(path, data),
  rename: (from, to) => rename(from, to),
  unlink: (path) => unlink(path),
};

const ENGINE_LABEL_TO_PROFILE: Readonly<Record<string, WorkerProfile>> = {
  "omp (oh-my-pi)": "omp",
  omp: "omp",
  codex: "codex",
  "claude code": "claude",
  claude: "claude",
  dsh: "dsh",
  "deepseek harness": "dsh",
  opencode: "opencode",
  pi: "pi",
};

/** Maps a UI engine display label to its V2 `WorkerProfile`, or `null` if unknown. */
export function engineLabelToProfile(label: string): WorkerProfile | null {
  if (typeof label !== "string") return null;
  return ENGINE_LABEL_TO_PROFILE[label.trim().toLowerCase()] ?? null;
}

/** Maps a V2 `WorkerProfile` to its user-facing UI engine label. */
export function profileToEngineLabel(profile: WorkerProfile): string {
  switch (profile) {
    case "codex":
      return "Codex";
    case "claude":
      return "Claude Code";
    case "dsh":
      return "DSH";
    case "opencode":
      return "OpenCode";
    case "pi":
      return "Pi";
    case "omp":
    default:
      return "OMP (oh-my-pi)";
  }
}

/** Projects a V3 UI `WorkTemplateSnapshot` into V2's canonical `WorkTemplate`. */
export function toWorkTemplate(snapshot: WorkTemplateSnapshot): WorkTemplate {
  const roleEngines: Partial<Record<CoreRoleCardId, WorkerProfile>> = {};
  for (const card of snapshot.roleCards) {
    roleEngines[card.id] =
      engineLabelToProfile(card.harness) ?? (card.harness.trim() as WorkerProfile);
  }
  const defaultEngine: WorkerProfile =
    roleEngines.foreman ?? roleEngines.pm ?? "omp";
  const leafOverrides: Partial<Record<CanonicalLeafRole, WorkerProfile>> = {};
  let overrideCount = 0;
  for (const item of snapshot.leafRoles) {
    if (item.mode === "override") {
      overrideCount += 1;
      leafOverrides[item.role] =
        engineLabelToProfile(item.harness) ?? (item.harness.trim() as WorkerProfile);
    }
  }
  return {
    id: "default",
    name: "默认工作安排",
    defaultEngine,
    roleEngines,
    leafRoleMode: overrideCount > 0 ? "override" : "inherit-plugin",
    ...(overrideCount > 0 ? { leafOverrides } : {}),
  };
}

interface StoredWorkTemplateEnvelope {
  readonly version: 1;
  readonly dto: WorkTemplateUiDto;
  readonly roleCards: readonly RoleCardConfig[];
  readonly leafRoles: readonly LeafRoleOverride[];
  readonly importedFiles: readonly string[];
}

function workTemplateFilePath(
  dataDir: string | null | undefined,
): { readonly dir: string; readonly file: string } | null {
  if (dataDir == null) return null;
  const paths = appDataPaths(dataDir);
  if (paths === null) return null;
  return { dir: paths.dataDir, file: `${paths.dataDir}/work-templates.json` };
}

function hydrateTemplateFromDisk(
  raw: unknown,
  fallback: WorkTemplateSnapshot,
): WorkTemplateSnapshot | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Partial<StoredWorkTemplateEnvelope>;
  const dto = record.dto;
  if (
    typeof dto !== "object" ||
    dto === null ||
    !Array.isArray(dto.cards) ||
    !Array.isArray(dto.leafRoles)
  ) {
    return null;
  }

  const storedCardById = new Map<CoreRoleCardId, RoleCardConfig>();
  if (Array.isArray(record.roleCards)) {
    for (const card of record.roleCards) {
      if (card != null && typeof card.id === "string") {
        storedCardById.set(card.id, card);
      }
    }
  }
  const fallbackCardById = new Map<CoreRoleCardId, RoleCardConfig>(
    fallback.roleCards.map((card) => [card.id, card]),
  );

  const roleCards: RoleCardConfig[] = [];
  for (const dtoCard of dto.cards) {
    const base = storedCardById.get(dtoCard.id) ?? fallbackCardById.get(dtoCard.id);
    if (base !== undefined) {
      roleCards.push({
        ...base,
        harness: profileToEngineLabel(dtoCard.engine),
      });
    }
  }

  const storedLeafByRole = new Map<CanonicalLeafRole, LeafRoleOverride>();
  if (Array.isArray(record.leafRoles)) {
    for (const leaf of record.leafRoles) {
      if (leaf != null && typeof leaf.role === "string") {
        storedLeafByRole.set(leaf.role, leaf);
      }
    }
  }
  const fallbackLeafByRole = new Map<CanonicalLeafRole, LeafRoleOverride>(
    fallback.leafRoles.map((leaf) => [leaf.role, leaf]),
  );

  const dtoLeafByRole = new Map(dto.leafRoles.map((leaf) => [leaf.role, leaf]));
  const leafRoles: LeafRoleOverride[] = [];
  for (const role of CANONICAL_LEAF_ROLES) {
    const base = storedLeafByRole.get(role) ?? fallbackLeafByRole.get(role);
    const dtoLeaf = dtoLeafByRole.get(role);
    if (base === undefined) continue;
    if (dto.leafRoleMode === "override" && dtoLeaf?.engine != null) {
      leafRoles.push({
        ...base,
        mode: "override",
        harness: profileToEngineLabel(dtoLeaf.engine),
      });
    } else {
      leafRoles.push({
        ...base,
        mode: "plugin",
      });
    }
  }

  const importedFiles = Array.isArray(record.importedFiles)
    ? record.importedFiles.filter((item): item is string => typeof item === "string")
    : [...fallback.importedFiles];

  return {
    roleCards: roleCards.length > 0 ? roleCards : fallback.roleCards.map((card) => ({ ...card })),
    leafRoles: leafRoles.length > 0 ? leafRoles : fallback.leafRoles.map((leaf) => ({ ...leaf })),
    importedFiles,
    dirtyCount: 0,
  };
}

export interface DefaultV3PortsOptions {
  readonly hub?: SingleProcessHub | null;
  readonly dataDir?: string | null;
  readonly templateIo?: WorkTemplateStorageIo;
  readonly initialTemplates?: WorkTemplateSnapshot;
  readonly initialMinds?: Readonly<Record<string, MindcoreNodeSnapshot>>;
  readonly openUrl?: (url: string) => Promise<{ readonly opened: boolean }>;
}

/** Locked W2a v0.4 optional hub extensions consumed structurally until merged. */
interface HubV04Extensions {
  readonly listAllHcTerminals?: () => Promise<FactoryExecResult<AllHcTerminals>>;
  readonly getHcTerminalDetail?: (address: string) => Promise<FactoryExecResult<HcTerminalDetail>>;
  readonly listHerdrTemplates?: () => Promise<FactoryExecResult<HerdrTemplatesResult>>;
  readonly herdrFocus?: (address: string) => Promise<FactoryExecResult<HerdrFocusResult>>;
}

const EMPTY_TEMPLATE_SNAPSHOT: WorkTemplateSnapshot = {
  roleCards: [],
  leafRoles: [],
  importedFiles: [],
  dirtyCount: 0,
};

function cloneTemplateSnapshot(snapshot: WorkTemplateSnapshot): WorkTemplateSnapshot {
  return {
    roleCards: snapshot.roleCards.map((card) => ({ ...card })),
    leafRoles: snapshot.leafRoles.map((role) => ({ ...role })),
    importedFiles: [...snapshot.importedFiles],
    dirtyCount: snapshot.dirtyCount,
  };
}

function cloneMindSnapshot(
  snapshot: MindcoreNodeSnapshot,
  liveConnected: boolean,
): MindcoreNodeSnapshot {
  return {
    ...snapshot,
    cognitionNotes: [...snapshot.cognitionNotes],
    candidates: snapshot.candidates.map((item) => ({ ...item })),
    liveConnected,
  };
}

/** Checks live Mindcore handle availability on the V1 Hub without throwing. */
export function isFactoryMindConnected(
  hub: SingleProcessHub | null | undefined,
  factoryId: string,
): boolean {
  if (hub == null) return false;
  try {
    if (factoryId === "hub") {
      return typeof hub.hubMind === "function" && hub.hubMind() != null;
    }
    if (typeof hub.factoryMind !== "function") return false;
    return hub.factoryMind(factoryId as FactoryId) != null;
  } catch {
    return false;
  }
}

const MSTAR_DEEPLINK_FORBIDDEN_CHAR_RE = /[\s\\?#]/;
const MSTAR_BUNDLE_ROOTS = ["notes", "iterations", "evidence"] as const;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasForbiddenMstarDeeplinkChar(value: string): boolean {
  return hasControlChar(value) || MSTAR_DEEPLINK_FORBIDDEN_CHAR_RE.test(value);
}

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isValidMstarDeeplinkPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value === "/") return true;
  if (value.includes("..") || hasForbiddenMstarDeeplinkChar(value)) return false;
  const match = /^\/p\/(notes|iterations|evidence)\/(.+)$/.exec(value);
  return match !== null && match[2]!.replace(/^\/+/, "").length > 0;
}

function deriveMstarDeeplinkFromBundleId(bundleId: string | undefined): string | undefined {
  if (bundleId === undefined) return undefined;
  for (const root of MSTAR_BUNDLE_ROOTS) {
    const prefix = `${root}:`;
    if (!bundleId.startsWith(prefix)) continue;
    const relPath = bundleId.slice(prefix.length).replace(/^\/+/, "");
    if (relPath.length === 0 || relPath.includes("..") || hasForbiddenMstarDeeplinkChar(relPath)) {
      return undefined;
    }
    return `/p/${root}/${relPath}`;
  }
  return undefined;
}

function matchSnapshotBundleDeeplink(
  snapshot: unknown,
  bundleId?: string,
): { readonly deeplinkPath: string; readonly file?: string } | null {
  if (typeof snapshot !== "object" || snapshot === null || Array.isArray(snapshot)) return null;
  const review = (snapshot as { readonly review?: unknown }).review;
  if (typeof review !== "object" || review === null || Array.isArray(review)) return null;
  const bundles = (review as { readonly bundles?: unknown }).bundles;
  if (!Array.isArray(bundles)) return null;
  let matched: Record<string, unknown> | undefined;
  if (bundleId !== undefined) {
    for (const raw of bundles) {
      if (typeof raw === "object" && raw !== null && !Array.isArray(raw) && (raw as Record<string, unknown>).bundleId === bundleId) {
        matched = raw as Record<string, unknown>;
        break;
      }
    }
  } else {
    for (const raw of bundles) {
      if (
        typeof raw === "object" &&
        raw !== null &&
        !Array.isArray(raw) &&
        typeof (raw as Record<string, unknown>).pendingCount === "number" &&
        ((raw as Record<string, unknown>).pendingCount as number) > 0
      ) {
        matched = raw as Record<string, unknown>;
        break;
      }
    }
    if (matched === undefined && bundles.length > 0 && typeof bundles[0] === "object" && bundles[0] !== null && !Array.isArray(bundles[0])) {
      matched = bundles[0] as Record<string, unknown>;
    }
  }
  if (matched === undefined) return null;
  const matchedBundleId = nonEmptyTrimmed(matched.bundleId) ?? bundleId;
  const deeplinkPath = isValidMstarDeeplinkPath(matched.deeplinkPath)
    ? matched.deeplinkPath
    : deriveMstarDeeplinkFromBundleId(matchedBundleId);
  if (deeplinkPath === undefined) return null;
  const file = nonEmptyTrimmed(matched.primaryFile);
  return { deeplinkPath, ...(file !== undefined ? { file } : {}) };
}

/**
 * Default V3 UI ports wired to merged Track V2 modules and an optional V1
 * `SingleProcessHub`. Returns honest Chinese status feedback whenever an
 * optional bridge or persistence directory is absent.
 */
export function createDefaultV3Ports(options: DefaultV3PortsOptions = {}): V3UiPorts {
  const hub = options.hub ?? null;
  const hubExt = hub as (SingleProcessHub & HubV04Extensions) | null;
  const templateLocation = workTemplateFilePath(options.dataDir);
  const templateIo = options.templateIo ?? NSH_WORK_TEMPLATE_IO;
  let templateState = cloneTemplateSnapshot(options.initialTemplates ?? EMPTY_TEMPLATE_SNAPSHOT);
  const mindState = new Map<string, MindcoreNodeSnapshot>();

  if (options.initialMinds !== undefined) {
    for (const [factoryId, snapshot] of Object.entries(options.initialMinds)) {
      mindState.set(
        factoryId,
        cloneMindSnapshot(snapshot, isFactoryMindConnected(hub, factoryId)),
      );
    }
  }

  const templates: WorkTemplatesUiPort = {
    async load() {
      if (templateLocation !== null) {
        try {
          const raw = await templateIo.readFile(templateLocation.file, "utf8");
          const hydrated = hydrateTemplateFromDisk(JSON.parse(raw), templateState);
          if (hydrated !== null) {
            templateState = hydrated;
          }
        } catch {
          // Missing or malformed file falls back cleanly to current snapshot.
        }
      }
      return cloneTemplateSnapshot(templateState);
    },
    async save(next) {
      const template = toWorkTemplate(next);
      const validation = validateTemplateEngines(template);
      if (!validation.ok) {
        const bad = [...new Set([...validation.missingFromCatalog, ...validation.unavailable])];
        return {
          ok: false,
          connected: templateLocation !== null,
          persisted: false,
          message: `存在未识别或不可用的驱动引擎：${bad.join("、")}`,
        };
      }
      const dto = toWorkTemplateUiDto(template);
      const cleanSnapshot = cloneTemplateSnapshot({ ...next, dirtyCount: 0 });
      templateState = cleanSnapshot;

      if (templateLocation === null) {
        return {
          ok: true,
          connected: false,
          persisted: false,
          message: "已暂存到当前会话内存（后端持久化目录未配置）。",
        };
      }

      const payload: StoredWorkTemplateEnvelope = {
        version: 1,
        dto,
        roleCards: cleanSnapshot.roleCards,
        leafRoles: cleanSnapshot.leafRoles,
        importedFiles: cleanSnapshot.importedFiles,
      };
      const temporary = `${templateLocation.file}.${randomUUID()}.tmp`;
      try {
        await templateIo.mkdir(templateLocation.dir, { recursive: true });
        await templateIo.writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`);
        await templateIo.rename(temporary, templateLocation.file);
        return {
          ok: true,
          connected: true,
          persisted: true,
          message: "工作安排模板已保存至本地配置。",
        };
      } catch {
        try {
          await templateIo.unlink(temporary);
        } catch {
          // Temp file may not exist when mkdir or writeFile failed.
        }
        return {
          ok: false,
          connected: true,
          persisted: false,
          message: "保存工作安排模板失败，当前修改仅暂存于会话内存。",
        };
      }
    },
  };

  const resolveOpenRepoHandle = (factoryIdValue: string): string | undefined => {
    if (hub === null) return undefined;
    try {
      const factoryRepos = hub.listMountedRepos?.(factoryIdValue as FactoryId) ?? [];
      const bound = factoryRepos.find(
        (repo) => hub.repoBindingFor?.(repo.repoHandle) === factoryIdValue,
      );
      if (bound !== undefined && bound.repoHandle.length > 0) return bound.repoHandle;
      const unbound = factoryRepos.filter((repo) => {
        const binding = hub.repoBindingFor?.(repo.repoHandle);
        return binding === null || binding === undefined;
      });
      if (unbound.length === 1 && unbound[0]!.repoHandle.length > 0) return unbound[0]!.repoHandle;
      return undefined;
    } catch {
      return undefined;
    }
  };

  const resolveMstarBridge = (factoryIdValue: string, repoHandle?: string) => {
    if (hub === null) return null;
    try {
      const isolated =
        typeof hub.getMstarViewBridge === "function"
          ? hub.getMstarViewBridge(factoryIdValue, repoHandle)
          : null;
      return isolated ?? hub.mstarViewBridge ?? null;
    } catch {
      return hub.mstarViewBridge ?? null;
    }
  };

  const mstarView: MStarViewUiPort = {
    async open(request) {
      const target = request.label ?? request.nodeId;
      try {
        const bundleId = nonEmptyTrimmed(request.bundleId);
        let targetRepoHandle = nonEmptyTrimmed(request.repoHandle) ?? resolveOpenRepoHandle(request.factoryId);
        let deeplinkPath = isValidMstarDeeplinkPath(request.deeplinkPath)
          ? request.deeplinkPath
          : undefined;
        let file = nonEmptyTrimmed(request.file);

        // Priority 2a: hub-resolved deeplink (also supplies repoHandle/file when available).
        if (deeplinkPath === undefined && typeof hub?.resolveMstarDeeplink === "function") {
          try {
            const resolved = hub.resolveMstarDeeplink(request.factoryId, bundleId);
            if (resolved !== null && resolved !== undefined) {
              if (isValidMstarDeeplinkPath(resolved.deeplinkPath)) {
                deeplinkPath = resolved.deeplinkPath;
              }
              if (file === undefined) file = nonEmptyTrimmed(resolved.file);
              if (targetRepoHandle === undefined) targetRepoHandle = nonEmptyTrimmed(resolved.repoHandle);
            }
          } catch {
            // Fall through to snapshot / bundle derivation / directory root.
          }
        }

        const hasRepoBindingInfo =
          typeof hub?.listMountedRepos === "function" && typeof hub?.repoBindingFor === "function";
        if (targetRepoHandle === undefined && hasRepoBindingInfo) {
          return {
            ok: false,
            connected: true,
            persisted: false,
            message: `目标工厂未绑定仓库，暂无法打开「${target}」的 MStar View。`,
          };
        }

        const bridge = resolveMstarBridge(request.factoryId, targetRepoHandle);
        if (bridge === null) {
          return {
            ok: false,
            connected: false,
            persisted: false,
            message: `MStar View 后端桥接尚未接入，暂无法在浏览器打开「${target}」。`,
          };
        }

        // Priority 2b: factory-isolated bridge snapshot (refresh once when empty).
        if (deeplinkPath === undefined) {
          let snapshot: unknown =
            typeof bridge.lastSnapshot === "function" ? bridge.lastSnapshot() : null;
          if (snapshot === null && typeof bridge.refresh === "function") {
            try {
              const refreshed = await bridge.refresh();
              if (refreshed.ok) snapshot = refreshed.snapshot;
            } catch {
              // Fall through to bundle derivation / directory root.
            }
          }
          const matched = matchSnapshotBundleDeeplink(snapshot, bundleId);
          if (matched !== null) {
            deeplinkPath = matched.deeplinkPath;
            if (file === undefined && matched.file !== undefined) file = matched.file;
          }
        }

        // Priority 3: derive `/p/<root>/<relPath>` from exact bundleId.
        if (deeplinkPath === undefined) {
          deeplinkPath = deriveMstarDeeplinkFromBundleId(bundleId);
        }

        // Priority 4: safe directory root (real HTTP 200), never `/p/<factoryId>/<nodeId>`.
        if (deeplinkPath === undefined) {
          deeplinkPath = "/";
        }

        const res = await bridge.openNode({
          deeplinkPath,
          ...(file !== undefined ? { file } : {}),
          ...(targetRepoHandle !== undefined ? { repoHandle: targetRepoHandle } : {}),
        });
        if (!res.ok) {
          return {
            ok: false,
            connected: true,
            persisted: false,
            message: `MStar View 打开「${target}」失败：${res.message}`,
          };
        }
        return {
          ok: true,
          connected: true,
          persisted: false,
          url: res.url,
          message: `已准备 MStar View 深链：${res.origin}`,
        };
      } catch {
        return {
          ok: false,
          connected: true,
          persisted: false,
          message: `MStar View 打开「${target}」时发生异常。`,
        };
      }
    },
    async recordDecision(request) {
      const targetRepoHandle = resolveOpenRepoHandle(request.factoryId);
      const bridge = resolveMstarBridge(request.factoryId, targetRepoHandle);
      if (bridge === null) {
        return {
          ok: false,
          connected: false,
          persisted: false,
          message: "MStar View 决策回写桥接尚未接入，本次选择仅保留在当前会话。",
        };
      }
      // HARD RED LINE: never invoke `bridge.decide` without explicit owner click + exact bundle.
      if (request.humanConfirmed !== true || request.source !== "owner_click") {
        return {
          ok: false,
          connected: true,
          persisted: false,
          message: "仅允许人工点击确认后回写 MStar View 决策，本次未执行写入。",
        };
      }
      if (request.bundle === undefined || !isValidExactBundle(request.bundle)) {
        return {
          ok: false,
          connected: true,
          persisted: false,
          message: "该告警暂无精确审阅包（bundleId），选择已记录在当前会话。",
        };
      }
      const action = request.action ?? request.optionId;
      const omitOption =
        request.kind === "lock" || action === "lock-direction" || action === "request-revision";
      const supersedes = nonEmptyTrimmed(request.supersedes);
      try {
        const res = await bridge.decide({
          bundle: request.bundle,
          key: request.key ?? request.decisionId,
          revision: request.revision ?? "1",
          action,
          ...(!omitOption ? { option: request.optionId } : {}),
          ...(supersedes !== undefined ? { supersedes } : {}),
          humanConfirmed: true,
          source: "owner_click",
        });
        if (!res.ok) {
          return {
            ok: false,
            connected: true,
            persisted: false,
            message: `MStar View 决策回写失败：${res.message}`,
          };
        }
        return {
          ok: true,
          connected: true,
          persisted: true,
          message: "已同步回写至 MStar View 决策记录。",
        };
      } catch {
        return {
          ok: false,
          connected: true,
          persisted: false,
          message: "MStar View 决策回写发生异常，选择已保留在当前会话。",
        };
      }
    },
  };

  const invokeOpenUrl = options.openUrl ?? nshOpenUrl;
  const openExternal: ExternalOpenUiPort = {
    async open(url) {
      let protocol = "";
      try {
        protocol = new URL(url).protocol;
      } catch {
        return {
          ok: false,
          connected: true,
          message: "仅支持打开 http/https 链接。",
        };
      }
      if (protocol !== "http:" && protocol !== "https:") {
        return {
          ok: false,
          connected: true,
          message: "仅支持打开 http/https 链接。",
        };
      }
      try {
        const result = await invokeOpenUrl(url);
        if (!result.opened) {
          return {
            ok: false,
            connected: true,
            persisted: false,
            message: "系统中没有可处理该链接的应用，链接未打开。",
          };
        }
        return {
          ok: true,
          connected: true,
          persisted: false,
          url,
          message: `已在浏览器打开链接：${url}`,
        };
      } catch (error) {
        const code = (error as { readonly code?: unknown } | null)?.code;
        const detail = error instanceof Error ? error.message : "";
        if (code === "ERR_ACCESS_DENIED" || detail.includes("ERR_ACCESS_DENIED")) {
          return {
            ok: false,
            connected: true,
            persisted: false,
            message: "当前应用未获得打开外部链接的权限，链接未打开。",
          };
        }
        return {
          ok: false,
          connected: true,
          persisted: false,
          message: "打开外部链接时发生异常，链接未打开。",
        };
      }
    },
  };

  const callListAllHcTerminals = (): Promise<FactoryExecResult<AllHcTerminals>> | null => {
    if (hubExt !== null && typeof hubExt.listAllHcTerminals === "function") {
      return hubExt.listAllHcTerminals();
    }
    if (hub?.factoryExec != null && typeof hub.factoryExec.listAllHcTerminals === "function") {
      return hub.factoryExec.listAllHcTerminals();
    }
    return null;
  };

  const callGetHcTerminalDetail = (
    address: string,
  ): Promise<FactoryExecResult<HcTerminalDetail>> | null => {
    if (hubExt !== null && typeof hubExt.getHcTerminalDetail === "function") {
      return hubExt.getHcTerminalDetail(address);
    }
    if (hub?.factoryExec != null && typeof hub.factoryExec.getHcTerminalDetail === "function") {
      return hub.factoryExec.getHcTerminalDetail(address);
    }
    return null;
  };

  const callListHerdrTemplates = (): Promise<FactoryExecResult<HerdrTemplatesResult>> | null => {
    if (hubExt !== null && typeof hubExt.listHerdrTemplates === "function") {
      return hubExt.listHerdrTemplates();
    }
    if (hub?.factoryExec != null && typeof hub.factoryExec.listHerdrTemplates === "function") {
      return hub.factoryExec.listHerdrTemplates();
    }
    return null;
  };

  const hcObservation: HcObservationUiPort = {
    async listAllHcTerminals() {
      try {
        const pending = callListAllHcTerminals();
        if (pending === null) {
          return {
            ok: false,
            machines: [],
            terminals: [],
            message: "本机终端列表接口尚未接入。",
          };
        }
        const res = await pending;
        if (!res.ok) {
          return {
            ok: false,
            machines: [],
            terminals: [],
            message: `列出本机终端失败（${res.code}）。`,
          };
        }
        const machines = res.value.machines.map((item) => ({ name: item.name, state: item.state }));
        const terminals = res.value.terminals.map((item) => ({
          address: item.address,
          name: item.name ?? null,
          state: item.state ?? null,
          where: item.where ?? null,
        }));
        return {
          ok: true,
          machines,
          terminals,
          message: `已获取 ${machines.length} 台主机、${terminals.length} 个终端。`,
        };
      } catch {
        return {
          ok: false,
          machines: [],
          terminals: [],
          message: "列出本机终端时发生异常。",
        };
      }
    },
    async getHcTerminalDetail(address) {
      try {
        const pending = callGetHcTerminalDetail(address);
        if (pending === null) {
          return {
            ok: false,
            createdMs: null,
            message: "本机终端详情接口尚未接入。",
          };
        }
        const res = await pending;
        if (!res.ok) {
          return {
            ok: false,
            createdMs: null,
            message: `读取终端 ${address} 详情失败（${res.code}）。`,
          };
        }
        return {
          ok: true,
          createdMs: res.value.created_ms ?? null,
          message: `已读取终端 ${address} 详情。`,
        };
      } catch {
        return {
          ok: false,
          createdMs: null,
          message: `读取终端 ${address} 详情时发生异常。`,
        };
      }
    },
    async listHerdrTemplates() {
      try {
        const pending = callListHerdrTemplates();
        if (pending === null) {
          return {
            ok: false,
            templates: [],
            message: "Herdr 模板接口尚未接入。",
          };
        }
        const res = await pending;
        if (!res.ok) {
          return {
            ok: false,
            templates: [],
            message: `读取 Herdr 模板失败（${res.code}）。`,
          };
        }
        const templates = res.value.templates.map((item) => ({ name: item.name, content: item.content }));
        return {
          ok: true,
          templates,
          message: `已获取 ${templates.length} 个 Herdr 模板。`,
        };
      } catch {
        return {
          ok: false,
          templates: [],
          message: "读取 Herdr 模板时发生异常。",
        };
      }
    },
  };

  const callHerdrFocus = (address: string): Promise<FactoryExecResult<HerdrFocusResult>> | null => {
    if (hubExt !== null && typeof hubExt.herdrFocus === "function") {
      return hubExt.herdrFocus(address);
    }
    if (hub?.factoryExec != null && typeof hub.factoryExec.herdrFocus === "function") {
      return hub.factoryExec.herdrFocus(address);
    }
    return null;
  };

  const herdr: HerdrUiPort = {
    async focus(request) {
      try {
        const pending = callHerdrFocus(request.address);
        if (pending === null) {
          return {
            ok: false,
            connected: false,
            persisted: false,
            message: `Herdr 接管桥接尚未接入，暂无法接管 ${request.address}。`,
          };
        }
        const res = await pending;
        if (!res.ok) {
          const message =
            res.code === "HERDR_NOT_INSTALLED"
              ? `本机尚未安装 Herdr，无法接管 ${request.address}。`
              : res.code === "HERDR_UNAVAILABLE"
                ? `Herdr 当前不可用，无法接管 ${request.address}。`
                : res.code === "TIMEOUT"
                  ? `连接 Herdr 超时，未完成接管 ${request.address}。`
                  : `在 Herdr 中接管 ${request.address} 失败（${res.code}）。`;
          return {
            ok: false,
            connected: true,
            persisted: false,
            message,
          };
        }
        if (!res.value.focused) {
          return {
            ok: false,
            connected: true,
            persisted: false,
            message: `Herdr 未确认接管 ${request.address}，请检查终端状态。`,
          };
        }
        return {
          ok: true,
          connected: true,
          persisted: true,
          message: `已在 Herdr 中接管 ${res.value.address || request.address}。`,
        };
      } catch {
        return {
          ok: false,
          connected: true,
          persisted: false,
          message: `在 Herdr 中接管 ${request.address} 时发生异常。`,
        };
      }
    },
  };

  const resolveFactoryMind = (factoryId: string): MindcoreHandlePort | null => {
    if (hub === null) return null;
    try {
      if (factoryId === "hub") {
        return typeof hub.hubMind === "function" ? (hub.hubMind() ?? null) : null;
      }
      if (typeof hub.factoryMind !== "function") return null;
      return hub.factoryMind(factoryId as FactoryId) ?? null;
    } catch {
      return null;
    }
  };

  const mindcore: MindcoreCandidateUiPort = {
    async review(factoryId, candidateId, action) {
      const handle = resolveFactoryMind(factoryId);
      const liveConnected = handle !== null;
      const current = mindState.get(factoryId);
      const hubReview =
        factoryId === "hub" && hub !== null && typeof hub.reviewChiefCandidate === "function"
          ? hub.reviewChiefCandidate.bind(hub)
          : null;
      if (hubReview !== null) {
        const currentClone = current === undefined ? null : cloneMindSnapshot(current, true);
        try {
          const res = await hubReview(candidateId, action);
          if (!res.ok) {
            return {
              ok: false,
              connected: true,
              persisted: false,
              message: `实时项目偏好写入失败（${res.code}），本次操作未生效。`,
              snapshot: currentClone,
            };
          }
          let nextSnapshot: MindcoreNodeSnapshot | null = null;
          if (current !== undefined) {
            const next: MindcoreNodeSnapshot = {
              ...current,
              rev: action === "promote" ? current.rev + 1 : current.rev,
              candidates: current.candidates.map((item) =>
                item.id === candidateId
                  ? { ...item, status: action === "promote" ? "promoted" : "dropped" }
                  : { ...item },
              ),
              liveConnected: true,
            };
            mindState.set(factoryId, next);
            nextSnapshot = cloneMindSnapshot(next, true);
          }
          return {
            ok: true,
            connected: true,
            persisted: true,
            message: action === "promote" ? "已记住这条偏好并写入项目经验。" : "已暂不记录该候选并写入项目经验。",
            snapshot: nextSnapshot,
          };
        } catch {
          return {
            ok: false,
            connected: true,
            persisted: false,
            message: "实时项目偏好写入时发生异常，本次操作未生效。",
            snapshot: currentClone,
          };
        }
      }
      if (handle !== null) {
        const currentClone = current === undefined ? null : cloneMindSnapshot(current, true);
        try {
          if (typeof handle.review !== "function") {
            return {
              ok: false,
              connected: true,
              persisted: false,
              message: "实时项目偏好接口缺少审阅能力，本次操作未生效。",
              snapshot: currentClone,
            };
          }
          const res = await handle.review({
            candidateId,
            decision: action === "promote" ? "promote" : "drop",
          });
          if (!res.ok) {
            return {
              ok: false,
              connected: true,
              persisted: false,
              message: `实时项目偏好写入失败（${res.code}），本次操作未生效。`,
              snapshot: currentClone,
            };
          }
          let nextSnapshot: MindcoreNodeSnapshot | null = null;
          if (current !== undefined) {
            const next: MindcoreNodeSnapshot = {
              ...current,
              rev: action === "promote" ? current.rev + 1 : current.rev,
              candidates: current.candidates.map((item) =>
                item.id === candidateId
                  ? { ...item, status: action === "promote" ? "promoted" : "dropped" }
                  : { ...item },
              ),
              liveConnected: true,
            };
            mindState.set(factoryId, next);
            nextSnapshot = cloneMindSnapshot(next, true);
          }
          return {
            ok: true,
            connected: true,
            persisted: true,
            message: action === "promote" ? "已记住这条偏好并写入项目经验。" : "已暂不记录该候选并写入项目经验。",
            snapshot: nextSnapshot,
          };
        } catch {
          return {
            ok: false,
            connected: true,
            persisted: false,
            message: "实时项目偏好写入时发生异常，本次操作未生效。",
            snapshot: currentClone,
          };
        }
      }

      if (current === undefined) {
        return {
          ok: false,
          connected: liveConnected,
          persisted: false,
          message: "未找到该工厂的项目心智快照，无法处理候选。",
          snapshot: null,
        };
      }
      const target = current.candidates.find((item) => item.id === candidateId);
      if (target === undefined) {
        return {
          ok: false,
          connected: liveConnected,
          persisted: false,
          message: "未找到指定候选记录，请刷新后重试。",
          snapshot: cloneMindSnapshot(current, liveConnected),
        };
      }
      if (target.status !== "pending") {
        return {
          ok: false,
          connected: liveConnected,
          persisted: false,
          message: "该候选已完成处理，无需重复操作。",
          snapshot: cloneMindSnapshot(current, liveConnected),
        };
      }
      const nextStatus = action === "promote" ? "promoted" : "dropped";
      const nextSnapshot: MindcoreNodeSnapshot = {
        ...current,
        rev: action === "promote" ? current.rev + 1 : current.rev,
        candidates: current.candidates.map((item) =>
          item.id === candidateId ? { ...item, status: nextStatus } : { ...item },
        ),
        liveConnected,
      };
      mindState.set(factoryId, nextSnapshot);
      const actionLabel = action === "promote" ? "纳入生效记录" : "丢弃";
      const suffix = liveConnected
        ? "（当前为会话视图暂存，持久化写回待后端接口接入）"
        : "（当前未连接实时 Mindcore，仅更新会话内演示队列）";
      return {
        ok: true,
        connected: liveConnected,
        persisted: false,
        message: `已将候选${actionLabel}${suffix}`,
        snapshot: cloneMindSnapshot(nextSnapshot, liveConnected),
      };
    },
    async absorbAll(factoryId) {
      const handle = resolveFactoryMind(factoryId);
      const liveConnected = handle !== null;
      const current = mindState.get(factoryId);
      let pendingIds =
        current?.candidates
          .filter((item) => item.status === "pending")
          .map((item) => item.id) ?? [];
      const hubAbsorb =
        factoryId === "hub" && hub !== null && typeof hub.absorbChiefCandidates === "function"
          ? hub.absorbChiefCandidates.bind(hub)
          : null;
      if (hubAbsorb !== null) {
        const currentClone = current === undefined ? null : cloneMindSnapshot(current, true);
        try {
          const res = await hubAbsorb();
          const promotedIds = new Set(res.promotedIds);
          let nextSnapshot: MindcoreNodeSnapshot | null = null;
          if (current !== undefined && res.promotedIds.length > 0) {
            const next: MindcoreNodeSnapshot = {
              ...current,
              rev: current.rev + res.promotedIds.length,
              candidates: current.candidates.map((item) =>
                promotedIds.has(item.id) ? { ...item, status: "promoted" } : { ...item },
              ),
              liveConnected: true,
            };
            mindState.set(factoryId, next);
            nextSnapshot = cloneMindSnapshot(next, true);
          } else if (current !== undefined) {
            nextSnapshot = currentClone;
          }
          if (!res.ok) {
            const partial = res.promotedIds.length > 0;
            return {
              ok: false,
              connected: true,
              persisted: partial,
              message: partial
                ? `已记住 ${res.promotedIds.length} 条，其余候选归并失败（${res.code}），请稍后重试。`
                : `实时项目经验归并失败（${res.code}），本次操作未生效。`,
              snapshot: nextSnapshot,
            };
          }
          return {
            ok: true,
            connected: true,
            persisted: true,
            message: `已将 ${res.promoted} 条待定经验全部记住并写入项目经验。`,
            snapshot: nextSnapshot,
          };
        } catch {
          return {
            ok: false,
            connected: true,
            persisted: false,
            message: "实时项目经验归并时发生异常，本次操作未生效。",
            snapshot: currentClone,
          };
        }
      }
      if (handle !== null) {
        const currentClone = current === undefined ? null : cloneMindSnapshot(current, true);
        const applyPromoted = (promotedIds: readonly string[]): MindcoreNodeSnapshot | null => {
          if (current === undefined) return null;
          if (promotedIds.length === 0) return currentClone;
          const promoted = new Set(promotedIds);
          const next: MindcoreNodeSnapshot = {
            ...current,
            rev: current.rev + promotedIds.length,
            candidates: current.candidates.map((item) =>
              promoted.has(item.id) ? { ...item, status: "promoted" } : { ...item },
            ),
            liveConnected: true,
          };
          mindState.set(factoryId, next);
          return cloneMindSnapshot(next, true);
        };
        try {
          const listCandidates =
            typeof handle.listCandidates === "function" ? handle.listCandidates.bind(handle) : null;
          if (listCandidates !== null) {
            const listedIds: string[] = [];
            const seenIds = new Set<string>();
            let cursor: string | null | undefined;
            let failureCode: string | null = null;
            let truncated = false;
            for (let page = 0; page < 5; page += 1) {
              const pageRes = await listCandidates({
                status: "pending",
                limit: 100,
                ...(cursor !== undefined && cursor !== null ? { cursor } : {}),
              });
              if (!pageRes.ok) {
                failureCode = pageRes.code;
                break;
              }
              for (const candidate of pageRes.value.candidates) {
                if (candidate.status !== "pending" || seenIds.has(candidate.candidateId)) continue;
                seenIds.add(candidate.candidateId);
                listedIds.push(candidate.candidateId);
              }
              const next = pageRes.value.nextCursor;
              if (typeof next !== "string" || next.length === 0) break;
              cursor = next;
              if (page === 4) truncated = true;
            }
            if (failureCode !== null) {
              return {
                ok: false,
                connected: true,
                persisted: false,
                message: `实时项目偏好读取失败（${failureCode}），本次操作未生效。`,
                snapshot: currentClone,
              };
            }
            if (listedIds.length === 0 && !truncated) {
              return {
                ok: true,
                connected: true,
                persisted: false,
                message: "当前没有待归并候选。",
                snapshot: currentClone,
              };
            }
            if (typeof handle.review !== "function") {
              return {
                ok: false,
                connected: true,
                persisted: false,
                message: "实时项目偏好接口缺少审阅能力，本次操作未生效。",
                snapshot: currentClone,
              };
            }
            const promotedIds: string[] = [];
            try {
              for (const candidateId of listedIds) {
                const res = await handle.review({ candidateId, decision: "promote" });
                if (!res.ok) {
                  const partial = promotedIds.length > 0;
                  return {
                    ok: false,
                    connected: true,
                    persisted: partial,
                    message: partial
                      ? `已记住 ${promotedIds.length} 条，其余候选归并失败（${res.code}），请稍后重试。`
                      : `实时项目经验归并失败（${res.code}），本次操作未生效。`,
                    snapshot: applyPromoted(promotedIds),
                  };
                }
                promotedIds.push(candidateId);
              }
            } catch {
              const partial = promotedIds.length > 0;
              return {
                ok: false,
                connected: true,
                persisted: partial,
                message: partial
                  ? `已记住 ${promotedIds.length} 条，其余候选归并异常，请稍后重试。`
                  : "实时项目经验归并时发生异常，本次操作未生效。",
                snapshot: applyPromoted(promotedIds),
              };
            }
            if (truncated) {
              return {
                ok: false,
                connected: true,
                persisted: promotedIds.length > 0,
                message: `已记住 ${promotedIds.length} 条，仍有更多待归并候选未处理，请再次执行以继续归并。`,
                snapshot: applyPromoted(promotedIds),
              };
            }
            return {
              ok: true,
              connected: true,
              persisted: true,
              message: `已将 ${promotedIds.length} 条待定经验全部记住并写入项目经验。`,
              snapshot: applyPromoted(promotedIds),
            };
          }
          if (typeof handle.absorb !== "function") {
            return {
              ok: false,
              connected: true,
              persisted: false,
              message: "实时项目偏好接口缺少批量归并能力，本次操作未生效。",
              snapshot: currentClone,
            };
          }
          if (pendingIds.length === 0 && typeof handle.listProfileRecords === "function") {
            try {
              const listed = await handle.listProfileRecords();
              if (listed.ok) {
                pendingIds = listed.value
                  .filter((record) => record.status === "pending")
                  .map((record) => record.recordId);
              }
            } catch {
              // Keep the snapshot-derived candidate list when the live read fails.
            }
          }
          const res = await handle.absorb({ candidateIds: pendingIds });
          if (!res.ok) {
            return {
              ok: false,
              connected: true,
              persisted: false,
              message: `实时项目经验归并失败（${res.code}），本次操作未生效。`,
              snapshot: currentClone,
            };
          }
          return {
            ok: true,
            connected: true,
            persisted: true,
            message: `已将 ${pendingIds.length} 条待定经验全部记住并写入项目经验。`,
            snapshot: applyPromoted(pendingIds),
          };
        } catch {
          return {
            ok: false,
            connected: true,
            persisted: false,
            message: "实时项目经验归并时发生异常，本次操作未生效。",
            snapshot: currentClone,
          };
        }
      }

      if (current === undefined) {
        return {
          ok: false,
          connected: liveConnected,
          persisted: false,
          message: "未找到该工厂的项目心智快照，无法执行批量归并。",
          snapshot: null,
        };
      }
      const pendingCount = current.candidates.filter((item) => item.status === "pending").length;
      if (pendingCount === 0) {
        return {
          ok: true,
          connected: liveConnected,
          persisted: false,
          message: "当前没有待归并候选。",
          snapshot: cloneMindSnapshot(current, liveConnected),
        };
      }
      const nextSnapshot: MindcoreNodeSnapshot = {
        ...current,
        rev: current.rev + pendingCount,
        candidates: current.candidates.map((item) =>
          item.status === "pending" ? { ...item, status: "promoted" } : { ...item },
        ),
        liveConnected,
      };
      mindState.set(factoryId, nextSnapshot);
      const suffix = liveConnected
        ? "（当前为会话视图暂存，持久化写回待后端接口接入）"
        : "（当前未连接实时 Mindcore，仅更新会话内演示队列）";
      return {
        ok: true,
        connected: liveConnected,
        persisted: false,
        message: `已串行归并 ${pendingCount} 条候选${suffix}`,
        snapshot: cloneMindSnapshot(nextSnapshot, liveConnected),
      };
    },
    async adoptPreview(_factoryId, sourceFactoryId) {
      const sourceHandle = resolveFactoryMind(sourceFactoryId);
      if (sourceHandle === null) {
        return {
          ok: false,
          connected: false,
          persisted: false,
          message: `源工厂 ${sourceFactoryId} 的项目偏好尚未接入，无法预览可同步经验。`,
        };
      }
      try {
        if (
          typeof sourceHandle.listProfileRecords !== "function" ||
          typeof sourceHandle.knowledgeListPage !== "function"
        ) {
          return {
            ok: false,
            connected: true,
            persisted: false,
            message: "源工厂项目偏好接口缺少读取能力，无法预览可同步经验。",
          };
        }
        const [recordsRes, knowledgeRes] = await Promise.all([
          sourceHandle.listProfileRecords(),
          sourceHandle.knowledgeListPage(),
        ]);
        if (!recordsRes.ok) {
          return {
            ok: false,
            connected: true,
            persisted: false,
            message: `读取源工厂偏好记录失败（${recordsRes.code}）。`,
          };
        }
        if (!knowledgeRes.ok) {
          return {
            ok: false,
            connected: true,
            persisted: false,
            message: `读取源工厂经验条目失败（${knowledgeRes.code}）。`,
          };
        }
        const records = [
          ...recordsRes.value.map((item) => ({ id: item.recordId, kind: "record" as const, text: item.content })),
          ...knowledgeRes.value.entries.map((item) => ({
            id: item.entryId,
            kind: "entry" as const,
            text: item.content,
          })),
        ];
        const sourceMindId =
          typeof sourceHandle.mindId === "string" && sourceHandle.mindId.length > 0
            ? sourceHandle.mindId
            : sourceFactoryId;
        return {
          ok: true,
          connected: true,
          persisted: false,
          message: `已读取源工厂 ${sourceFactoryId} 的 ${records.length} 条可同步经验。`,
          preview: { sourceMindId, records },
        };
      } catch {
        return {
          ok: false,
          connected: true,
          persisted: false,
          message: "读取源工厂项目偏好时发生异常，无法预览可同步经验。",
        };
      }
    },
    async adopt(factoryId, sourceMindId, item) {
      const targetHandle = resolveFactoryMind(factoryId);
      if (targetHandle === null) {
        return {
          ok: false,
          connected: false,
          persisted: false,
          message: `目标工厂 ${factoryId} 的项目偏好尚未接入，无法同步经验。`,
        };
      }
      try {
        if (typeof targetHandle.adopt !== "function") {
          return {
            ok: false,
            connected: true,
            persisted: false,
            message: "目标工厂项目偏好接口缺少同步能力，本次未写入。",
          };
        }
        const res = await targetHandle.adopt({
          sourceMindId,
          ...(item.recordId ? { recordId: item.recordId } : {}),
          ...(item.entryId ? { entryId: item.entryId } : {}),
        });
        if (!res.ok) {
          return {
            ok: false,
            connected: true,
            persisted: false,
            message: `同步经验到当前项目失败（${res.code}），本次未写入。`,
          };
        }
        return {
          ok: true,
          connected: true,
          persisted: true,
          message: "已将该经验同步到当前项目。",
        };
      } catch {
        return {
          ok: false,
          connected: true,
          persisted: false,
          message: "同步经验到当前项目时发生异常，本次未写入。",
        };
      }
    },
  };

  return { templates, mstarView, herdr, mindcore, openUrl: openExternal, hcObservation };
}

export interface ActorCollabActionResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
}

export interface UpsertActorIdentityInput {
  readonly actorId?: string;
  readonly address?: string;
  readonly alias?: string;
  readonly duty?: string;
  readonly machineId?: string;
  readonly factoryId?: string;
}

export interface AdoptExternalActorInput {
  readonly address: string;
  readonly alias?: string;
  readonly duty?: string;
  readonly factoryId?: string;
}

export interface ListActorExchangesFilter {
  readonly actorId?: string;
  readonly alias?: string;
  readonly limit?: number;
}

export interface SendToAliasRequest {
  readonly alias: string;
  readonly text: string;
  readonly onlyIfStatus?: "idle" | "working";
}

export interface SendToAliasResult {
  readonly sent: boolean;
  readonly exchangeId: string;
  readonly actorId: string;
  readonly alias: string;
}

export type AliasRouteResult =
  | { readonly ok: true; readonly value: SendToAliasResult }
  | { readonly ok: false; readonly code: string };

/** Structural optional hub extensions landed by the collaboration kernel (W1); guarded with typeof at call sites. */
export interface CollabHubExtensions {
  readonly upsertActorIdentity?: (input: UpsertActorIdentityInput) => Promise<ActorCollabActionResult>;
  readonly adoptExternalActor?: (input: AdoptExternalActorInput) => Promise<ActorCollabActionResult>;
  readonly listActorExchanges?: (filter?: ListActorExchangesFilter) => Promise<readonly SceneExchangeRecordIR[]>;
  readonly sendToAlias?: (input: SendToAliasRequest) => Promise<AliasRouteResult>;
  readonly getHcLabelSyncEnabled?: () => boolean;
  readonly setHcLabelSyncEnabled?: (enabled: boolean) => Promise<boolean>;
}

/** Structural optional hub extensions landed by W1 for the v0.8 command loop; guarded with typeof at call sites. */
export interface SceneHubV08Extensions {
  acknowledgeDecision?(input: {
    decisionId: string;
    optionId: string;
    source: "outbox" | "alarm" | "mstar_view";
    targetActorId?: string;
    note?: string;
  }): Promise<{
    ok: boolean;
    acknowledged: boolean;
    deliveredToOrche: boolean;
    deliveryCode?: string;
    message: string;
  }>;
  readActorTail?(input: {
    address: string;
    lines?: number;
  }): Promise<FactoryExecResult<{ address: string; text: string }>>;
  launchFactoryOrche?(input: {
    factoryId: FactoryId;
    repoHandle?: string;
    task: string;
    name?: string;
    parentAddress?: string;
  }): Promise<unknown>;
  refreshProjectHarnessState?(factoryId?: FactoryId): Promise<void>;
}

/** Combined structural hub extensions (v0.7 collaboration + v0.8 command loop). */
export interface SceneHubExtensions extends CollabHubExtensions, SceneHubV08Extensions {}

export const DEFAULT_HC_LABEL_SYNC_ENABLED = true;

/** Reads the default-on hc label sync preference; absent or failing accessors keep the default on. */
export function readHcLabelSyncEnabled(
  hub: { readonly getHcLabelSyncEnabled?: () => boolean } | null | undefined,
): boolean {
  const getter = hub?.getHcLabelSyncEnabled;
  if (typeof getter !== "function") return DEFAULT_HC_LABEL_SYNC_ENABLED;
  try {
    return getter.call(hub) !== false;
  } catch {
    return DEFAULT_HC_LABEL_SYNC_ENABLED;
  }
}
