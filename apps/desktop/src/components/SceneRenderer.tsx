import { Canvas, Scroll, Text, View, createAnimatedValue, effect, signal, token } from "nsh";
import type { CanvasRenderingContext2D, JSX, ViewRef } from "nsh";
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
  readonly onZoomChange?: (zoomPercent: number) => void;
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
    <View testID="scene-status-legend" accessibilityLabel="状态图例" class="flex-row flex-wrap items-center gap-2.5">
      <View class="flex-row items-center gap-1">
        <View class="h-1.5 w-1.5 rounded-(--radius-full)" style={{ backgroundColor: token("accent") }} />
        <Text class="text-ink-faint" style={{ fontSize: 10.5 }}>进行中</Text>
      </View>
      <View class="flex-row items-center gap-1">
        <View class="h-1.5 w-1.5 rounded-(--radius-full)" style={{ backgroundColor: token("warn") }} />
        <Text class="text-ink-faint" style={{ fontSize: 10.5 }}>等你决定</Text>
      </View>
      <View class="flex-row items-center gap-1">
        <View class="h-1.5 w-1.5 rounded-(--radius-full)" style={{ backgroundColor: token("focus") }} />
        <Text class="text-ink-faint" style={{ fontSize: 10.5 }}>亲自处理</Text>
      </View>
      <View class="flex-row items-center gap-1.5">
        <View style={{ width: 13, height: 2, borderTopWidth: 1.5, borderStyle: "dashed", borderColor: token("ink-faint") }} />
        <Text class="text-ink-faint" style={{ fontSize: 10.5 }}>外部会话</Text>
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

const DASH_MIN_ZOOM = 0.45;
const DASH_MAX_ZOOM = 1.6;
const WORLD_WIDTH = 1104;
const WORLD_MIN_HEIGHT = 680;
const MM_WIDTH = 198;
const MM_HEIGHT = 110;
const MM_WORLD_WIDTH = 1120;
const MM_WORLD_HEIGHT = 660;
const CANVAS_NARROW_BREAKPOINT = 900;
const NODE_DIM_OPACITY = 0.25;
const TAKEOVER_BANNER_TEXT = "⏸ 已暂停自动推进，等你处理完再交还给团队";

export interface TopologyEdgeSpec {
  readonly zoneId: string;
  readonly fromKey: string;
  readonly toKey: string;
  readonly target: SceneActorIR;
  readonly dashed: boolean;
  readonly crossZone?: boolean;
}

interface MeasuredEdge extends TopologyEdgeSpec {
  readonly sx: number;
  readonly sy: number;
  readonly ex: number;
  readonly ey: number;
  readonly fromActorId?: string;
  readonly toActorId: string;
}

interface ZoneModel {
  readonly machine: SceneMachineIR;
  readonly actors: readonly SceneActorIR[];
}

