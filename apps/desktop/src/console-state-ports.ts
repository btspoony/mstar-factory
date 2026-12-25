/**
 * Typed UI port and adapter seams separating Track V3 presentation components
 * from Track V2 backend bridges (`work-templates`, `mstar-view-bridge`, interactive
 * `hc` takeover, and Mindcore candidate persistence).
 *
 * All default adapters wire cleanly to the V1 `SingleProcessHub` without fabricating
 * OS process launches, fake progress, or unverified backend outcomes.
 */
import type { FactoryId } from "../../../packages/node/src/domain/ids.ts";
import type { SingleProcessHub } from "./single-process-hub";

export type ConsoleViewId = "canvas" | "templates" | "list" | "settings";

export type RoleCardId = "foreman" | "pm" | "mgr" | "drt";

/** Exact 12 canonical mstar-harness leaf roles exposed under the collapsed expert accordion. */
export type CanonicalLeafRoleId =
  | "architect"
  | "prototyper"
  | "verifier"
  | "code-reviewer"
  | "fullstack-dev"
  | "fullstack-dev-2"
  | "frontend-dev"
  | "qc-specialist"
  | "qc-specialist-2"
  | "ops-engineer"
  | "writing-specialist"
  | "prompt-engineer";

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
}

export interface MStarViewDecideRequest {
  readonly factoryId: string;
  readonly nodeId: string;
  readonly decisionId: string;
  readonly optionId: string;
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

export interface MindcoreCandidateUiPort {
  review(
    factoryId: string,
    candidateId: string,
    action: "promote" | "drop",
  ): Promise<MindcoreCandidateResult>;
  absorbAll(factoryId: string): Promise<MindcoreCandidateResult>;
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
}

export interface DefaultV3PortsOptions {
  readonly hub?: SingleProcessHub | null;
  readonly initialTemplates?: WorkTemplateSnapshot;
  readonly initialMinds?: Readonly<Record<string, MindcoreNodeSnapshot>>;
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
  if (hub == null || typeof hub.factoryMind !== "function") return false;
  try {
    return hub.factoryMind(factoryId as FactoryId) != null;
  } catch {
    return false;
  }
}

/**
 * Default V3 UI ports wired to an optional V1 `SingleProcessHub`.
 * Backend bridges owned by Track V2 return honest Chinese status feedback
 * without pretending an external browser or terminal process was launched.
 */
export function createDefaultV3Ports(options: DefaultV3PortsOptions = {}): V3UiPorts {
  const hub = options.hub ?? null;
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
      return cloneTemplateSnapshot(templateState);
    },
    async save(next) {
      templateState = cloneTemplateSnapshot({ ...next, dirtyCount: 0 });
      return {
        ok: true,
        connected: false,
        persisted: false,
        message: "已暂存到当前会话内存，后端模板桥接尚未接入。",
      };
    },
  };

  const mstarView: MStarViewUiPort = {
    async open(request) {
      const target = request.label ?? request.nodeId;
      return {
        ok: false,
        connected: false,
        persisted: false,
        message: `MStar View 后端桥接尚未接入，暂无法在浏览器打开「${target}」。`,
      };
    },
    async recordDecision() {
      return {
        ok: false,
        connected: false,
        persisted: false,
        message: "MStar View 决策回写桥接尚未接入，本次选择仅保留在当前会话。",
      };
    },
  };

  const herdr: HerdrUiPort = {
    async focus(request) {
      return {
        ok: false,
        connected: false,
        persisted: false,
        message: `Herdr 终端接管桥接尚未接入，暂无法直接切换至 ${request.address}。`,
      };
    },
  };

  const mindcore: MindcoreCandidateUiPort = {
    async review(factoryId, candidateId, action) {
      const liveConnected = isFactoryMindConnected(hub, factoryId);
      const current = mindState.get(factoryId);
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
      const liveConnected = isFactoryMindConnected(hub, factoryId);
      const current = mindState.get(factoryId);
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
  };

  return { templates, mstarView, herdr, mindcore };
}
