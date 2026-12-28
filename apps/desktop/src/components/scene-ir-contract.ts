// Frozen parallel-period stub for packages/hub/src/scene-ir.ts (00-overview.md §1).
// T-final restores the one-line re-export once W1 lands the additive v0.8 fields upstream.
import type { ExternalBrainRefusalCode } from "../../../../packages/hub/src/external-brain-port.ts";

export type SceneMachineKind = "local" | "lan" | "tailscale";
export type SceneMachineStatus = "connected" | "offline" | "unknown";

export interface SceneMachineIR {
  readonly id: string;
  readonly ownerLabel: string;
  readonly rawName: string;
  readonly kind: SceneMachineKind;
  readonly status: SceneMachineStatus;
  readonly endpointHint?: string;
}

export type SceneActorKind = "managed_orche" | "managed_subagent" | "external_hc";
export type SceneActorRole = "orche" | "pm" | "mgr" | "drt" | "external";
export type SceneActorState = "idle" | "working" | "waiting_decision" | "blocked" | "done" | "taking_over";
export type SceneActorAdoptionMode = "managed" | "adopted_external" | "readonly_external";

export type SceneExchangeKind = "sync" | "verdict" | "task" | "report" | "memo" | "question";
export type SceneExchangeProtocol = "hc_envelope" | "chief_route" | "steer" | "outbox" | "hc_doc";

export interface SceneExchangeRecordIR {
  readonly id: string;
  readonly fromActorId: string;
  readonly toActorId: string;
  readonly fromAlias: string;
  readonly toAlias: string;
  readonly protocol: SceneExchangeProtocol;
  readonly kind: SceneExchangeKind;
  readonly summary: string;
  readonly body: string;
  readonly occurredAtMs: number;
  readonly correlationId?: string;
}

export interface SceneExchangePairIR {
  readonly pairKey: string;
  readonly actorAId: string;
  readonly actorBId: string;
  readonly count: number;
  readonly bidirectional: boolean;
  readonly latestDirection: "a_to_b" | "b_to_a";
  readonly latestAtMs: number;
  readonly latestKind: SceneExchangeKind;
  readonly latestSummary: string;
  readonly crossSpace: boolean;
}

export interface SceneToolCallIR {
  readonly id: string;
  readonly name: string;
  readonly status: "pending" | "running" | "completed" | "failed";
  readonly isError?: boolean;
  readonly exitCode?: number;
  readonly diff?: string;
}

export interface SceneActorUsageIR {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly costUsd: number | null;
  readonly contextWindowUsed: number | null;
  readonly contextWindowSize: number | null;
}

export interface SceneRefusalNoticeIR {
  readonly code: ExternalBrainRefusalCode;
  readonly retryable: boolean;
  readonly promptDispatched?: boolean;
  readonly message: string;
}

export interface SceneActorIR {
  readonly id: string;
  readonly address: string;
  readonly machineId: string;
  readonly factoryId?: string;
  readonly parentId?: string;
  readonly kind: SceneActorKind;
  readonly role: SceneActorRole;
  readonly title: string;
  readonly statusSummary: string;
  readonly state: SceneActorState;
  readonly takingOver: boolean;
  readonly createdMs: number | null;
  readonly updatedMs: number | null;
  readonly repoDisplayName?: string;
  readonly branch?: string;
  readonly engineProfile?: string;
  readonly modelName?: string;
  readonly previewUrl?: string;
  readonly hasMStarView: boolean;
  readonly bundleId?: string;
  readonly prRef?: string;
  readonly touchedFiles?: readonly string[];
  readonly diffSummary?: string;
  readonly snippet?: string;
  readonly currentStep?: string;
  readonly resumeToken?: string;
  readonly usage?: SceneActorUsageIR;
  readonly recentToolCalls?: readonly SceneToolCallIR[];
  readonly alias?: string;
  readonly duty?: string;
  readonly adoptionMode?: SceneActorAdoptionMode;
  readonly isShellNoise?: boolean;
  readonly agentKind?: string;
  readonly workspaceLabel?: string;
  readonly hcLabelSynced?: boolean;
}

export interface SceneRepoRefIR {
  readonly repoHandle: string;
  readonly displayName: string;
  readonly defaultBranch: string;
  readonly path?: string;
}

