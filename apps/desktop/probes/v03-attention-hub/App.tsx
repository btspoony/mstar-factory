import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh/base";
import { ContextHandoffModal } from "../../src/components/ContextHandoffModal";
import { HubAssistantPanel } from "../../src/components/HubAssistantPanel";
import { HubSettingsView } from "../../src/components/HubSettingsView";
import { ListFallbackView } from "../../src/components/ListFallbackView";
import { NodeInspectorDrawer } from "../../src/components/NodeInspectorDrawer";
import { WorkTemplatesView } from "../../src/components/WorkTemplatesView";
import { sceneRendererById, type SceneRenderActions } from "../../src/components/SceneRenderer";
import type { FactorySceneIR, SceneActorIR, SceneActorRole } from "../../src/components/scene-ir-contract";
import {
  buildProbeContextSegments,
  buildProbePetBubble,
  createProbeStore,
  DEFAULT_CATALOG_TIER,
  DEFAULT_ENGINE_LABEL,
  DEFAULT_MODEL_SUMMARY,
  findMindInClusters,
  findNodeInClusters,
  NAV_TABS,
  QUICK_CHIPS,
  SCENARIOS,
} from "./fixtures";

// Isolated deterministic native visual probe for v0.3 Attention Hub (Layout 3a).
// Covers all 5 locked hub-canvas-p2.html@p2 scenarios (s1-s5) with wide (1360x860)
// and narrow (720x560) viewport toggling. Zero backend, zero fs/process/network.

const probe = createProbeStore();
const windowWidth = signal(1360);
const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-focus";

const isNarrow = () =>
  probe.viewport() === "narrow" || (windowWidth() > 0 && windowWidth() < 900);

const isTightWindow = () => windowWidth() > 0 && windowWidth() <= 760;

const inspectedNode = () =>
  findNodeInClusters(probe.clusters(), probe.selectedNodeId());

const inspectedMind = () => {
  const node = inspectedNode();
  const factoryId = probe.selectedMindFactoryId() ?? node?.factoryId ?? null;
  return findMindInClusters(probe.clusters(), factoryId);
};

const inspectedL2Card = () => {
  const node = inspectedNode();
  if (node === null || node.l2CardId === null) return null;
  return probe.l2Cards().find((card) => card.id === node.l2CardId) ?? null;
};

const pendingL2Cards = () =>
  probe.l2Cards().filter((card) => card.resolvedOptionId === null);

const petBubble = () =>
  buildProbePetBubble(probe.assistantName(), probe.l2Cards(), probe.clusters());

const contextSegments = () => {
  const primaryCluster = probe.clusters()[0];
  const pendingCand = primaryCluster
    ? primaryCluster.mind.candidates.filter((item) => item.status === "pending").length
    : 0;
  return buildProbeContextSegments(
    probe.assistantName(),
    pendingL2Cards().length,
    pendingCand,
    primaryCluster?.mind.rev ?? 0,
    probe.gateEvents().length + probe.userMessages().length,
  );
};

function probeActorRole(node: { readonly kind: "orche" | "worker"; readonly roleLabel: string }): SceneActorRole {
  if (node.kind === "orche") return "orche";
  const label = node.roleLabel.toLowerCase();
  if (label.includes("pm") || label.includes("研发") || label.includes("开发")) return "pm";
  if (label.includes("mgr") || label.includes("管理")) return "mgr";
  return "drt";
}

