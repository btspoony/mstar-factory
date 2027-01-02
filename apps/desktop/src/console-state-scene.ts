import type { ForemanAlarm } from "../../../packages/hub/src/foreman-alarms.ts";
import type {
  CanvasNodeItem,
  CanvasNodeStatus,
  FactoryClusterItem,
} from "./console-state-v3";
import type { MindcoreCandidateItem, MindcoreNodeSnapshot } from "./console-state-ports";
import { bossMachineLabel } from "./console-state-copy";
import type { SceneActorAdoptionMode } from "./components/scene-ir-contract";
import type {
  FactorySceneIR,
  PetCue,
  PetCueKind,
  SceneActorIR,
  SceneActorRole,
  SceneActorState,
  SceneDecisionIR,
  SceneEventIR,
  SceneHarnessSummaryIR,
  SceneMachineIR,
  SceneMemoryIR,
  SceneRepoRefIR,
} from "./components/scene-ir-contract";

export interface SceneProjectionInput {
  readonly clusters: readonly FactoryClusterItem[];
  readonly alarms: readonly ForemanAlarm[];
  readonly mindsByFactory?: Readonly<Record<string, MindcoreNodeSnapshot>>;
  readonly machines?: readonly { readonly name: string; readonly state: string }[];
  readonly terminals?: readonly {
    readonly address: string;
    readonly name?: string | null;
    readonly state?: string | null;
    readonly where?: string | null;
  }[];
  readonly filteredNoiseCount?: number;
  readonly nowMs?: number;
  readonly sceneDecisions?: readonly SceneDecisionIR[];
  readonly factoryRepos?: Readonly<Record<string, readonly SceneRepoRefIR[]>>;
  readonly factoryHarnessSummaries?: Readonly<Record<string, SceneHarnessSummaryIR>>;
  readonly mcpBinaryAvailable?: boolean;
  readonly mcpCommandHint?: string;
}

type SceneTerminal = NonNullable<SceneProjectionInput["terminals"]>[number];

export const PET_CUE_LABELS: Readonly<Record<PetCueKind, string>> = {
  idle: "悠闲待命",
  working: "忙碌干活",
  collaborating: "团队配合中",
  deliverable_ready: "带回好消息",
  needs_control: "想听你的看法",
  taking_over: "你正在亲自处理",
};

export function bossMachineName(machineId: string, rawName: string): string {
  const id = machineId.trim().toLowerCase();
  const raw = rawName.trim().toLowerCase();
  if (id === "local-mini" || raw.includes("local-mini")) return "工作室 Mini";
  if (id === "gcp-vps" || raw.includes("gcp-vps")) return "云端主机";
  if (id === "local" || raw === "local" || raw.startsWith("local ·")) return "本机电脑";
  return rawName.trim() || machineId;
}

function machineKind(id: string, rawName: string): SceneMachineIR["kind"] {
  const key = `${id} ${rawName}`.toLowerCase();
  if (id === "local" || rawName === "local") return "local";
  if (key.includes("gcp-vps") || key.includes("ts.net")) return "tailscale";
  return "lan";
}

function machineStatus(state: string | undefined): SceneMachineIR["status"] {
  const normalized = (state ?? "").toLowerCase();
  if (["connected", "online", "ready", "running", "up"].includes(normalized)) return "connected";
  if (["offline", "disconnected", "down", "unreachable"].includes(normalized)) return "offline";
  return "unknown";
}

function isTakingOver(term: SceneTerminal | undefined): boolean {
  if (term === undefined) return false;
  const state = (term.state ?? "").toLowerCase();
  return state === "taking_over" || state === "taking-over" || state === "takingover";
}

function actorStateFromStatus(status: CanvasNodeStatus, takingOver: boolean): SceneActorState {
  if (takingOver) return "taking_over";
  if (status === "attention") return "waiting_decision";
  if (status === "blocked") return "blocked";
  if (status === "done") return "done";
  return "working";
}