export interface SceneHarnessSummaryIR {
  readonly activeWorkflows: number;
  readonly pendingBundleCount: number;
  readonly pendingDecisionCount: number;
  readonly updatedAtMs: number;
  readonly source: "snapshot" | "fallback";
}

export interface SceneFactoryIR {
  readonly id: string;
  readonly name: string;
  readonly repoHandle?: string;
  readonly repoDisplayName?: string;
  readonly defaultBranch?: string;
  readonly activeActorCount: number;
  readonly pendingDecisionCount: number;
  readonly takingOverCount: number;
  readonly repos?: readonly SceneRepoRefIR[];
  readonly harnessSummary?: SceneHarnessSummaryIR;
}

export interface SceneDecisionOptionIR {
  readonly id: string;
  readonly label: string;
  readonly impactSummary?: string;
}

export interface SceneDecisionIR {
  readonly id: string;
  readonly factoryId?: string;
  readonly actorId?: string;
  readonly title: string;
  readonly summary: string;
  readonly options: readonly SceneDecisionOptionIR[];
  readonly createdMs: number;
  readonly previewUrl?: string;
  readonly bundleId?: string;
  readonly prRef?: string;
  readonly key?: string;
  readonly revision?: string | number;
  readonly source?: "outbox" | "alarm" | "mstar_view";
  readonly targetAlias?: string;
}

export interface SceneMemoryCandidateIR {
  readonly id: string;
  readonly scope: "hub" | "factory";
  readonly factoryId?: string;
  readonly summary: string;
  readonly kind: string;
  readonly principal: string;
  readonly source: string;
  readonly status: "pending" | "promoted" | "dropped";
}

export interface SceneMemoryIR {
  readonly scope: "hub" | "factory";
  readonly factoryId?: string;
  readonly label: string;
  readonly rev: number;
  readonly rememberedCount: number;
  readonly pendingCount: number;
  readonly notes: readonly string[];
  readonly candidates: readonly SceneMemoryCandidateIR[];
  readonly liveConnected: boolean;
  readonly mcpBinaryAvailable?: boolean;
  readonly mcpCommandHint?: string;
}

export interface SceneSummaryIR {
  readonly activeFactories: number;
  readonly runningActors: number;
  readonly externalActors: number;
  readonly pendingDecisions: number;
  readonly takingOverActors: number;
  readonly blockedActors: number;
  readonly filteredNoiseCount: number;
}

export interface FactorySceneIR {
  readonly schemaVersion: 1;
  readonly generatedAtMs: number;
  readonly machines: readonly SceneMachineIR[];
  readonly factories: readonly SceneFactoryIR[];
  readonly actors: readonly SceneActorIR[];
  readonly decisions: readonly SceneDecisionIR[];
  readonly memories: readonly SceneMemoryIR[];
  readonly summary: SceneSummaryIR;
  readonly exchanges?: readonly SceneExchangePairIR[];
  readonly recentExchanges?: readonly SceneExchangeRecordIR[];
  readonly collapsedShellCount?: number;
  readonly hcLabelSyncEnabled?: boolean;
}

export type SceneEventKind =
  | "actor_started"
  | "actor_progressed"
  | "actors_collaborating"
  | "deliverable_ready"
  | "decision_requested"
  | "actor_blocked"
  | "takeover_changed"
  | "noise_filtered"
  | "memory_updated"
  | "exchange_observed";

export interface SceneEventIR {
  readonly id: string;
  readonly kind: SceneEventKind;
  readonly occurredAtMs: number;
  readonly actorId?: string;
  readonly relatedActorId?: string;
  readonly factoryId?: string;
  readonly machineId?: string;
  readonly count?: number;
  readonly label?: string;
  readonly fromActorId?: string;
  readonly toActorId?: string;
  readonly exchangeId?: string;
  readonly exchangeKind?: SceneExchangeKind;
  readonly protocol?: SceneExchangeProtocol;
}

export type PetCueKind =
  | "idle"
  | "working"
  | "collaborating"
  | "deliverable_ready"
  | "needs_control"
  | "taking_over";

