import { Canvas, Scroll, Text, View, computed, createAnimatedValue, effect, keymap, reduceMotion as systemReduceMotion, signal, token } from "nsh";
import type { CanvasRenderingContext2D, Component, JSX, ViewRef } from "nsh";
import {
  Button,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "nsh/base";
import { DEFAULT_ASSISTANT_NAME, bossRoleLabel } from "../console-state-copy";
import {
  bossMachineName,
  formatSceneElapsed,
  isAttentionSceneActor as isAttentionActor,
  isShellNoiseSceneActor as isShellNoiseActor,
  level0SceneActors as level0Actors,
  petCueFromSceneEvents,
  routableMentionAlias,
  subteamSummary,
} from "../console-state-scene";
export { isAttentionActor, isShellNoiseActor, level0Actors, subteamSummary };
export type { SubteamSummary } from "../console-state-scene";
import type {
  FactorySceneIR,
  SceneActorIR,
  SceneActorRole,
  SceneDecisionIR,
  SceneEventIR,
  SceneExchangePairIR,
  SceneExchangeRecordIR,
  SceneMachineIR,
  SceneMemoryIR,
} from "./scene-ir-contract";
import {
  BUS_CORNER_RADIUS,
  SAFE_MARGIN,
  chooseFacingPorts,
  expandRect,
  pathIntersectsRect,
  placeRouteLabel,
  pointAt,
  rectsOverlap,
  routeOrthogonalBus,
  routeSmoothArc,
  spreadSidePorts,
  tangentAngleAt,
} from "./canvas-routing";
import type { EdgeSide, Point, Rect, RouteGeometry } from "./canvas-routing";
import { DecorativeGlyph } from "./ui-primitives";

export type SceneRendererId = "factory-soft-dashboard" | "plain-list" | (string & {});

export interface SceneRenderActions {
  readonly onSelectActor: (actorId: string) => void;
  readonly onSelectDecision: (decisionId: string) => void;
  readonly onSelectMemory: (factoryId: string) => void;
  readonly onOpenPreview: (url: string) => void;
  readonly onOpenPrLink?: (factoryId: string, prRef: string, previewUrl?: string) => void;
  readonly onTakeOver: (actorId: string) => void;
  readonly onHandBack: (actorId: string) => void;
  readonly onJumpDecision: (decisionId: string) => void;
  readonly onZoomChange?: (zoomPercent: number) => void;
  readonly onSelectExchange?: (pair: SceneExchangePairIR) => void;
  readonly onEnterSubCanvas?: (actorId: string) => void;
  readonly onExitSubCanvas?: () => void;
  /** Optional controlled Level 1 actorId; `undefined` leaves sub-canvas state local. */
  readonly subCanvasActorId?: string | null;
  /** Optional controlled focus-attention state; `undefined` leaves toggle state local. */
  readonly focusAttention?: boolean;
  readonly onFocusAttentionChange?: (enabled: boolean) => void;
  readonly onCollabFlowChange?: (enabled: boolean) => void;
  readonly onReduceMotionChange?: (enabled: boolean) => void;
  readonly onQuickAtMention?: (actorId: string) => void;
}

export interface SceneRendererProps {
  readonly ir: FactorySceneIR;
  readonly events: readonly SceneEventIR[];
  readonly actions: SceneRenderActions;
  readonly detailMode: boolean;
  readonly assistantName?: string;
}

export interface SceneRenderer {
  readonly id: SceneRendererId;
  readonly label: string;
  /** Reactive component form used by SceneRendererSurface so prop updates do not remount the tree. */
  readonly Component: Component<SceneRendererProps>;
  /** Positional snapshot renderer kept for imperative/legacy callers. */
  render(
    ir: FactorySceneIR,
    events: readonly SceneEventIR[],
    actions: SceneRenderActions,
    detailMode: boolean,
  ): JSX.Element;
}

const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-focus";
const BUTTON_BASE = `min-h-8 items-center justify-center rounded-(--radius-sm) border px-2.5 py-1 ${FOCUS_RING} hover:bg-surface-hover`;
const BUTTON_NEUTRAL = `${BUTTON_BASE} border-edge-strong bg-surface`;
const BUTTON_ACCENT = `${BUTTON_BASE} border-accent bg-surface-raised`;
const BUTTON_WARN = `${BUTTON_BASE} border-warn bg-surface`;

const ROLE_LABELS: Readonly<Record<SceneActorRole, string>> = {
  orche: "工头",
  pm: "项目经理",
  mgr: "验证管家",
  drt: "执行席位",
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
          {`Mindcore 0.6.2 · ${memory.label} · rev ${memory.rev} · capture ${memory.candidates.length}`}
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
  readonly assistantName?: string;
}) {
  const summary = () => props.ir.summary;
  const pendingExperience = () => props.ir.memories.reduce((total, memory) => total + memory.pendingCount, 0);
  const cue = () => petCueFromSceneEvents(props.events);
  return (
    <View testID="scene-summary-card" class="gap-2 rounded-(--radius-md) border border-edge bg-surface-raised p-3">
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-(length:--text-label) font-semibold text-accent">此刻全局速览</Text>
        <Text class="text-(length:--text-label) text-ink-faint">{`${props.assistantName ?? DEFAULT_ASSISTANT_NAME} · ${cue().label}`}</Text>
      </View>
      <View class="flex-row flex-wrap gap-4">
        <Text class="text-(length:--text-label) font-semibold text-accent">{`${summary().runningActors} 条线在推进`}</Text>
        <Text class="text-(length:--text-label) font-semibold text-warn">{`${summary().pendingDecisions} 件等你拿主意`}</Text>
        <Text class="text-(length:--text-label) font-semibold text-positive">{`${pendingExperience()} 条新经验待点头`}</Text>
      </View>
      {summary().blockedActors > 0 || summary().takingOverActors > 0 ? (
        <Text class="text-(length:--text-label) text-ink-dim">
          {`${summary().blockedActors} 件卡住了 · ${summary().takingOverActors} 项你正在亲自处理`}
        </Text>
      ) : null}
      <Text class="text-(length:--text-label) text-ink-faint">
        {`安静值守中 · 已自动替你挡掉 ${summary().filteredNoiseCount} 条琐碎播报`}
      </Text>
      {props.detailMode ? (
        <Text testID="scene-summary-expert" class="text-(length:--text-label) text-ink-faint">
          {`OpenUI 动态摘要卡 · 0 Token · 0.6E · PetCue: ${cue().kind}`}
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
        <Text class="text-(length:--text-label) text-ink-faint">进行中</Text>
      </View>
      <View class="flex-row items-center gap-1">
        <View class="h-1.5 w-1.5 rounded-(--radius-full)" style={{ backgroundColor: token("warn") }} />
        <Text class="text-(length:--text-label) text-ink-faint">等你决定</Text>
      </View>
      <View class="flex-row items-center gap-1">
        <View class="h-1.5 w-1.5 rounded-(--radius-full)" style={{ backgroundColor: token("focus") }} />
        <Text class="text-(length:--text-label) text-ink-faint">亲自处理</Text>
      </View>
      <View class="flex-row items-center gap-1.5">
        <View style={{ width: 13, height: 2, borderTopWidth: 1.5, borderStyle: "dashed", borderColor: token("ink-faint") }} />
        <Text class="text-(length:--text-label) text-ink-faint">外部会话</Text>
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
const CANVAS_HUD_COMPACT_BREAKPOINT = 680;
const BOTTOM_HUD_SAFE = 68;
const NODE_DIM_OPACITY = 0.18;

interface ZoneModel {
  readonly machine: SceneMachineIR;
  readonly actors: readonly SceneActorIR[];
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

function statusDotColor(actor: SceneActorIR): string {
  if (actor.takingOver || actor.state === "taking_over") return token("warn");
  switch (actor.state) {
    case "working":
      return token("positive");
    case "waiting_decision":
      return token("warn");
    case "done":
      return token("ink-dim");
    case "blocked":
      return token("danger");
    case "idle":
      return token("ink-faint");
  }
}

export const SCENE_CROSS_ZONE_EDGES_Z_INDEX = 1;
export const SCENE_ZONES_GRID_Z_INDEX = 2;
export const COLLAB_RESTING_STROKE_WIDTH = 1.25;
export const COLLAB_ACTIVE_STROKE_WIDTH = 1.9;
export const COLLAB_DIM_ARC_OPACITY = 0.09;
export const COLLAB_RESTING_DASH: readonly [number, number] = [4, 4];
export const COLLAB_ISOLATION_RING_PX = 2;
export const COLLAB_PULSE_DURATION_MS = 780;
export const COLLAB_ACTIVE_WINDOW_MS = 2600;
export const COLLAB_PILL_HEIGHT = 26;
export const COLLAB_PILL_RESTING_WIDTH = 24;
const TAKEOVER_BANNER_TEXT = "已暂停自动推进，等你处理完再交还给团队";

export const SOFT_TERRITORY_SPEC = {
  borderWidth: 1,
  borderStyle: "dashed" as const,
  borderRadius: 28,
  primaryBorderAlpha: 0.085,
  remoteBorderAlpha: 0.06,
  primaryBgAlpha: 0.03,
  remoteBgAlpha: 0.015,
};

export function level0AttentionIds(actors: readonly SceneActorIR[]): ReadonlySet<string> {
  const set = new Set<string>();
  for (const actor of level0Actors(actors)) {
    if (isAttentionActor(actor) || subteamSummary(actor.id, actors).hasAttention) set.add(actor.id);
  }
  return set;
}

export function collapsedShellCountForZone(
  zoneActors: readonly SceneActorIR[],
  isPrimary: boolean,
  reportedTotal?: number,
): number {
  const local = zoneActors.filter(isShellNoiseActor).length;
  if (isPrimary && typeof reportedTotal === "number" && Number.isFinite(reportedTotal)) {
    return Math.max(local, reportedTotal);
  }
  return local;
}

export function collabPairKey(a: string, b: string): string {
  return a <= b ? `${a}::${b}` : `${b}::${a}`;
}

export function collabPillTestID(pairKey: string): string {
  return `scene-collab-pill-${pairKey.replace(/[^a-zA-Z0-9_-]+/g, "-")}`;
}

export function collaborationPairs(ir: FactorySceneIR): readonly SceneExchangePairIR[] {
  if (ir.exchanges !== undefined && ir.exchanges.length > 0) return ir.exchanges;
  const actorById = new Map(ir.actors.map((actor) => [actor.id, actor]));
  const grouped = new Map<string, { a: string; b: string; count: number; ab: boolean; ba: boolean; latest?: SceneExchangeRecordIR }>();
  for (const rec of ir.recentExchanges ?? []) {
    if (rec.fromActorId === rec.toActorId) continue;
    const a = rec.fromActorId <= rec.toActorId ? rec.fromActorId : rec.toActorId;
    const b = a === rec.fromActorId ? rec.toActorId : rec.fromActorId;
    const key = collabPairKey(a, b);
    let entry = grouped.get(key);
    if (!entry) {
      entry = { a, b, count: 0, ab: false, ba: false };
      grouped.set(key, entry);
    }
    entry.count += 1;
    if (rec.fromActorId === entry.a) entry.ab = true;
    else entry.ba = true;
    if (!entry.latest || rec.occurredAtMs >= entry.latest.occurredAtMs) entry.latest = rec;
  }
  return [...grouped.entries()]
    .map(([pairKey, entry]) => {
      const latest = entry.latest!;
      return {
        pairKey,
        actorAId: entry.a,
        actorBId: entry.b,
        count: entry.count,
        bidirectional: entry.ab && entry.ba,
        latestDirection: (latest.fromActorId === entry.a ? "a_to_b" : "b_to_a") as "a_to_b" | "b_to_a",
        latestAtMs: latest.occurredAtMs,
        latestKind: latest.kind,
        latestSummary: latest.summary,
        crossSpace: (actorById.get(entry.a)?.machineId ?? "") !== (actorById.get(entry.b)?.machineId ?? ""),
      };
    })
    .sort((x, y) => x.pairKey.localeCompare(y.pairKey));
}

export function collabPairTopic(pair: SceneExchangePairIR): string {
  const summary = pair.latestSummary.trim();
  if (summary !== "") return summary.length > 26 ? `${summary.slice(0, 25)}…` : summary;
  return `@${pair.actorAId} · @${pair.actorBId}`;
}

export interface CollabArcModel {
  readonly pair: SceneExchangePairIR;
  readonly pairKey: string;
  readonly fromActorId: string;
  readonly toActorId: string;
  readonly route: RouteGeometry;
  readonly labelPoint: Point;
  readonly labelT: number;
  readonly labelWidth: number;
  readonly arrowPoint: Point;
  readonly arrowAngle: number;
  readonly reverse: boolean;
  readonly crossSpace: boolean;
}

function bowHorizontalRoute(route: RouteGeometry, bow: number): RouteGeometry {
  const handle = Math.min(Math.max(Math.abs(route.to.x - route.from.x) * 0.3, 24), 72);
  const direction = route.to.x >= route.from.x ? 1 : -1;
  const segment = {
    p0: route.from,
    p1: { x: route.from.x + direction * handle, y: route.from.y + bow },
    p2: { x: route.to.x - direction * handle, y: route.to.y + bow },
    p3: route.to,
  };
  const d = `M ${route.from.x} ${route.from.y} C ${segment.p1.x} ${segment.p1.y}, ${segment.p2.x} ${segment.p2.y}, ${route.to.x} ${route.to.y}`;
  return {
    ...route,
    kind: "bezier",
    points: [route.from, route.to],
    segments: [segment],
    d,
  };
}

export function buildCollabArcModels(input: {
  readonly pairs: readonly SceneExchangePairIR[];
  readonly rects: Readonly<Record<string, Rect>>;
  readonly nodeIds?: readonly string[];
  readonly bowDown?: number;
}): CollabArcModel[] {
  const allowed = input.nodeIds ? new Set(input.nodeIds) : null;
  const pairs = input.pairs
    .filter((pair) =>
      pair.actorAId !== pair.actorBId &&
      input.rects[pair.actorAId] !== undefined &&
      input.rects[pair.actorBId] !== undefined &&
      (allowed === null || (allowed.has(pair.actorAId) && allowed.has(pair.actorBId))))
    .slice()
    .sort((a, b) => collabPairKey(a.actorAId, a.actorBId).localeCompare(collabPairKey(b.actorAId, b.actorBId)));

  interface SideGroupItem {
    readonly linkIndex: number;
    readonly isFrom: boolean;
    readonly peerRect: Rect;
  }
  const sideGroups = new Map<string, SideGroupItem[]>();
  const linkSides = pairs.map((pair) => {
    const fp = chooseFacingPorts(input.rects[pair.actorAId]!, input.rects[pair.actorBId]!);
    return { fromSide: fp.fromSide, toSide: fp.toSide };
  });
  linkSides.forEach((sides, linkIndex) => {
    const pair = pairs[linkIndex]!;
    const push = (nodeId: string, side: EdgeSide, isFrom: boolean, peerId: string) => {
      const key = `${nodeId}|${side}`;
      const list = sideGroups.get(key) ?? [];
      list.push({ linkIndex, isFrom, peerRect: input.rects[peerId]! });
      sideGroups.set(key, list);
    };
    push(pair.actorAId, sides.fromSide, true, pair.actorBId);
    push(pair.actorBId, sides.toSide, false, pair.actorAId);
  });

  const slotsByLink = pairs.map(() => ({ fromIndex: 0, fromCount: 1, toIndex: 0, toCount: 1 }));
  for (const [key, items] of sideGroups) {
    const side = key.slice(key.lastIndexOf("|") + 1) as EdgeSide;
    const horizontal = side === "top" || side === "bottom";
    const nodeRect = input.rects[key.slice(0, key.lastIndexOf("|"))]!;
    const spread = spreadSidePorts(nodeRect, side, items.map((item) => item.peerRect));
    items.forEach((item, position) => {
      const point = spread[position]!;
      const rank = spread.filter((other) => (horizontal ? other.x < point.x - 1e-6 : other.y < point.y - 1e-6)).length;
      const slots = slotsByLink[item.linkIndex]!;
      if (item.isFrom) {
        slots.fromIndex = rank;
        slots.fromCount = items.length;
      } else {
        slots.toIndex = rank;
        slots.toCount = items.length;
      }
    });
  }

  const allCards = Object.values(input.rects);
  const routeNodes = Object.entries(input.rects).map(([id, rect]) => ({ id, rect }));
  const labelObstacles = allCards.map((rect) => expandRect(rect, 4));
  const placedLabels: Rect[] = [];
  const labelFits = (point: Point, width: number): boolean => {
    const box = { x: point.x - width / 2, y: point.y - COLLAB_PILL_HEIGHT / 2, width, height: COLLAB_PILL_HEIGHT };
    for (const obstacle of labelObstacles) if (rectsOverlap(box, obstacle)) return false;
    for (const other of placedLabels) if (rectsOverlap(box, other)) return false;
    return true;
  };
  const routeClearsCards = (route: RouteGeometry, pair: SceneExchangePairIR): boolean => {
    for (const [id, rect] of Object.entries(input.rects)) {
      if (id === pair.actorAId || id === pair.actorBId) continue;
      if (pathIntersectsRect(route, expandRect(rect, SAFE_MARGIN))) return false;
    }
    return true;
  };

  const bowDown = input.bowDown ?? 0;
  const routes = pairs.map((pair, index) => {
    const baseRoute = routeSmoothArc({
      id: collabPairKey(pair.actorAId, pair.actorBId),
      fromRect: input.rects[pair.actorAId]!,
      toRect: input.rects[pair.actorBId]!,
      otherNodes: routeNodes,
      fromId: pair.actorAId,
      toId: pair.actorBId,
      kind: pair.crossSpace ? "cross_machine" : "collab",
      sideSlots: slotsByLink[index]!,
    });
    const topic = collabPairTopic(pair);
    const labelWidth = Math.max(96, Math.min(220, 64 + topic.length * 10));
    const horizontal =
      baseRoute.kind === "bezier" &&
      (baseRoute.fromSide === "left" || baseRoute.fromSide === "right") &&
      (baseRoute.toSide === "left" || baseRoute.toSide === "right");
    const midpoint = horizontal && bowDown > 0
      ? { x: (baseRoute.from.x + baseRoute.to.x) / 2, y: (baseRoute.from.y + baseRoute.to.y) / 2 + 0.75 * bowDown }
      : pointAt(baseRoute, 0.5);
    return { pair, baseRoute, labelWidth, horizontal, midpoint };
  });
  const placements: Array<{ readonly route: RouteGeometry; readonly point: Point; readonly t: number } | undefined> =
    routes.map(() => undefined);
  const remember = (index: number, route: RouteGeometry, point: Point, t: number) => {
    placements[index] = { route, point, t };
    placedLabels.push({
      x: point.x - routes[index]!.labelWidth / 2,
      y: point.y - COLLAB_PILL_HEIGHT / 2,
      width: routes[index]!.labelWidth,
      height: COLLAB_PILL_HEIGHT,
    });
  };

  // Pass 1: base-route midpoints; cheap and keeps most expanded topic capsules off cards.
  routes.forEach((entry, index) => {
    if (!labelFits(entry.midpoint, entry.labelWidth)) return;
    const route = entry.horizontal && bowDown > 0 ? bowHorizontalRoute(entry.baseRoute, bowDown) : entry.baseRoute;
    remember(index, route, entry.midpoint, 0.5);
  });

  // Pass 2: short horizontal arcs bow vertically so wide active capsules clear neighbouring cards.
  routes.forEach((entry, index) => {
    if (placements[index] !== undefined) return;
    if (entry.horizontal) {
      const baseMid = { x: (entry.baseRoute.from.x + entry.baseRoute.to.x) / 2, y: (entry.baseRoute.from.y + entry.baseRoute.to.y) / 2 };
      for (let bow = bowDown > 0 ? bowDown + 16 : 16; bow <= 240; bow += 16) {
        let placed = false;
        for (const direction of [1, -1]) {
          const candidate = bowHorizontalRoute(entry.baseRoute, direction * bow);
          const point = { x: baseMid.x, y: baseMid.y + 0.75 * direction * bow };
          if (!labelFits(point, entry.labelWidth)) continue;
          if (!routeClearsCards(candidate, entry.pair)) continue;
          remember(index, candidate, point, 0.5);
          placed = true;
          break;
        }
        if (placed) break;
      }
    }
    if (placements[index] !== undefined) return;
    const fallbackRoute =
      entry.horizontal && bowDown > 0 ? bowHorizontalRoute(entry.baseRoute, bowDown) : entry.baseRoute;
    const placement = placeRouteLabel(
      fallbackRoute,
      { width: entry.labelWidth, height: COLLAB_PILL_HEIGHT },
      labelObstacles,
      placedLabels,
    );
    remember(index, fallbackRoute, placement.point, placement.t);
  });

  return routes.map((entry, index) => {
    const placement = placements[index]!;
    const reverse = entry.pair.latestDirection === "b_to_a";
    const rawAngle = tangentAngleAt(placement.route, reverse ? 0 : 1) + (reverse ? Math.PI : 0);
    const arrowAngle = Math.atan2(Math.sin(rawAngle), Math.cos(rawAngle));
    return {
      pair: entry.pair,
      pairKey: collabPairKey(entry.pair.actorAId, entry.pair.actorBId),
      fromActorId: entry.pair.actorAId,
      toActorId: entry.pair.actorBId,
      route: placement.route,
      labelPoint: placement.point,
      labelT: placement.t,
      labelWidth: entry.labelWidth,
      arrowPoint: pointAt(placement.route, reverse ? 0 : 1),
      arrowAngle,
      reverse,
      crossSpace: entry.pair.crossSpace,
    };
  });
}

function latestExchangeEvent(eventsList: readonly SceneEventIR[]): SceneEventIR | undefined {
  let latest: SceneEventIR | undefined;
  for (const item of eventsList) {
    if (item.kind !== "exchange_observed") continue;
    if (latest === undefined || item.occurredAtMs >= latest.occurredAtMs) latest = item;
  }
  return latest;
}

function sameRectRecord(a: Readonly<Record<string, Rect>>, b: Readonly<Record<string, Rect>>): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const key of ka) {
    const ra = a[key]!;
    const rb = b[key];
    if (!rb || ra.x !== rb.x || ra.y !== rb.y || ra.width !== rb.width || ra.height !== rb.height) return false;
  }
  return true;
}

function traceRoute(cx: CanvasRenderingContext2D, route: RouteGeometry): void {
  cx.beginPath();
  if (route.segments.length > 0) {
    cx.moveTo(route.segments[0].p0.x, route.segments[0].p0.y);
    for (const seg of route.segments) {
      cx.bezierCurveTo(seg.p1.x, seg.p1.y, seg.p2.x, seg.p2.y, seg.p3.x, seg.p3.y);
    }
  } else {
    cx.moveTo(route.from.x, route.from.y);
    cx.lineTo(route.to.x, route.to.y);
  }
}

function drawRestingCollabArcs(
  cx: CanvasRenderingContext2D,
  models: readonly CollabArcModel[],
  options: {
    readonly activeKeys: ReadonlySet<string>;
    readonly focusId: string | null;
    readonly focusAttention: boolean;
    readonly attentionIds: ReadonlySet<string>;
  },
): void {
  const { activeKeys, focusId, focusAttention, attentionIds } = options;
  cx.save();
  for (const model of models) {
    const lit = activeKeys.has(model.pairKey);
    const attentionDim =
      focusAttention && !attentionIds.has(model.fromActorId) && !attentionIds.has(model.toActorId);
    const dim = attentionDim || (focusId !== null && !lit);
    cx.save();
    cx.globalAlpha = dim ? COLLAB_DIM_ARC_OPACITY : 1;
    cx.setLineDash(lit ? [] : [...COLLAB_RESTING_DASH]);
    cx.strokeStyle = withAlpha(token("accent"), lit ? 0.16 : 0.3);
    cx.lineWidth = COLLAB_RESTING_STROKE_WIDTH;
    cx.lineCap = "round";
    cx.shadowBlur = 0;
    traceRoute(cx, model.route);
    cx.stroke();
    for (const pt of [model.route.from, model.route.to]) {
      cx.beginPath();
      cx.fillStyle = token("canvas-bg");
      cx.arc(pt.x, pt.y, 3.5 + COLLAB_ISOLATION_RING_PX, 0, Math.PI * 2);
      cx.fill();
      cx.beginPath();
      cx.fillStyle = withAlpha(token("accent"), 0.85);
      cx.arc(pt.x, pt.y, 3.5, 0, Math.PI * 2);
      cx.fill();
    }
    cx.restore();
  }
  cx.restore();
}

function drawActiveCollabArcs(
  cx: CanvasRenderingContext2D,
  models: readonly CollabArcModel[],
  options: {
    readonly activeKeys: ReadonlySet<string>;
    readonly pulseKey: string | null;
    readonly pulseProgress: number;
    readonly reduceMotion: boolean;
    readonly pulseTargetRect?: Rect | null;
  },
): void {
  const { activeKeys, pulseKey, pulseProgress, reduceMotion, pulseTargetRect } = options;
  cx.save();
  cx.setLineDash([]);
  for (const model of models) {
    if (!activeKeys.has(model.pairKey)) continue;
    cx.save();
    cx.strokeStyle = token("accent");
    cx.lineWidth = COLLAB_ACTIVE_STROKE_WIDTH;
    cx.lineCap = "round";
    if (!reduceMotion) {
      cx.shadowColor = withAlpha(token("accent"), 0.42);
      cx.shadowBlur = 8;
    }
    traceRoute(cx, model.route);
    cx.stroke();
    cx.restore();

    const drawArrow = (point: Point, angle: number) => {
      cx.save();
      cx.translate(point.x, point.y);
      cx.rotate(angle);
      cx.strokeStyle = token("accent");
      cx.lineWidth = COLLAB_ACTIVE_STROKE_WIDTH;
      cx.lineCap = "round";
      cx.shadowBlur = 0;
      cx.beginPath();
      cx.moveTo(-7, -4.5);
      cx.lineTo(0, 0);
      cx.lineTo(-7, 4.5);
      cx.stroke();
      cx.restore();
    };
    drawArrow(model.arrowPoint, model.arrowAngle);
    if (model.pair.bidirectional) {
      const startT = model.reverse ? 1 : 0;
      const raw = tangentAngleAt(model.route, startT) + (model.reverse ? 0 : Math.PI);
      drawArrow(pointAt(model.route, startT), Math.atan2(Math.sin(raw), Math.cos(raw)));
    }
  }
  if (pulseKey !== null && !reduceMotion) {
    const target = models.find((model) => model.pairKey === pulseKey);
    if (target) {
      const t = Math.min(1, Math.max(0, pulseProgress));
      const eased = 1 - Math.pow(1 - t, 3);
      const pt = pointAt(target.route, eased);
      cx.save();
      cx.fillStyle = token("accent");
      cx.shadowColor = token("accent");
      cx.shadowBlur = 10;
      cx.beginPath();
      cx.arc(pt.x, pt.y, 3.5, 0, Math.PI * 2);
      cx.fill();
      cx.restore();
    }
  }
  if (pulseTargetRect != null && !reduceMotion) {
    cx.save();
    cx.strokeStyle = token("accent");
    cx.lineWidth = 2;
    cx.shadowColor = token("accent");
    cx.shadowBlur = 10;
    cx.strokeRect(
      pulseTargetRect.x - 4,
      pulseTargetRect.y - 4,
      pulseTargetRect.width + 8,
      pulseTargetRect.height + 8,
    );
    cx.restore();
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

export function ZoneMemoryCard(props: {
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
              <Text accessibilityElementsHidden class="text-(length:--text-label) text-ink-dim">◈</Text>
              <Text class="text-(length:--text-label) font-medium text-ink-dim">
                {props.detailMode ? memory.label : "项目偏好与经验"}
              </Text>
            </View>
            <View
              class="rounded-(--radius-full) border px-2 py-0.5"
              style={memory.pendingCount > 0
                ? { backgroundColor: withAlpha(token("warn"), 0.09), borderColor: withAlpha(token("warn"), 0.32) }
                : { backgroundColor: token("surface"), borderColor: token("edge") }}
            >
              <Text
                style={{ color: memory.pendingCount > 0 ? token("warn") : token("positive") }}
                class="text-(length:--text-label) font-semibold"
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

export const SUB_CANVAS_TRANSITION_MS = 200;
export const SUB_CANVAS_BUS_STROKE_WIDTH = 1.4;

export interface Level1Layout {
  readonly parent: Rect;
  readonly children: Readonly<Record<string, Rect>>;
  readonly memory: Rect;
  readonly ports: Rect;
  readonly empty: Rect;
  readonly height: number;
}

export const LEVEL1_CHILD_GAP_X = 72;
export const LEVEL1_INTERNAL_BOW_PX = 32;

const LEVEL1_MEMORY_OBSTACLE_ID = "level1:memory";
const LEVEL1_PORTS_OBSTACLE_ID = "level1:ports";

export function level1Layout(childIds: readonly string[], stageWidth: number, portCount = 0): Level1Layout {
  const compact = stageWidth < 820;
  const narrow = compact && stageWidth < 640;
  const maxBoxW = Math.max(120, stageWidth - 32);
  const parentW = Math.min(compact ? 190 : 220, maxBoxW);
  const sideW = Math.min(compact ? 200 : 232, maxBoxW);
  const cardW = Math.min(compact ? 196 : 224, maxBoxW);
  const cardH = 112;
  const gapX = LEVEL1_CHILD_GAP_X;
  const rowPitch = 150;
  const parent: Rect = { x: Math.round((stageWidth - parentW) / 2), y: 36, width: parentW, height: 104 };
  // Ports box must reserve its rendered list height so children never overlap extra external ports.
  const portsH = Math.max(168, 28 + portCount * 38);
  let memory: Rect;
  let ports: Rect;
  if (!compact) {
    memory = { x: 8, y: 36, width: sideW, height: 104 };
    ports = { x: stageWidth - sideW - 8, y: 36, width: sideW, height: portsH };
  } else if (narrow) {
    const sideX = Math.round((stageWidth - sideW) / 2);
    memory = { x: sideX, y: parent.y + parent.height + 32, width: sideW, height: 104 };
    ports = { x: sideX, y: memory.y + memory.height + 32, width: sideW, height: portsH };
  } else {
    memory = { x: 8, y: parent.y + parent.height + 16, width: sideW, height: 104 };
    ports = { x: stageWidth - sideW - 8, y: parent.y + parent.height + 16, width: sideW, height: portsH };
  }
  const row0Y = Math.max(memory.y + memory.height, ports.y + ports.height) + 72;
  const perRow = Math.max(1, Math.floor((stageWidth - 16 + gapX) / (cardW + gapX)));
  const children: Record<string, Rect> = {};
  childIds.forEach((id, index) => {
    const row = Math.floor(index / perRow);
    const col = index % perRow;
    const rowCount = Math.min(perRow, childIds.length - row * perRow);
    const rowWidth = rowCount * cardW + (rowCount - 1) * gapX;
    const startX = Math.round((stageWidth - rowWidth) / 2);
    children[id] = { x: startX + col * (cardW + gapX), y: row0Y + row * rowPitch, width: cardW, height: cardH };
  });
  const rowCount = Math.max(1, Math.ceil(childIds.length / perRow));
  const emptyW = Math.min(400, maxBoxW);
  return {
    parent,
    children,
    memory,
    ports,
    empty: { x: Math.round((stageWidth - emptyW) / 2), y: row0Y + 18, width: emptyW, height: 56 },
    height: Math.max(500, row0Y + rowCount * rowPitch + 12),
  };
}

export interface Level1ExternalPort {
  readonly pair: SceneExchangePairIR;
  readonly pairKey: string;
  readonly peer: SceneActorIR;
  readonly peerLabel: string;
  readonly directionSymbol: string;
}

export interface Level1BusModel {
  readonly childId: string;
  readonly route: RouteGeometry;
}

export interface Level1Model {
  readonly parent: SceneActorIR;
  readonly children: readonly SceneActorIR[];
  readonly layout: Level1Layout;
  readonly rects: Readonly<Record<string, Rect>>;
  readonly buses: readonly Level1BusModel[];
  readonly internalArcs: readonly CollabArcModel[];
  readonly externalPorts: readonly Level1ExternalPort[];
  readonly memory: { readonly memory: SceneMemoryIR; readonly index: number } | null;
}

export function subCanvasRootActorId(actorId: string, actors: readonly SceneActorIR[]): string | null {
  const byId = new Map(actors.map((actor) => [actor.id, actor]));
  const roots = new Set(level0Actors(actors).map((actor) => actor.id));
  let current = byId.get(actorId);
  if (!current || isShellNoiseActor(current)) return null;
  const visited = new Set<string>();
  while (!roots.has(current.id) && current.parentId !== undefined && !visited.has(current.id)) {
    visited.add(current.id);
    const parent = byId.get(current.parentId);
    if (!parent || isShellNoiseActor(parent)) break;
    current = parent;
  }
  return roots.has(current.id) ? current.id : null;
}

export function buildLevel1Model(ir: FactorySceneIR, parentId: string, stageWidth: number): Level1Model | null {
  const rootId = subCanvasRootActorId(parentId, ir.actors);
  const parent = rootId !== null ? ir.actors.find((actor) => actor.id === rootId) : undefined;
  if (!parent) return null;
  const children = subteamSummary(parent.id, ir.actors).children;
  const childIds = children.map((child) => child.id);
  const childIdSet = new Set(childIds);
  const memberIds = new Set([parent.id, ...childIds]);
  const allPairs = collaborationPairs(ir);
  const actorById = new Map(ir.actors.map((actor) => [actor.id, actor]));
  const externalPorts: Level1ExternalPort[] = [];
  for (const pair of allPairs) {
    const aIn = memberIds.has(pair.actorAId);
    const bIn = memberIds.has(pair.actorBId);
    if (aIn === bIn) continue;
    const peerId = aIn ? pair.actorBId : pair.actorAId;
    const peer = actorById.get(peerId);
    if (!peer || isShellNoiseActor(peer)) continue;
    const cleanAlias = peer.alias?.trim().replace(/^@+/, "") ?? "";
    const outgoing = pair.latestDirection === "b_to_a" ? pair.actorBId === peerId : pair.actorAId === peerId;
    externalPorts.push({
      pair,
      pairKey: collabPairKey(pair.actorAId, pair.actorBId),
      peer,
      peerLabel: cleanAlias !== "" ? `@${cleanAlias}` : actorDisplayTitle(peer, false),
      directionSymbol: pair.bidirectional ? "⇄" : outgoing ? "→" : "←",
    });
  }
  externalPorts.sort((a, b) => a.pairKey.localeCompare(b.pairKey));

  const layout = level1Layout(childIds, stageWidth, externalPorts.length);
  const rects: Record<string, Rect> = { [parent.id]: layout.parent };
  for (const id of childIds) rects[id] = layout.children[id]!;
  // Memory and external-port boxes are non-endpoint obstacles for both buses and internal arcs.
  const routingRects: Record<string, Rect> = {
    ...rects,
    [LEVEL1_MEMORY_OBSTACLE_ID]: layout.memory,
    [LEVEL1_PORTS_OBSTACLE_ID]: layout.ports,
  };
  const routeNodes = Object.entries(routingRects).map(([id, rect]) => ({ id, rect }));
  const buses = childIds.map((childId) => ({
    childId,
    route: routeOrthogonalBus({
      id: `bus:${parent.id}>${childId}`,
      fromRect: layout.parent,
      toRect: layout.children[childId]!,
      otherNodes: routeNodes,
      fromId: parent.id,
      toId: childId,
      kind: "hierarchy",
    }),
  }));

  const internalPairs = allPairs.filter(
    (pair) => pair.actorAId !== pair.actorBId && childIdSet.has(pair.actorAId) && childIdSet.has(pair.actorBId),
  );
  const internalArcs = buildCollabArcModels({
    pairs: internalPairs,
    rects: routingRects,
    nodeIds: childIds,
    bowDown: LEVEL1_INTERNAL_BOW_PX,
  });
  const memoryModel = zoneMemory([parent, ...children], ir.memories);

  return {
    parent,
    children,
    layout,
    rects,
    buses,
    internalArcs,
    externalPorts,
    memory: memoryModel,
  };
}

const lastForemanPressMs = new Map<string, number>();

export interface ProjectPrLinkItem {
  readonly label: string;
  readonly prRef: string;
  readonly previewUrl?: string;
}

function isHttpUrl(value: string): boolean {
  return value.startsWith("http://") || value.startsWith("https://");
}

export function prLinkDisplayLabel(prRef?: string, previewUrl?: string): string | null {
  const ref = (prRef ?? "").trim();
  const preview = (previewUrl ?? "").trim();
  if (ref === "") return preview !== "" ? "打开在线预览" : null;
  if (isHttpUrl(ref)) return "打开 PR 链接";
  return ref.startsWith("#") ? `PR ${ref}` : ref;
}

function triggerPrLink(
  actions: SceneRenderActions,
  factoryId: string,
  prRef: string,
  previewUrl?: string,
): void {
  if (actions.onOpenPrLink !== undefined) {
    actions.onOpenPrLink(factoryId, prRef, previewUrl);
    return;
  }
  if (previewUrl !== undefined && isHttpUrl(previewUrl)) {
    actions.onOpenPreview(previewUrl);
    return;
  }
  if (isHttpUrl(prRef)) actions.onOpenPreview(prRef);
}

export interface Level0ProjectCardModel {
  readonly factoryId: string;
  readonly name: string;
  readonly repoCount: number | null;
  readonly repoNames: readonly string[];
  readonly orchestratorCount: number;
  readonly harness: {
    readonly activeWorkflows: number;
    readonly pendingBundleCount: number;
    readonly pendingDecisionCount: number;
  } | null;
  readonly prLinks?: readonly ProjectPrLinkItem[];
}

export function buildLevel0ProjectCards(
  ir: FactorySceneIR,
  factoryIds?: ReadonlySet<string>,
): readonly Level0ProjectCardModel[] {
  const cards: Level0ProjectCardModel[] = [];
  for (const factory of ir.factories) {
    if (factoryIds !== undefined && !factoryIds.has(factory.id)) continue;
    const repos = factory.repos !== undefined && factory.repos.length > 0 ? factory.repos : undefined;
    const summary = factory.harnessSummary;
    if (repos === undefined && summary === undefined) continue;
    const prLinks: ProjectPrLinkItem[] = [];
    const seenPr = new Set<string>();
    for (const actor of ir.actors) {
      if (actor.factoryId !== factory.id) continue;
      const label = prLinkDisplayLabel(actor.prRef, actor.previewUrl);
      if (label === null) continue;
      const key = (actor.prRef ?? "").trim() || (actor.previewUrl ?? "").trim();
      if (seenPr.has(key)) continue;
      seenPr.add(key);
      prLinks.push({
        label,
        prRef: (actor.prRef ?? "").trim() || (actor.previewUrl ?? "").trim(),
        ...(actor.previewUrl !== undefined && actor.previewUrl.trim() !== "" ? { previewUrl: actor.previewUrl.trim() } : {}),
      });
      if (prLinks.length >= 4) break;
    }
    cards.push({
      factoryId: factory.id,
      name: factory.name,
      repoCount: repos?.length ?? null,
      repoNames: (repos ?? []).map((repo) => repo.displayName),
      orchestratorCount: ir.actors.filter(
        (actor) => actor.factoryId === factory.id && (actor.kind === "managed_orche" || actor.role === "orche"),
      ).length,
      harness: summary === undefined
        ? null
        : {
            activeWorkflows: summary.activeWorkflows,
            pendingBundleCount: summary.pendingBundleCount,
            pendingDecisionCount: summary.pendingDecisionCount,
          },
      ...(prLinks.length > 0 ? { prLinks } : {}),
    });
  }
  return cards;
}

function renderProjectSummaryCard(card: Level0ProjectCardModel, actions: SceneRenderActions): JSX.Element {
  const counts = [
    card.repoCount !== null ? `${card.repoCount} 目录` : null,
    `${card.orchestratorCount} 工头`,
  ].filter((part): part is string => part !== null).join(" · ");
  return (
    <View
      testID={`scene-project-card-${card.factoryId}`}
      class="w-full gap-1"
      style={{
        borderWidth: 1,
        borderColor: token("edge"),
        borderRadius: 12,
        padding: 10,
        backgroundColor: withAlpha(token("surface"), 0.88),
      }}
    >
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <Text class="text-(length:--text-label) min-w-0 flex-1 font-semibold text-ink">
          {card.name}
        </Text>
        <Text testID={`scene-project-counts-${card.factoryId}`} class="text-(length:--text-label) text-ink-dim">
          {counts}
        </Text>
      </View>
      {card.repoNames.length > 0 ? (
        <Text testID={`scene-project-repos-${card.factoryId}`} style={{ numberOfLines: 2 }} class="text-(length:--text-label) text-ink-dim">
          {card.repoNames.join("、")}
        </Text>
      ) : null}
      {card.harness !== null ? (
        <Text testID={`scene-project-harness-${card.factoryId}`} class="text-(length:--text-label) text-ink-faint">
          {`工作流 ${card.harness.activeWorkflows} · 待审交付 ${card.harness.pendingBundleCount} · 待拍板 ${card.harness.pendingDecisionCount}`}
        </Text>
      ) : null}
      {card.prLinks !== undefined && card.prLinks.length > 0 ? (
        <View class="mt-0.5 flex-row flex-wrap items-center gap-1.5">
          {card.prLinks.map((link, index) => (
            <Button
              testID={`scene-project-pr-${card.factoryId}-${index}`}
              onPress={() => triggerPrLink(actions, card.factoryId, link.prRef, link.previewUrl)}
              class={`rounded-(--radius-full) border border-edge-strong bg-surface-raised px-2 py-0.5 ${FOCUS_RING}`}
            >
              <Text class="text-(length:--text-label) font-medium text-accent">{link.label}</Text>
            </Button>
          ))}
        </View>
      ) : null}
    </View>
  );
}

function Level0ForemanCard(props: {
  readonly actor: SceneActorIR;
  readonly allActors: readonly SceneActorIR[];
  readonly repoLabel?: string | undefined;
  readonly factoryName?: string | undefined;
  readonly nowMs: number;
  readonly detailMode: boolean;
  readonly selected: boolean;
  readonly hovered: boolean;
  readonly dimmed: boolean;
  readonly pulseHighlight?: boolean;
  readonly actions: SceneRenderActions;
  readonly onSelect: () => void;
  readonly onHoverChange: (hovered: boolean) => void;
  readonly onRef: (node: ViewRef | null) => void;
  readonly onLayout: () => void;
}) {
  const actor = props.actor;
  const actions = props.actions;
  const sub = subteamSummary(actor.id, props.allActors);
  const takingOver = actor.takingOver || actor.state === "taking_over";
  const attention = isAttentionActor(actor);
  const hasAttnVisual = attention || sub.hasAttention;
  const cleanAlias = routableMentionAlias(actor.alias);
  const showAt = cleanAlias !== "" && (props.selected || props.hovered || hasAttnVisual);
  const displayTitle = actorDisplayTitle(actor, props.detailMode, props.factoryName);
  const titleText = cleanAlias !== "" ? `@${cleanAlias}` : displayTitle;
  const dutyText = actor.duty?.trim() || bossTaskSummary(actor) || stateLabel(actor);
  const attnSummary = bossTaskSummary(actor);
  const showAttnLine = !takingOver && attention && attnSummary !== "" && attnSummary !== dutyText;
  const roleTag = takingOver
    ? "亲自处理"
    : actor.adoptionMode === "readonly_external"
      ? "只读"
      : actor.adoptionMode === "adopted_external"
        ? "已认领"
        : actor.kind === "managed_orche"
          ? "主控"
          : "";
  const anomalyColors = [
    ...sub.children.filter((child) => child.state === "blocked").map(() => token("danger")),
    ...sub.children.filter((child) => child.state === "blocked" ? false : isAttentionActor(child)).map(() => token("warn")),
  ].slice(0, 4);
  const metaText = [actor.id, props.repoLabel].filter((part) => typeof part === "string" && part.trim() !== "").join(" · ");
  const showMeta = (props.selected || props.hovered) && sub.count === 0 && metaText !== "";
  const borderColor = props.selected || props.pulseHighlight === true
    ? token("accent")
    : hasAttnVisual
      ? withAlpha(token("warn"), 0.52)
      : token("edge");

  return (
    <View
      testID={`scene-actor-${actor.id}`}
      ref={props.onRef}
      onLayout={props.onLayout}
      onMouseEnter={() => props.onHoverChange(true)}
      onMouseLeave={() => props.onHoverChange(false)}
      class="w-full min-w-0"
      style={{
        borderWidth: 1,
        borderRadius: 16,
        borderColor,
        borderStyle: isExternalHcActor(actor) || actor.adoptionMode === "readonly_external" ? "dashed" : "solid",
        backgroundColor: props.selected
          ? token("surface-hover")
          : hasAttnVisual
            ? token("surface-raised")
            : withAlpha(token("surface-raised"), 0.88),
        opacity: props.dimmed ? NODE_DIM_OPACITY : 1,
        boxShadow: props.selected
          ? [{ x: 0, y: 8, blur: 24, color: withAlpha(token("accent"), 0.14) }]
          : [{ x: 0, y: 4, blur: 14, color: "rgba(0,0,0,0.32)" }],
      }}
    >
      <View
        testID={`scene-actor-select-${actor.id}`}
        role="button"
        accessibilityLabel={`查看详情 ${titleText}`}
        onPress={(event) => {
          const now = Date.now();
          const prev = lastForemanPressMs.get(actor.id) ?? 0;
          lastForemanPressMs.set(actor.id, now);
          if (event.clickCount === 2 || now - prev < 350) {
            lastForemanPressMs.delete(actor.id);
            actions.onEnterSubCanvas?.(actor.id);
            return;
          }
          props.onSelect();
        }}
        class="w-full gap-1.5 px-3 pt-2.5"
      >
        <View class="w-full flex-row items-center gap-1.5">
          <View
            testID={`scene-status-dot-${actor.id}`}
            style={{ width: 8, height: 8, borderRadius: 99, backgroundColor: statusDotColor(actor), flexShrink: 0 }}
          />
          <Text style={{ numberOfLines: 1 }} class="text-(length:--text-ui) min-w-0 flex-1 font-semibold text-ink">
            {titleText}
          </Text>
          {roleTag !== "" ? (
            <Text
              style={{ color: takingOver ? token("warn") : token("ink-faint"), flexShrink: 0 }}
              class="text-(length:--text-label) font-semibold"
            >
              {roleTag}
            </Text>
          ) : null}
        </View>
        <Text style={{ numberOfLines: 1 }} class="text-(length:--text-label) text-ink-dim">{dutyText}</Text>
        {takingOver ? (
          <View
            testID={`scene-actor-takeover-banner-${actor.id}`}
            class="rounded-(--radius-sm) border px-2 py-1"
            style={{ borderColor: token("focus"), backgroundColor: withAlpha(token("focus"), 0.14) }}
          >
            <Text style={{ numberOfLines: 2, color: token("focus") }} class="text-(length:--text-label) font-semibold">
              <DecorativeGlyph glyph="⏸" />
              {` ${TAKEOVER_BANNER_TEXT}`}
            </Text>
          </View>
        ) : null}
        {showAttnLine ? (
          <Text testID={`scene-actor-attn-${actor.id}`} style={{ numberOfLines: 1 }} class="text-(length:--text-label) text-warn">
            {attnSummary}
          </Text>
        ) : null}
      </View>

      <View
        class={`w-full flex-row items-center gap-1.5 px-3 pb-2.5 ${sub.count > 0 ? "justify-between" : "justify-end"}`}
        style={{ marginTop: 8, minHeight: 24 }}
      >
        {sub.count > 0 ? (
          <Button
            testID={`scene-subteam-pill-${actor.id}`}
            accessibilityLabel={sub.label.replace(/\s*↗$/, "")}
            accessibilityValue={{ text: sub.hasAttention ? `${sub.attentionCount} attention` : "calm" }}
            onPress={() => actions.onEnterSubCanvas?.(actor.id)}
            class={`flex-row items-center gap-1.5 rounded-(--radius-full) border px-2 py-0.5 ${FOCUS_RING}`}
            style={{
              backgroundColor: sub.hasAttention ? withAlpha(token("warn"), 0.08) : token("surface"),
              borderColor: sub.hasAttention ? withAlpha(token("warn"), 0.42) : token("edge-strong"),
            }}
          >
            {sub.hasAttention ? (
              <View testID={`scene-subteam-anomaly-${actor.id}`} class="flex-row items-center gap-0.5">
                {anomalyColors.map((color, index) => (
                  <View
                    testID={`scene-subteam-dot-${actor.id}-${index}`}
                    style={{ width: 6, height: 6, borderRadius: 99, backgroundColor: color }}
                  />
                ))}
              </View>
            ) : (
              <View style={{ width: 6, height: 6, borderRadius: 99, backgroundColor: token("positive") }} />
            )}
            <Text
              style={{ color: sub.hasAttention ? token("warn") : token("ink-dim"), numberOfLines: 1 }}
              class="text-(length:--text-label) font-medium"
            >
              {sub.label.slice(0, -1)}
              <DecorativeGlyph glyph="↗" />
            </Text>
          </Button>
        ) : null}

        {showMeta ? (
          <Text testID={`scene-actor-meta-${actor.id}`} style={{ numberOfLines: 1 }} class="text-(length:--text-label) min-w-0 flex-1 font-mono text-ink-faint">
            {metaText}
          </Text>
        ) : null}
        {showAt ? (
          <Button
            testID={`scene-actor-at-${actor.id}`}
            accessibilityLabel={`填入 @${cleanAlias}`}
            onPress={() => actions.onQuickAtMention?.(actor.id)}
            class={`rounded-(--radius-full) border border-edge-strong bg-surface px-1.5 py-0.5 ${FOCUS_RING}`}
          >
            <Text class="text-(length:--text-label) font-semibold text-ink-dim">@他</Text>
          </Button>
        ) : null}
      </View>

      {prLinkDisplayLabel(actor.prRef, actor.previewUrl) !== null ? (
        <View class="mx-3 mb-2 flex-row flex-wrap items-center gap-1.5">
          <Button
            testID={`scene-actor-pr-${actor.id}`}
            onPress={() => triggerPrLink(actions, actor.factoryId ?? "", actor.prRef ?? "", actor.previewUrl)}
            class={`rounded-(--radius-full) border border-edge-strong bg-surface-raised px-2 py-0.5 ${FOCUS_RING}`}
          >
            <Text class="text-(length:--text-label) font-medium text-accent">
              {prLinkDisplayLabel(actor.prRef, actor.previewUrl)!}
            </Text>
          </Button>
        </View>
      ) : null}

      {props.detailMode ? (
        <View
          testID={`scene-actor-expert-${actor.id}`}
          class="mx-3 mb-2.5 flex-row flex-wrap items-center gap-1.5 border-t border-dashed border-edge pt-1.5"
        >
          <MonoChip label={actor.kind === "managed_orche" ? "orche" : actor.role} />
          <MonoChip label={displayTitle} />
          {sub.children.length > 0 ? <MonoChip label={sub.children.map((child) => child.role).join(" ")} /> : null}
          <MonoChip label={actor.engineProfile ?? "—"} />
          <MonoChip label={actor.branch ?? "—"} />
          <MonoChip label={actor.address} />
          {actor.modelName ? <MonoChip label={actor.modelName} /> : null}
          {actor.previewUrl ? <MonoChip label={actor.previewUrl} /> : null}
          {actor.bundleId ? <MonoChip label={`bundleId ${actor.bundleId}`} /> : null}
          {actor.prRef ? <MonoChip label={`prRef ${actor.prRef}`} /> : null}
          <Text class="text-(length:--text-label) font-mono text-ink-faint">
            {formatCanvasTaskElapsed(actor, props.nowMs, true)}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function FactoryDashboardCanvas(props: {
  readonly ir: FactorySceneIR;
  readonly events: readonly SceneEventIR[];
  readonly actions: SceneRenderActions;
  readonly detailMode: boolean;
}) {
  const ir = () => props.ir;
  const actions = () => props.actions;
  const detailMode = () => props.detailMode;
  const locFilter = signal<string>("all");
  const selectedId = signal<string | null>(null);
  const hoveredId = signal<string | null>(null);
  const hoveredPairKey = signal<string | null>(null);
  const selectedPairKey = signal<string | null>(null);
  const openShellZones = signal<Readonly<Record<string, boolean>>>({});
  const collabFlow = signal(true);
  const focusAttention = signal(actions().focusAttention === true);
  const manualReduceMotion = signal<boolean | null>(null);
  const reduceMotion = () => manualReduceMotion() ?? systemReduceMotion();
  const showMinimap = signal(true);
  const autoFit = signal(true);
  const zoom = signal(1);
  const panXAnim = createAnimatedValue(16);
  const panYAnim = createAnimatedValue(16);
  const panPos = signal<{ readonly x: number; readonly y: number }>({ x: 16, y: 16 });
  const vpBox = signal<{ readonly width: number; readonly height: number }>({ width: 0, height: 0 });
  const zoneRects = signal<Readonly<Record<string, Rect>>>({});
  const cardRects = signal<Readonly<Record<string, Rect>>>({});
  const pulseClock = signal(Date.now());
  const subCanvasId = signal<string | null>(null);
  const lastTransitionMs = signal(SUB_CANVAS_TRANSITION_MS);
  const zoomOpacity = createAnimatedValue(1);
  const zoomScale = createAnimatedValue(1);
  let transitionTimer: Parameters<typeof clearTimeout>[0];
  let disposed = false;
  const pulseTimer = setInterval(() => {
    if (disposed) return;
    const latest = latestExchangeEvent(props.events);
    if (latest === undefined) return;
    if (Date.now() - latest.occurredAtMs >= -20 && Date.now() - latest.occurredAtMs < COLLAB_ACTIVE_WINDOW_MS + 120) {
      pulseClock.set(Date.now());
    }
  }, 50);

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
        scheduleLayoutMeasure();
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
        scheduleLayoutMeasure();
      };
      refCallbacks.set(key, cb);
    }
    return cb;
  };

  let measureTimer: Parameters<typeof clearTimeout>[0];
  effect(() => () => {
    disposed = true;
    clearTimeout(measureTimer);
    clearTimeout(transitionTimer);
    clearInterval(pulseTimer);
  });

  function scheduleLayoutMeasure() {
    if (disposed) return;
    clearTimeout(measureTimer);
    measureTimer = setTimeout(() => {
      if (disposed) return;
      void measureLayout();
    }, 16);
  }

  const orderedZones = (): ZoneModel[] => buildOrderedZones(ir());

  const narrow = () => {
    const width = vpBox().width;
    return width > 0 && width < CANVAS_NARROW_BREAKPOINT;
  };
  const worldWidth = () => (narrow() ? Math.max(320, Math.round(vpBox().width) - 88) : WORLD_WIDTH);
  const hudCompact = () => {
    const width = vpBox().width;
    return width > 0 && width < CANVAS_HUD_COMPACT_BREAKPOINT;
  };

  interface CachedBox {
    readonly pageX: number;
    readonly pageY: number;
    readonly width: number;
    readonly height: number;
  }

  async function measureLayout() {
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
    const rawScale = worldMeasure && worldMeasure.bounds.size.width > 0 ? worldMeasure.bounds.size.width / worldWidth() : 1;
    const scale = rawScale > 0.05 && Number.isFinite(rawScale) ? rawScale : 1;

    const nextZoneRects: Record<string, Rect> = {};
    for (const [zoneId, node] of zoneNodes) {
      const b = await measureCached(node);
      if (b) {
        nextZoneRects[zoneId] = {
          x: (b.pageX - worldOrigin.x) / scale,
          y: (b.pageY - worldOrigin.y) / scale,
          width: b.width / scale,
          height: b.height / scale,
        };
      }
    }

    const nextCardRects: Record<string, Rect> = {};
    for (const [key, node] of cardNodes) {
      if (!key.startsWith("actor:")) continue;
      const b = await measureCached(node);
      if (b) {
        nextCardRects[key.slice(6)] = {
          x: (b.pageX - worldOrigin.x) / scale,
          y: (b.pageY - worldOrigin.y) / scale,
          width: b.width / scale,
          height: b.height / scale,
        };
      }
    }

    if (!disposed && seq === measureSeq) {
      if (!sameRectRecord(zoneRects(), nextZoneRects)) zoneRects.set(nextZoneRects);
      if (!sameRectRecord(cardRects(), nextCardRects)) cardRects.set(nextCardRects);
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

  const l1SpanHeight = (): number | null => {
    const id = subCanvasId();
    if (id === null) return null;
    const stage = Math.max(320, worldWidth() - 88);
    const model = buildLevel1Model(ir(), id, stage);
    return model !== null ? model.layout.height + 58 + 72 : null;
  };

  const fitCanvas = (size?: { readonly width: number; readonly height: number }) => {
    const vw = size?.width || vpBox().width || 1040;
    const vh = size?.height || vpBox().height || 700;
    const spanW = vw < CANVAS_NARROW_BREAKPOINT ? Math.max(320, Math.round(vw) - 88) : 1100;
    const l1Height = l1SpanHeight();
    // Reserve bottom HUD clearance for L1 and compact canvases; wide L0 keeps the locked 620px fit contract.
    const usableH = Math.max(240, vh - (l1Height !== null || hudCompact() ? BOTTOM_HUD_SAFE : 0));
    const spanH = l1Height ?? 620;
    const scale = Math.min(1.00, Math.max(0.55, Math.min((vw - 30) / spanW, (usableH - 36) / spanH)));
    const nextZoom = clampDashboardZoom(scale);
    zoom.set(nextZoom);
    setPanBoth(Math.max(8, (vw - spanW * nextZoom) / 2), Math.max(8, (usableH - spanH * nextZoom) / 2));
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

  const allForemen = () => level0Actors(ir().actors);
  const attentionIds = () => level0AttentionIds(ir().actors);
  const pairAttentionDim = (model: CollabArcModel) =>
    focusAttention() && !attentionIds().has(model.fromActorId) && !attentionIds().has(model.toActorId);

  const activeFocusId = (): string | null => {
    const hov = hoveredId();
    if (hov !== null) return hov;
    const sel = selectedId();
    return sel !== null && ir().actors.some((actor) => actor.id === sel) ? sel : null;
  };

  const arcModels = computed<CollabArcModel[]>(() => {
    const rects = cardRects();
    const visible: Record<string, Rect> = {};
    for (const actor of allForemen()) {
      const rect = rects[actor.id];
      if (rect) visible[actor.id] = rect;
    }
    return buildCollabArcModels({
      pairs: collaborationPairs(ir()),
      rects: visible,
      nodeIds: Object.keys(visible),
    });
  });

  const activePairKeys = (models: readonly CollabArcModel[]): ReadonlySet<string> => {
    const focusId = activeFocusId();
    const pulse = activePulseModel(models);
    const keys = new Set<string>();
    for (const model of models) {
      if (
        hoveredPairKey() === model.pairKey ||
        selectedPairKey() === model.pairKey ||
        pulse?.pairKey === model.pairKey ||
        (focusId !== null && (model.fromActorId === focusId || model.toActorId === focusId))
      ) {
        keys.add(model.pairKey);
      }
    }
    return keys;
  };

  const focusLinkedIds = (models: readonly CollabArcModel[], focusId: string | null): ReadonlySet<string> => {
    const linked = new Set<string>();
    if (focusId === null) return linked;
    linked.add(focusId);
    for (const model of models) {
      if (model.fromActorId === focusId) linked.add(model.toActorId);
      if (model.toActorId === focusId) linked.add(model.fromActorId);
    }
    return linked;
  };

  const latestPulseMeta = () => {
    pulseClock();
    const motion = !reduceMotion();
    const count = props.events.reduce((total, item) => total + (item.kind === "exchange_observed" ? 1 : 0), 0);
    const latest = latestExchangeEvent(props.events);
    const inactive = {
      key: "none",
      pairKey: null as string | null,
      targetNodeId: null as string | null,
      count,
      active: false,
      progress: 0,
      motion,
    };
    if (latest === undefined) return inactive;
    const actors = ir().actors;
    const actorsById = new Map(actors.map((actor) => [actor.id, actor]));
    const level0Ids = new Set(level0Actors(actors).map((actor) => actor.id));
    const normalizeRef = (value: string) =>
      value.trim().replace(/^@+/, "").replace(/^hc:\/\//, "");
    const lastSegment = (value: string) => {
      const parts = normalizeRef(value).split(/[/:]+/).filter(Boolean);
      return parts[parts.length - 1] ?? "";
    };
    const isHubChiefRef = (value: string | undefined): boolean => {
      if (value === undefined) return false;
      const clean = normalizeRef(value).toLowerCase();
      return clean === "hub-chief" || clean === "chief";
    };
    const resolveActorRef = (ref: string | undefined): SceneActorIR | undefined => {
      if (ref === undefined || isHubChiefRef(ref)) return undefined;
      const byExact = actorsById.get(ref) ?? actors.find((actor) => actor.address === ref);
      if (byExact !== undefined) return byExact;
      const clean = normalizeRef(ref);
      if (!clean.includes("/") && !clean.includes(":")) {
        const byAlias = actors.find(
          (actor) =>
            (actor.alias ?? "").trim().replace(/^@+/, "").toLowerCase() === clean.toLowerCase(),
        );
        if (byAlias !== undefined) return byAlias;
      }
      const seg = lastSegment(ref);
      if (seg === "") return undefined;
      return actors.find(
        (actor) =>
          actor.id === seg ||
          actor.address === seg ||
          lastSegment(actor.id) === seg ||
          lastSegment(actor.address) === seg,
      );
    };
    const resolveRootId = (actor: SceneActorIR | undefined): string | undefined => {
      if (actor === undefined) return undefined;
      let current = actorsById.get(actor.id) ?? actor;
      const visited = new Set<string>();
      while (current.parentId !== undefined && !visited.has(current.id)) {
        visited.add(current.id);
        const parent = actorsById.get(current.parentId);
        if (parent === undefined || isShellNoiseActor(parent)) break;
        current = parent;
      }
      return level0Ids.has(current.id) ? current.id : undefined;
    };
    const fromRef = latest.fromActorId ?? latest.actorId;
    const toRef = latest.toActorId ?? latest.relatedActorId;
    const rootFrom = resolveRootId(
      resolveActorRef(fromRef) ??
        (fromRef !== latest.actorId ? resolveActorRef(latest.actorId) : undefined),
    );
    const rootTo = resolveRootId(
      resolveActorRef(toRef) ??
        (toRef !== latest.relatedActorId ? resolveActorRef(latest.relatedActorId) : undefined),
    );
    const targetNodeId = rootTo ?? rootFrom ?? null;
    const pairKey =
      rootFrom !== undefined && rootTo !== undefined && rootFrom !== rootTo
        ? collabPairKey(rootFrom, rootTo)
        : null;
    const key = pairKey ?? (targetNodeId !== null ? `target:${targetNodeId}` : "none");
    if (key === "none" || targetNodeId === null) return inactive;
    const age = Date.now() - latest.occurredAtMs;
    const active = age >= 0 && age < COLLAB_ACTIVE_WINDOW_MS;
    return {
      key,
      pairKey,
      targetNodeId,
      count,
      active,
      progress: Math.max(0, Math.min(1, age / COLLAB_PULSE_DURATION_MS)),
      motion,
    };
  };

  const activePulseModel = (models: readonly CollabArcModel[]) => {
    const meta = latestPulseMeta();
    return meta.active && meta.pairKey !== null
      ? models.find((model) => model.pairKey === meta.pairKey)
      : undefined;
  };

  const activePairKeySet = computed<ReadonlySet<string>>(() => activePairKeys(arcModels()));

  const collabRestingSummary = () => {
    const models = arcModels();
    const activeKeys = activePairKeySet();
    const dimKeys = models
      .filter((model) => pairAttentionDim(model) || (activeFocusId() !== null && !activeKeys.has(model.pairKey)))
      .map((model) => model.pairKey);
    return `z=${SCENE_CROSS_ZONE_EDGES_Z_INDEX}; stroke=${COLLAB_RESTING_STROKE_WIDTH}; ring=${COLLAB_ISOLATION_RING_PX}; dash=${COLLAB_RESTING_DASH.join(" ")}; dimOpacity=${COLLAB_DIM_ARC_OPACITY}; focus=${focusAttention() ? 1 : 0}; dimKeys=${dimKeys.join(",")}; pairs=${models.length}; keys=${models.map((m) => m.pairKey).join(",")}`;
  };

  const activeArcSummary = () => {
    const models = arcModels();
    const keys = [...activePairKeySet()];
    const meta = latestPulseMeta();
    const pulseNode =
      meta.active && meta.motion && (activePulseModel(models) !== undefined || meta.targetNodeId !== null);
    const targetPulse = meta.active && meta.targetNodeId !== null ? meta.targetNodeId : "";
    return `stroke=${COLLAB_ACTIVE_STROKE_WIDTH}; color=accent; active=${keys.join(",")}; arrows=${keys.join(",")}; topics=${keys.join(",")}; pulseActive=${meta.active ? 1 : 0}; pulseNode=${pulseNode ? 1 : 0}; targetPulse=${targetPulse}; lastPulse=${meta.key}; pulseCount=${meta.count}; motion=${meta.motion ? 1 : 0}; reduceMotion=${reduceMotion() ? 1 : 0}`;
  };

  const toggleCollabFlow = () => {
    const next = !collabFlow();
    collabFlow.set(next);
    actions().onCollabFlowChange?.(next);
  };
  const toggleReduceMotion = () => {
    const next = !reduceMotion();
    manualReduceMotion.set(next);
    actions().onReduceMotionChange?.(next);
  };

  const isEmptyProject = () => ir().factories.length === 0;
  const stageWidth = () => Math.max(320, worldWidth() - 88);
  const subModel = (): Level1Model | null => {
    const id = subCanvasId();
    return id !== null ? buildLevel1Model(ir(), id, stageWidth()) : null;
  };

  const startLevelTransition = (nextId: string | null) => {
    if (transitionTimer !== undefined) {
      clearTimeout(transitionTimer);
      transitionTimer = undefined;
    }
    hoveredId.set(null);
    hoveredPairKey.set(null);
    selectedId.set(null);
    selectedPairKey.set(null);
    if (reduceMotion()) {
      lastTransitionMs.set(0);
      zoomOpacity.set(1);
      zoomScale.set(1);
      subCanvasId.set(nextId);
      if (autoFit() && vpBox().width > 0) fitCanvas();
      scheduleLayoutMeasure();
      return;
    }
    lastTransitionMs.set(SUB_CANVAS_TRANSITION_MS);
    void zoomOpacity.timing(0, { duration: SUB_CANVAS_TRANSITION_MS / 2 });
    void zoomScale.timing(0.965, { duration: SUB_CANVAS_TRANSITION_MS / 2 });
    transitionTimer = setTimeout(() => {
      transitionTimer = undefined;
      if (disposed) return;
      subCanvasId.set(nextId);
      if (autoFit() && vpBox().width > 0) fitCanvas();
      scheduleLayoutMeasure();
      void zoomOpacity.timing(1, { duration: SUB_CANVAS_TRANSITION_MS / 2 });
      void zoomScale.timing(1, { duration: SUB_CANVAS_TRANSITION_MS / 2 });
    }, SUB_CANVAS_TRANSITION_MS / 2);
  };

  function exitSubCanvas() {
    if (subCanvasId() === null) return;
    actions().onExitSubCanvas?.();
    if (actions().subCanvasActorId === undefined) startLevelTransition(null);
  }

  function enterSubCanvasById(actorId: string) {
    const rootId = subCanvasRootActorId(actorId, ir().actors);
    if (rootId === null) return;
    const sameTarget = subCanvasId() === rootId;
    actions().onEnterSubCanvas?.(rootId);
    if (!sameTarget && actions().subCanvasActorId === undefined) startLevelTransition(rootId);
  }

  effect(() => {
    if (subCanvasId() === null) return;
    return keymap.bind("escape", () => exitSubCanvas());
  });

  effect(() => {
    const controlled = actions().subCanvasActorId;
    if (controlled === undefined || controlled === subCanvasId()) return;
    const timer = setTimeout(() => {
      if (!disposed) startLevelTransition(controlled);
    }, 0);
    return () => clearTimeout(timer);
  });

  effect(() => {
    const controlled = actions().focusAttention;
    if (controlled === undefined || controlled === focusAttention()) return;
    const timer = setTimeout(() => {
      if (!disposed) focusAttention.set(controlled);
    }, 0);
    return () => clearTimeout(timer);
  });

  const worldContentHeight = () => {
    let bottom = WORLD_MIN_HEIGHT;
    for (const rect of Object.values(zoneRects())) bottom = Math.max(bottom, rect.y + rect.height);
    for (const rect of Object.values(cardRects())) bottom = Math.max(bottom, rect.y + rect.height);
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
    const foremen = allForemen();
    const attn = attentionIds();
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
      cx.strokeStyle = withAlpha(token("ink"), index === 0 ? 0.16 : 0.1);
      cx.lineWidth = 1;
      cx.setLineDash([3, 3]);
      cx.fillRect(r.x * sx, r.y * sy, r.width * sx, r.height * sy);
      cx.strokeRect(r.x * sx, r.y * sy, r.width * sx, r.height * sy);
      cx.setLineDash([]);
      for (const actor of foremen) {
        if (actor.machineId !== zone.machine.id) continue;
        const rect = cr[actor.id];
        if (!rect) continue;
        cx.fillStyle = attn.has(actor.id) ? token("warn") : token("ink-dim");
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
    const dimmed = locFilter() !== "all" && locFilter() !== zoneId;
    const machineName = bossMachineName(zone.machine.id, zone.machine.rawName || zone.machine.ownerLabel);
    const attn = attentionIds();
    const foremen = allForemen().filter((actor) => actor.machineId === zoneId);
    const shellActors = zone.actors.filter(isShellNoiseActor);
    const shellCount = collapsedShellCountForZone(zone.actors, isPrimary, ir().collapsedShellCount);
    const shellsOpen = openShellZones()[zoneId] === true;
    const models = arcModels();
    const linked = focusLinkedIds(models, activeFocusId());
    const emptyZoneMemory = foremen.length === 0 ? zoneMemory(zone.actors, ir().memories) : null;
    const projectCards = buildLevel0ProjectCards(
      ir(),
      new Set(
        foremen
          .map((actor) => actor.factoryId)
          .filter((id): id is string => typeof id === "string" && id !== ""),
      ),
    );

    return (
      <View
        testID={`scene-zone-${zoneId}`}
        ref={zoneRef(zoneId)}
        onLayout={scheduleLayoutMeasure}
        accessibilityLabel={`${machineName}工作区`}
        class="w-full"
        style={{
          borderWidth: SOFT_TERRITORY_SPEC.borderWidth,
          borderStyle: SOFT_TERRITORY_SPEC.borderStyle,
          borderRadius: SOFT_TERRITORY_SPEC.borderRadius,
          paddingTop: 13,
          paddingRight: 14,
          paddingBottom: 16,
          paddingLeft: 14,
          opacity: dimmed ? 0.22 : 1,
          backgroundColor: isPrimary
            ? withAlpha(token("zone-local"), 0.55)
            : withAlpha(token("zone-bg"), 0.42),
          borderColor: withAlpha(token("ink"), isPrimary ? SOFT_TERRITORY_SPEC.primaryBorderAlpha : SOFT_TERRITORY_SPEC.remoteBorderAlpha),
        }}
      >
        <View class="mb-2.5 flex-row flex-wrap items-center justify-between gap-2">
          <View class="flex-row flex-wrap items-center gap-1.5">
            <View style={{ width: 5.5, height: 5.5, borderRadius: 99, backgroundColor: token("positive") }} />
            <Text testID={`scene-territory-title-${zoneId}`} class="text-(length:--text-label) font-medium text-ink-faint">
              {machineName}
            </Text>
            <Text class="text-(length:--text-label) text-ink-faint">{isPrimary ? "主控重心" : "协作地带"}</Text>
            {detailMode() ? (
              <View testID={`scene-zone-expert-${zoneId}`} class="rounded-(--radius-full) border border-edge bg-surface-raised px-2 py-0.5">
                <Text class="text-(length:--text-label) text-ink-dim">
                  {zone.machine.endpointHint ? `${zone.machine.rawName} · ${zone.machine.endpointHint}` : zone.machine.rawName}
                </Text>
              </View>
            ) : null}
          </View>
          {shellCount > 0 ? (
            <Button
              testID={`scene-folded-shells-${zoneId}`}
              accessibilityLabel={`${shellCount} 个普通终端已折叠`}
              accessibilityState={{ expanded: shellsOpen }}
              onPress={() => openShellZones.set({ ...openShellZones(), [zoneId]: !shellsOpen })}
              class={`flex-row items-center gap-1 rounded-(--radius-full) border border-edge px-2.5 py-0.5 ${FOCUS_RING}`}
              style={{ backgroundColor: shellsOpen ? token("surface-hover") : withAlpha(token("surface-raised"), 0.7) }}
            >
              <Text class="text-(length:--text-label) text-ink-faint">
                {`${shellCount} 个普通终端已折叠 `}
                <DecorativeGlyph glyph={shellsOpen ? "▾" : "▸"} />
              </Text>
            </Button>
          ) : null}
        </View>
        {projectCards.length > 0 ? (
          <View testID={`scene-project-cards-${zoneId}`} class="mb-2.5 flex-col gap-1.5">
            {projectCards.map((card) => renderProjectSummaryCard(card, actions()))}
          </View>
        ) : null}
        {shellsOpen && shellCount > 0 ? (
          <View
            testID={`scene-shell-list-${zoneId}`}
            class="mb-2.5 flex-col gap-1 rounded-(--radius-sm) border border-edge px-2.5 py-1.5"
            style={{ backgroundColor: withAlpha(token("surface"), 0.75) }}
          >
            {shellActors.map((shell) => (
              <View testID={`scene-shell-row-${shell.id}`} class="w-full">
                <Text style={{ numberOfLines: 1 }} class="text-(length:--text-label) text-ink-dim">{shell.title}</Text>
              </View>
            ))}
            {shellCount > shellActors.length ? (
              <Text class="text-(length:--text-label) text-ink-faint">{`另有 ${shellCount - shellActors.length} 个已静默收拢`}</Text>
            ) : null}
          </View>
        ) : null}
        {foremen.length === 0 ? (
          <View class="gap-2">
            <Text class="text-(length:--text-label) text-ink-faint">当前空间暂无主力节点。</Text>
            {emptyZoneMemory !== null ? (
              <ZoneMemoryCard
                memory={emptyZoneMemory.memory}
                zoneId={zoneId}
                selected={selectedId() === "memory"}
                detailMode={detailMode()}
                onPress={() => {
                  selectedId.set("memory");
                  actions().onSelectMemory(emptyZoneMemory.memory.factoryId ?? "hub");
                }}
                onRef={() => {}}
                onLayout={() => {}}
              />
            ) : null}
          </View>
        ) : (
          <View class="flex-row flex-wrap items-start gap-[36px]" style={{ marginTop: 28 }}>
            {foremen.map((actor) => {
              const factory = actor.factoryId !== undefined ? ir().factories.find((f) => f.id === actor.factoryId) : undefined;
              const repoLabel = actor.repoDisplayName ?? factory?.repoDisplayName ?? factory?.name ?? "";
              const pulseMeta = latestPulseMeta();
              return (
                <View style={{ width: narrow() ? "100%" : "46%", minWidth: 0 }}>
                  <Level0ForemanCard
                    actor={actor}
                    allActors={ir().actors}
                    repoLabel={repoLabel}
                    factoryName={factory?.name}
                    nowMs={ir().generatedAtMs}
                    detailMode={detailMode()}
                    selected={selectedId() === actor.id}
                    hovered={hoveredId() === actor.id}
                    dimmed={(linked.size > 0 && !linked.has(actor.id)) || (focusAttention() && !attn.has(actor.id))}
                    pulseHighlight={pulseMeta.active && pulseMeta.targetNodeId === actor.id}
                    actions={{ ...actions(), onEnterSubCanvas: enterSubCanvasById }}
                    onHoverChange={(hovered) => {
                      if (hovered) hoveredId.set(actor.id);
                      else if (hoveredId() === actor.id) hoveredId.set(null);
                    }}
                    onSelect={() => {
                      selectedId.set(actor.id);
                      actions().onSelectActor(actor.id);
                    }}
                    onRef={cardRef(`actor:${actor.id}`)}
                    onLayout={scheduleLayoutMeasure}
                  />
                </View>
              );
            })}
          </View>
        )}
      </View>
    );
  };

  const renderArcPill = (model: CollabArcModel) => {
    const lit = activePairKeys([model]).has(model.pairKey);
    const dim = pairAttentionDim(model) || (activeFocusId() !== null && !lit);
    const sym = model.pair.bidirectional ? "⇄" : "→";
    return (
      <View
        class="pointer-events-none flex-row items-center justify-center"
        style={{
          position: "absolute",
          left: model.labelPoint.x - model.labelWidth / 2,
          top: model.labelPoint.y - COLLAB_PILL_HEIGHT / 2,
          width: model.labelWidth,
          height: COLLAB_PILL_HEIGHT,
          pointerEvents: "none",
        }}
      >
        <Button
          testID={collabPillTestID(model.pairKey)}
          accessibilityLabel={`协作往来 ${model.pair.count} 次`}
          accessibilityState={{ selected: lit }}
          accessibilityValue={{ text: lit ? "active" : "resting" }}
          onMouseEnter={() => hoveredPairKey.set(model.pairKey)}
          onMouseLeave={() => {
            if (hoveredPairKey() === model.pairKey) hoveredPairKey.set(null);
          }}
          onPress={() => {
            selectedPairKey.set(model.pairKey);
            selectedId.set(null);
            actions().onSelectExchange?.(model.pair);
          }}
          class={`flex-row items-center gap-1.5 rounded-(--radius-full) ${FOCUS_RING}`}
          style={{
            borderWidth: COLLAB_ISOLATION_RING_PX,
            borderStyle: "solid",
            borderColor: token("canvas-bg"),
            borderRadius: 9999,
            backgroundColor: lit ? token("bubble") : token("surface"),
            paddingHorizontal: lit ? 9 : 6,
            paddingVertical: 1,
            pointerEvents: "auto",
            opacity: dim ? 0.14 : 1,
            boxShadow: [{ x: 0, y: 3, blur: 10, color: "rgba(0,0,0,0.38)" }],
          }}
        >
          <Text
            style={{ color: lit ? token("accent") : token("ink-dim") }}
            class="text-(length:--text-label) font-mono font-semibold"
          >
            {String(model.pair.count)}
          </Text>
          {lit ? (
            <Text
              testID={`scene-collab-topic-${collabPillTestID(model.pairKey).slice("scene-collab-pill-".length)}`}
              style={{ color: token("accent"), maxWidth: model.labelWidth - 34, numberOfLines: 1 }}
              class="text-(length:--text-label) font-medium"
            >
              <DecorativeGlyph glyph={sym} />
              {` ${collabPairTopic(model.pair)}`}
            </Text>
          ) : null}
        </Button>
      </View>
    );
  };

  const subAliasTitle = (actor: SceneActorIR) => {
    const clean = actor.alias?.trim().replace(/^@+/, "") ?? "";
    return clean !== "" ? `@${clean}` : actorDisplayTitle(actor, detailMode());
  };

  const roleTagText = (actor: SceneActorIR) =>
    actor.takingOver || actor.state === "taking_over"
      ? "亲自处理"
      : actor.adoptionMode === "readonly_external"
        ? "只读"
        : actor.adoptionMode === "adopted_external"
          ? "已认领"
          : actor.kind === "managed_orche"
            ? "主控"
            : "";

  const renderBreadcrumb = (model: Level1Model) => (
    <View
      testID="scene-subcanvas-breadcrumb"
      role="group"
      accessibilityLabel={`全局画布 › ${subAliasTitle(model.parent)}`}
      class="absolute flex-row items-center rounded-(--radius-full) border"
      onMouseEnter={() => hoveredId.set(null)}
      onTouchStart={(event) => event.stopPropagation()}
      style={{ top: 12, left: 14, zIndex: 20, gap: 5, padding: 4, paddingLeft: 10, backgroundColor: withAlpha(token("chrome-bg"), 0.88), borderColor: token("edge"), boxShadow: floatShadow }}
    >
      <Button
        testID="scene-crumb-global"
        accessibilityLabel="返回全局画布"
        onPress={exitSubCanvas}
        class={`flex-row items-center gap-1 rounded-(--radius-full) border border-edge-strong bg-surface px-2 py-1 hover:bg-surface-hover ${FOCUS_RING}`}
      >
        <DecorativeGlyph glyph="‹" class="text-(length:--text-label) font-semibold text-accent" />
        <Text class="text-(length:--text-label) font-semibold text-accent">返回全局 (Esc)</Text>
      </Button>
      <Text class="text-(length:--text-label) text-ink-dim">全局画布</Text>
      <DecorativeGlyph glyph="›" class="text-(length:--text-label) text-ink-faint" />
      <Text testID="scene-crumb-current" style={{ color: token("accent") }} class="text-(length:--text-label) font-semibold">
        {subAliasTitle(model.parent)}
      </Text>
      {model.parent.duty?.trim() ? (
        <Text style={{ maxWidth: 180, numberOfLines: 1 }} class="text-(length:--text-label) text-ink-faint">{`· ${model.parent.duty.trim()}`}</Text>
      ) : null}
    </View>
  );

  const drawHierarchyBuses = (cx: CanvasRenderingContext2D, model: Level1Model) => {
    cx.save();
    cx.setLineDash([]);
    cx.strokeStyle = token("edge-strong");
    cx.lineWidth = SUB_CANVAS_BUS_STROKE_WIDTH;
    cx.lineCap = "round";
    for (const bus of model.buses) {
      traceRoute(cx, bus.route);
      cx.stroke();
      cx.beginPath();
      cx.fillStyle = token("canvas-bg");
      cx.arc(bus.route.to.x, bus.route.to.y, 4.5, 0, Math.PI * 2);
      cx.fill();
      cx.beginPath();
      cx.fillStyle = token("edge-strong");
      cx.arc(bus.route.to.x, bus.route.to.y, 2.8, 0, Math.PI * 2);
      cx.fill();
    }
    if (model.memory !== null) {
      const { memory, parent } = model.layout;
      const memoryRoute = routeOrthogonalBus({
        id: `level1-memory:${model.parent.id}`,
        fromRect: memory,
        toRect: parent,
        otherNodes: [
          ...Object.entries(model.rects).map(([id, rect]) => ({ id, rect })),
          { id: LEVEL1_MEMORY_OBSTACLE_ID, rect: memory },
          { id: LEVEL1_PORTS_OBSTACLE_ID, rect: model.layout.ports },
        ],
        fromId: LEVEL1_MEMORY_OBSTACLE_ID,
        toId: model.parent.id,
        kind: "hierarchy",
      });
      cx.beginPath();
      cx.strokeStyle = withAlpha(token("edge-strong"), 0.7);
      cx.setLineDash([4, 4]);
      traceRoute(cx, memoryRoute);
      cx.stroke();
      cx.setLineDash([]);
    }
    cx.restore();
  };

  const renderLevel1 = (model: Level1Model) => {
    const { layout, parent } = model;
    const sw = stageWidth();
    const factory = parent.factoryId !== undefined ? ir().factories.find((f) => f.id === parent.factoryId) : undefined;
    const repoLabel = parent.repoDisplayName ?? factory?.repoDisplayName ?? factory?.name ?? "";
    const machine = machineForActor(parent, ir().machines);
    const machineName = bossMachineName(machine.id, machine.rawName || machine.ownerLabel);
    const parentRoleTag = roleTagText(parent);
    const parentAccentBorder = isAttentionActor(parent) ? withAlpha(token("warn"), 0.52) : token("edge-strong");
    const parentAttention = isAttentionActor(parent) || model.children.some(isAttentionActor);
    const parentShowAt =
      routableMentionAlias(parent.alias) !== "" &&
      (hoveredId() === parent.id || selectedId() === parent.id || parentAttention);
    const internalSummary = () => {
      const arcs = model.internalArcs;
      return `kind=smooth_arc; z=${SCENE_CROSS_ZONE_EDGES_Z_INDEX}; stroke=${COLLAB_RESTING_STROKE_WIDTH}; dash=${COLLAB_RESTING_DASH.join(" ")}; dimOpacity=${COLLAB_DIM_ARC_OPACITY}; pairs=${arcs.length}; keys=${arcs.map((m) => m.pairKey).join(",")}`;
    };
    const internalActiveSummary = () => {
      const keys = [...activePairKeys(model.internalArcs)];
      return `stroke=${COLLAB_ACTIVE_STROKE_WIDTH}; color=accent; active=${keys.join(",")}; arrows=${keys.join(",")}; topics=${keys.join(",")}; pulseNode=0; motion=${reduceMotion() ? 0 : 1}`;
    };

    return (
      <View
        testID="scene-subcanvas-stage"
        accessibilityValue={{ text: `sub=${parent.id}; children=${model.children.length}; buses=${model.buses.length}; internal=${model.internalArcs.length}; ports=${model.externalPorts.length}` }}
        class="relative w-full"
        style={{ width: "100%", height: layout.height, zIndex: SCENE_ZONES_GRID_Z_INDEX }}
      >
        <View
          testID="scene-subcanvas-frame"
          class="pointer-events-none absolute"
          style={{
            left: 0,
            top: 4,
            width: "100%",
            height: layout.height - 8,
            borderWidth: 1,
            borderStyle: "dashed",
            borderRadius: 26,
            borderColor: withAlpha(token("ink"), 0.075),
            backgroundColor: withAlpha(token("surface"), 0.24),
            pointerEvents: "none",
            zIndex: 0,
          }}
        >
          <Text
            testID="scene-subcanvas-frame-label"
            style={{ position: "absolute", left: 18, top: 10 }}
            class="text-(length:--text-label) font-medium text-ink-faint"
          >
            {`${subAliasTitle(parent)} 专属子画布 · ${machineName}${repoLabel !== "" ? ` · ${repoLabel}` : ""}`}
          </Text>
        </View>

        <Canvas
          testID="scene-subcanvas-hierarchy-edges"
          accessibilityLabel="父子正交层级总线"
          accessibilityValue={{ text: `kind=orthogonal_bus; radius=${BUS_CORNER_RADIUS}; stroke=${SUB_CANVAS_BUS_STROKE_WIDTH}; color=edge-strong; buses=${model.buses.length}; ids=${model.buses.map((b) => b.childId).join(",")}` }}
          class="pointer-events-none absolute left-0 top-0"
          style={{ width: sw, height: layout.height, pointerEvents: "none", zIndex: SCENE_CROSS_ZONE_EDGES_Z_INDEX }}
          draw={(cx) => drawHierarchyBuses(cx, model)}
        />

        {collabFlow() ? (
          <Canvas
            testID="scene-subcanvas-internal-edges"
            accessibilityLabel="内部协作弧"
            accessibilityValue={{ text: internalSummary() }}
            class="pointer-events-none absolute left-0 top-0"
            style={{ width: sw, height: layout.height, pointerEvents: "none", zIndex: SCENE_CROSS_ZONE_EDGES_Z_INDEX }}
            draw={(cx) => drawRestingCollabArcs(cx, model.internalArcs, { activeKeys: activePairKeys(model.internalArcs), focusId: activeFocusId(), focusAttention: focusAttention(), attentionIds: attentionIds() })}
          />
        ) : null}

        {model.memory !== null ? (
          <View
            testID="scene-subcanvas-memory-slot"
            class="absolute"
            style={{ position: "absolute", left: layout.memory.x, top: layout.memory.y, width: layout.memory.width, zIndex: 2 }}
          >
            <ZoneMemoryCard
              memory={model.memory.memory}
              zoneId={parent.id}
              selected={selectedId() === "memory"}
              detailMode={detailMode()}
              onPress={() => {
                selectedId.set("memory");
                actions().onSelectMemory(model.memory!.memory.factoryId ?? "hub");
              }}
              onRef={() => {}}
              onLayout={() => {}}
            />
          </View>
        ) : null}

        <View
          testID={`scene-actor-${parent.id}`}
          onMouseEnter={() => hoveredId.set(parent.id)}
          onMouseLeave={() => {
            if (hoveredId() === parent.id) hoveredId.set(null);
          }}
          class="w-full gap-1.5 rounded-2xl border px-3 py-2.5"
          style={{
            position: "absolute",
            left: layout.parent.x,
            top: layout.parent.y,
            width: layout.parent.width,
            minHeight: layout.parent.height,
            zIndex: SCENE_ZONES_GRID_Z_INDEX,
            borderWidth: 1,
            borderRadius: 16,
            borderStyle: "solid",
            borderColor: selectedId() === parent.id ? token("accent") : parentAccentBorder,
            backgroundColor: token("surface-raised"),
            boxShadow: [{ x: 0, y: 6, blur: 20, color: "rgba(0,0,0,0.36)" }],
          }}
        >
          <View
            testID={`scene-actor-select-${parent.id}`}
            role="button"
            accessibilityLabel={`查看详情 ${subAliasTitle(parent)}`}
            onPress={() => {
              selectedId.set(parent.id);
              actions().onSelectActor(parent.id);
            }}
            class="w-full gap-1.5"
          >
            <View class="w-full flex-row items-center gap-1.5">
              <View style={{ width: 8, height: 8, borderRadius: 99, backgroundColor: statusDotColor(parent), flexShrink: 0 }} />
              <Text style={{ numberOfLines: 1 }} class="text-(length:--text-ui) min-w-0 flex-1 font-semibold text-ink">{subAliasTitle(parent)}</Text>
              {parentRoleTag !== "" ? (
                <Text style={{ color: token("ink-faint") }} class="text-(length:--text-label) font-semibold">{parentRoleTag}</Text>
              ) : null}
            </View>
            <Text style={{ numberOfLines: 1 }} class="text-(length:--text-label) text-ink-dim">
              {parent.duty?.trim() || bossTaskSummary(parent) || stateLabel(parent)}
            </Text>
            <View class="w-full flex-row items-center justify-between gap-1">
              <Text style={{ numberOfLines: 1 }} class="text-(length:--text-label) text-ink-faint">{`${stateLabel(parent)} · ${machineName}`}</Text>
              {parentShowAt ? (
                <Button
                  testID={`scene-actor-at-${parent.id}`}
                  accessibilityLabel={`填入 ${subAliasTitle(parent)}`}
                  onPress={() => actions().onQuickAtMention?.(parent.id)}
                  class={`rounded-(--radius-full) border border-edge-strong bg-surface px-1.5 py-0.5 ${FOCUS_RING}`}
                >
                  <Text class="text-(length:--text-label) font-semibold text-ink-dim">@他</Text>
                </Button>
              ) : null}
            </View>
          </View>
        </View>

        {model.children.length === 0 ? (
          <View
            testID="scene-subcanvas-empty"
            class="absolute items-center justify-center rounded-(--radius-sm) border border-dashed border-edge-strong"
            style={{ position: "absolute", left: layout.empty.x, top: layout.empty.y, width: layout.empty.width, height: layout.empty.height, zIndex: SCENE_ZONES_GRID_Z_INDEX }}
          >
            <View class="items-center gap-2">
              <Text class="text-(length:--text-label) text-ink-faint">{`当前无下属子进程 · 可向 ${subAliasTitle(parent)} 派活`}</Text>
              <Button
                testID="scene-subcanvas-empty-at"
                accessibilityLabel={`向 ${subAliasTitle(parent)} 派活`}
                onPress={() => actions().onQuickAtMention?.(parent.id)}
                class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-accent bg-surface px-3 py-1 ${FOCUS_RING} hover:bg-surface-hover`}
              >
                <Text class="text-(length:--text-label) font-semibold text-accent">{`向 ${subAliasTitle(parent)} 派活`}</Text>
              </Button>
            </View>
          </View>
        ) : (
          model.children.map((child) => {
            const rect = layout.children[child.id]!;
            const childAttention = isAttentionActor(child);
            const summary = bossTaskSummary(child) || child.duty?.trim() || "";
            return (
              <View
                testID={`scene-actor-${child.id}`}
                onMouseEnter={() => hoveredId.set(child.id)}
                onMouseLeave={() => {
                  if (hoveredId() === child.id) hoveredId.set(null);
                }}
                class="w-full"
                style={{
                  position: "absolute",
                  left: rect.x,
                  top: rect.y,
                  width: rect.width,
                  minHeight: rect.height,
                  zIndex: SCENE_ZONES_GRID_Z_INDEX,
                  borderWidth: 1,
                  borderRadius: 16,
                  borderStyle: isExternalHcActor(child) ? "dashed" : "solid",
                  borderColor: selectedId() === child.id ? token("accent") : childAttention ? withAlpha(token("warn"), 0.52) : token("edge"),
                  backgroundColor: token("surface-raised"),
                  boxShadow: [{ x: 0, y: 4, blur: 14, color: "rgba(0,0,0,0.3)" }],
                }}
              >
                <View
                  testID={`scene-actor-select-${child.id}`}
                  role="button"
                  accessibilityLabel={`查看详情 ${actorDisplayTitle(child, detailMode())}`}
                  onPress={() => {
                    selectedId.set(child.id);
                    actions().onSelectActor(child.id);
                  }}
                  class="w-full gap-1.5 px-3 py-2.5"
                >
                  <View class="w-full flex-row items-center gap-1.5">
                    <View style={{ width: 8, height: 8, borderRadius: 99, backgroundColor: statusDotColor(child), flexShrink: 0 }} />
                    <Text style={{ numberOfLines: 1 }} class="text-(length:--text-ui) min-w-0 flex-1 font-semibold text-ink">
                      {actorDisplayTitle(child, detailMode())}
                    </Text>
                    <Text style={{ color: childAttention ? token("warn") : token("ink-faint") }} class="text-(length:--text-label) font-medium">
                      {stateLabel(child)}
                    </Text>
                  </View>
                  {summary !== "" ? (
                    <Text style={{ numberOfLines: 1 }} class="text-(length:--text-label) text-ink-dim">{summary}</Text>
                  ) : null}
                  <View class="w-full flex-row items-center justify-between gap-1">
                    <Text class="text-(length:--text-label) text-ink-faint">{bossRoleLabel(child.role, false)}</Text>
                    {(hoveredId() === child.id || selectedId() === child.id || childAttention) &&
                    routableMentionAlias(child.alias) !== "" ? (
                      <Button
                        testID={`scene-actor-at-${child.id}`}
                        accessibilityLabel={`填入 @${routableMentionAlias(child.alias)}`}
                        onPress={() => actions().onQuickAtMention?.(child.id)}
                        class={`rounded-(--radius-full) border border-edge-strong bg-surface px-1.5 py-0.5 ${FOCUS_RING}`}
                      >
                        <Text class="text-(length:--text-label) font-semibold text-ink-dim">@他</Text>
                      </Button>
                    ) : null}
                  </View>
                  {detailMode() ? (
                    <View testID={`scene-actor-expert-${child.id}`} class="flex-row flex-wrap items-center gap-1 border-t border-dashed border-edge pt-1">
                      <MonoChip label={child.alias ? `@${child.alias}` : child.id} />
                      <MonoChip label={child.role} />
                      {child.engineProfile ? <MonoChip label={child.engineProfile} /> : null}
                    </View>
                  ) : null}
                </View>
              </View>
            );
          })
        )}

        <View
          testID="scene-external-ports"
          accessibilityLabel="外部协作端口"
          class="absolute flex-col gap-1.5"
          style={{ position: "absolute", left: layout.ports.x, top: layout.ports.y, width: layout.ports.width, zIndex: 4 }}
        >
          <Text testID="scene-external-ports-title" style={{ paddingLeft: 2 }} class="text-(length:--text-label) font-medium text-ink-faint">外部协作端口</Text>
          {model.externalPorts.length === 0 ? (
            <Text testID="scene-external-ports-empty" style={{ paddingLeft: 2 }} class="text-(length:--text-label) text-ink-faint">暂无外部协作往来</Text>
          ) : (
            model.externalPorts.map((port) => {
              const selected = selectedPairKey() === port.pairKey;
              return (
                <Button
                  testID={`scene-ext-port-${port.peer.id}`}
                  accessibilityLabel={`协作往来 ${port.peerLabel} ${port.pair.count} 次`}
                  accessibilityState={{ selected }}
                  onPress={() => {
                    selectedPairKey.set(port.pairKey);
                    selectedId.set(null);
                    actions().onSelectExchange?.(port.pair);
                  }}
                  class={`w-full min-w-0 flex-row items-center justify-between rounded-xl border px-2.5 py-1.5 ${FOCUS_RING}`}
                  style={{
                    borderWidth: 1,
                    borderRadius: 12,
                    borderColor: selected ? token("accent") : token("edge-strong"),
                    backgroundColor: selected ? token("bubble") : token("surface-raised"),
                  }}
                >
                  <Text style={{ color: selected ? token("accent") : token("ink-dim"), numberOfLines: 1 }} class="text-(length:--text-label) min-w-0 flex-1 font-medium">
                    <DecorativeGlyph glyph={port.directionSymbol} />
                    {` ${port.peerLabel}`}
                  </Text>
                  <Text style={{ color: selected ? token("accent") : token("ink") }} class="text-(length:--text-label) font-mono font-semibold">
                    {String(port.pair.count)}
                  </Text>
                </Button>
              );
            })
          )}
        </View>

        {collabFlow() ? (
          <>
            <Canvas
              testID="scene-subcanvas-internal-active"
              accessibilityLabel="内部活跃协作弧"
              accessibilityValue={{ text: internalActiveSummary() }}
              class="pointer-events-none absolute left-0 top-0"
              style={{ width: sw, height: layout.height, pointerEvents: "none", zIndex: 3 }}
              draw={(cx) => drawActiveCollabArcs(cx, model.internalArcs, {
                activeKeys: activePairKeys(model.internalArcs),
                pulseKey: null,
                pulseProgress: 0,
                reduceMotion: reduceMotion(),
              })}
            />
            <View
              testID="scene-subcanvas-internal-pills"
              accessibilityLabel="内部协作计数胶囊层"
              class="pointer-events-none absolute left-0 top-0"
              style={{ width: sw, height: layout.height, pointerEvents: "none", zIndex: 5 }}
            >
              {model.internalArcs.map(renderArcPill)}
            </View>
          </>
        ) : null}
      </View>
    );
  };

  return (
    <View
      testID="scene-dashboard"
      accessibilityValue={{ text: `level=${subModel() !== null ? 1 : 0}; sub=${subCanvasId() ?? ""}; transitionMs=${lastTransitionMs()}; reduceMotion=${reduceMotion() ? 1 : 0}` }}
      class="min-h-0 flex-1 flex-col bg-canvas-bg font-sans"
    >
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
            scheduleLayoutMeasure();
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
          class="pointer-events-none absolute left-0 top-0"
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
            scheduleLayoutMeasure();
          }}
          class="absolute left-0 top-0"
          style={{
            width: worldWidth(),
            minHeight: WORLD_MIN_HEIGHT,
            paddingTop: 58,
            paddingBottom: 72,
            paddingLeft: 44,
            paddingRight: 44,
            opacity: zoomOpacity,
            transform: [
              { translateX: panXAnim },
              { translateY: panYAnim },
              { scale: zoom() },
              { scale: zoomScale },
            ],
            transformOrigin: "0 0",
          }}
        >
          {subModel() !== null ? renderLevel1(subModel()!) : null}
          {subModel() === null && collabFlow() ? (
            <>
              <Canvas
                testID="scene-cross-zone-edges"
                accessibilityLabel="跨空间协作弧"
                accessibilityValue={{ text: collabRestingSummary() }}
                class="pointer-events-none absolute left-0 top-0"
                style={{ width: worldWidth(), height: worldContentHeight(), pointerEvents: "none", zIndex: SCENE_CROSS_ZONE_EDGES_Z_INDEX }}
                draw={(cx) => {
                  drawRestingCollabArcs(cx, arcModels(), { activeKeys: activePairKeySet(), focusId: activeFocusId(), focusAttention: focusAttention(), attentionIds: attentionIds() });
                }}
              />
              <Canvas
                testID="scene-collab-active-edges"
                accessibilityLabel="活跃协作弧与脉冲"
                accessibilityValue={{ text: activeArcSummary() }}
                class="pointer-events-none absolute left-0 top-0"
                style={{ width: worldWidth(), height: worldContentHeight(), pointerEvents: "none", zIndex: 3 }}
                draw={(cx) => {
                  const meta = latestPulseMeta();
                  drawActiveCollabArcs(cx, arcModels(), {
                    activeKeys: activePairKeySet(),
                    pulseKey: meta.active && meta.motion ? (meta.pairKey ?? meta.key) : null,
                    pulseProgress: meta.progress,
                    reduceMotion: !meta.motion,
                    pulseTargetRect:
                      meta.active && meta.motion && meta.targetNodeId !== null
                        ? (cardRects()[meta.targetNodeId] ?? null)
                        : null,
                  });
                }}
              />
              <View
                testID="scene-collab-pills"
                accessibilityLabel="协作计数胶囊层"
                class="pointer-events-none absolute left-0 top-0"
                style={{ width: worldWidth(), height: worldContentHeight(), pointerEvents: "none", zIndex: 5 }}
              >
                {arcModels().map((model) => {
                  const lit = activePairKeySet().has(model.pairKey);
                  const dim = pairAttentionDim(model) || (activeFocusId() !== null && !lit);
                  const sym = model.pair.bidirectional ? "⇄" : "→";
                  return (
                      <View
                        class="pointer-events-none flex-row items-center justify-center"
                        style={{
                          position: "absolute",
                          left: model.labelPoint.x - model.labelWidth / 2,
                          top: model.labelPoint.y - COLLAB_PILL_HEIGHT / 2,
                          width: model.labelWidth,
                          height: COLLAB_PILL_HEIGHT,
                          pointerEvents: "none",
                        }}
                      >
                      <Button
                        testID={collabPillTestID(model.pairKey)}
                        accessibilityLabel={`协作往来 ${model.pair.count} 次`}
                        accessibilityState={{ selected: lit }}
                        accessibilityValue={{ text: lit ? "active" : "resting" }}
                        onMouseEnter={() => hoveredPairKey.set(model.pairKey)}
                        onMouseLeave={() => {
                          if (hoveredPairKey() === model.pairKey) hoveredPairKey.set(null);
                        }}
                        onPress={() => {
                          selectedPairKey.set(model.pairKey);
                          selectedId.set(null);
                          actions().onSelectExchange?.(model.pair);
                        }}
                        class={`flex-row items-center gap-1.5 rounded-(--radius-full) ${FOCUS_RING}`}
                        style={{
                          borderWidth: COLLAB_ISOLATION_RING_PX,
                          borderStyle: "solid",
                          borderColor: token("canvas-bg"),
                          borderRadius: 9999,
                          backgroundColor: lit ? token("bubble") : token("surface"),
                          paddingHorizontal: lit ? 9 : 6,
                          paddingVertical: 1,
                          pointerEvents: "auto",
                          opacity: dim ? 0.14 : 1,
                          boxShadow: [{ x: 0, y: 3, blur: 10, color: "rgba(0,0,0,0.38)" }],
                        }}
                      >
                        <Text
                          style={{ color: lit ? token("accent") : token("ink-dim") }}
                          class="text-(length:--text-label) font-mono font-semibold"
                        >
                          {String(model.pair.count)}
                        </Text>
                        {lit ? (
                          <Text
                            testID={`scene-collab-topic-${collabPillTestID(model.pairKey).slice("scene-collab-pill-".length)}`}
                            style={{ color: token("accent"), maxWidth: model.labelWidth - 34, numberOfLines: 1 }}
                            class="text-(length:--text-label) font-medium"
                          >
                            <DecorativeGlyph glyph={sym} />
                            {` ${collabPairTopic(model.pair)}`}
                          </Text>
                        ) : null}
                      </Button>
                    </View>
                  );
                })}
              </View>
            </>
          ) : null}
          {subModel() === null && orderedZones().length > 0 ? (
            <View
              testID="scene-zones-grid"
              accessibilityLabel={narrow() ? "空间分区 单列" : "空间分区 双列"}
              class={narrow() ? "flex-col items-start" : "flex-row items-start"}
              style={{ gap: narrow() ? 24 : 32, width: "100%", zIndex: SCENE_ZONES_GRID_Z_INDEX }}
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

        {subModel() !== null ? renderBreadcrumb(subModel()!) : null}
        {subModel() === null && !isEmptyProject() ? (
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
            class={`min-h-8 rounded-(--radius-full) border px-2.5 py-1 hover:bg-surface-hover ${FOCUS_RING}`}
            style={{
              backgroundColor: locFilter() === "all" ? withAlpha(token("accent"), 0.1) : token("surface"),
              borderColor: locFilter() === "all" ? withAlpha(token("accent"), 0.42) : token("edge"),
            }}
          >
            <Text
              style={{ color: locFilter() === "all" ? token("accent") : token("ink-dim") }}
              class={`text-(length:--text-label) ${locFilter() === "all" ? "font-semibold" : "font-medium"}`}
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
                class={`min-h-8 rounded-(--radius-full) border px-2.5 py-1 hover:bg-surface-hover ${FOCUS_RING}`}
                style={{
                  backgroundColor: active() ? withAlpha(token("accent"), 0.1) : token("surface"),
                  borderColor: active() ? withAlpha(token("accent"), 0.42) : token("edge"),
                }}
              >
                <Text
                  style={{ color: active() ? token("accent") : token("ink-dim") }}
                  class={`text-(length:--text-label) ${active() ? "font-semibold" : "font-medium"}`}
                >
                  {label}
                </Text>
              </Button>
            );
          })}
        </View>
        ) : null}

        {!isEmptyProject() ? (
        <View
          testID="scene-top-bar-hud"
          role="group"
          accessibilityLabel="画布协作开关"
          class="absolute flex-row flex-wrap items-center justify-end rounded-(--radius-full) border"
          onMouseEnter={() => hoveredId.set(null)}
          onTouchStart={(event) => event.stopPropagation()}
          style={{ top: 12, right: 14, zIndex: 20, gap: 3, padding: 4, backgroundColor: withAlpha(token("chrome-bg"), 0.88), borderColor: token("edge"), boxShadow: floatShadow }}
        >
          <Button
            testID="scene-toggle-collab-flow"
            accessibilityLabel="协作流"
            accessibilityState={{ selected: collabFlow(), pressed: collabFlow() }}
            onPress={toggleCollabFlow}
            class={`min-h-8 rounded-(--radius-full) border px-2.5 py-1 hover:bg-surface-hover ${FOCUS_RING}`}
            style={{
              backgroundColor: collabFlow() ? withAlpha(token("accent"), 0.1) : token("surface"),
              borderColor: collabFlow() ? withAlpha(token("accent"), 0.42) : token("edge"),
            }}
          >
            <Text
              style={{ color: collabFlow() ? token("accent") : token("ink-dim") }}
              class={`text-(length:--text-label) ${collabFlow() ? "font-semibold" : "font-medium"}`}
            >
              协作流
            </Text>
          </Button>
          <Button
            testID="scene-toggle-reduce-motion"
            accessibilityLabel="减弱动效"
            accessibilityState={{ selected: reduceMotion(), pressed: reduceMotion() }}
            onPress={toggleReduceMotion}
            class={`min-h-8 rounded-(--radius-full) border px-2.5 py-1 hover:bg-surface-hover ${FOCUS_RING}`}
            style={{
              backgroundColor: reduceMotion() ? withAlpha(token("accent"), 0.1) : token("surface"),
              borderColor: reduceMotion() ? withAlpha(token("accent"), 0.42) : token("edge"),
            }}
          >
            <Text
              class={`text-(length:--text-label) ${reduceMotion() ? "font-semibold text-accent" : "font-medium text-ink-dim"}`}
            >
              减弱动效
            </Text>
          </Button>
        </View>
        ) : null}

        {subModel() === null && !isEmptyProject() ? (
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
                <Text class="text-(length:--text-label) text-ink-faint">缩略图</Text>
                <Button
                  testID="scene-minimap-collapse"
                  accessibilityLabel="收起缩略图"
                  onPress={() => showMinimap.set(false)}
                  class={`min-h-6 min-w-6 items-center justify-center rounded-(--radius-sm) hover:bg-surface-hover ${FOCUS_RING}`}
                  style={{ width: 24, height: 24 }}
                >
                  <DecorativeGlyph glyph="−" class="text-(length:--text-label) text-ink-faint" />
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
              <Text class="text-(length:--text-label) text-ink-dim">缩略图</Text>
            </Button>
          )}
        </View>
        ) : null}

        {!isEmptyProject() ? (
        <View
          testID="scene-bottom-right-hud"
          class="absolute flex-row flex-wrap items-center justify-end gap-2"
          onMouseEnter={() => hoveredId.set(null)}
          style={{ right: 14, bottom: 14, zIndex: 20, pointerEvents: "box-none" }}
        >
          {hudCompact() ? null : (
            <View
              class="rounded-(--radius-full) border px-2 py-1"
              style={{ backgroundColor: withAlpha(token("chrome-bg"), 0.88), borderColor: token("edge"), boxShadow: floatShadow }}
            >
              <StatusLegend />
            </View>
          )}
          <View
            testID="scene-zoom-controls"
            class="flex-row items-center rounded-(--radius-full) border px-1.5 py-0.5"
            style={{ gap: 3, backgroundColor: withAlpha(token("chrome-bg"), 0.88), borderColor: token("edge"), boxShadow: floatShadow }}
          >
            <Button
              testID="scene-zoom-out"
              accessibilityLabel="缩小"
              onPress={() => stepZoom(-0.12)}
              class={`min-h-6 min-w-6 items-center justify-center rounded-(--radius-full) px-2 py-1 hover:bg-surface-hover ${FOCUS_RING}`}
            >
              <DecorativeGlyph glyph="−" class="text-(length:--text-label) text-ink-dim" />
            </Button>
            <View class="min-w-9 items-center justify-center px-1">
              <Text testID="scene-zoom-readout" class="text-(length:--text-label) font-mono text-ink-dim">{`${Math.round(zoom() * 100)}%`}</Text>
            </View>
            <Button
              testID="scene-zoom-in"
              accessibilityLabel="放大"
              onPress={() => stepZoom(0.12)}
              class={`min-h-6 min-w-6 items-center justify-center rounded-(--radius-full) px-2 py-1 hover:bg-surface-hover ${FOCUS_RING}`}
            >
              <DecorativeGlyph glyph="+" class="text-(length:--text-label) text-ink-dim" />
            </Button>
            <Button
              testID="scene-fit-canvas"
              accessibilityLabel="适配"
              onPress={() => {
                autoFit.set(true);
                fitCanvas();
              }}
              class={`min-h-6 min-w-6 items-center justify-center rounded-(--radius-full) px-2 py-1 hover:bg-surface-hover ${FOCUS_RING}`}
            >
              <Text class="text-(length:--text-label) text-ink-dim">适配</Text>
            </Button>
            <Button
              testID="scene-reset-canvas"
              accessibilityLabel="重置"
              onPress={resetCanvas}
              class={`min-h-6 min-w-6 items-center justify-center rounded-(--radius-full) px-2 py-1 hover:bg-surface-hover ${FOCUS_RING}`}
            >
              <Text class="text-(length:--text-label) text-ink-dim">重置</Text>
            </Button>
          </View>
        </View>
        ) : null}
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

export function visibleZoneExternalActors(
  externalActors: readonly SceneActorIR[],
  expanded: boolean,
): { readonly visible: readonly SceneActorIR[]; readonly hiddenCount: number } {
  if (expanded || externalActors.length <= 3) return { visible: externalActors, hiddenCount: 0 };
  return { visible: externalActors.slice(0, 3), hiddenCount: externalActors.length - 3 };
}

function PlainListCanvas(props: SceneRendererProps) {
  const ir = () => props.ir;
  const events = () => props.events;
  const actions = () => props.actions;
  const detailMode = () => props.detailMode;
  return (
    <Scroll testID="scene-plain-list" class="min-h-0 flex-1 bg-surface font-sans">
      <View class="gap-4 p-4 pb-8">
        <Text class="text-(length:--text-heading) font-semibold text-ink">列表视图</Text>
        <SummaryCard ir={ir()} events={events()} detailMode={detailMode()} assistantName={props.assistantName} />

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
              {detailMode() ? (
                <TableHead testID="scene-plain-expert-col" class="min-w-32 flex-[1.2] p-2">
                  <Text class="text-(length:--text-label) font-semibold text-ink">底层地址</Text>
                </TableHead>
              ) : null}
              {detailMode() ? (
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
            {ir().actors.map((actor) => {
              const machine = machineForActor(actor, ir().machines);
              const elapsed = formatSceneElapsed(actor.createdMs, ir().generatedAtMs);
              return (
                <TableRow testID={`scene-actor-${actor.id}`} class="border-b border-edge">
                  <TableCell class="min-w-32 flex-[1.4] gap-1 p-2">
                    <Text class="text-(length:--text-label) font-semibold text-ink">{actorDisplayTitle(actor, detailMode())}</Text>
                    {detailMode() && actor.modelName ? (
                      <Text class="text-(length:--text-label) text-ink-faint">{`模型 ${actor.modelName}`}</Text>
                    ) : null}
                    {detailMode() && (actor.bundleId || actor.prRef) ? (
                      <Text class="text-(length:--text-label) text-ink-faint">
                        {`bundleId ${actor.bundleId ?? "—"} · prRef ${actor.prRef ?? "—"}`}
                      </Text>
                    ) : null}
                  </TableCell>
                  <TableCell class="min-w-24 flex-[1] p-2">
                    <Text class="text-(length:--text-label) text-ink-dim">{machine.ownerLabel}</Text>
                    {detailMode() ? (
                      <Text class="text-(length:--text-label) text-ink-faint">
                        {machine.endpointHint ? `${machine.rawName} · ${machine.endpointHint}` : machine.rawName}
                      </Text>
                    ) : null}
                  </TableCell>
                  <TableCell class="min-w-20 flex-[0.8] p-2">
                    <Text class="text-(length:--text-label) text-ink-dim">
                      {detailMode() ? `${ROLE_LABELS[actor.role]} (${actor.role})` : ROLE_LABELS[actor.role]}
                    </Text>
                  </TableCell>
                  <TableCell class="min-w-24 flex-[1] p-2">
                    <ActorStatusChip actor={actor} />
                  </TableCell>
                  {detailMode() ? (
                    <TableCell testID={`scene-actor-addr-${actor.id}`} class="min-w-32 flex-[1.2] p-2">
                      <Text class="text-(length:--text-label) text-ink-faint">{actor.address}</Text>
                    </TableCell>
                  ) : null}
                  {detailMode() ? (
                    <TableCell testID={`scene-actor-branch-${actor.id}`} class="min-w-24 flex-[1] p-2">
                      <Text class="text-(length:--text-label) text-ink-faint">{actor.branch ?? "—"}</Text>
                    </TableCell>
                  ) : null}
                  <TableCell class="min-w-24 flex-[0.8] p-2">
                    <Text class="text-(length:--text-label) text-ink-faint">{elapsed}</Text>
                  </TableCell>
                  <TableCell class="min-w-36 flex-[1.6] p-2">
                    <ActorActionButtons actor={actor} actions={actions()} />
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>

        {ir().memories.length > 0 ? (
          <View testID="scene-memory-section" class="gap-2">
            {ir().memories.map((memory, index) => (
              <MemoryCard memory={memory} index={index} actions={actions()} detailMode={detailMode()} />
            ))}
          </View>
        ) : null}

        {ir().decisions.length > 0 ? (
          <View testID="scene-decision-section" class="gap-2">
            <Text class="text-(length:--text-heading) font-semibold text-ink">{`等你拿主意（${ir().decisions.length}）`}</Text>
            {ir().decisions.map((decision) => (
              <DecisionCard decision={decision} actions={actions()} detailMode={detailMode()} />
            ))}
          </View>
        ) : null}

        <StatusLegend />
      </View>
    </Scroll>
  );
}

const FACTORY_DASHBOARD: SceneRenderer = {
  id: "factory-soft-dashboard",
  label: "全局看板",
  Component: FactoryDashboardCanvas,
  render(ir, events, actions, detailMode) {
    return <FactoryDashboardCanvas ir={ir} events={events} actions={actions} detailMode={detailMode} />;
  },
};

const PLAIN_LIST: SceneRenderer = {
  id: "plain-list",
  label: "列表视图",
  Component: PlainListCanvas,
  render(ir, events, actions, detailMode) {
    return <PlainListCanvas ir={ir} events={events} actions={actions} detailMode={detailMode} />;
  },
};

export function SceneRendererSurface(
  props: SceneRendererProps & { readonly rendererId: SceneRendererId },
): JSX.Element {
  return () => {
    const Renderer = sceneRendererById(props.rendererId).Component;
    return (
      <Renderer
        ir={props.ir}
        events={props.events}
        actions={props.actions}
        detailMode={props.detailMode}
        assistantName={props.assistantName}
      />
    );
  };
}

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
