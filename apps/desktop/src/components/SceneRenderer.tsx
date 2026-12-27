import { Canvas, Scroll, Text, View, createAnimatedValue, effect, signal, token } from "nsh";
import type { JSX, ViewRef } from "nsh";
import {
  Button,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "nsh/base";
import { bossRoleLabel } from "../console-state-copy";
import { bossMachineName, formatSceneElapsed, petCueFromSceneEvents } from "../console-state-scene";
import type {
  FactorySceneIR,
  SceneActorIR,
  SceneActorRole,
  SceneDecisionIR,
  SceneEventIR,
  SceneMachineIR,
  SceneMemoryIR,
} from "./scene-ir-contract";

export type SceneRendererId = "factory-soft-dashboard" | "plain-list" | (string & {});

export interface SceneRenderActions {
  readonly onSelectActor: (actorId: string) => void;
  readonly onSelectDecision: (decisionId: string) => void;
  readonly onSelectMemory: (factoryId: string) => void;
  readonly onOpenPreview: (url: string) => void;
  readonly onTakeOver: (actorId: string) => void;
  readonly onHandBack: (actorId: string) => void;
  readonly onJumpDecision: (decisionId: string) => void;
}

export interface SceneRenderer {
  readonly id: SceneRendererId;
  readonly label: string;
  render(
    ir: FactorySceneIR,
    events: readonly SceneEventIR[],
    actions: SceneRenderActions,
    detailMode: boolean,
  ): JSX.Element;
}

const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-focus";
const BUTTON_BASE = `min-h-8 items-center justify-center rounded-(--radius-sm) border px-2.5 py-1 ${FOCUS_RING}`;
const BUTTON_NEUTRAL = `${BUTTON_BASE} border-edge-strong bg-surface`;
const BUTTON_ACCENT = `${BUTTON_BASE} border-accent bg-surface-raised`;
const BUTTON_WARN = `${BUTTON_BASE} border-warn bg-surface`;

const ROLE_LABELS: Readonly<Record<SceneActorRole, string>> = {
  orche: "总管",
  pm: "开发",
  mgr: "核验",
  drt: "专项",
  external: "外部协作",
};

const STATUS_SYMBOLS: Readonly<Record<string, string>> = {
  idle: "○",
  working: "●",
  waiting_decision: "◆",
  blocked: "▲",
  done: "✓",
  taking_over: "⏸",
};

function stateLabel(actor: SceneActorIR): string {
  if (actor.takingOver || actor.state === "taking_over") return "你正在亲自处理";
  switch (actor.state) {
    case "working":
      return "进行中";
    case "waiting_decision":
      return "等你拿主意";
    case "blocked":
      return "卡住了";
    case "done":
      return "已完成";
    case "idle":
      return "空闲待命";
  }
}

function statusToneClass(actor: SceneActorIR): string {
  if (actor.takingOver || actor.state === "taking_over") return "border-accent bg-surface text-accent";
  switch (actor.state) {
    case "working":
      return "border-accent bg-bubble text-accent";
    case "waiting_decision":
      return "border-warn bg-surface text-warn";
    case "blocked":
      return "border-danger bg-surface text-danger";
    case "done":
      return "border-positive bg-surface text-positive";
    case "idle":
      return "border-edge bg-surface text-ink-faint";
  }
}

function ActorStatusChip(props: { readonly actor: SceneActorIR }) {
  return (
    <View class={`flex-row items-center gap-1 self-start rounded-(--radius-full) border px-2 py-0.5 ${statusToneClass(props.actor)}`}>
      <Text accessibilityElementsHidden class="text-(length:--text-label)">
        {STATUS_SYMBOLS[props.actor.state] ?? "○"}
      </Text>
      <Text class="text-(length:--text-label) font-semibold">{stateLabel(props.actor)}</Text>
    </View>
  );
}

function ActorActionButtons(props: {
  readonly actor: SceneActorIR;
  readonly actions: SceneRenderActions;
}) {
  const actor = props.actor;
  return (
    <View class="flex-row flex-wrap items-center gap-1.5">
      <Button
        testID={`scene-actor-select-${actor.id}`}
        accessibilityLabel={`查看详情 ${actor.title}`}
        onPress={() => props.actions.onSelectActor(actor.id)}
        class={BUTTON_NEUTRAL}
      >
        <Text class="text-(length:--text-label) text-ink-dim">查看详情</Text>
      </Button>
      {actor.previewUrl ? (
        <Button
          testID={`scene-actor-preview-${actor.id}`}
          accessibilityLabel={`打开在线预览 ${actor.title}`}
          onPress={() => props.actions.onOpenPreview(actor.previewUrl!)}
          class={BUTTON_ACCENT}
        >
          <Text class="text-(length:--text-label) font-semibold text-accent">打开在线预览</Text>
        </Button>
      ) : null}
      {actor.takingOver || actor.state === "taking_over" ? (
        <Button
          testID={`scene-actor-handback-${actor.id}`}
          accessibilityLabel={`交还给团队 ${actor.title}`}
          onPress={() => props.actions.onHandBack(actor.id)}
          class={BUTTON_ACCENT}
        >
          <Text class="text-(length:--text-label) font-semibold text-accent">交还给团队</Text>
        </Button>
      ) : (
        <Button
          testID={`scene-actor-takeover-${actor.id}`}
          accessibilityLabel={`我来亲自接手 ${actor.title}`}
          onPress={() => props.actions.onTakeOver(actor.id)}
          class={BUTTON_WARN}
        >
          <Text class="text-(length:--text-label) font-semibold text-warn">我来亲自接手</Text>
        </Button>
      )}
    </View>
  );
}

function DecisionCard(props: {
  readonly decision: SceneDecisionIR;
  readonly actions: SceneRenderActions;
  readonly detailMode: boolean;
}) {
  const decision = props.decision;
  return (
    <View
      testID={`scene-decision-${decision.id}`}
      class="gap-2 rounded-(--radius-md) border border-warn bg-surface-raised p-3"
    >
      <View class="gap-1">
        <Text class="text-(length:--text-copy) font-semibold text-ink">{decision.title}</Text>
        <Text class="text-(length:--text-label) text-ink-dim">{decision.summary}</Text>
      </View>
      <View class="gap-1">
        {decision.options.map((option) => (
          <View testID={`scene-decision-option-${decision.id}-${option.id}`} class="gap-0.5 pl-2">
            <Text class="text-(length:--text-label) font-semibold text-ink">{`· ${option.label}`}</Text>
            {option.impactSummary ? (
              <Text class="text-(length:--text-label) text-ink-faint">{option.impactSummary}</Text>
            ) : null}
          </View>
        ))}
      </View>
      {props.detailMode && (decision.key || decision.revision !== undefined || decision.bundleId || decision.prRef) ? (
        <Text class="text-(length:--text-label) text-ink-faint">
          {`key ${decision.key ?? "—"} · rev ${String(decision.revision ?? "—")} · bundleId ${decision.bundleId ?? "—"} · prRef ${decision.prRef ?? "—"}`}
        </Text>
      ) : null}
      <View class="flex-row flex-wrap items-center gap-1.5">
        <Button
          testID={`scene-decision-select-${decision.id}`}
          accessibilityLabel={`查看拍板 ${decision.title}`}
          onPress={() => props.actions.onSelectDecision(decision.id)}
          class={BUTTON_NEUTRAL}
        >
          <Text class="text-(length:--text-label) text-ink-dim">查看拍板</Text>
        </Button>
        <Button
          testID={`scene-decision-jump-${decision.id}`}
          accessibilityLabel={`去拍板 ${decision.title}`}
          onPress={() => props.actions.onJumpDecision(decision.id)}
          class={BUTTON_WARN}
        >
          <Text class="text-(length:--text-label) font-semibold text-warn">去拍板</Text>
        </Button>
        {decision.previewUrl ? (
          <Button
            testID={`scene-decision-preview-${decision.id}`}
            accessibilityLabel={`打开在线预览 ${decision.title}`}
            onPress={() => props.actions.onOpenPreview(decision.previewUrl!)}
            class={BUTTON_ACCENT}
          >
            <Text class="text-(length:--text-label) font-semibold text-accent">打开在线预览</Text>
          </Button>
        ) : null}
      </View>
    </View>
  );
}

function MemoryCard(props: {
  readonly memory: SceneMemoryIR;
  readonly index: number;
  readonly actions: SceneRenderActions;
  readonly detailMode: boolean;
}) {
  const memory = props.memory;
  const factoryKey = memory.factoryId ?? `hub-${props.index}`;
  return (
    <View
      testID={`scene-memory-${factoryKey}`}
      class="gap-1.5 rounded-(--radius-md) border border-edge bg-surface-raised p-3"
    >
      <Text class="text-(length:--text-label) font-semibold text-ink">项目偏好与经验</Text>
      <Text class="text-(length:--text-label) text-ink-dim">
        {`已记住 ${memory.rememberedCount} 条偏好 · ${memory.pendingCount} 条新经验等你点头`}
      </Text>
      {props.detailMode ? (
        <Text class="text-(length:--text-label) text-ink-faint">
          {`Mindcore 0.2.0 · ${memory.label} · rev ${memory.rev} · capture ${memory.candidates.length}`}
        </Text>
      ) : null}
      <Button
        testID={`scene-memory-select-${factoryKey}`}
        accessibilityLabel={`查看项目偏好与经验 ${memory.label}`}
        onPress={() => props.actions.onSelectMemory(memory.factoryId ?? "hub")}
        class={BUTTON_NEUTRAL}
      >
        <Text class="text-(length:--text-label) text-accent">查看偏好与经验</Text>
      </Button>
    </View>
  );
}

function SummaryCard(props: {
  readonly ir: FactorySceneIR;
  readonly events: readonly SceneEventIR[];
  readonly detailMode: boolean;
}) {
  const summary = props.ir.summary;
  const pendingExperience = props.ir.memories.reduce((total, memory) => total + memory.pendingCount, 0);
  const cue = petCueFromSceneEvents(props.events);
  return (
    <View testID="scene-summary-card" class="gap-2 rounded-(--radius-md) border border-edge bg-surface-raised p-3">
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-(length:--text-label) font-semibold text-accent">此刻全局速览</Text>
        <Text class="text-(length:--text-label) text-ink-faint">{`小星 · ${cue.label}`}</Text>
      </View>
      <View class="flex-row flex-wrap gap-4">
        <Text class="text-(length:--text-label) font-semibold text-accent">{`${summary.runningActors} 条线在推进`}</Text>
        <Text class="text-(length:--text-label) font-semibold text-warn">{`${summary.pendingDecisions} 件等你拿主意`}</Text>
        <Text class="text-(length:--text-label) font-semibold text-positive">{`${pendingExperience} 条新经验待点头`}</Text>
      </View>
      {summary.blockedActors > 0 || summary.takingOverActors > 0 ? (
        <Text class="text-(length:--text-label) text-ink-dim">
          {`${summary.blockedActors} 件卡住了 · ${summary.takingOverActors} 项你正在亲自处理`}
        </Text>
      ) : null}
      <Text class="text-(length:--text-label) text-ink-faint">
        {`安静值守中 · 已自动替你挡掉 ${summary.filteredNoiseCount} 条琐碎播报`}
      </Text>
      {props.detailMode ? (
        <Text testID="scene-summary-expert" class="text-(length:--text-label) text-ink-faint">
          {`OpenUI 动态摘要卡 · 0 Token · 0.6E · PetCue: ${cue.kind}`}
        </Text>
      ) : null}
    </View>
  );
}

function StatusLegend() {
  return (
    <View testID="scene-status-legend" accessibilityLabel="状态图例" class="flex-row flex-wrap items-center gap-2">
      <View class="rounded-(--radius-full) border border-accent bg-bubble px-2 py-0.5">
        <Text class="text-(length:--text-label) text-accent">● 进行中</Text>
      </View>
      <View class="rounded-(--radius-full) border border-warn bg-surface px-2 py-0.5">
        <Text class="text-(length:--text-label) text-warn">◆ 等你拿主意</Text>
      </View>
      <View class="rounded-(--radius-full) border border-danger bg-surface px-2 py-0.5">
        <Text class="text-(length:--text-label) text-danger">▲ 卡住了</Text>
      </View>
      <View class="rounded-(--radius-full) border border-positive bg-surface px-2 py-0.5">
        <Text class="text-(length:--text-label) text-positive">✓ 已完成</Text>
      </View>
      <View class="rounded-(--radius-full) border border-edge bg-surface px-2 py-0.5">
        <Text class="text-(length:--text-label) text-ink">⏸ 你正在亲自处理</Text>
      </View>
    </View>
  );
}

const RAW_MF_ID = /^mf-/i;

function externalTerminalFallbackTitle(actor: SceneActorIR): string {
  const withoutPrefix = actor.address.trim().replace(/^external:/i, "");
  const parts = withoutPrefix.split("/").map((part) => part.trim()).filter(Boolean);
  const nonMachineParts = parts.length > 1 ? parts.filter((part) => part.toLowerCase() !== actor.machineId.toLowerCase()) : parts;
  const last = nonMachineParts[nonMachineParts.length - 1] ?? "";
  const sessionPart = last.includes(":") ? (last.split(":").pop() ?? "").trim() : last;
  if (sessionPart !== "") return sessionPart;
  const branch = actor.branch?.trim() ?? "";
  if (branch !== "") return branch.split("/").pop() || branch;
  return "外部终端会话";
}

export function actorDisplayTitle(actor: SceneActorIR, detailMode: boolean, factoryName?: string): string {
  const trimmed = actor.title.trim();
  if (detailMode) return trimmed !== "" ? actor.title : actor.address;
  if (actor.kind === "managed_orche" && (trimmed === "" || trimmed === actor.address || RAW_MF_ID.test(trimmed))) {
    const cleanFactory = factoryName?.trim() ?? "";
    if (cleanFactory !== "" && !RAW_MF_ID.test(cleanFactory)) return cleanFactory;
    const repo = actor.repoDisplayName?.trim() ?? "";
    if (repo !== "" && !RAW_MF_ID.test(repo)) return `${repo} 产线`;
    return bossRoleLabel(actor.role, false);
  }
  if (isExternalHcActor(actor)) {
    if (trimmed !== "" && trimmed !== actor.address && trimmed !== "外部协作") return trimmed;
    return externalTerminalFallbackTitle(actor);
  }
  if (trimmed === "" || trimmed === actor.address) {
    return actor.role === "external" ? "外部协作" : bossRoleLabel(actor.role, false);
  }
  return actor.title;
}

function machineForActor(actor: SceneActorIR, machines: readonly SceneMachineIR[]): SceneMachineIR {
  const found = machines.find((machine) => machine.id === actor.machineId);
  if (found !== undefined) return found;
  return {
    id: actor.machineId,
    ownerLabel: bossMachineName(actor.machineId, actor.machineId),
    rawName: actor.machineId,
    kind: actor.machineId === "local" ? "local" : "lan",
    status: "unknown",
  };
}

const DASH_MIN_ZOOM = 0.5;
const DASH_MAX_ZOOM = 1.6;
const WORLD_WIDTH = 1180;
const WORLD_MIN_HEIGHT = 760;
const CANVAS_NARROW_BREAKPOINT = 900;
const TAKEOVER_BANNER_TEXT = "⏸ 已暂停自动推进，等你处理完再交还给团队";

export interface TopologyEdgeSpec {
  readonly zoneId: string;
  readonly fromKey: string;
  readonly toKey: string;
  readonly target: SceneActorIR;
  readonly dashed: boolean;
}

interface MeasuredEdge extends TopologyEdgeSpec {
  readonly sx: number;
  readonly sy: number;
  readonly ex: number;
  readonly ey: number;
}

interface ZoneModel {
  readonly machine: SceneMachineIR;
  readonly actors: readonly SceneActorIR[];
}

function withAlpha(color: string, alpha: number): string {
  const hex = color.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(hex)) return color;
  const r = Number.parseInt(hex.slice(0, 2), 16);
  const g = Number.parseInt(hex.slice(2, 4), 16);
  const b = Number.parseInt(hex.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function clampDashboardZoom(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(DASH_MAX_ZOOM, Math.max(DASH_MIN_ZOOM, Math.round(value * 100) / 100));
}

function isOrcheActor(actor: SceneActorIR): boolean {
  return actor.kind === "managed_orche" || actor.role === "orche";
}

function isExternalHcActor(actor: SceneActorIR): boolean {
  return actor.kind === "external_hc";
}

const RAW_STATE_SUMMARIES: Readonly<Record<string, true>> = {
  idle: true,
  working: true,
  running: true,
  attention: true,
  waiting_decision: true,
  blocked: true,
  done: true,
  taking_over: true,
  "taking-over": true,
};

function bossTaskSummary(actor: SceneActorIR): string {
  const summary = actor.statusSummary.trim();
  return RAW_STATE_SUMMARIES[summary.toLowerCase()] === true ? "" : summary;
}

export function isCrossEnginePair(source: SceneActorIR | undefined, target: SceneActorIR): boolean {
  if (source === undefined) return false;
  const fromEngine = source.engineProfile?.trim() ?? "";
  const toEngine = target.engineProfile?.trim() ?? "";
  return fromEngine !== "" && toEngine !== "" && fromEngine !== toEngine;
}

function isDashedTopologyEdge(source: SceneActorIR | undefined, target: SceneActorIR): boolean {
  return isExternalHcActor(target) || isCrossEnginePair(source, target);
}

function edgeColorForActor(actor: SceneActorIR): string {
  if (actor.takingOver || actor.state === "taking_over") return token("focus");
  switch (actor.state) {
    case "working":
      return token("accent");
    case "waiting_decision":
      return token("warn");
    case "blocked":
      return token("danger");
    case "done":
      return token("positive");
    case "idle":
      return token("ink-faint");
  }
}

function taskCardBorderColor(actor: SceneActorIR, selected: boolean): string {
  // Mirrors p2 cascade: .external-ws overrides status border color; inset shadow stays focus.
  if (isExternalHcActor(actor)) return token("edge-strong");
  switch (actor.state) {
    case "waiting_decision":
      return withAlpha(token("warn"), 0.48);
    case "blocked":
      return withAlpha(token("danger"), 0.48);
    case "done":
      return withAlpha(token("positive"), 0.44);
    default:
      if (actor.takingOver) return token("focus");
      return selected ? token("focus") : token("edge");
  }
}

function zoneRoleChip(machine: SceneMachineIR, isPrimary: boolean): string {
  if (isPrimary) return "主力工作区";
  if (machine.kind === "tailscale") return "远程守护";
  return "工作室主机";
}

export function zoneMemory(
  zoneActors: readonly SceneActorIR[],
  memories: readonly SceneMemoryIR[],
): { memory: SceneMemoryIR; index: number } | null {
  const factoryIds = zoneActors
    .map((actor) => actor.factoryId)
    .filter((id): id is string => typeof id === "string" && id.length > 0 && id !== "hub");
  for (const factoryId of factoryIds) {
    const idx = memories.findIndex(
      (item) => item.scope === "factory" && item.factoryId === factoryId && item.factoryId !== "hub",
    );
    if (idx >= 0) return { memory: memories[idx], index: idx };
  }
  const hubIdx = memories.findIndex(
    (item) => item.scope === "hub" || !item.factoryId || item.factoryId === "hub",
  );
  return hubIdx >= 0 ? { memory: memories[hubIdx], index: hubIdx } : null;
}

export function formatCanvasTaskElapsed(
  actor: Pick<SceneActorIR, "state" | "createdMs">,
  nowMs: number,
  detailMode: boolean,
): string {
  if (actor.createdMs === null || !Number.isFinite(actor.createdMs) || nowMs < actor.createdMs) return "—";
  const seconds = Math.floor((nowMs - actor.createdMs) / 1000);
  const prefix = actor.state === "done" ? "耗时 " : "已进行 ";
  if (detailMode) {
    const h = String(Math.floor(seconds / 3600)).padStart(2, "0");
    const m = String(Math.floor((seconds % 3600) / 60)).padStart(2, "0");
    const s = String(seconds % 60).padStart(2, "0");
    return `${prefix}${h}:${m}:${s}`;
  }
  const mins = Math.max(1, Math.floor(seconds / 60));
  if (mins < 60) return `${prefix}${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const rest = mins % 60;
  return `${prefix}${hours} 小时${rest > 0 ? ` ${rest} 分` : ""}`;
}

function MonoChip(props: { readonly label: string }) {
  return (
    <View class="rounded-(--radius-full) border border-edge bg-surface px-2 py-0.5">
      <Text class="text-(length:--text-label) text-ink-dim">{props.label}</Text>
    </View>
  );
}

function ZoneMemoryCard(props: {
  readonly memory: SceneMemoryIR;
  readonly zoneId: string;
  readonly selected: boolean;
  readonly detailMode: boolean;
  readonly onPress: () => void;
  readonly onRef: (node: ViewRef | null) => void;
  readonly onLayout: () => void;
}) {
  const memory = props.memory;
  const factoryKey = memory.factoryId ?? `hub-${props.zoneId}`;
  const borderColor = () =>
    props.selected
      ? token("focus")
      : withAlpha(token("accent"), 0.42);
  return (
    <View
      testID={`scene-memory-${factoryKey}`}
      ref={props.onRef}
      onLayout={props.onLayout}
      class="mb-5 w-full"
    >
      <Button
        testID={`scene-memory-select-${factoryKey}`}
        accessibilityLabel={`查看项目偏好与经验 ${memory.label}`}
        onPress={props.onPress}
        class={`w-full rounded-(--radius-md) border px-3.5 py-3 ${FOCUS_RING}`}
        style={{
          backgroundColor: props.selected ? token("bubble") : token("surface-raised"),
          borderColor: borderColor(),
          borderStyle: "solid",
        }}
      >
        <View class="w-full min-w-0 gap-1.5">
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
              <Text accessibilityElementsHidden class="text-(length:--text-copy) text-accent">◈</Text>
              <Text class="min-w-0 flex-1 text-(length:--text-copy) font-semibold text-accent">
                {props.detailMode ? memory.label : "项目偏好与经验"}
              </Text>
            </View>
            <View
              class={`rounded-(--radius-full) border px-2 py-0.5 ${
                memory.pendingCount > 0
                  ? "border-warn bg-surface text-warn"
                  : "border-positive bg-surface text-positive"
              }`}
            >
              <Text class={`text-(length:--text-label) font-semibold ${memory.pendingCount > 0 ? "text-warn" : "text-positive"}`}>
                {memory.pendingCount > 0 ? `◆ ${memory.pendingCount} 条新经验等你点头` : "✓ 全部已记住"}
              </Text>
            </View>
          </View>
          <Text class="text-(length:--text-label) text-ink-dim">
            {`已记住 ${memory.rememberedCount} 条你的偏好${memory.pendingCount > 0 ? ` · ${memory.pendingCount} 条新经验等你点头` : ""}`}
          </Text>
          {props.detailMode ? (
            <View testID={`scene-memory-expert-${factoryKey}`} class="mt-1 flex-row flex-wrap items-center gap-1.5 border-t border-dashed border-edge pt-1.5">
              <MonoChip label={`rev ${memory.rev}`} />
              <MonoChip label={`Cognition ${memory.rememberedCount}`} />
              <MonoChip label={`capture pending ${memory.pendingCount}`} />
            </View>
          ) : null}
        </View>
      </Button>
    </View>
  );
}

function P2TaskCard(props: {
  readonly actor: SceneActorIR;
  readonly factoryName?: string;
  readonly nowMs: number;
  readonly detailMode: boolean;
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly onRef: (node: ViewRef | null) => void;
  readonly onLayout: () => void;
}) {
  const actor = props.actor;
  const takingOver = actor.takingOver || actor.state === "taking_over";
  const elapsed = formatCanvasTaskElapsed(actor, props.nowMs, props.detailMode);
  const summaryText = bossTaskSummary(actor);
  const roleText = actor.role === "external" ? "外部协作" : bossRoleLabel(actor.role, props.detailMode);
  const displayTitle = actorDisplayTitle(actor, props.detailMode, props.factoryName);

  return (
    <View testID={`scene-actor-${actor.id}`} ref={props.onRef} onLayout={props.onLayout} class="w-full min-w-0">
      <Button
        testID={`scene-actor-select-${actor.id}`}
        accessibilityLabel={`查看详情 ${displayTitle}`}
        onPress={props.onSelect}
        class={`w-full rounded-(--radius-md) border px-3.5 py-3 ${FOCUS_RING}`}
        style={{
          backgroundColor: props.selected ? token("bubble") : token("surface-raised"),
          borderColor: taskCardBorderColor(actor, props.selected),
          borderStyle: isExternalHcActor(actor) ? "dashed" : "solid",
          boxShadow: takingOver
            ? [{ x: 3, y: 0, blur: 0, color: token("focus"), inset: true }]
            : undefined,
        }}
      >
        <View class="w-full min-w-0 gap-2">
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <Text class="min-w-0 flex-1 text-(length:--text-copy) font-semibold text-ink">
              {displayTitle}
            </Text>
            <ActorStatusChip actor={actor} />
          </View>
          {summaryText !== "" ? (
            <Text style={{ numberOfLines: 1 }} class="text-(length:--text-label) text-ink-dim">{summaryText}</Text>
          ) : null}
          {takingOver ? (
            <View
              testID={`scene-actor-takeover-banner-${actor.id}`}
              class="rounded-(--radius-sm) border px-2.5 py-1"
              style={{
                borderColor: token("focus"),
                backgroundColor: withAlpha(token("focus"), 0.14),
              }}
            >
              <Text class="text-(length:--text-label) font-semibold" style={{ color: token("focus") }}>{TAKEOVER_BANNER_TEXT}</Text>
            </View>
          ) : null}
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <View class="flex-row flex-wrap items-center gap-1.5">
              <View class="rounded-(--radius-full) border border-edge bg-surface px-2 py-0.5">
                <Text class="text-(length:--text-label) text-ink-dim">{roleText}</Text>
              </View>
              <Text class={`text-(length:--text-label) text-ink-faint ${props.detailMode ? "font-mono" : ""}`}>{elapsed}</Text>
            </View>
            <Text class="text-(length:--text-label) font-semibold text-accent">查看详情 ▸</Text>
          </View>
          {props.detailMode ? (
            <View
              testID={`scene-actor-expert-${actor.id}`}
              class="mt-1 flex-row flex-wrap items-center gap-1.5 border-t border-dashed border-edge pt-1.5"
            >
              <MonoChip label={actor.kind === "managed_orche" ? "Foreman · orchestr" : actor.role} />
              <MonoChip label={actor.engineProfile ?? "—"} />
              <MonoChip label={actor.branch ?? "—"} />
              <MonoChip label={actor.address} />
              {actor.modelName ? <MonoChip label={actor.modelName} /> : null}
              {actor.previewUrl ? <MonoChip label={actor.previewUrl} /> : null}
              {actor.bundleId ? <MonoChip label={`bundleId ${actor.bundleId}`} /> : null}
              {actor.prRef ? <MonoChip label={`prRef ${actor.prRef}`} /> : null}
            </View>
          ) : null}
        </View>
      </Button>
    </View>
  );
}

function FactoryDashboardCanvas(props: {
  readonly ir: FactorySceneIR;
  readonly actions: SceneRenderActions;
  readonly detailMode: boolean;
}) {
  const ir = () => props.ir;
  const actions = () => props.actions;
  const detailMode = () => props.detailMode;
  const locFilter = signal<string>("all");
  const selectedId = signal<string | null>(null);
  const expandedExternal = signal<Readonly<Record<string, boolean>>>({});
  const zoom = signal(1);
  const panXAnim = createAnimatedValue(16);
  const panYAnim = createAnimatedValue(16);
  const panPos = signal<{ readonly x: number; readonly y: number }>({ x: 16, y: 16 });
  const vpBox = signal<{ readonly width: number; readonly height: number }>({ width: 0, height: 0 });
  const zoneSizes = signal<Readonly<Record<string, { readonly width: number; readonly height: number }>>>({});
  const edges = signal<readonly MeasuredEdge[]>([]);
  let disposed = false;

  const cardNodes = new Map<string, ViewRef>();
  const zoneNodes = new Map<string, ViewRef>();
  const refCallbacks = new Map<string, (node: ViewRef | null) => void>();
  const cardRef = (key: string) => {
    let cb = refCallbacks.get(key);
    if (!cb) {
      cb = (node) => {
        if (node) cardNodes.set(key, node);
        else cardNodes.delete(key);
        scheduleEdgesMeasure();
      };
      refCallbacks.set(key, cb);
    }
    return cb;
  };
  const zoneRef = (zoneId: string) => {
    let cb = refCallbacks.get(`zone:${zoneId}`);
    if (!cb) {
      cb = (node) => {
        if (node) zoneNodes.set(zoneId, node);
        else zoneNodes.delete(zoneId);
        scheduleEdgesMeasure();
      };
      refCallbacks.set(`zone:${zoneId}`, cb);
    }
    return cb;
  };

  let measureTimer: Parameters<typeof clearTimeout>[0];
  effect(() => () => {
    disposed = true;
    clearTimeout(measureTimer);
  });

  function scheduleEdgesMeasure() {
    if (disposed) return;
    clearTimeout(measureTimer);
    measureTimer = setTimeout(() => {
      if (disposed) return;
      void measureEdges();
    }, 16);
  }

  const orderedZones = (): ZoneModel[] => buildOrderedZones(ir());

  const narrow = () => {
    const width = vpBox().width;
    return width > 0 && width < CANVAS_NARROW_BREAKPOINT;
  };
  const worldWidth = () => (narrow() ? Math.max(320, Math.round(vpBox().width) - 32) : WORLD_WIDTH);

  const topologySpecs = (): TopologyEdgeSpec[] => canvasTopologySpecs(ir());

  async function measureEdges() {
    if (disposed) return;
    const measured: MeasuredEdge[] = [];
    const zoneOrigins = new Map<string, { readonly x: number; readonly y: number }>();
    for (const spec of topologySpecs()) {
      const fromRef = cardNodes.get(spec.fromKey);
      const toRef = cardNodes.get(spec.toKey);
      const zoneNode = zoneNodes.get(spec.zoneId);
      if (!fromRef || !toRef || !zoneNode) continue;
      let origin = zoneOrigins.get(spec.zoneId);
      if (origin === undefined) {
        const zm = await zoneNode.measure();
        if (!zm) continue;
        origin = { x: zm.pagePosition.x, y: zm.pagePosition.y };
        zoneOrigins.set(spec.zoneId, origin);
      }
      const fm = await fromRef.measure();
      const tm = await toRef.measure();
      if (!fm || !tm) continue;
      const sx = fm.pagePosition.x - origin.x + fm.bounds.size.width / 2;
      const sy = fm.pagePosition.y - origin.y + fm.bounds.size.height;
      const ex = tm.pagePosition.x - origin.x + tm.bounds.size.width / 2;
      const ey = tm.pagePosition.y - origin.y;
      measured.push({ ...spec, sx, sy, ex, ey });
    }
    if (!disposed) edges.set(measured);
  }

  const setPanBoth = (x: number, y: number) => {
    panXAnim.setOffset(0);
    panXAnim.set(x);
    panYAnim.setOffset(0);
    panYAnim.set(y);
    panPos.set({ x, y });
  };

  const handlePanEnd = () => {
    panXAnim.extractOffset();
    panYAnim.extractOffset();
    void Promise.all([panXAnim.getValue(), panYAnim.getValue()]).then(([x, y]) => {
      // Always reflect post-drag pan, including cancelled pans (pan already moved visually).
      if (!disposed) panPos.set({ x: Math.round(x), y: Math.round(y) });
    });
  };

  const fitCanvas = () => {
    const vw = vpBox().width || 860;
    const vh = vpBox().height || 640;
    const scale = Math.min(1, Math.max(0.55, Math.min((vw - 24) / WORLD_WIDTH, (vh - 24) / WORLD_MIN_HEIGHT)));
    const nextZoom = clampDashboardZoom(Math.round(scale * 100) / 100);
    zoom.set(nextZoom);
    setPanBoth(Math.max(12, Math.round((vw - WORLD_WIDTH * nextZoom) / 2)), 12);
    scheduleEdgesMeasure();
  };

  const resetCanvas = () => {
    zoom.set(1);
    setPanBoth(16, 16);
    scheduleEdgesMeasure();
  };

  const edgeSummary = (zoneId: string) => {
    const list = edges().filter((item) => item.zoneId === zoneId);
    const dashed = list.filter((item) => item.dashed).length;
    return `${list.length} edges; ${dashed} dashed; ${list.map((item) => `${item.fromKey}>${item.toKey}${item.dashed ? "(d)" : "(s)"}`).join(",")}`;
  };

  const renderZone = (zone: ZoneModel, isPrimary: boolean) => {
    const zoneId = zone.machine.id;
    const mem = zoneMemory(zone.actors, ir().memories);
    const dimmed = locFilter() !== "all" && locFilter() !== zoneId;
    const machineName = bossMachineName(zone.machine.id, zone.machine.rawName || zone.machine.ownerLabel);
    const root = zone.actors.find(isOrcheActor);
    const managedWorkers = zone.actors.filter((actor) =>
      actor.id !== root?.id && !isExternalHcActor(actor)
    );
    const externalActors = zone.actors.filter(isExternalHcActor);
    const extExpanded = expandedExternal()[zoneId] === true;
    const extSlice = visibleZoneExternalActors(externalActors, extExpanded);
    const hasManagedSection = root !== undefined || managedWorkers.length > 0;
    const zoneSize = zoneSizes()[zoneId] ?? { width: 560, height: 600 };

    const renderCard = (actor: SceneActorIR, inSubGrid: boolean) => (
      <View
        style={inSubGrid ? { width: "48%", minWidth: 0 } : { width: "100%" }}
      >
        <P2TaskCard
          actor={actor}
          factoryName={actor.factoryId !== undefined ? ir().factories.find((f) => f.id === actor.factoryId)?.name : undefined}
          nowMs={ir().generatedAtMs}
          detailMode={detailMode()}
          selected={selectedId() === actor.id}
          onSelect={() => {
            selectedId.set(actor.id);
            actions().onSelectActor(actor.id);
          }}
          onRef={cardRef(`actor:${actor.id}`)}
          onLayout={scheduleEdgesMeasure}
        />
      </View>
    );

    return (
      <View
        testID={`scene-zone-${zoneId}`}
        ref={zoneRef(zoneId)}
        onLayout={(event) => {
          const { width, height } = event.bounds.size;
          if (!Number.isFinite(width) || width <= 0) return;
          const prev = zoneSizes()[zoneId];
          if (!prev || prev.width !== width || prev.height !== height) {
            zoneSizes.set({ ...zoneSizes(), [zoneId]: { width, height } });
          }
          scheduleEdgesMeasure();
        }}
        accessibilityLabel={`${machineName}工作区`}
        class={`rounded-(--radius-lg) border p-4 ${isPrimary ? "border-accent" : "border-edge"}`}
        style={{
          width: "100%",
          opacity: dimmed ? 0.28 : 1,
          backgroundColor: withAlpha(token("surface"), 0.92),
          borderColor: isPrimary ? withAlpha(token("accent"), 0.42) : token("edge"),
        }}
      >
        <Canvas
          testID={`scene-topology-edges-${zoneId}`}
          accessibilityLabel={`拓扑贝塞尔连线 ${machineName}`}
          accessibilityValue={{ text: edgeSummary(zoneId) }}
          class="absolute left-0 top-0"
          style={{ width: Math.max(1, zoneSize.width), height: Math.max(1, zoneSize.height), pointerEvents: "none", zIndex: 1 }}
          draw={(cx) => {
            const list = edges().filter((item) => item.zoneId === zoneId);
            if (list.length === 0) return;
            cx.save();
            cx.lineWidth = 1.6;
            cx.globalAlpha = 0.65;
            // Pass 1: solid managed links; Pass 2: isolated dashed links for macOS dash state safety.
            for (let pass = 0; pass < 2; pass++) {
              for (const edge of list) {
                if ((pass === 1) !== edge.dashed) continue;
                const my = (edge.sy + edge.ey) / 2;
                cx.save();
                cx.strokeStyle = edgeColorForActor(edge.target);
                cx.setLineDash(edge.dashed ? [4, 4] : []);
                cx.beginPath();
                cx.moveTo(edge.sx, edge.sy);
                cx.bezierCurveTo(edge.sx, my, edge.ex, my, edge.ex, edge.ey);
                cx.stroke();
                cx.restore();
              }
            }
            cx.restore();
          }}
        />
        <View testID={`scene-zone-content-${zoneId}`} class="flex-col" style={{ width: "100%", zIndex: 2 }}>
          <View class="mb-3 flex-row flex-wrap items-center justify-between gap-2">
            <View class="flex-row flex-wrap items-center gap-2">
              <View testID={`scene-online-dot-${zoneId}`} class="h-2 w-2 rounded-(--radius-full) bg-positive" />
              <Text class="text-(length:--text-heading) font-semibold text-ink">{machineName}</Text>
              {detailMode() ? (
                <View testID={`scene-zone-expert-${zoneId}`} class="rounded-(--radius-full) border border-edge bg-surface-raised px-2 py-0.5">
                  <Text class="text-(length:--text-label) text-ink-dim">
                    {zone.machine.endpointHint ? `${zone.machine.rawName} · ${zone.machine.endpointHint}` : zone.machine.rawName}
                  </Text>
                </View>
              ) : null}
            </View>
            <View class="rounded-(--radius-full) border border-edge bg-surface-raised px-2 py-0.5">
              <Text class="text-(length:--text-label) text-ink-dim">{zoneRoleChip(zone.machine, isPrimary)}</Text>
            </View>
          </View>
          {mem ? (
            <ZoneMemoryCard
              memory={mem.memory}
              zoneId={zoneId}
              selected={selectedId() === `mem:${zoneId}`}
              detailMode={detailMode()}
              onPress={() => {
                selectedId.set(`mem:${zoneId}`);
                actions().onSelectMemory(mem.memory.factoryId ?? "hub");
              }}
              onRef={cardRef(`mem:${zoneId}`)}
              onLayout={scheduleEdgesMeasure}
            />
          ) : null}
          {zone.actors.length === 0 ? (
            <Text class="text-(length:--text-label) text-ink-faint">当前没有进行中的事项。</Text>
          ) : (
            <>
              {root !== undefined ? (
                <View class="flex-col gap-4">
                  {renderCard(root, false)}
                  {managedWorkers.length > 0 ? (
                    <View testID={`scene-sub-grid-${zoneId}`} class="mt-1.5 flex-row flex-wrap items-start gap-3">
                      {managedWorkers.map((worker) => renderCard(worker, true))}
                    </View>
                  ) : null}
                </View>
              ) : managedWorkers.length > 0 ? (
                <View class="flex-col gap-4">{managedWorkers.map((worker) => renderCard(worker, false))}</View>
              ) : null}
              {externalActors.length > 0 ? (
                <View
                  testID={`scene-external-section-${zoneId}`}
                  class={`flex-col gap-3 ${hasManagedSection ? "mt-4" : ""}`}
                >
                  {extSlice.visible.map((actor) => renderCard(actor, false))}
                  {externalActors.length > 3 ? (
                    <Button
                      testID={`scene-external-toggle-${zoneId}`}
                      accessibilityLabel={extSlice.hiddenCount > 0 ? `展开其余 ${extSlice.hiddenCount} 个外部终端会话` : "收起外部终端会话"}
                      onPress={() => expandedExternal.set({ ...expandedExternal(), [zoneId]: !extExpanded })}
                      class={`self-start rounded-(--radius-full) border border-edge bg-surface px-2.5 py-1 ${FOCUS_RING}`}
                    >
                      <Text class="text-(length:--text-label) text-ink-dim">
                        {extSlice.hiddenCount > 0 ? `还有 ${extSlice.hiddenCount} 个外部终端会话 · 点击展开` : "收起外部终端会话"}
                      </Text>
                    </Button>
                  ) : null}
                </View>
              ) : null}
            </>
          )}
        </View>
      </View>
    );
  };

  return (
    <View testID="scene-dashboard" class="min-h-0 flex-1 flex-col bg-surface font-sans">
      <View
        testID="scene-canvas-toolbar"
        class="flex-row flex-wrap items-center justify-between gap-2 border-b border-edge bg-surface px-4 py-2"
        style={{ zIndex: 10 }}
      >
        <View
          testID="scene-loc-filters"
          role="group"
          accessibilityLabel="位置筛选"
          class="flex-row flex-wrap items-center gap-1.5"
        >
          <Button
            testID="scene-loc-filter-all"
            accessibilityLabel={`全部位置 (${orderedZones().length})`}
            accessibilityState={{ selected: locFilter() === "all" }}
            onPress={() => locFilter.set("all")}
            class={`rounded-(--radius-full) border px-2.5 py-1 ${locFilter() === "all" ? "border-accent bg-bubble" : "border-edge bg-surface-raised"}`}
          >
            <Text class={`text-(length:--text-label) ${locFilter() === "all" ? "text-accent" : "text-ink-dim"}`}>
              {`全部位置 (${orderedZones().length})`}
            </Text>
          </Button>
          {orderedZones().map((zone) => {
            const machine = zone.machine;
            const active = () => locFilter() === machine.id;
            const label = bossMachineName(machine.id, machine.rawName || machine.ownerLabel);
            return (
              <Button
                testID={`scene-loc-filter-${machine.id}`}
                accessibilityLabel={label}
                accessibilityState={{ selected: active() }}
                onPress={() => locFilter.set(machine.id)}
                class={`rounded-(--radius-full) border px-2.5 py-1 ${active() ? "border-accent bg-bubble" : "border-edge bg-surface-raised"}`}
              >
                <Text class={`text-(length:--text-label) ${active() ? "text-accent" : "text-ink-dim"}`}>{label}</Text>
              </Button>
            );
          })}
        </View>
        <View testID="scene-zoom-controls" class="flex-row items-center gap-1.5">
          <Button
            testID="scene-zoom-out"
            accessibilityLabel="缩小"
            onPress={() => { zoom.set(clampDashboardZoom(zoom() - 0.1)); scheduleEdgesMeasure(); }}
            class="min-h-7 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface-raised px-2.5 py-1"
          >
            <Text class="text-(length:--text-label) text-ink">−</Text>
          </Button>
          <View class="min-w-11 items-center justify-center px-1">
            <Text testID="scene-zoom-readout" class="text-(length:--text-label) text-ink">{`${Math.round(zoom() * 100)}%`}</Text>
          </View>
          <Button
            testID="scene-zoom-in"
            accessibilityLabel="放大"
            onPress={() => { zoom.set(clampDashboardZoom(zoom() + 0.1)); scheduleEdgesMeasure(); }}
            class="min-h-7 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface-raised px-2.5 py-1"
          >
            <Text class="text-(length:--text-label) text-ink">+</Text>
          </Button>
          <Button
            testID="scene-fit-canvas"
            accessibilityLabel="适配"
            onPress={fitCanvas}
            class="min-h-7 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface-raised px-2.5 py-1"
          >
            <Text class="text-(length:--text-label) text-ink">适配</Text>
          </Button>
          <Button
            testID="scene-reset-canvas"
            accessibilityLabel="重置"
            onPress={resetCanvas}
            class="min-h-7 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface-raised px-2.5 py-1"
          >
            <Text class="text-(length:--text-label) text-ink">重置</Text>
          </Button>
        </View>
      </View>

      <View
        testID="scene-canvas-viewport"
        accessibilityValue={{ text: `zoom ${Math.round(zoom() * 100)}%; pan ${panPos().x},${panPos().y}` }}
        class="relative min-h-0 flex-1 overflow-hidden bg-surface"
        onLayout={(event) => {
          const { width, height } = event.bounds.size;
          if (Number.isFinite(width) && width > 0) {
            vpBox.set({ width, height });
            scheduleEdgesMeasure();
          }
        }}
        pan={{ x: panXAnim, y: panYAnim }}
        onPanEnd={handlePanEnd}
        onWheel={(event) => {
          zoom.set(clampDashboardZoom(zoom() + (event.delta.y < 0 ? 0.08 : -0.08)));
        }}
      >
        <Canvas
          testID="scene-canvas-dot-grid"
          accessibilityElementsHidden
          class="absolute left-0 top-0"
          style={{ width: Math.max(1, vpBox().width || WORLD_WIDTH), height: Math.max(1, vpBox().height || WORLD_MIN_HEIGHT), pointerEvents: "none" }}
          draw={(cx, size) => {
            cx.save();
            cx.fillStyle = token("surface");
            cx.fillRect(0, 0, size.width, size.height);
            cx.fillStyle = withAlpha(token("primary-ink"), 0.22);
            cx.fillRect(0, 0, size.width, size.height);
            cx.fillStyle = token("edge");
            cx.beginPath();
            for (let x = 12; x < size.width; x += 24) {
              for (let y = 12; y < size.height; y += 24) {
                cx.moveTo(x + 1, y);
                cx.arc(x, y, 1, 0, Math.PI * 2);
              }
            }
            cx.fill();
            cx.restore();
          }}
        />

        <View
          testID="scene-canvas-world"
          class="absolute left-0 top-0"
          style={{
            width: worldWidth(),
            minHeight: WORLD_MIN_HEIGHT,
            padding: 24,
            transform: [
              { translateX: panXAnim },
              { translateY: panYAnim },
              { scale: zoom() },
            ],
            transformOrigin: "0 0",
          }}
        >
          {orderedZones().length > 0 ? (
            <View
              testID="scene-zones-grid"
              accessibilityLabel={narrow() ? "空间分区 单列" : "空间分区 双列"}
              class={narrow() ? "flex-col items-start gap-5" : "flex-row items-start gap-5"}
            >
              <View testID="scene-primary-col" style={narrow() ? { width: "100%" } : { width: 600 }}>
                {renderZone(orderedZones()[0], true)}
              </View>
              {orderedZones().length > 1 ? (
                <View
                  testID="scene-remote-col"
                  class="flex-col gap-5"
                  style={narrow() ? { width: "100%" } : { width: 510 }}
                >
                  {orderedZones().slice(1).map((zone) => renderZone(zone, false))}
                </View>
              ) : null}
            </View>
          ) : null}
        </View>

        <View
          class="absolute bottom-3.5 right-3.5 rounded-(--radius-full) border border-edge px-3 py-1.5"
          style={{ backgroundColor: withAlpha(token("surface"), 0.92), pointerEvents: "none", zIndex: 6 }}
        >
          <StatusLegend />
        </View>
      </View>
    </View>
  );
}

function buildOrderedZones(ir: FactorySceneIR): ZoneModel[] {
  const all: ZoneModel[] = [];
  const seen = new Set<string>();
  for (const machine of ir.machines) {
    if (seen.has(machine.id)) continue;
    seen.add(machine.id);
    all.push({ machine, actors: ir.actors.filter((actor) => actor.machineId === machine.id) });
  }
  for (const actor of ir.actors) {
    if (seen.has(actor.machineId)) continue;
    seen.add(actor.machineId);
    all.push({
      machine: machineForActor(actor, ir.machines),
      actors: ir.actors.filter((item) => item.machineId === actor.machineId),
    });
  }
  const primaryIdx = all.findIndex((zone) => zone.machine.kind === "local");
  const fallbackIdx = primaryIdx >= 0 ? primaryIdx : all.findIndex((zone) => zone.machine.id === "local");
  const idx = fallbackIdx >= 0 ? fallbackIdx : 0;
  if (all.length === 0) return [];
  const primary = all[idx];
  return [primary, ...all.filter((_, i) => i !== idx)];
}

export const orderedSceneZones = buildOrderedZones;

export function canvasTopologySpecs(ir: FactorySceneIR): TopologyEdgeSpec[] {
  const specs: TopologyEdgeSpec[] = [];
  for (const zone of buildOrderedZones(ir)) {
    const zoneId = zone.machine.id;
    const mem = zoneMemory(zone.actors, ir.memories);
    const memKey = mem ? `mem:${zoneId}` : null;
    const root = zone.actors.find(isOrcheActor);
    if (root) {
      if (memKey) {
        specs.push({ zoneId, fromKey: memKey, toKey: `actor:${root.id}`, target: root, dashed: isDashedTopologyEdge(undefined, root) });
      }
      for (const worker of zone.actors) {
        // Never fan out from an orche to external_hc sessions; only managed subagent children.
        if (worker.id === root.id || isExternalHcActor(worker)) continue;
        const explicitParent = worker.parentId !== undefined
          ? zone.actors.find((item) => item.id === worker.parentId && !isExternalHcActor(item))
          : undefined;
        if (worker.kind !== "managed_subagent" && explicitParent === undefined) continue;
        const parent = explicitParent ?? root;
        specs.push({
          zoneId,
          fromKey: `actor:${parent.id}`,
          toKey: `actor:${worker.id}`,
          target: worker,
          dashed: isDashedTopologyEdge(parent, worker),
        });
      }
    } else if (zone.actors.length > 0 && memKey) {
      const first = zone.actors[0];
      specs.push({ zoneId, fromKey: memKey, toKey: `actor:${first.id}`, target: first, dashed: isDashedTopologyEdge(undefined, first) });
    }
  }
  return specs;
}

export function visibleZoneExternalActors(
  externalActors: readonly SceneActorIR[],
  expanded: boolean,
): { readonly visible: readonly SceneActorIR[]; readonly hiddenCount: number } {
  if (expanded || externalActors.length <= 3) return { visible: externalActors, hiddenCount: 0 };
  return { visible: externalActors.slice(0, 3), hiddenCount: externalActors.length - 3 };
}

const FACTORY_DASHBOARD: SceneRenderer = {
  id: "factory-soft-dashboard",
  label: "全局看板",
  render(ir, _events, actions, detailMode) {
    return <FactoryDashboardCanvas ir={ir} actions={actions} detailMode={detailMode} />;
  },
};

const PLAIN_LIST: SceneRenderer = {
  id: "plain-list",
  label: "列表视图",
  render(ir, events, actions, detailMode) {
    return (
      <Scroll testID="scene-plain-list" class="min-h-0 flex-1 bg-surface font-sans">
        <View class="gap-4 p-4 pb-8">
          <Text class="text-(length:--text-heading) font-semibold text-ink">列表视图</Text>
          <SummaryCard ir={ir} events={events} detailMode={detailMode} />

          <Table testID="scene-plain-table" accessibilityLabel="事项列表" class="w-full border border-edge bg-surface-raised">
            <TableHeader>
              <TableRow testID="scene-plain-header" class="border-b border-edge bg-surface">
                <TableHead class="min-w-32 flex-[1.4] p-2">
                  <Text class="text-(length:--text-label) font-semibold text-ink">事项</Text>
                </TableHead>
                <TableHead class="min-w-24 flex-[1] p-2">
                  <Text class="text-(length:--text-label) font-semibold text-ink">所在位置</Text>
                </TableHead>
                <TableHead class="min-w-20 flex-[0.8] p-2">
                  <Text class="text-(length:--text-label) font-semibold text-ink">分工</Text>
                </TableHead>
                <TableHead class="min-w-24 flex-[1] p-2">
                  <Text class="text-(length:--text-label) font-semibold text-ink">状态</Text>
                </TableHead>
                {detailMode ? (
                  <TableHead testID="scene-plain-expert-col" class="min-w-32 flex-[1.2] p-2">
                    <Text class="text-(length:--text-label) font-semibold text-ink">底层地址</Text>
                  </TableHead>
                ) : null}
                {detailMode ? (
                  <TableHead class="min-w-24 flex-[1] p-2">
                    <Text class="text-(length:--text-label) font-semibold text-ink">分支</Text>
                  </TableHead>
                ) : null}
                <TableHead class="min-w-24 flex-[0.8] p-2">
                  <Text class="text-(length:--text-label) font-semibold text-ink">真实已耗时</Text>
                </TableHead>
                <TableHead class="min-w-36 flex-[1.6] p-2">
                  <Text class="text-(length:--text-label) font-semibold text-ink">操作</Text>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {ir.actors.map((actor) => {
                const machine = machineForActor(actor, ir.machines);
                const elapsed = formatSceneElapsed(actor.createdMs, ir.generatedAtMs);
                return (
                  <TableRow testID={`scene-actor-${actor.id}`} class="border-b border-edge">
                    <TableCell class="min-w-32 flex-[1.4] gap-1 p-2">
                      <Text class="text-(length:--text-label) font-semibold text-ink">{actorDisplayTitle(actor, detailMode)}</Text>
                      {detailMode && actor.modelName ? (
                        <Text class="text-(length:--text-label) text-ink-faint">{`模型 ${actor.modelName}`}</Text>
                      ) : null}
                      {detailMode && (actor.bundleId || actor.prRef) ? (
                        <Text class="text-(length:--text-label) text-ink-faint">
                          {`bundleId ${actor.bundleId ?? "—"} · prRef ${actor.prRef ?? "—"}`}
                        </Text>
                      ) : null}
                    </TableCell>
                    <TableCell class="min-w-24 flex-[1] p-2">
                      <Text class="text-(length:--text-label) text-ink-dim">{machine.ownerLabel}</Text>
                      {detailMode ? (
                        <Text class="text-(length:--text-label) text-ink-faint">
                          {machine.endpointHint ? `${machine.rawName} · ${machine.endpointHint}` : machine.rawName}
                        </Text>
                      ) : null}
                    </TableCell>
                    <TableCell class="min-w-20 flex-[0.8] p-2">
                      <Text class="text-(length:--text-label) text-ink-dim">
                        {detailMode ? `${ROLE_LABELS[actor.role]} (${actor.role})` : ROLE_LABELS[actor.role]}
                      </Text>
                    </TableCell>
                    <TableCell class="min-w-24 flex-[1] p-2">
                      <ActorStatusChip actor={actor} />
                    </TableCell>
                    {detailMode ? (
                      <TableCell testID={`scene-actor-addr-${actor.id}`} class="min-w-32 flex-[1.2] p-2">
                        <Text class="text-(length:--text-label) text-ink-faint">{actor.address}</Text>
                      </TableCell>
                    ) : null}
                    {detailMode ? (
                      <TableCell testID={`scene-actor-branch-${actor.id}`} class="min-w-24 flex-[1] p-2">
                        <Text class="text-(length:--text-label) text-ink-faint">{actor.branch ?? "—"}</Text>
                      </TableCell>
                    ) : null}
                    <TableCell class="min-w-24 flex-[0.8] p-2">
                      <Text class="text-(length:--text-label) text-ink-faint">{elapsed}</Text>
                    </TableCell>
                    <TableCell class="min-w-36 flex-[1.6] p-2">
                      <ActorActionButtons actor={actor} actions={actions} />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>

          {ir.memories.length > 0 ? (
            <View testID="scene-memory-section" class="gap-2">
              {ir.memories.map((memory, index) => (
                <MemoryCard memory={memory} index={index} actions={actions} detailMode={detailMode} />
              ))}
            </View>
          ) : null}

          {ir.decisions.length > 0 ? (
            <View testID="scene-decision-section" class="gap-2">
              <Text class="text-(length:--text-heading) font-semibold text-ink">{`等你拿主意（${ir.decisions.length}）`}</Text>
              {ir.decisions.map((decision) => (
                <DecisionCard decision={decision} actions={actions} detailMode={detailMode} />
              ))}
            </View>
          ) : null}

          <StatusLegend />
        </View>
      </Scroll>
    );
  },
};

const renderers: SceneRenderer[] = [FACTORY_DASHBOARD, PLAIN_LIST];
const renderersById = new Map<string, SceneRenderer>(renderers.map((renderer) => [renderer.id, renderer]));

export const SCENE_RENDERERS: readonly SceneRenderer[] = renderers;

export function registerSceneRenderer(renderer: SceneRenderer): () => void {
  const previous = renderersById.get(renderer.id);
  const existingIndex = renderers.findIndex((item) => item.id === renderer.id);
  renderersById.set(renderer.id, renderer);
  if (existingIndex >= 0) renderers[existingIndex] = renderer;
  else renderers.push(renderer);

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const currentIndex = renderers.findIndex((item) => item.id === renderer.id);
    if (previous !== undefined) {
      renderersById.set(renderer.id, previous);
      if (currentIndex >= 0) renderers[currentIndex] = previous;
    } else {
      renderersById.delete(renderer.id);
      if (currentIndex >= 0) renderers.splice(currentIndex, 1);
    }
  };
}

export function sceneRendererById(id: SceneRendererId): SceneRenderer {
  return renderersById.get(id) ?? renderers[0];
}