function probeSceneIr(): FactorySceneIR {
  const clusters = probe.clusters();
  const actors: SceneActorIR[] = [];
  for (const cluster of clusters) {
    for (const lane of cluster.lanes) {
      const all = [lane.orche, ...lane.workers];
      for (const node of all) {
        actors.push({
          id: node.id,
          address: node.addr,
          machineId: cluster.id,
          factoryId: cluster.id,
          ...(node.kind === "worker" ? { parentId: lane.orche.id } : {}),
          kind: node.kind === "orche" ? "managed_orche" : "managed_subagent",
          role: probeActorRole(node),
          title: node.title,
          statusSummary: node.brief || node.statusText,
          state:
            node.status === "attention"
              ? "waiting_decision"
              : node.status === "running"
                ? "working"
                : node.status,
          takingOver: false,
          createdMs: node.createdMs ?? null,
          updatedMs: null,
          branch: node.worktree,
          engineProfile: node.harness,
          modelName: node.model,
          ...(node.previewUrl !== undefined ? { previewUrl: node.previewUrl } : {}),
          hasMStarView: node.hasMStarView,
        });
      }
    }
  }
  return {
    schemaVersion: 1,
    generatedAtMs: Date.now(),
    machines: clusters.map((cluster) => ({
      id: cluster.id,
      ownerLabel: cluster.name,
      rawName: cluster.name,
      kind: cluster.featured ? "local" : "lan",
      status: "connected",
    })),
    factories: clusters.map((cluster) => ({
      id: cluster.id,
      name: cluster.name,
      repoDisplayName: cluster.repoLabel,
      activeActorCount: cluster.activeWorkerCount,
      pendingDecisionCount: cluster.pendingL2Count,
      takingOverCount: 0,
    })),
    actors,
    decisions: [],
    memories: clusters.map((cluster) => ({
      scope: "factory",
      factoryId: cluster.id,
      label: cluster.mind.label,
      rev: cluster.mind.rev,
      rememberedCount: cluster.mind.cognitionCount,
      pendingCount: cluster.mind.candidates.filter((item) => item.status === "pending").length,
      notes: cluster.mind.cognitionNotes,
      candidates: [],
      liveConnected: true,
    })),
    summary: {
      activeFactories: clusters.length,
      runningActors: actors.filter((actor) => actor.state === "working").length,
      externalActors: 0,
      pendingDecisions: probe.l2Cards().filter((card) => card.resolvedOptionId === null).length,
      takingOverActors: 0,
      blockedActors: actors.filter((actor) => actor.state === "blocked").length,
      filteredNoiseCount: probe.gateEvents().length,
    },
  };
}

const PROBE_SCENE_ACTIONS: SceneRenderActions = {
  onSelectActor: (actorId) => probe.openInspector(actorId, "brief"),
  onSelectDecision: (decisionId) => probe.jumpToL2(decisionId),
  onSelectMemory: (factoryId) => probe.openInspector(`mind:${factoryId}`, "mind"),
  onOpenPreview: () => probe.composerStatus.set("预览模式：在线预览请在节点检查器中打开。"),
  onTakeOver: (actorId) => {
    const node = findNodeInClusters(probe.clusters(), actorId);
    if (node !== null) probe.takeoverHerdr(node.addr, node.factoryId, node.id);
  },
  onHandBack: (actorId) => probe.openInspector(actorId, "brief"),
  onJumpDecision: (decisionId) => probe.jumpToL2(decisionId),
};