export interface PetCue {
  readonly kind: PetCueKind;
  readonly sourceNodeId?: string;
  readonly count?: number;
  readonly label: string;
}

export interface FactorySceneInput {
  readonly generatedAtMs: number;
  readonly machines: readonly SceneMachineIR[];
  readonly factories: readonly SceneFactoryIR[];
  readonly actors: readonly SceneActorIR[];
  readonly decisions: readonly SceneDecisionIR[];
  readonly memories: readonly SceneMemoryIR[];
  readonly filteredNoiseCount?: number;
  readonly exchanges?: readonly SceneExchangePairIR[];
  readonly recentExchanges?: readonly SceneExchangeRecordIR[];
  readonly collapsedShellCount?: number;
  readonly hcLabelSyncEnabled?: boolean;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildFactorySceneIR(input: FactorySceneInput): FactorySceneIR {
  const machines = [...input.machines].sort((a, b) => compareStrings(a.id, b.id));
  const factories = [...input.factories].sort((a, b) => compareStrings(a.id, b.id));
  const actors = [...input.actors].sort((a, b) => compareStrings(a.id, b.id));
  const decisions = [...input.decisions].sort((a, b) => compareStrings(a.id, b.id));
  const memories = [...input.memories].sort((a, b) => {
    const scopeRankA = a.scope === "hub" ? 0 : 1;
    const scopeRankB = b.scope === "hub" ? 0 : 1;
    if (scopeRankA !== scopeRankB) return scopeRankA - scopeRankB;
    return compareStrings(a.factoryId ?? "", b.factoryId ?? "");
  });

  let runningActors = 0;
  let externalActors = 0;
  let takingOverActors = 0;
  let blockedActors = 0;
  for (const actor of actors) {
    if (actor.state === "working") runningActors += 1;
    if (actor.kind === "external_hc") externalActors += 1;
    if (actor.takingOver) takingOverActors += 1;
    if (actor.state === "blocked") blockedActors += 1;
  }

  return {
    schemaVersion: 1,
    generatedAtMs: input.generatedAtMs,
    machines,
    factories,
    actors,
    decisions,
    memories,
    summary: {
      activeFactories: factories.length,
      runningActors,
      externalActors,
      pendingDecisions: decisions.length,
      takingOverActors,
      blockedActors,
      filteredNoiseCount: input.filteredNoiseCount ?? 0,
    },
    ...(input.exchanges !== undefined ? { exchanges: input.exchanges } : {}),
    ...(input.recentExchanges !== undefined ? { recentExchanges: input.recentExchanges } : {}),
    ...(input.collapsedShellCount !== undefined ? { collapsedShellCount: input.collapsedShellCount } : {}),
    ...(input.hcLabelSyncEnabled !== undefined ? { hcLabelSyncEnabled: input.hcLabelSyncEnabled } : {}),
  };
}

export interface SceneEventInput {
  readonly id?: string;
  readonly kind: SceneEventKind;
  readonly occurredAtMs: number;
  readonly actorId?: string;
  readonly relatedActorId?: string;
  readonly factoryId?: string;
  readonly machineId?: string;
  readonly count?: number;
  readonly label?: string;
  readonly fromActorId?: string;
  readonly toActorId?: string;
  readonly exchangeId?: string;
  readonly exchangeKind?: SceneExchangeKind;
  readonly protocol?: SceneExchangeProtocol;
}

// Monotonic suffix keeps default ids unique for same-field events emitted in one batch.
let sceneEventSequence = 0;

export function toSceneEventIR(input: SceneEventInput): SceneEventIR {
  const hasExchangeFields =
    input.fromActorId !== undefined ||
    input.toActorId !== undefined ||
    input.exchangeId !== undefined ||
    input.exchangeKind !== undefined ||
    input.protocol !== undefined;
  // JSON array keeps field boundaries unambiguous when ids or labels contain ":".
  const id =
    input.id ??
    JSON.stringify([
      input.kind,
      input.occurredAtMs,
      input.actorId ?? null,
      input.relatedActorId ?? null,
      input.factoryId ?? null,
      input.machineId ?? null,
      input.count ?? null,
      input.label ?? null,
      ...(hasExchangeFields
        ? [
            input.fromActorId ?? null,
            input.toActorId ?? null,
            input.exchangeId ?? null,
            input.exchangeKind ?? null,
            input.protocol ?? null,
          ]
        : []),
      sceneEventSequence++,
    ]);
  return {
    id,
    kind: input.kind,
    occurredAtMs: input.occurredAtMs,
    ...(input.actorId !== undefined ? { actorId: input.actorId } : {}),
    ...(input.relatedActorId !== undefined ? { relatedActorId: input.relatedActorId } : {}),
    ...(input.factoryId !== undefined ? { factoryId: input.factoryId } : {}),
    ...(input.machineId !== undefined ? { machineId: input.machineId } : {}),
    ...(input.count !== undefined ? { count: input.count } : {}),
    ...(input.label !== undefined ? { label: input.label } : {}),
    ...(input.fromActorId !== undefined ? { fromActorId: input.fromActorId } : {}),
    ...(input.toActorId !== undefined ? { toActorId: input.toActorId } : {}),
    ...(input.exchangeId !== undefined ? { exchangeId: input.exchangeId } : {}),
    ...(input.exchangeKind !== undefined ? { exchangeKind: input.exchangeKind } : {}),
    ...(input.protocol !== undefined ? { protocol: input.protocol } : {}),
  };
}

function latestEvent(
  events: readonly SceneEventIR[],
  predicate: (event: SceneEventIR) => boolean,
): SceneEventIR | undefined {
  let latest: SceneEventIR | undefined;
  for (const event of events) {
    if (!predicate(event)) continue;
    if (latest === undefined || event.occurredAtMs >= latest.occurredAtMs) {
      latest = event;
    }
  }
  return latest;
}

export function derivePetCueFromScene(
  scene: FactorySceneIR,
  events: readonly SceneEventIR[] = [],
): PetCue {
  const { summary } = scene;

  if (summary.takingOverActors > 0) {
    const sourceNodeId = scene.actors.find((actor) => actor.takingOver)?.id;
    return {
      kind: "taking_over",
      ...(sourceNodeId !== undefined ? { sourceNodeId } : {}),
      count: summary.takingOverActors,
      label: "你正在亲自处理",
    };
  }

  const latestRelevantEvent = latestEvent(
    events,
    (event) => event.kind === "decision_requested" || event.kind === "actor_blocked",
  );
  if (summary.pendingDecisions > 0 || summary.blockedActors > 0 || latestRelevantEvent !== undefined) {
    const sourceNodeId =
      latestRelevantEvent?.actorId ??
      scene.decisions[0]?.id ??
      scene.actors.find((actor) => actor.state === "blocked")?.id;
    return {
      kind: "needs_control",
      ...(sourceNodeId !== undefined ? { sourceNodeId } : {}),
      count: summary.pendingDecisions + summary.blockedActors,
      label: "想听你的看法",
    };
  }

  const latest = latestEvent(events, () => true);
  if (latest?.kind === "deliverable_ready") {
    return {
      kind: "deliverable_ready",
      ...(latest.actorId !== undefined ? { sourceNodeId: latest.actorId } : {}),
      count: 1,
      label: "带回好消息",
    };
  }

  const latestCollaboratingEvent = latestEvent(events, (event) => event.kind === "actors_collaborating");
  if (latestCollaboratingEvent !== undefined) {
    const sourceNodeId = latestCollaboratingEvent.actorId ?? latestCollaboratingEvent.relatedActorId;
    return {
      kind: "collaborating",
      ...(sourceNodeId !== undefined ? { sourceNodeId } : {}),
      label: "团队配合中",
    };
  }

  const latestWorkingEvent = latestEvent(
    events,
    (event) => event.kind === "actor_started" || event.kind === "actor_progressed",
  );
  if (summary.runningActors > 0 || latestWorkingEvent !== undefined) {
    const sourceNodeId =
      scene.actors.find((actor) => actor.state === "working")?.id ?? latestWorkingEvent?.actorId;
    return {
      kind: "working",
      ...(sourceNodeId !== undefined ? { sourceNodeId } : {}),
      count: summary.runningActors,
      label: "忙碌干活",
    };
  }

  return { kind: "idle", label: "悠闲待命" };
}