function actorStateFromTerminalState(state: string | null | undefined, takingOver: boolean): SceneActorState {
  if (takingOver) return "taking_over";
  const normalized = (state ?? "").toLowerCase();
  if (normalized === "blocked" || normalized === "failed" || normalized === "error") return "blocked";
  if (normalized === "waiting" || normalized === "attention" || normalized === "paused") return "waiting_decision";
  if (["done", "completed", "exited", "finished", "stopped", "closed"].includes(normalized)) return "done";
  if (normalized === "running" || normalized === "working" || normalized === "busy" || normalized === "active") return "working";
  return "idle";
}

function actorRole(node: CanvasNodeItem): SceneActorRole {
  if (node.kind === "orche") return "orche";
  const label = node.roleLabel.toLowerCase();
  if (label.includes("orche") || label.includes("foreman") || label.includes("总管") || label.includes("工头")) return "orche";
  if (label.includes("pm") || label.includes("研发") || label.includes("开发") || label.includes("项目经理")) return "pm";
  if (label.includes("mgr") || label.includes("管理") || label.includes("核验") || label.includes("验证管家")) return "mgr";
  if (label.includes("external")) return "external";
  return "drt";
}


function matchesAddress(termAddress: string, nodeAddress: string): boolean {
  if (termAddress === nodeAddress) return true;
  return termAddress.endsWith(`/${nodeAddress}`) || nodeAddress.endsWith(`/${termAddress}`);
}

export function actorTakeoverKeys(actor: {
  readonly id: string;
  readonly address: string;
  readonly factoryId?: string | null;
  readonly machineId?: string | null;
}): readonly string[] {
  const scope = (actor.factoryId ?? "").trim() || (actor.machineId ?? "").trim();
  return scope !== "" ? [actor.id, `${scope}:${actor.address}`] : [actor.id];
}