function renderPrimaryView() {
  const view = probe.activeView();
  if (view === "templates") {
    return (
      <WorkTemplatesView
        snapshot={probe.templateSnapshot()}
        onChangeRoleCard={(id, patch) => probe.updateRoleCard(id, patch)}
        onChangeLeafRole={(role, patch) => probe.updateLeafRole(role, patch)}
        onSave={() => probe.saveTemplates()}
        saveNotice={probe.templateSaveNotice()}
      />
    );
  }
  if (view === "list") {
    return (
      <ListFallbackView
        clusters={probe.clusters()}
        pendingL2Cards={pendingL2Cards()}
        narrow={isNarrow()}
        onInspectNode={(nodeId, mode) => probe.openInspector(nodeId, mode)}
        onTakeover={(address, factoryId, nodeId) =>
          probe.takeoverHerdr(address, factoryId, nodeId)
        }
        onJumpL2={(cardId) => probe.jumpToL2(cardId)}
      />
    );
  }
  if (view === "settings") {
    return (
      <HubSettingsView
        assistantName={probe.assistantName()}
        engineName={DEFAULT_ENGINE_LABEL}
        catalogTier={DEFAULT_CATALOG_TIER}
        modelSummary={DEFAULT_MODEL_SUMMARY}
        onRenameAssistant={(next) => probe.renameAssistant(next)}
        onChangeEngine={() =>
          probe.composerStatus.set("预览模式：驱动引擎切换需连接真实宿主。")
        }
        onOpenModel={() =>
          probe.composerStatus.set("预览模式：模型抽屉需连接真实宿主。")
        }
        onOpenFullSettings={() =>
          probe.composerStatus.set("预览模式：系统与更新设置需连接真实宿主。")
        }
        mindcoreLiveConnected
      />
    );
  }

  return (
    <View class="relative min-h-0 flex-1 flex-row">
      <View class="min-h-0 min-w-0 flex-1 flex-col">
        <View class="min-h-0 flex-1">
          {sceneRendererById("factory-soft-dashboard").render(probeSceneIr(), [], PROBE_SCENE_ACTIONS, false)}
        </View>
        <View class="shrink-0 flex-row items-center justify-between gap-2 border-t border-edge bg-surface-raised px-3 py-1.5">
          <Button
            testID="canvas-pet-bubble"
            accessibilityLabel={petBubble().bubbleText}
            onPress={() => probe.jumpToL2()}
            class="min-h-9 max-w-[320px] flex-row items-center gap-2 rounded-(--radius-md) border border-edge bg-surface px-3 py-1.5"
          >
            {petBubble().badgeCount > 0 ? (
              <View class="min-w-5 items-center justify-center rounded-(--radius-full) bg-warn px-1.5 py-0.5">
                <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                  {String(petBubble().badgeCount)}
                </Text>
              </View>
            ) : null}
            <Text class="text-(length:--text-label) font-semibold text-ink">{petBubble().bubbleText}</Text>
          </Button>
        </View>
      </View>
      {probe.inspectorOpen() ? (
        <View
          class={
            isNarrow()
              ? "absolute left-0 right-0 top-0 bottom-0 items-end bg-surface"
              : "h-full w-[400px] shrink-0"
          }
        >
          <NodeInspectorDrawer
            open={probe.inspectorOpen()}
            mode={probe.inspectorMode()}
            node={inspectedNode()}
            mind={inspectedMind()}
            l2Card={inspectedL2Card()}
            actionNotice={probe.inspectorActionNotice()}
            onChangeMode={(mode) => probe.setInspectorMode(mode)}
            onClose={() => probe.closeInspector()}
            onOpenMStarView={(node) => probe.openMStarView(node)}
            onTakeoverHerdr={(node) =>
              probe.takeoverHerdr(node.addr, node.factoryId, node.id)
            }
            onSelectL2Option={(cardId, optionId) =>
              probe.selectL2Option(cardId, optionId)
            }
            onConfirmL2={(cardId) => probe.confirmL2(cardId)}
            onReviewCandidate={(factoryId, candidateId, action) =>
              probe.reviewCandidate(factoryId, candidateId, action)
            }
            onAbsorbAll={(factoryId) => probe.absorbAllCandidates(factoryId)}
          />
        </View>
      ) : null}
    </View>
  );
}

function renderAssistantPanel() {
  return (
    <HubAssistantPanel
      assistantName={probe.assistantName()}
      engineLabel={DEFAULT_ENGINE_LABEL}
      gateEvents={probe.gateEvents()}
      l1Messages={probe.l1Messages()}
      l2Cards={probe.l2Cards()}
      userMessages={probe.userMessages()}
      draft={probe.hubDraft()}
      composerStatus={probe.composerStatus()}
      highlightedL2Id={probe.highlightedL2Id()}
      quickChips={QUICK_CHIPS}
      onRename={(next) => probe.renameAssistant(next)}
      onOpenSettings={() => probe.setActiveView("settings")}
      onOpenContextModal={() => probe.contextModalOpen.set(true)}
      onSelectL2Option={(cardId, optionId) =>
        probe.selectL2Option(cardId, optionId)
      }
      onConfirmL2={(cardId) => probe.confirmL2(cardId)}
      onJumpNode={(nodeId) => probe.openInspector(nodeId, "brief")}
      onChangeDraft={(text) => probe.hubDraft.set(text)}
      onSend={() => probe.sendMessage()}
      onQuickChip={(chip) => probe.hubDraft.set(chip)}
    />
  );
}

