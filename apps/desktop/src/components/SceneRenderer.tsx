import { Scroll, Text, View } from "nsh";
import type { JSX } from "nsh";
import {
  Button,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "nsh/base";
import { bossMachineName, petCueFromSceneEvents } from "../console-state-scene";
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

function elapsedLabel(actor: SceneActorIR, nowMs: number): string {
  if (actor.createdMs === null || !Number.isFinite(actor.createdMs) || nowMs < actor.createdMs) return "—";
  const totalSeconds = Math.floor((nowMs - actor.createdMs) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${String(hours).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`;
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

function ActorExpertLines(props: { readonly actor: SceneActorIR }) {
  const actor = props.actor;
  return (
    <View testID={`scene-actor-expert-${actor.id}`} class="gap-0.5">
      <Text class="text-(length:--text-label) text-ink-faint">{`hc 地址 ${actor.address} · 内部角色 ${actor.role}`}</Text>
      <Text class="text-(length:--text-label) text-ink-faint">
        {`分支 ${actor.branch ?? "—"} · 引擎 ${actor.engineProfile ?? "—"} · 模型 ${actor.modelName ?? "—"}`}
      </Text>
      {actor.bundleId || actor.prRef ? (
        <Text class="text-(length:--text-label) text-ink-faint">
          {`bundleId ${actor.bundleId ?? "—"} · prRef ${actor.prRef ?? "—"}`}
        </Text>
      ) : null}
      {actor.previewUrl ? (
        <Text class="text-(length:--text-label) text-ink-faint">{`预览 ${actor.previewUrl}`}</Text>
      ) : null}
      {actor.statusSummary !== "" ? (
        <Text class="text-(length:--text-label) text-ink-faint">{actor.statusSummary}</Text>
      ) : null}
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

const FACTORY_DASHBOARD: SceneRenderer = {
  id: "factory-soft-dashboard",
  label: "全局看板",
  render(ir, events, actions, detailMode) {
    const zoneIds: string[] = [];
    for (const machine of ir.machines) {
      if (!zoneIds.includes(machine.id)) zoneIds.push(machine.id);
    }
    for (const actor of ir.actors) {
      if (!zoneIds.includes(actor.machineId)) zoneIds.push(actor.machineId);
    }

    return (
      <Scroll testID="scene-dashboard" class="min-h-0 flex-1 bg-surface font-sans">
        <View class="gap-4 p-4 pb-8">
          <View class="gap-1">
            <Text class="text-(length:--text-heading) font-semibold text-ink">全局看板</Text>
            <Text class="text-(length:--text-label) text-ink-faint">只看方向与取舍，细节随时可展开。</Text>
          </View>

          <SummaryCard ir={ir} events={events} detailMode={detailMode} />

          <View class="gap-3">
            {zoneIds.map((zoneId) => {
              const sample = ir.actors.find((actor) => actor.machineId === zoneId);
              const machine = ir.machines.find((item) => item.id === zoneId)
                ?? (sample ? machineForActor(sample, ir.machines) : undefined);
              const ownerLabel = machine?.ownerLabel ?? bossMachineName(zoneId, zoneId);
              const rawName = machine?.rawName ?? zoneId;
              const zoneActors = ir.actors.filter((actor) => actor.machineId === zoneId);
              return (
                <View
                  testID={`scene-zone-${zoneId}`}
                  class="gap-2.5 rounded-(--radius-lg) border border-edge bg-surface p-3"
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-(length:--text-heading) font-semibold text-ink">{ownerLabel}</Text>
                    <Text class="text-(length:--text-label) text-ink-faint">{`${zoneActors.length} 个事项`}</Text>
                  </View>
                  {detailMode ? (
                    <Text class="text-(length:--text-label) text-ink-faint">
                      {machine?.endpointHint ? `${rawName} · ${machine.endpointHint}` : rawName}
                    </Text>
                  ) : null}
                  {zoneActors.length === 0 ? (
                    <Text class="text-(length:--text-label) text-ink-faint">当前没有进行中的事项。</Text>
                  ) : (
                    <View class="gap-2">
                      {zoneActors.map((actor) => (
                        <View
                          testID={`scene-actor-${actor.id}`}
                          class="gap-2 rounded-(--radius-md) border border-edge bg-surface-raised p-3"
                        >
                          <View class="flex-row flex-wrap items-center justify-between gap-2">
                            <Text class="text-(length:--text-copy) font-semibold text-ink">{actor.title}</Text>
                            <ActorStatusChip actor={actor} />
                          </View>
                          <View class="flex-row flex-wrap items-center gap-2">
                            <Text class="text-(length:--text-label) text-ink-dim">{ROLE_LABELS[actor.role]}</Text>
                            <Text class="text-(length:--text-label) text-ink-faint">
                              {elapsedLabel(actor, ir.generatedAtMs) === "—"
                                ? "已耗时 —"
                                : `已耗时 ${elapsedLabel(actor, ir.generatedAtMs)}`}
                            </Text>
                          </View>
                          {detailMode ? <ActorExpertLines actor={actor} /> : null}
                          <ActorActionButtons actor={actor} actions={actions} />
                        </View>
                      ))}
                    </View>
                  )}
                </View>
              );
            })}
          </View>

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
                const elapsed = elapsedLabel(actor, ir.generatedAtMs);
                return (
                  <TableRow testID={`scene-actor-${actor.id}`} class="border-b border-edge">
                    <TableCell class="min-w-32 flex-[1.4] gap-1 p-2">
                      <Text class="text-(length:--text-label) font-semibold text-ink">{actor.title}</Text>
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