interface RectBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function withAlpha(color: string, alpha: number): string {
  const value = color.trim();
  if (value.startsWith("#")) {
    const hex = value.slice(1);
    if (/^[0-9a-fA-F]{3}$/.test(hex)) {
      const r = Number.parseInt(hex[0] + hex[0], 16);
      const g = Number.parseInt(hex[1] + hex[1], 16);
      const b = Number.parseInt(hex[2] + hex[2], 16);
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
    if (/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(hex)) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
  }
  const rgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*[\d.]+)?\s*\)$/i.exec(value);
  if (rgb) return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})`;
  return value;
}

function shadeColor(color: string, factor: number): string {
  const value = color.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(value)) return color;
  const scale = (i: number) => Math.max(0, Math.min(255, Math.round(Number.parseInt(value.slice(i, i + 2), 16) * factor)));
  return `rgb(${scale(0)}, ${scale(2)}, ${scale(4)})`;
}

export function clampDashboardZoom(value: number): number {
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
    case "waiting_decision":
      return token("warn");
    case "done":
      return token("positive");
    case "blocked":
      return isExternalHcActor(actor) ? token("ink-faint") : token("danger");
    case "working":
      return isExternalHcActor(actor) ? token("ink-faint") : token("accent");
    case "idle":
      return token("ink-faint");
  }
}

function taskCardBorderColor(actor: SceneActorIR, selected: boolean): string {
  if (selected) return token("accent");
  if (isExternalHcActor(actor)) return token("edge-strong");
  switch (actor.state) {
    case "waiting_decision":
      return withAlpha(token("warn"), 0.4);
    case "blocked":
      return withAlpha(token("danger"), 0.48);
    case "done":
      return token("edge");
    default:
      if (actor.takingOver) return withAlpha(token("focus"), 0.5);
      return token("edge");
  }
}


function edgeIsHit(edge: MeasuredEdge, focusId: string | null): boolean {
  return focusId === null || edge.fromActorId === focusId || edge.toActorId === focusId;
}

function wireControlPoints(edge: MeasuredEdge): readonly [number, number, number, number] {
  const dx = Math.abs(edge.ex - edge.sx);
  const dy = Math.abs(edge.ey - edge.sy);
  if (edge.crossZone) {
    const offset = Math.max(36, dx * 0.45);
    const dir = edge.ex >= edge.sx ? 1 : -1;
    return [edge.sx + dir * offset, edge.sy, edge.ex - dir * offset, edge.ey];
  }
  const offset = Math.max(22, dy * 0.55);
  const dir = edge.ey >= edge.sy ? 1 : -1;
  return [edge.sx, edge.sy + dir * offset, edge.ex, edge.ey - dir * offset];
}

function traceWire(cx: CanvasRenderingContext2D, edge: MeasuredEdge): void {
  const [c1x, c1y, c2x, c2y] = wireControlPoints(edge);
  cx.beginPath();
  cx.moveTo(edge.sx, edge.sy);
  cx.bezierCurveTo(c1x, c1y, c2x, c2y, edge.ex, edge.ey);
  cx.stroke();
}

function drawTopologyWires(
  cx: CanvasRenderingContext2D,
  list: readonly MeasuredEdge[],
  options: { readonly focusId: string | null; readonly flowDash: number },
): void {
  if (list.length === 0) return;
  const { focusId, flowDash } = options;
  cx.save();
  cx.lineCap = "round";
  cx.setLineDash([]);
  const flowEdges = list.filter((edge) => !edge.dashed && !isExternalHcActor(edge.target) && edge.target.state === "working");
  for (const edge of list) {
    const hit = edgeIsHit(edge, focusId);
    const focused = focusId !== null && hit;
    const col = edgeColorForActor(edge.target);
    cx.save();
    cx.globalAlpha = hit ? (isExternalHcActor(edge.target) ? 0.55 : 0.82) : 0.14;
    cx.strokeStyle = col;
    cx.lineWidth = focused ? 2.2 : edge.dashed ? 1.35 : 1.8;
    cx.setLineDash(edge.dashed ? [5, 5] : []);
    if (edge.target.state === "waiting_decision" || (focused && flowEdges.includes(edge))) {
      cx.shadowColor = col;
      cx.shadowBlur = focused ? 10 : 6;
    } else {
      cx.shadowColor = "rgba(0,0,0,0)";
      cx.shadowBlur = 0;
    }
    traceWire(cx, edge);
    cx.restore();
  }
  for (const edge of flowEdges) {
    const hit = edgeIsHit(edge, focusId);
    cx.save();
    cx.globalAlpha = hit ? 0.95 : 0.14;
    cx.strokeStyle = token("ink");
    cx.lineWidth = 1.5;
    cx.setLineDash([6, 14]);
    cx.lineDashOffset = -flowDash;
    cx.shadowColor = token("accent");
    cx.shadowBlur = 6;
    traceWire(cx, edge);
    cx.restore();
  }
  for (const edge of list) {
    const hit = edgeIsHit(edge, focusId);
    const col = edgeColorForActor(edge.target);
    for (const [px, py] of [[edge.sx, edge.sy], [edge.ex, edge.ey]]) {
      cx.save();
      cx.setLineDash([]);
      cx.globalAlpha = hit ? 0.96 : 0.25;
      cx.shadowBlur = 0;
      cx.fillStyle = token("canvas-bg");
      cx.strokeStyle = col;
      cx.lineWidth = 1.5;
      cx.beginPath();
      cx.arc(px, py, 3.5, 0, Math.PI * 2);
      cx.fill();
      cx.stroke();
      cx.fillStyle = col;
      cx.beginPath();
      cx.arc(px, py, 1.45, 0, Math.PI * 2);
      cx.fill();
      cx.restore();
    }
  }
  cx.restore();
}

export function canvasFocusLinkSet(
  actors: readonly SceneActorIR[],
  focusId: string | null,
): ReadonlySet<string> {
  const linked = new Set<string>();
  if (focusId === null) return linked;
  const focus = actors.find((actor) => actor.id === focusId);
  if (!focus) return linked;
  linked.add(focus.id);
  if (focus.parentId !== undefined) linked.add(focus.parentId);
  for (const actor of actors) {
    if (actor.parentId === focusId) linked.add(actor.id);
  }
  return linked;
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
        class={`w-full rounded-(--radius-sm) border px-3 py-2 ${FOCUS_RING}`}
        style={{
          backgroundColor: props.selected ? token("surface-hover") : token("code-bg"),
          borderColor: props.selected ? token("accent") : token("edge"),
          borderStyle: "solid",
          boxShadow: [{ x: 0, y: 1, blur: 0, color: withAlpha(token("ink"), 0.04), inset: true }],
        }}
      >
        <View class="w-full min-w-0 gap-1.5">
          <View class="w-full flex-row flex-wrap items-center justify-between gap-2">
            <View class="min-w-0 flex-row items-center gap-1.5">
              <Text accessibilityElementsHidden class="text-(length:--text-label) text-accent">◈</Text>
              <Text style={{ fontSize: 11.5 }} class="font-medium text-ink-dim">
                {props.detailMode ? memory.label : "项目偏好与经验"}
              </Text>
            </View>
            <View
              class="rounded-(--radius-full) border px-2 py-0.5"
              style={{
                backgroundColor: memory.pendingCount > 0 ? withAlpha(token("warn"), 0.09) : "transparent",
                borderColor: memory.pendingCount > 0 ? withAlpha(token("warn"), 0.32) : "transparent",
              }}
            >
              <Text
                style={{ fontSize: 10.5, color: memory.pendingCount > 0 ? token("warn") : token("positive") }}
                class="font-semibold"
              >
                {memory.pendingCount > 0 ? `${memory.pendingCount} 条待确认` : "已同步"}
              </Text>
            </View>
          </View>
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
  readonly dimmed?: boolean;
  readonly onHoverChange?: (hovered: boolean) => void;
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
    <View
      testID={`scene-actor-${actor.id}`}
      ref={props.onRef}
      onLayout={props.onLayout}
      class="w-full min-w-0"
      style={{ opacity: props.dimmed ? NODE_DIM_OPACITY : 1 }}
    >
      <Button
        testID={`scene-actor-select-${actor.id}`}
        accessibilityLabel={`查看详情 ${displayTitle}`}
        onMouseEnter={() => props.onHoverChange?.(true)}
        onMouseLeave={() => props.onHoverChange?.(false)}
        onPress={props.onSelect}
        class={`w-full rounded-(--radius-sm) border px-3 py-2.5 ${FOCUS_RING}`}
        style={{
          backgroundColor: props.selected ? token("surface-hover") : isExternalHcActor(actor) ? token("code-bg") : token("surface-raised"),
          borderColor: taskCardBorderColor(actor, props.selected),
          borderStyle: isExternalHcActor(actor) ? "dashed" : "solid",
          boxShadow: takingOver
            ? [
                { x: 0, y: 1, blur: 0, color: withAlpha(token("ink"), 0.045), inset: true },
                { x: 3, y: 0, blur: 0, color: token("focus"), inset: true },
                { x: 0, y: 4, blur: 16, color: "rgba(0,0,0,0.44)" },
              ]
            : props.selected
              ? [
                  { x: 0, y: 1, blur: 0, color: withAlpha(token("ink"), 0.045), inset: true },
                  { x: 0, y: 0, blur: 22, color: withAlpha(token("accent"), 0.16) },
                  { x: 0, y: 4, blur: 16, color: "rgba(0,0,0,0.44)" },
                ]
              : actor.state === "waiting_decision"
                ? [
                    { x: 0, y: 1, blur: 0, color: withAlpha(token("ink"), 0.045), inset: true },
                    { x: 0, y: 0, blur: 20, color: withAlpha(token("warn"), 0.12) },
                    { x: 0, y: 4, blur: 16, color: "rgba(0,0,0,0.4)" },
                  ]
                : [
                    { x: 0, y: 1, blur: 0, color: withAlpha(token("ink"), 0.045), inset: true },
                    { x: 0, y: 4, blur: 16, color: "rgba(0,0,0,0.44)" },
                  ],
        }}
      >
        <View class="w-full min-w-0 gap-2">
          <View class="w-full flex-row flex-wrap items-center justify-between gap-2">
            <ActorStatusChip actor={actor} />
            <View class="rounded-(--radius-sm) border border-edge px-1.5 py-0.5" style={{ backgroundColor: withAlpha(token("ink"), 0.04) }}>
              <Text class="text-ink-faint" style={{ fontSize: 10.5 }}>{roleText}</Text>
            </View>
          </View>
          <Text style={{ fontSize: 13.5, numberOfLines: 1 }} class="w-full font-semibold text-ink">
            {displayTitle}
          </Text>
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
          <View class="w-full flex-row flex-wrap items-center justify-between gap-2">
            <Text class={`text-(length:--text-label) text-ink-faint ${props.detailMode ? "font-mono" : ""}`}>{elapsed}</Text>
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
  const hoveredId = signal<string | null>(null);
  const expandedExternal = signal<Readonly<Record<string, boolean>>>({});
  const showMinimap = signal(true);
  const autoFit = signal(true);
  const zoom = signal(1);
  const panXAnim = createAnimatedValue(16);
  const panYAnim = createAnimatedValue(16);
  const panPos = signal<{ readonly x: number; readonly y: number }>({ x: 16, y: 16 });
  const vpBox = signal<{ readonly width: number; readonly height: number }>({ width: 0, height: 0 });
  const zoneSizes = signal<Readonly<Record<string, { readonly width: number; readonly height: number }>>>({});
  const zoneRects = signal<Readonly<Record<string, RectBox>>>({});
  const cardRects = signal<Readonly<Record<string, RectBox>>>({});
  const edges = signal<readonly MeasuredEdge[]>([]);
  const flowDash = signal(0);
  let disposed = false;

  const floatShadow = [
    { x: 0, y: 1, blur: 0, color: withAlpha(token("ink"), 0.04), inset: true },
    { x: 0, y: 12, blur: 34, color: "rgba(0,0,0,0.58)" },
  ];

  const cardNodes = new Map<string, ViewRef>();
  const zoneNodes = new Map<string, ViewRef>();
  const refCallbacks = new Map<string, (node: ViewRef | null) => void>();
  let worldNode: ViewRef | null = null;
  let measureSeq = 0;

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
    const key = `zone:${zoneId}`;
    let cb = refCallbacks.get(key);
    if (!cb) {
      cb = (node) => {
        if (node) zoneNodes.set(zoneId, node);
        else zoneNodes.delete(zoneId);
        scheduleEdgesMeasure();
      };
      refCallbacks.set(key, cb);
    }
    return cb;
  };

  let measureTimer: Parameters<typeof clearTimeout>[0];
  const flowTimer = setInterval(() => {
    if (!disposed) flowDash.set((flowDash() + 0.9) % 40);
  }, 50);
  effect(() => () => {
    disposed = true;
    clearTimeout(measureTimer);
    clearInterval(flowTimer);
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
  const worldWidth = () => (narrow() ? Math.max(320, Math.round(vpBox().width) - 88) : WORLD_WIDTH);

  const topologySpecs = (): TopologyEdgeSpec[] => canvasTopologySpecs(ir());

  interface CachedBox {
    readonly pageX: number;
    readonly pageY: number;
    readonly width: number;
    readonly height: number;
  }

  async function measureEdges() {
    if (disposed) return;
    const seq = ++measureSeq;
    const boxes = new Map<ViewRef, CachedBox>();
    const measureCached = async (ref: ViewRef): Promise<CachedBox | null> => {
      const cached = boxes.get(ref);
      if (cached) return cached;
      const m = await ref.measure();
      if (!m) return null;
      const box = { pageX: m.pagePosition.x, pageY: m.pagePosition.y, width: m.bounds.size.width, height: m.bounds.size.height };
      boxes.set(ref, box);
      return box;
    };

    const worldMeasure = worldNode ? await worldNode.measure() : null;
    const worldOrigin = worldMeasure
      ? { x: worldMeasure.pagePosition.x, y: worldMeasure.pagePosition.y }
      : { x: 0, y: 0 };

    const nextZoneRects: Record<string, RectBox> = {};
    for (const [zoneId, node] of zoneNodes) {
      const b = await measureCached(node);
      if (b) nextZoneRects[zoneId] = { x: b.pageX - worldOrigin.x, y: b.pageY - worldOrigin.y, width: b.width, height: b.height };
    }

    const nextCardRects: Record<string, RectBox> = {};
    for (const [key, node] of cardNodes) {
      if (!key.startsWith("actor:")) continue;
      const b = await measureCached(node);
      if (b) nextCardRects[key.slice(6)] = { x: b.pageX - worldOrigin.x, y: b.pageY - worldOrigin.y, width: b.width, height: b.height };
    }

    const measured: MeasuredEdge[] = [];
    for (const spec of topologySpecs()) {
      const fromRef = cardNodes.get(spec.fromKey);
      const toRef = cardNodes.get(spec.toKey);
      if (!fromRef || !toRef) continue;
      const fm = await measureCached(fromRef);
      const tm = await measureCached(toRef);
      if (!fm || !tm) continue;
      const fromActorId = spec.fromKey.startsWith("actor:") ? spec.fromKey.slice(6) : undefined;
      const toActorId = spec.toKey.startsWith("actor:") ? spec.toKey.slice(6) : spec.target.id;
      if (spec.crossZone) {
        const goingRight = tm.pageX + tm.width / 2 >= fm.pageX + fm.width / 2;
        const sx = fm.pageX - worldOrigin.x + (goingRight ? fm.width : 0);
        const sy = fm.pageY - worldOrigin.y + fm.height / 2;
        const ex = tm.pageX - worldOrigin.x + (goingRight ? 0 : tm.width);
        const ey = tm.pageY - worldOrigin.y + tm.height / 2;
        measured.push({ ...spec, sx, sy, ex, ey, fromActorId, toActorId });
        continue;
      }
      const zoneNode = zoneNodes.get(spec.zoneId);
      if (!zoneNode) continue;
      const zm = await measureCached(zoneNode);
      if (!zm) continue;
      const sx = fm.pageX - zm.pageX + fm.width / 2;
      const sy = fm.pageY - zm.pageY + fm.height;
      const ex = tm.pageX - zm.pageX + tm.width / 2;
      const ey = tm.pageY - zm.pageY;
      measured.push({ ...spec, sx, sy, ex, ey, fromActorId, toActorId });
    }
    if (!disposed && seq === measureSeq) {
      zoneRects.set(nextZoneRects);
      cardRects.set(nextCardRects);
      edges.set(measured);
    }
  }

  const setPanBoth = (x: number, y: number) => {
    const rx = Math.round(x);
    const ry = Math.round(y);
    panXAnim.setOffset(0);
    panXAnim.set(rx);
    panYAnim.setOffset(0);
    panYAnim.set(ry);
    panPos.set({ x: rx, y: ry });
  };

  const handlePanEnd = () => {
    autoFit.set(false);
    panXAnim.extractOffset();
    panYAnim.extractOffset();
    void Promise.all([panXAnim.getValue(), panYAnim.getValue()]).then(([x, y]) => {
      if (!disposed) panPos.set({ x: Math.round(x), y: Math.round(y) });
    });
  };

  const fitCanvas = (size?: { readonly width: number; readonly height: number }) => {
    const vw = size?.width || vpBox().width || 1040;
    const vh = size?.height || vpBox().height || 700;
    const spanW = vw < CANVAS_NARROW_BREAKPOINT ? Math.max(320, Math.round(vw) - 88) : 1100;
    const scale = Math.min(1.02, Math.max(0.55, Math.min((vw - 30) / spanW, (vh - 36) / 620)));
    const nextZoom = clampDashboardZoom(scale);
    zoom.set(nextZoom);
    setPanBoth(Math.max(8, (vw - spanW * nextZoom) / 2), Math.max(8, (vh - 620 * nextZoom) / 2));
    actions().onZoomChange?.(Math.round(nextZoom * 100));
  };

  const resetCanvas = () => {
    autoFit.set(false);
    zoom.set(1);
    setPanBoth(16, 16);
    actions().onZoomChange?.(100);
  };

  const stepZoom = (delta: number) => {
    autoFit.set(false);
    const nextZoom = clampDashboardZoom(zoom() + delta);
    zoom.set(nextZoom);
    actions().onZoomChange?.(Math.round(nextZoom * 100));
  };

  const activeFocusId = (): string | null => {
    const hov = hoveredId();
    if (hov !== null) return hov;
    const sel = selectedId();
    return sel !== null && ir().actors.some((actor) => actor.id === sel) ? sel : null;
  };
  const focusLinks = () => canvasFocusLinkSet(ir().actors, activeFocusId());

  const edgeSummary = (zoneId: string) => {
    const list = edges().filter((item) => item.zoneId === zoneId && !item.crossZone);
    const dashed = list.filter((item) => item.dashed).length;
    return `${list.length} edges; ${dashed} dashed; ${list.map((item) => `${item.fromKey}>${item.toKey}${item.dashed ? "(d)" : "(s)"}`).join(",")}`;
  };

  const crossZoneSummary = () => {
    const list = edges().filter((item) => item.crossZone);
    return `${list.length} cross-zone edges; ${list.map((item) => `${item.fromKey}>${item.toKey}${item.dashed ? "(d)" : "(s)"}`).join(",")}`;
  };

  const worldContentHeight = () => {
    let bottom = WORLD_MIN_HEIGHT;
    for (const rect of Object.values(zoneRects())) bottom = Math.max(bottom, rect.y + rect.height);
    return bottom + 72;
  };

  const jumpMinimap = (point: { readonly x: number; readonly y: number }) => {
    const wx = (point.x / MM_WIDTH) * MM_WORLD_WIDTH;
    const wy = (point.y / MM_HEIGHT) * MM_WORLD_HEIGHT;
    const vp = vpBox();
    const z = zoom();
    setPanBoth((vp.width || 1040) / 2 - wx * z, (vp.height || 700) / 2 - wy * z);
  };

  const drawMinimap = (cx: CanvasRenderingContext2D, size: { readonly width: number; readonly height: number }) => {
    const mw = size.width;
    const mh = size.height;
    if (mw <= 0 || mh <= 0) return;
    const sx = mw / MM_WORLD_WIDTH;
    const sy = mh / MM_WORLD_HEIGHT;
    const zr = zoneRects();
    const cr = cardRects();
    const zones = orderedZones();
    const p = panPos();
    const z = zoom();
    const vp = vpBox();

    cx.save();
    cx.fillStyle = token("canvas-bg");
    cx.fillRect(0, 0, mw, mh);
    zones.forEach((zone, index) => {
      const r = zr[zone.machine.id];
      if (!r) return;
      cx.fillStyle = withAlpha(token("ink"), index === 0 ? 0.06 : 0.03);
      cx.strokeStyle = withAlpha(token("ink"), index === 0 ? 0.22 : 0.12);
      cx.lineWidth = 1.2;
      cx.fillRect(r.x * sx, r.y * sy, r.width * sx, r.height * sy);
      cx.strokeRect(r.x * sx, r.y * sy, r.width * sx, r.height * sy);
      for (const actor of zone.actors) {
        const rect = cr[actor.id];
        if (!rect) continue;
        cx.fillStyle = actor.takingOver || actor.state === "taking_over"
          ? token("focus")
          : actor.state === "waiting_decision"
            ? token("warn")
            : actor.state === "done"
              ? token("positive")
              : actor.state === "blocked"
                ? token("danger")
                : token("accent");
        cx.beginPath();
        cx.arc((rect.x + rect.width / 2) * sx, (rect.y + rect.height / 2) * sy, 2.6, 0, Math.PI * 2);
        cx.fill();
      }
    });
    const vx = (-p.x / z) * sx;
    const vy = (-p.y / z) * sy;
    const vw = ((vp.width || 1040) / z) * sx;
    const vh = ((vp.height || 700) / z) * sy;
    cx.fillStyle = withAlpha(token("accent"), 0.07);
    cx.strokeStyle = token("accent");
    cx.lineWidth = 1.5;
    cx.fillRect(vx, vy, vw, vh);
    cx.strokeRect(vx, vy, vw, vh);
    cx.restore();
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
    const zoneSize = zoneSizes()[zoneId] ?? { width: 492, height: 600 };
    const linked = focusLinks();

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
          dimmed={linked.size > 0 && !linked.has(actor.id)}
          onHoverChange={(hovered) => {
            if (hovered) hoveredId.set(actor.id);
            else if (hoveredId() === actor.id) hoveredId.set(null);
          }}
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
        class="w-full border"
        style={{
          borderRadius: 16,
          paddingTop: 13,
          paddingRight: 14,
          paddingBottom: 16,
          paddingLeft: 14,
          opacity: dimmed ? 0.22 : 1,
          backgroundColor: isPrimary ? token("zone-local") : token("zone-bg"),
          borderColor: isPrimary ? withAlpha(token("ink"), 0.13) : token("edge"),
          boxShadow: [
            { x: 0, y: 1, blur: 0, color: withAlpha(token("ink"), 0.03), inset: true },
            { x: 0, y: 2, blur: 16, color: "rgba(0,0,0,0.38)", inset: true },
            { x: 0, y: 14, blur: 34, color: "rgba(0,0,0,0.42)" },
          ],
        }}
      >
        <Canvas
          testID={`scene-topology-edges-${zoneId}`}
          accessibilityLabel={`拓扑贝塞尔连线 ${machineName}`}
          accessibilityValue={{ text: edgeSummary(zoneId) }}
          class="absolute left-0 top-0"
          style={{ width: Math.max(1, zoneSize.width), height: Math.max(1, zoneSize.height), pointerEvents: "none", zIndex: 1 }}
          draw={(cx) => {
            drawTopologyWires(
              cx,
              edges().filter((item) => item.zoneId === zoneId && !item.crossZone),
              { focusId: activeFocusId(), flowDash: flowDash() },
            );
          }}
        />
        <View testID={`scene-zone-content-${zoneId}`} class="flex-col" style={{ width: "100%", zIndex: 2 }}>
          <View
            class="mb-2.5 flex-row flex-wrap items-center justify-between gap-2 border-b pb-2"
            style={{ borderColor: withAlpha(token("ink"), 0.06) }}
          >
            <View class="flex-row flex-wrap items-center gap-2">
              <View
                testID={`scene-online-dot-${zoneId}`}
                style={{ width: 6.5, height: 6.5, borderRadius: 99, backgroundColor: token("positive") }}
              />
              <Text style={{ fontSize: 13 }} class="font-semibold text-ink">{machineName}</Text>
              <View class="rounded-(--radius-full) border border-edge bg-surface-raised px-1.5 py-0.5">
                <Text class="text-ink-dim" style={{ fontSize: 10 }}>{isPrimary ? "主控" : "只读"}</Text>
              </View>
              {detailMode() ? (
                <View testID={`scene-zone-expert-${zoneId}`} class="rounded-(--radius-full) border border-edge bg-surface-raised px-2 py-0.5">
                  <Text class="text-(length:--text-label) text-ink-dim">
                    {zone.machine.endpointHint ? `${zone.machine.rawName} · ${zone.machine.endpointHint}` : zone.machine.rawName}
                  </Text>
                </View>
              ) : null}
            </View>
            <Text class="text-ink-faint" style={{ fontSize: 11 }}>{`${zone.actors.length} 项`}</Text>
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
                <View class="flex-col gap-5">
                  {renderCard(root, false)}
                  {managedWorkers.length > 0 ? (
                    <View testID={`scene-sub-grid-${zoneId}`} class="mt-1 flex-row flex-wrap items-start gap-3">
                      {managedWorkers.map((worker) => renderCard(worker, true))}
                    </View>
                  ) : null}
                </View>
              ) : managedWorkers.length > 0 ? (
                <View class="flex-col gap-3.5">{managedWorkers.map((worker) => renderCard(worker, false))}</View>
              ) : null}
              {externalActors.length > 0 ? (
                <View
                  testID={`scene-external-section-${zoneId}`}
                  class={`flex-col gap-3 ${hasManagedSection ? "mt-3.5" : ""}`}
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
    <View testID="scene-dashboard" class="min-h-0 flex-1 flex-col bg-canvas-bg font-sans">
      <View
        testID="scene-canvas-viewport"
        accessibilityValue={{ text: `zoom ${Math.round(zoom() * 100)}%; pan ${panPos().x},${panPos().y}` }}
        class="relative min-h-0 flex-1 overflow-hidden bg-canvas-bg"
        style={{ cursor: "grab" }}
        onLayout={(event) => {
          const { width, height } = event.bounds.size;
          if (Number.isFinite(width) && width > 0) {
            const prev = vpBox();
            const changed = prev.width !== width || prev.height !== height;
            if (changed) vpBox.set({ width, height });
            if (autoFit() && changed) fitCanvas({ width, height });
            scheduleEdgesMeasure();
          }
        }}
        pan={{ x: panXAnim, y: panYAnim }}
        onPanEnd={handlePanEnd}
        onWheel={(event) => {
          autoFit.set(false);
          const oz = zoom();
          const nextZoom = clampDashboardZoom(oz * (event.delta.y < 0 ? 1.09 : 0.92));
          if (nextZoom !== oz) {
            const p = panPos();
            const ax = event.position.x;
            const ay = event.position.y;
            setPanBoth(ax - (ax - p.x) * (nextZoom / oz), ay - (ay - p.y) * (nextZoom / oz));
            zoom.set(nextZoom);
          }
          actions().onZoomChange?.(Math.round(nextZoom * 100));
        }}
      >
        <Canvas
          testID="scene-canvas-dot-grid"
          accessibilityElementsHidden
          class="absolute left-0 top-0"
          style={{ width: Math.max(1, vpBox().width || WORLD_WIDTH), height: Math.max(1, vpBox().height || WORLD_MIN_HEIGHT), pointerEvents: "none", zIndex: 0 }}
          draw={(cx, size) => {
            const w = size.width;
            const h = size.height;
            if (w <= 0 || h <= 0) return;
            cx.save();
            cx.fillStyle = token("canvas-bg");
            cx.fillRect(0, 0, w, h);
            const glow = cx.createRadialGradient(w * 0.48, h * 0.44, 40, w * 0.5, h * 0.5, Math.max(w, h) * 0.72);
            glow.addColorStop(0, withAlpha(token("ink"), 0.04));
            glow.addColorStop(0.68, withAlpha(token("canvas-bg"), 0));
            glow.addColorStop(1, withAlpha(shadeColor(token("canvas-bg"), 0.45), 0.85));
            cx.fillStyle = glow;
            cx.fillRect(0, 0, w, h);

            const z = zoom();
            const mn = 26 * z;
            const mj = 104 * z;
            if (mn >= 10) {
              cx.save();
              cx.translate(panXAnim.mod(mn), panYAnim.mod(mn));
              cx.fillStyle = withAlpha(token("ink"), 0.055);
              cx.beginPath();
              for (let x = -mn; x <= w + mn; x += mn) {
                for (let y = -mn; y <= h + mn; y += mn) {
                  cx.rect(x - 0.65, y - 0.65, 1.3, 1.3);
                }
              }
              cx.fill();
              cx.restore();
            }
            cx.save();
            cx.translate(panXAnim.mod(mj), panYAnim.mod(mj));
            cx.strokeStyle = withAlpha(token("ink"), 0.11);
            cx.lineWidth = 1;
            cx.beginPath();
            for (let x = 0; x <= w + mj; x += mj) {
              for (let y = 0; y <= h + mj; y += mj) {
                cx.moveTo(x - 4, y);
                cx.lineTo(x + 4, y);
                cx.moveTo(x, y - 4);
                cx.lineTo(x, y + 4);
              }
            }
            cx.stroke();
            cx.restore();
            cx.restore();
          }}
        />

        <View
          testID="scene-canvas-world"
          ref={(node) => {
            worldNode = node;
            scheduleEdgesMeasure();
          }}
          class="absolute left-0 top-0"
          style={{
            width: worldWidth(),
            minHeight: WORLD_MIN_HEIGHT,
            paddingTop: 58,
            paddingBottom: 72,
            paddingLeft: 44,
            paddingRight: 44,
            transform: [
              { translateX: panXAnim },
              { translateY: panYAnim },
              { scale: zoom() },
            ],
            transformOrigin: "0 0",
          }}
        >
          <Canvas
            testID="scene-cross-zone-edges"
            accessibilityLabel="跨设备拓扑连线"
            accessibilityValue={{ text: crossZoneSummary() }}
            class="absolute left-0 top-0"
            style={{ width: worldWidth(), height: worldContentHeight(), pointerEvents: "none", zIndex: 3 }}
            draw={(cx) => {
              drawTopologyWires(
                cx,
                edges().filter((item) => item.crossZone),
                { focusId: activeFocusId(), flowDash: flowDash() },
              );
            }}
          />
          {orderedZones().length > 0 ? (
            <View
              testID="scene-zones-grid"
              accessibilityLabel={narrow() ? "空间分区 单列" : "空间分区 双列"}
              class={narrow() ? "flex-col items-start" : "flex-row items-start"}
              style={{ gap: narrow() ? 24 : 32, width: "100%", zIndex: 2 }}
            >
              <View testID="scene-primary-col" style={narrow() ? { width: "100%" } : { width: 492 }}>
                {renderZone(orderedZones()[0], true)}
              </View>
              {orderedZones().length > 1 ? (
                <View
                  testID="scene-remote-col"
                  class="flex-col"
                  style={{ ...(narrow() ? { width: "100%" as const } : { width: 492 }), gap: 26 }}
                >
                  {orderedZones().slice(1).map((zone) => renderZone(zone, false))}
                </View>
              ) : null}
            </View>
          ) : null}
        </View>

        <View
          testID="scene-loc-filters"
          role="group"
          accessibilityLabel="位置筛选"
          class="absolute flex-row flex-wrap items-center rounded-(--radius-full) border"
          onMouseEnter={() => hoveredId.set(null)}
          onTouchStart={(event) => event.stopPropagation()}
          style={{ top: 12, left: 14, zIndex: 20, gap: 3, padding: 4, backgroundColor: withAlpha(token("chrome-bg"), 0.88), borderColor: token("edge"), boxShadow: floatShadow }}
        >
          <Button
            testID="scene-loc-filter-all"
            accessibilityLabel={`全部 (${orderedZones().length})`}
            accessibilityState={{ selected: locFilter() === "all" }}
            onPress={() => locFilter.set("all")}
            class={`rounded-(--radius-full) border px-2.5 py-1 ${FOCUS_RING}`}
            style={{
              backgroundColor: locFilter() === "all" ? withAlpha(token("accent"), 0.1) : "transparent",
              borderColor: locFilter() === "all" ? withAlpha(token("accent"), 0.42) : "transparent",
            }}
          >
            <Text
              style={{ fontSize: 11.5, color: locFilter() === "all" ? token("accent") : token("ink-dim") }}
              class={locFilter() === "all" ? "font-semibold" : "font-medium"}
            >
              {`全部 (${orderedZones().length})`}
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
                class={`rounded-(--radius-full) border px-2.5 py-1 ${FOCUS_RING}`}
                style={{
                  backgroundColor: active() ? withAlpha(token("accent"), 0.1) : "transparent",
                  borderColor: active() ? withAlpha(token("accent"), 0.42) : "transparent",
                }}
              >
                <Text
                  style={{ fontSize: 11.5, color: active() ? token("accent") : token("ink-dim") }}
                  class={active() ? "font-semibold" : "font-medium"}
                >
                  {label}
                </Text>
              </Button>
            );
          })}
        </View>

        <View
          testID="scene-minimap-hud"
          class="absolute flex-col items-start gap-1.5"
          onMouseEnter={() => hoveredId.set(null)}
          onTouchStart={(event) => event.stopPropagation()}
          style={{ bottom: 14, left: 14, zIndex: 20 }}
        >
          {showMinimap() ? (
            <View
              testID="scene-minimap"
              class="overflow-hidden border"
              style={{ width: MM_WIDTH, borderRadius: 11, backgroundColor: withAlpha(token("chrome-bg"), 0.9), borderColor: token("edge"), boxShadow: floatShadow }}
            >
              <View
                class="flex-row items-center justify-between border-b border-edge"
                style={{ paddingTop: 3, paddingBottom: 3, paddingLeft: 9, paddingRight: 7 }}
              >
                <Text class="text-ink-faint" style={{ fontSize: 10 }}>缩略图</Text>
                <Button
                  testID="scene-minimap-collapse"
                  accessibilityLabel="收起缩略图"
                  onPress={() => showMinimap.set(false)}
                  class={`items-center justify-center rounded-(--radius-sm) ${FOCUS_RING}`}
                  style={{ width: 18, height: 18, backgroundColor: "transparent" }}
                >
                  <Text class="text-ink-faint" style={{ fontSize: 12, lineHeight: 14 }}>−</Text>
                </Button>
              </View>
              <View
                testID="scene-minimap-interactive"
                accessibilityLabel="缩略图导航"
                role="button"
                style={{ width: MM_WIDTH, height: MM_HEIGHT, cursor: "crosshair" }}
                onPress={(event) => jumpMinimap(event.position)}
                onTouchStart={(event) => {
                  event.stopPropagation();
                  jumpMinimap({ x: event.locationX, y: event.locationY });
                }}
                onTouchMove={(event) => {
                  event.stopPropagation();
                  jumpMinimap({ x: event.locationX, y: event.locationY });
                }}
                onMouseMove={(event) => {
                  if (event.pressedButton === "left") jumpMinimap(event.position);
                }}
              >
                <Canvas
                  testID="scene-minimap-canvas"
                  accessibilityElementsHidden
                  style={{ width: MM_WIDTH, height: MM_HEIGHT, pointerEvents: "none" }}
                  draw={drawMinimap}
                />
              </View>
            </View>
          ) : (
            <Button
              testID="scene-minimap-restore"
              accessibilityLabel="展开缩略图"
              onPress={() => showMinimap.set(true)}
              class={`rounded-(--radius-full) border border-edge px-2.5 py-1 ${FOCUS_RING}`}
              style={{ backgroundColor: withAlpha(token("chrome-bg"), 0.9), boxShadow: floatShadow }}
            >
              <Text class="text-ink-dim" style={{ fontSize: 11 }}>缩略图</Text>
            </Button>
          )}
        </View>

        <View
          testID="scene-bottom-right-hud"
          class="absolute flex-row flex-wrap items-center justify-end gap-2"
          onMouseEnter={() => hoveredId.set(null)}
          style={{ right: 14, bottom: 14, zIndex: 20, pointerEvents: "box-none" }}
        >
          <View
            class="rounded-(--radius-full) border px-2 py-1"
            style={{ backgroundColor: withAlpha(token("chrome-bg"), 0.88), borderColor: token("edge"), boxShadow: floatShadow }}
          >
            <StatusLegend />
          </View>
          <View
            testID="scene-zoom-controls"
            class="flex-row items-center rounded-(--radius-full) border px-1.5 py-0.5"
            style={{ gap: 3, backgroundColor: withAlpha(token("chrome-bg"), 0.88), borderColor: token("edge"), boxShadow: floatShadow }}
          >
            <Button
              testID="scene-zoom-out"
              accessibilityLabel="缩小"
              onPress={() => stepZoom(-0.12)}
              class="items-center justify-center rounded-(--radius-full) px-2 py-1"
              style={{ backgroundColor: "transparent" }}
            >
              <Text class="text-ink-dim" style={{ fontSize: 11 }}>−</Text>
            </Button>
            <View class="min-w-9 items-center justify-center px-1">
              <Text testID="scene-zoom-readout" class="font-mono text-ink-dim" style={{ fontSize: 11 }}>{`${Math.round(zoom() * 100)}%`}</Text>
            </View>
            <Button
              testID="scene-zoom-in"
              accessibilityLabel="放大"
              onPress={() => stepZoom(0.12)}
              class="items-center justify-center rounded-(--radius-full) px-2 py-1"
              style={{ backgroundColor: "transparent" }}
            >
              <Text class="text-ink-dim" style={{ fontSize: 11 }}>+</Text>
            </Button>
            <Button
              testID="scene-fit-canvas"
              accessibilityLabel="适配"
              onPress={() => {
                autoFit.set(true);
                fitCanvas();
              }}
              class="items-center justify-center rounded-(--radius-full) px-2 py-1"
              style={{ backgroundColor: "transparent" }}
            >
              <Text class="text-ink-dim" style={{ fontSize: 11 }}>适配</Text>
            </Button>
            <Button
              testID="scene-reset-canvas"
              accessibilityLabel="重置"
              onPress={resetCanvas}
              class="items-center justify-center rounded-(--radius-full) px-2 py-1"
              style={{ backgroundColor: "transparent" }}
            >
              <Text class="text-ink-dim" style={{ fontSize: 11 }}>重置</Text>
            </Button>
          </View>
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
  const crossSpecs: TopologyEdgeSpec[] = [];
  const zones = buildOrderedZones(ir);
  const managedById = new Map<string, SceneActorIR>();
  for (const actor of ir.actors) {
    if (!isExternalHcActor(actor)) managedById.set(actor.id, actor);
  }
  const crossKeys = new Set<string>();
  for (const actor of ir.actors) {
    if (isExternalHcActor(actor) || actor.parentId === undefined) continue;
    const parent = managedById.get(actor.parentId);
    if (!parent || parent.machineId === actor.machineId) continue;
    const key = `${parent.id}>${actor.id}`;
    if (crossKeys.has(key)) continue;
    crossKeys.add(key);
    crossSpecs.push({
      zoneId: actor.machineId,
      crossZone: true,
      fromKey: `actor:${parent.id}`,
      toKey: `actor:${actor.id}`,
      target: actor,
      dashed: isDashedTopologyEdge(parent, actor),
    });
  }
  for (const zone of zones) {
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
        if (worker.parentId !== undefined) {
          const crossParent = managedById.get(worker.parentId);
          if (crossParent && crossParent.machineId !== zoneId) continue;
        }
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
  return [...specs, ...crossSpecs];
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
