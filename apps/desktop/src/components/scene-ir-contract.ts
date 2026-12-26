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
  | "memory_updated";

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