export function formatSceneElapsed(createdMs: number | null | undefined, nowMs: number): string {
  if (createdMs === null || createdMs === undefined || !Number.isFinite(createdMs) || nowMs < createdMs) {
    return "—";
  }
  const totalSeconds = Math.floor((nowMs - createdMs) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${String(hours).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * Merges scene snapshot memories into existing console mind snapshots keyed by
 * hub/factory scope, preserving prior identity metadata and merging candidates by id.
 */
export function hydrateMindsFromScene(
  memories: readonly SceneMemoryIR[],
  existing: Readonly<Record<string, MindcoreNodeSnapshot>> = {},
): Readonly<Record<string, MindcoreNodeSnapshot>> {
  const result: Record<string, MindcoreNodeSnapshot> = {};
  for (const [key, snapshot] of Object.entries(existing)) {
    result[key] = {
      ...snapshot,
      cognitionNotes: [...snapshot.cognitionNotes],
      candidates: snapshot.candidates.map((candidate) => ({ ...candidate })),
    };
  }
  for (const memory of memories) {
    const factoryId =
      memory.scope === "hub"
        ? "hub"
        : memory.factoryId !== undefined && memory.factoryId.trim() !== ""
          ? memory.factoryId
          : memory.label;
    const prior = result[factoryId];
    const candidateMap = new Map<string, MindcoreCandidateItem>();
    for (const candidate of prior?.candidates ?? []) {
      candidateMap.set(candidate.id, { ...candidate });
    }
    for (const candidate of memory.candidates) {
      candidateMap.set(candidate.id, {
        id: candidate.id,
        principal: candidate.principal,
        source: candidate.source,
        kind: candidate.kind,
        text: candidate.summary,
        status: candidate.status,
      });
    }
    result[factoryId] = {
      ...(prior ?? { id: `mind:${factoryId}`, factoryId }),
      label: memory.label,
      rev: memory.rev,
      cognitionCount: memory.rememberedCount,
      cognitionNotes: [...memory.notes],
      candidates: [...candidateMap.values()],
      liveConnected: memory.liveConnected,
    };
  }
  return result;
}

export function projectSceneIr(input: SceneProjectionInput): FactorySceneIR {
  const nowMs = input.nowMs ?? Date.now();
  const terminals = input.terminals ?? [];
  const findTerminal = (addr: string): SceneTerminal | undefined =>
    terminals.find((term) => term.address === addr) ?? terminals.find((term) => matchesAddress(term.address, addr));

  const resolveMachineId = (addr: string): string => {
    const term = findTerminal(addr);
    const fromTerm = term?.where;
    if (fromTerm !== undefined && fromTerm !== null && fromTerm.trim() !== "") return fromTerm.trim();
    if (input.machines !== undefined && input.machines.length === 1) return input.machines[0].name;
    return "local";
  };

  const actorMachineIds = new Set<string>();
  const machineById = new Map<string, SceneMachineIR>();
  for (const machine of input.machines ?? []) {
    machineById.set(machine.name, {
      id: machine.name,
      ownerLabel: bossMachineName(machine.name, machine.name),
      rawName: machine.name,
      kind: machineKind(machine.name, machine.name),
      status: machineStatus(machine.state),
    });
  }

  const managedPairs: { readonly node: CanvasNodeItem; readonly cluster: FactoryClusterItem }[] = [];
  const actors: SceneActorIR[] = [];
  for (const cluster of input.clusters) {
    for (const lane of cluster.lanes) {
      for (const node of [lane.orche, ...lane.workers]) {
        managedPairs.push({ node, cluster });
        const machineId = resolveMachineId(node.addr);
        actorMachineIds.add(machineId);
        const term = findTerminal(node.addr);
        const takingOver = isTakingOver(term);
        const state = actorStateFromStatus(node.status, takingOver);
        actors.push({
          id: node.id,
          address: node.addr,
          machineId,
          factoryId: node.factoryId,
          ...(node.parentId !== null ? { parentId: node.parentId } : {}),
          kind: node.kind === "orche" ? "managed_orche" : "managed_subagent",
          role: actorRole(node),
          title: node.title,
          statusSummary: node.brief || node.statusText,
          state,
          takingOver: state === "taking_over",
          createdMs: node.createdMs ?? null,
          updatedMs: null,
          repoDisplayName: cluster.repoLabel,
          ...(node.worktree !== "未标注" ? { branch: node.worktree } : {}),
          engineProfile: node.harness,
          modelName: node.model,
          ...(node.previewUrl !== undefined ? { previewUrl: node.previewUrl } : {}),
          hasMStarView: node.hasMStarView || node.previewUrl !== undefined,
          ...(node.files.length > 0 ? { touchedFiles: node.files } : {}),
          ...(node.diff !== "" ? { diffSummary: node.diff } : {}),
          ...(node.snippet !== "" ? { snippet: node.snippet } : {}),
        });
      }
    }
  }

  for (const term of terminals) {
    const alreadyManaged = managedPairs.some(({ node }) => matchesAddress(term.address, node.addr));
    if (alreadyManaged) continue;
    const machineId = (term.where && term.where.trim() !== "" ? term.where : resolveMachineId(term.address)).trim();
    actorMachineIds.add(machineId);
    const takingOver = isTakingOver(term);
    const state = actorStateFromTerminalState(term.state, takingOver);
    actors.push({
      id: `external:${machineId}:${term.address}`,
      address: term.address,
      machineId,
      kind: "external_hc",
      role: "external",
      title: term.name !== undefined && term.name !== null && term.name.trim() !== "" ? term.name : term.address,
      statusSummary: term.state ?? "",
      state,
      takingOver: state === "taking_over",
      createdMs: null,
      updatedMs: null,
      hasMStarView: false,
    });
  }

  for (const machineId of actorMachineIds) {
    if (!machineById.has(machineId)) {
      machineById.set(machineId, {
        id: machineId,
        ownerLabel: bossMachineName(machineId, machineId),
        rawName: machineId,
        kind: machineKind(machineId, machineId),
        status: "unknown",
      });
    }
  }

  const openAlarms = input.alarms
    .filter((alarm) => alarm.acknowledgedAt === null)
    .slice()
    .sort((a, b) => {
      const diff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
      return diff !== 0 ? diff : a.alarmId.localeCompare(b.alarmId);
    });

  const factoryNameById = new Map(input.clusters.map((cluster) => [cluster.id, cluster.name]));
  const alarmDecisions: SceneDecisionIR[] = openAlarms.map((alarm) => {
    const parsedMs = Date.parse(alarm.createdAt);
    const createdMs = Number.isFinite(parsedMs) ? parsedMs : 0;
    const factoryName = alarm.factoryId !== null ? factoryNameById.get(alarm.factoryId) ?? null : null;
    const linkedActor = managedPairs.find(
      ({ node }) => node.l2CardId === alarm.alarmId,
    )?.node.id;
    return {
      id: alarm.alarmId,
      ...(alarm.factoryId !== null ? { factoryId: alarm.factoryId } : {}),
      ...(linkedActor !== undefined ? { actorId: linkedActor } : {}),
      title: factoryName !== null ? `${factoryName}：有一件事等你拿主意` : "有一件事等你拿主意",
      summary: "后台值守发现一处异常，等你确认方向。",
      options: [
        {
          id: "acknowledge",
          label: "确认已知悉并继续观察",
          impactSummary: "只记下已知悉，不会自动改动项目文件",
        },
        {
          id: "hold-takeover",
          label: "暂缓并等待人工接管处理",
          impactSummary: "保持当前现场，由你亲自查看后再决定",
        },
      ],
      createdMs,
    };
  });

  const decisions: SceneDecisionIR[] = [...alarmDecisions];
  if (input.sceneDecisions !== undefined && input.sceneDecisions.length > 0) {
    const indexById = new Map(decisions.map((decision, index) => [decision.id, index]));
    for (const extra of input.sceneDecisions) {
      const existingIndex = indexById.get(extra.id);
      if (existingIndex !== undefined) {
        decisions[existingIndex] = { ...decisions[existingIndex], ...extra };
      } else {
        indexById.set(extra.id, decisions.length);
        decisions.push({ ...extra });
      }
    }
  }

  const memorySnapshots = new Map<string, { readonly mind: MindcoreNodeSnapshot; readonly factoryId: string }>();
  for (const cluster of input.clusters) {
    const key = cluster.mind.factoryId || cluster.id;
    memorySnapshots.set(key, { mind: cluster.mind, factoryId: key });
  }
  for (const [factoryId, snapshot] of Object.entries(input.mindsByFactory ?? {})) {
    const key = snapshot.factoryId || factoryId;
    memorySnapshots.set(key, { mind: snapshot, factoryId: key });
  }
  const memories: SceneMemoryIR[] = [...memorySnapshots.values()]
    .sort((a, b) => (a.factoryId || a.mind.id).localeCompare(b.factoryId || b.mind.id))
    .map(({ mind, factoryId }) => {
      const pendingCount = mind.candidates.filter((candidate) => candidate.status === "pending").length;
      const isHubScope = factoryId === "hub" || mind.id === "mind:hub" || mind.factoryId === "hub";
      return {
        scope: (isHubScope ? "hub" : "factory") as SceneMemoryIR["scope"],
        factoryId: isHubScope ? undefined : factoryId,
        label: mind.label,
        rev: mind.rev,
        rememberedCount: mind.cognitionCount,
        pendingCount,
        notes: mind.cognitionNotes,
        candidates: mind.candidates.map((candidate) => ({
          id: candidate.id,
          scope: (isHubScope ? "hub" : "factory") as SceneMemoryIR["candidates"][number]["scope"],
          factoryId: isHubScope ? undefined : factoryId,
          summary: candidate.text,
          kind: candidate.kind,
          principal: candidate.principal,
          source: candidate.source,
          status: candidate.status,
        })),
        liveConnected: mind.liveConnected,
        ...(input.mcpBinaryAvailable !== undefined ? { mcpBinaryAvailable: input.mcpBinaryAvailable } : {}),
        ...(input.mcpCommandHint !== undefined ? { mcpCommandHint: input.mcpCommandHint } : {}),
      };
    });

  const factories = input.clusters.map((cluster) => {
    const factoryActors = actors.filter((actor) => actor.factoryId === cluster.id && actor.kind !== "external_hc");
    const repos = input.factoryRepos?.[cluster.id];
    const harnessSummary = input.factoryHarnessSummaries?.[cluster.id];
    return {
      id: cluster.id,
      name: cluster.name,
      repoDisplayName: cluster.repoLabel,
      activeActorCount: factoryActors.filter((actor) => actor.state === "working").length,
      pendingDecisionCount: decisions.filter((decision) => decision.factoryId === cluster.id).length,
      takingOverCount: factoryActors.filter((actor) => actor.takingOver).length,
      ...(repos !== undefined ? { repos } : {}),
      ...(harnessSummary !== undefined ? { harnessSummary } : {}),
    };
  });

  return {
    schemaVersion: 1,
    generatedAtMs: nowMs,
    machines: [...machineById.values()],
    factories,
    actors,
    decisions,
    memories,
    summary: {
      activeFactories: factories.length,
      runningActors: actors.filter((actor) => actor.state === "working").length,
      externalActors: actors.filter((actor) => actor.kind === "external_hc").length,
      pendingDecisions: decisions.length,
      takingOverActors: actors.filter((actor) => actor.takingOver).length,
      blockedActors: actors.filter((actor) => actor.state === "blocked").length,
      filteredNoiseCount: input.filteredNoiseCount ?? 0,
    },
  };
}

function mappedCueKind(event: SceneEventIR): PetCueKind | null {
  switch (event.kind) {
    case "actor_started":
    case "actor_progressed":
      return "working";
    case "actors_collaborating":
      return "collaborating";
    case "deliverable_ready":
      return "deliverable_ready";
    case "decision_requested":
    case "actor_blocked":
      return "needs_control";
    case "takeover_changed": {
      const label = (event.label ?? "").toLowerCase();
      if (label.includes("交还") || label.includes("hand_back") || label.includes("handback")) return null;
      return "taking_over";
    }
    case "noise_filtered":
    case "memory_updated":
    case "exchange_observed":
      return null;
  }
}

function idleCue(): PetCue {
  return { kind: "idle", label: PET_CUE_LABELS.idle };
}

function cueForKind(kind: PetCueKind, event: SceneEventIR): PetCue {
  return {
    kind,
    label: PET_CUE_LABELS[kind],
    ...(event.actorId !== undefined ? { sourceNodeId: event.actorId } : {}),
    ...(event.count !== undefined ? { count: event.count } : {}),
  };
}

export function petCueFromSceneEvent(event: SceneEventIR | null, fallback?: PetCue): PetCue {
  if (event === null) return fallback ?? idleCue();
  const kind = mappedCueKind(event);
  return kind === null ? (fallback ?? idleCue()) : cueForKind(kind, event);
}

export const SHELL_AGENT_KINDS: Readonly<Record<string, true>> = {
  zsh: true,
  bash: true,
  sh: true,
  fish: true,
  shell: true,
};

const ROUTABLE_ALIAS_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

/** Bare alias iff it matches the exact `@token` grammar accepted by `parseAliasMention`. */
export function routableMentionAlias(value: string | undefined): string {
  const bare = (value ?? "").trim().replace(/^@+/, "");
  return ROUTABLE_ALIAS_PATTERN.test(bare) ? bare : "";
}

export interface SceneAliasCandidate {
  readonly alias: string;
  readonly id: string;
  readonly duty?: string;
  readonly adoptionMode?: SceneActorAdoptionMode;
  readonly state: SceneActorState;
  readonly takingOver: boolean;
  readonly repoDisplayName?: string;
  readonly machineId: string;
  readonly workspaceLabel?: string;
}

function bareSceneAlias(value: string | undefined): string {
  return (value ?? "").trim().replace(/^@+/, "");
}

export function isShellNoiseSceneActor(actor: SceneActorIR): boolean {
  if (actor.isShellNoise === true) return true;
  const kind = (actor.agentKind ?? "").trim().toLowerCase();
  return kind !== "" && SHELL_AGENT_KINDS[kind] === true;
}

export function isAttentionSceneActor(actor: SceneActorIR): boolean {
  return (
    actor.takingOver ||
    actor.state === "taking_over" ||
    actor.state === "waiting_decision" ||
    actor.state === "blocked"
  );
}

export function level0SceneActors(actors: readonly SceneActorIR[]): SceneActorIR[] {
  const ids = new Set(actors.map((actor) => actor.id));
  return actors.filter((actor) => {
    if (isShellNoiseSceneActor(actor)) return false;
    const parentId = actor.parentId?.trim() ?? "";
    return parentId === "" || parentId === actor.id || !ids.has(parentId);
  });
}

export interface SubteamSummary {
  readonly count: number;
  readonly attentionCount: number;
  readonly blockedCount: number;
  readonly hasAttention: boolean;
  readonly label: string;
  readonly children: readonly SceneActorIR[];
}

export function subteamSummary(actorId: string, actors: readonly SceneActorIR[]): SubteamSummary {
  const children = actors.filter(
    (actor) => actor.id !== actorId && actor.parentId === actorId && !isShellNoiseSceneActor(actor),
  );
  const attentionCount = children.filter(isAttentionSceneActor).length;
  const blockedCount = children.filter((child) => child.state === "blocked").length;
  return {
    count: children.length,
    attentionCount,
    blockedCount,
    hasAttention: attentionCount > 0,
    label: `${children.length} 子进程 · 深入 ↗`,
    children,
  };
}

function sceneRootActorId(ir: FactorySceneIR, actorId: string): string {
  const byId = new Map(ir.actors.map((actor) => [actor.id, actor]));
  let current = byId.get(actorId);
  const visited = new Set<string>();
  while (current !== undefined && current.parentId !== undefined && !visited.has(current.id)) {
    visited.add(current.id);
    const parent = byId.get(current.parentId);
    if (parent === undefined) break;
    current = parent;
  }
  return current?.id ?? actorId;
}

/** Projects `@alias` autocomplete candidates from a scene snapshot. */
export function aliasCandidatesFromScene(ir: FactorySceneIR): readonly SceneAliasCandidate[] {
  const candidates: SceneAliasCandidate[] = [];
  for (const actor of ir.actors) {
    const alias = bareSceneAlias(actor.alias);
    if (alias === "") continue;
    candidates.push({
      alias,
      id: actor.id,
      ...(actor.duty !== undefined && actor.duty.trim() !== "" ? { duty: actor.duty } : {}),
      ...(actor.adoptionMode !== undefined ? { adoptionMode: actor.adoptionMode } : {}),
      state: actor.state,
      takingOver: actor.takingOver,
      ...(actor.repoDisplayName !== undefined && actor.repoDisplayName.trim() !== ""
        ? { repoDisplayName: actor.repoDisplayName }
        : {}),
      machineId: actor.machineId,
      workspaceLabel: actor.workspaceLabel ?? bossMachineLabel(actor.machineId, false),
    });
  }
  return candidates.sort((a, b) => a.alias.localeCompare(b.alias));
}

export interface SceneAttentionSummary {
  readonly count: number;
  readonly foremanIds: readonly string[];
  readonly drillTargetId: string | null;
}

/** Counts Level 0 attention Foremen (own or sub-team attention) plus unattached decisions. */
export function sceneAttentionSummary(ir: FactorySceneIR): SceneAttentionSummary {
  const level0 = level0SceneActors(ir.actors);
  const hasAttentionChild = (id: string): boolean =>
    subteamSummary(id, ir.actors).hasAttention;
  const attentionForemen = level0.filter(
    (actor) => isAttentionSceneActor(actor) || hasAttentionChild(actor.id),
  );
  const foremanIds = attentionForemen.map((actor) => actor.id);
  const foremanSet = new Set(foremanIds);
  const extraDecisionIds: string[] = [];
  for (const decision of ir.decisions) {
    if (decision.actorId === undefined) {
      extraDecisionIds.push(decision.id);
      continue;
    }
    if (!foremanSet.has(sceneRootActorId(ir, decision.actorId))) extraDecisionIds.push(decision.id);
  }
  const drillTargetId =
    attentionForemen.find((actor) => hasAttentionChild(actor.id))?.id ?? foremanIds[0] ?? null;
  return {
    count: foremanIds.length + extraDecisionIds.length,
    foremanIds,
    drillTargetId,
  };
}

export function petCueFromSceneEvents(events: readonly SceneEventIR[], fallback?: PetCue): PetCue {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    const kind = mappedCueKind(event);
    if (kind !== null) return cueForKind(kind, event);
  }
  return fallback ?? idleCue();
}