function Probe() {
  return (
    <View
      testID="v03-probe-root"
      onLayout={(event) => {
        const nextWidth = event.bounds.size.width;
        if (Number.isFinite(nextWidth) && nextWidth > 0) {
          windowWidth.set(nextWidth);
        }
      }}
      class="relative h-full w-full flex-col bg-surface font-sans text-ink"
    >
      {/* Main shell frame — shrinks cleanly to 720x560 when narrow toggle is active on a wide window */}
      <View class="min-h-0 flex-1 items-center justify-center bg-surface">
        <View
          testID="v03-shell-frame"
          class={
            isNarrow() && !isTightWindow()
              ? "h-[560px] w-[720px] flex-col overflow-hidden rounded-(--radius-lg) border border-edge-strong bg-surface"
              : "h-full w-full flex-col bg-surface"
          }
        >
          {/* Layout 3a Top Bar */}
          <View
            testID="v3-topbar"
            class="flex-row flex-wrap items-center justify-between gap-2 border-b border-edge bg-surface-raised px-3 py-2"
          >
            <View class="flex-row flex-wrap items-center gap-2">
              <View class="flex-row items-center gap-2">
                <View class="h-7 w-7 items-center justify-center rounded-(--radius-sm) bg-accent">
                  <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                    M★
                  </Text>
                </View>
                <Text
                  role="header"
                  class="text-(length:--text-heading) font-semibold text-ink"
                >
                  Mstar Factory · 注意力总控台
                </Text>
              </View>

              <View class="flex-row flex-wrap items-center gap-1">
                {NAV_TABS.map((tab) => {
                  const isActive = () =>
                    probe.activeView() === tab.id &&
                    !(isNarrow() && probe.hubOpen());
                  return (
                    <Button
                      testID={`nav-tab-${tab.id}`}
                      role="tab"
                      accessibilityState={{ selected: isActive() }}
                      onPress={() => probe.setActiveView(tab.id)}
                      class={`min-h-8 items-center justify-center rounded-(--radius-full) border px-2.5 py-1 ${FOCUS_RING} ${
                        isActive()
                          ? "border-accent bg-bubble"
                          : "border-edge bg-surface"
                      }`}
                    >
                      <Text
                        class={`text-(length:--text-label) ${
                          isActive()
                            ? "font-semibold text-accent"
                            : "text-ink-dim"
                        }`}
                      >
                        {tab.label}
                      </Text>
                    </Button>
                  );
                })}
              </View>
            </View>

            <View class="flex-row flex-wrap items-center gap-1.5">
              <View class="rounded-(--radius-full) border border-edge bg-surface px-2.5 py-1">
                <Text class="text-(length:--text-label) text-ink-dim">
                  {DEFAULT_MODEL_SUMMARY}
                </Text>
              </View>
              <Button
                testID="toggle-hub-btn"
                accessibilityLabel={
                  probe.hubOpen()
                    ? `收起 ${probe.assistantName()}`
                    : `展开 ${probe.assistantName()}`
                }
                onPress={() => probe.toggleHub()}
                class={`min-h-8 items-center justify-center rounded-(--radius-sm) border px-2.5 py-1 ${FOCUS_RING} ${
                  probe.hubOpen()
                    ? "border-accent bg-bubble"
                    : "border-edge-strong bg-surface"
                }`}
              >
                <Text
                  class={`text-(length:--text-label) font-semibold ${
                    probe.hubOpen() ? "text-accent" : "text-ink"
                  }`}
                >
                  {probe.hubOpen()
                    ? `收起 ${probe.assistantName()}`
                    : `展开 ${probe.assistantName()}`}
                </Text>
              </Button>
            </View>
          </View>

          {/* Narrow Mode Banner */}
          {isNarrow() ? (
            <View
              testID="narrow-banner"
              class="border-b border-edge bg-bubble px-3 py-1.5"
            >
              <Text class="text-(length:--text-label) text-accent">
                窄屏模式：已平滑折叠为单主区，可切换画布 / 模板 / 清单 / 设置 / 总助理。
              </Text>
            </View>
          ) : null}

          {/* Responsive Layout 3a Body */}
          {isNarrow() ? (
            <View class="min-h-0 flex-1 flex-col">
              {probe.hubOpen() ? (
                <View class="min-h-0 flex-1">{renderAssistantPanel()}</View>
              ) : (
                <View class="min-h-0 flex-1">{renderPrimaryView()}</View>
              )}
            </View>
          ) : (
            <View class="min-h-0 flex-1 flex-row">
              <View class="min-h-0 min-w-0 flex-1 flex-col">
                {renderPrimaryView()}
              </View>
              {probe.hubOpen() ? (
                <View class="h-full w-[388px] shrink-0">
                  {renderAssistantPanel()}
                </View>
              ) : null}
            </View>
          )}
        </View>
      </View>

      {/* Compact Probe Scenario Switcher Bar */}
      <View
        testID="probe-scenario-bar"
        class="flex-row flex-wrap items-center justify-between gap-2 border-t border-edge bg-surface-raised px-3 py-1.5"
      >
        <View class="flex-row flex-wrap items-center gap-1">
          <Text class="text-(length:--text-label) text-ink-faint">场景</Text>
          {SCENARIOS.map((item) => {
            const active = () => probe.scenario() === item.id;
            return (
              <Button
                testID={`scenario-${item.id}`}
                selected={active()}
                onPress={() => probe.applyScenario(item.id)}
                class={`min-h-7 rounded-(--radius-sm) border px-2 py-0.5 ${FOCUS_RING} ${
                  active()
                    ? "border-accent bg-bubble"
                    : "border-edge bg-surface"
                }`}
              >
                <Text
                  class={`text-(length:--text-label) ${
                    active() ? "font-semibold text-accent" : "text-ink-dim"
                  }`}
                >
                  {item.label}
                </Text>
              </Button>
            );
          })}
        </View>

        <View class="flex-row items-center gap-1">
          <Text class="text-(length:--text-label) text-ink-faint">视口</Text>
          <Button
            testID="viewport-wide"
            selected={probe.viewport() === "wide"}
            onPress={() => probe.setViewport("wide")}
            class={`min-h-7 rounded-(--radius-sm) border px-2 py-0.5 ${FOCUS_RING} ${
              probe.viewport() === "wide"
                ? "border-accent bg-bubble"
                : "border-edge bg-surface"
            }`}
          >
            <Text
              class={`text-(length:--text-label) ${
                probe.viewport() === "wide"
                  ? "font-semibold text-accent"
                  : "text-ink-dim"
              }`}
            >
              1360×860
            </Text>
          </Button>
          <Button
            testID="viewport-narrow"
            selected={probe.viewport() === "narrow"}
            onPress={() => probe.setViewport("narrow")}
            class={`min-h-7 rounded-(--radius-sm) border px-2 py-0.5 ${FOCUS_RING} ${
              probe.viewport() === "narrow"
                ? "border-accent bg-bubble"
                : "border-edge bg-surface"
            }`}
          >
            <Text
              class={`text-(length:--text-label) ${
                probe.viewport() === "narrow"
                  ? "font-semibold text-accent"
                  : "text-ink-dim"
              }`}
            >
              720×560
            </Text>
          </Button>
        </View>
      </View>

      <ContextHandoffModal
        open={probe.contextModalOpen()}
        assistantName={probe.assistantName()}
        segments={contextSegments()}
        onClose={() => probe.contextModalOpen.set(false)}
      />
    </View>
  );
}

mount(() => (
  <Window
    id="v03-probe"
    title="晨星工厂 · v0.3 Attention Hub 预览"
    defaultSize={{ width: 1360, height: 860 }}
    minSize={{ width: 720, height: 560 }}
  >
    <Probe />
  </Window>
));
