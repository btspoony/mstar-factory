import { Scroll, Text, View, effect, signal, untracked, type Accessor } from "nsh";
import { Button, Input } from "nsh/base";
import type { Factory } from "../../../../packages/node/src/domain/factory.ts";
import type { FactoryId } from "../../../../packages/node/src/domain/ids.ts";
import type { ConversationSnapshot } from "../../../../packages/hub/src/foreman-conversation.ts";
import type { ForemanAlarm } from "../../../../packages/hub/src/foreman-alarms.ts";
import type {
  ExternalBrainModel,
  ExternalBrainModelCatalog,
  ExternalBrainModelPreference,
} from "../../../../packages/hub/src/external-brain-port.ts";
import {
  acknowledgeDecision,
  applyDecisionReceipt,
  applyMessageReceipt,
  captureDecision,
  captureMessage,
  createForemanState,
  displayName,
  factoryById,
  readOnlyReason,
  selectDecisionOption,
  selectFactory,
  sessionOf,
  updateMessageDraft,
  type ForemanState,
} from "../foreman-presentation";
import type { LoginState } from "../login";
import type { HubUpdaterProps } from "../readiness";
import type { SingleProcessHub } from "../single-process-hub";
import {
  modelDrawerState,
  type CatalogTier,
  type ModelDrawerViewState,
} from "../model-catalog";
import {
  buildForemanState,
  formatClockTime,
  frameActivity,
  type ConsoleActivityRow,
} from "../console-state";
import type { AgentsHubEngineClient } from "../agents-hub-engine";
import { AGENT_CATALOG } from "../agents-hub-catalog";
import { EngineSwitcher } from "./EngineSwitcher";
import { FactoryScene } from "./FactoryScene";
import { ModelDrawer } from "./ModelDrawer";
import { ReadinessHull } from "./ReadinessHull";
import { RepoMountPanel } from "./RepoMountPanel";
import { WorkerPanel } from "./WorkerPanel";
import { SoftActivity } from "./SoftActivity";
import { SoftAttentionQueue } from "./SoftAttentionQueue";
import { SoftComposer } from "./SoftComposer";
import { SoftDecisionPrompt } from "./SoftDecisionPrompt";
import { SoftStatusPill } from "./SoftStatusPill";

/**
 * ForemanConsole props:
 * `hub` is the live SingleProcessHub (null while mounting or after setup ends);
 * `engineName` is the official driving-engine display name; `modelSummary` is
 * the top model capsule line; `settingsOpen`/`onToggleSettings` switch to the
 * ReadinessHull settings branch; `catalogTier`/`modelSelection`/`onSelectModel`
 * drive the model drawer opened from the capsule or the settings model entry;
 * `login`/`updater`/`onToggleLogin`/`onChangeEngine`/`onMeasureContent` forward
 * the shell's settings dependencies.
 */
export interface ForemanConsoleProps {
  readonly hub: SingleProcessHub | null;
  readonly engineName: string;
  readonly modelSummary: string;
  readonly settingsOpen: Accessor<boolean>;
  readonly onToggleSettings: () => void;
  readonly catalogTier: CatalogTier;
  readonly modelSelection: ExternalBrainModelPreference | null;
  readonly onSelectModel: (pref: ExternalBrainModelPreference | null) => void;
  readonly login: Accessor<LoginState>;
  readonly onToggleLogin: () => void;
  readonly updater: HubUpdaterProps;
  readonly onChangeEngine: () => void;
  readonly onMeasureContent?: (height: number) => void;
  readonly engineAlert?: string | null;
  readonly engineSwitcherOpen?: Accessor<boolean>;
  readonly onOpenEngineSwitcher?: () => void;
  readonly onCancelEngineSwitcher?: () => void;
  readonly onApplyEngine?: (entry: string) => void;
  readonly engineSwitcherClient?: AgentsHubEngineClient;
}

function refusalText(code: string): string {
  switch (code) {
    case "busy":
      return "工厂正在处理上一条消息，请稍后再试";
    case "unmeasurable":
      return "内容无法读取，请重新输入";
    case "over-bound":
      return "内容超出长度限制，请精简后再试";
    case "unavailable":
      return "会话暂不可用，请稍后再试";
    case "latched":
      return "会话已锁定，请先处理告警";
    case "hub-stopping":
      return "正在停止当前任务，请稍后再试";
    default:
      return code;
  }
}

export function ForemanConsole(props: ForemanConsoleProps) {
  const factories = signal<readonly Factory[]>([]);
  const conversations = signal<Readonly<Record<string, ConversationSnapshot>>>({});
  const alarms = signal<readonly ForemanAlarm[]>([]);
  const activityRows = signal<Readonly<Record<string, readonly ConsoleActivityRow[]>>>({});
  const workingIds = signal<ReadonlySet<string>>(new Set());
  const streamingText = signal<Readonly<Record<string, string>>>({});
  const foreman = signal<ForemanState>(createForemanState([]));
  const activityOpen = signal<Readonly<Record<string, boolean>>>({});
  const filtered = signal(false);
  const creating = signal(false);
  const newName = signal("");
  const createFailed = signal(false);
  const hubReady = signal(false);
  const hubFailed = signal(false);
  const modelOpen = signal(false);
  const repoOpen = signal(false);
  const workerOpen = signal(false);
  const drawerView = signal<ModelDrawerViewState>(
    modelDrawerState({
      tier: props.catalogTier,
      catalog: null,
      selected: props.modelSelection,
      sessionOpen: false,
      advertised: [],
      current: null,
      loading: props.catalogTier === "catalog",
    }),
  );
  let modelLoadSeq = 0;

  const rebuild = (nextWorking?: ReadonlySet<string>): void => {
    untracked(() => {
      const built = buildForemanState({
        factories: factories(),
        conversations: conversations(),
        alarms: alarms(),
        workingFactoryIds: nextWorking ?? workingIds(),
        activity: activityRows(),
      });
      const prev = foreman();
      const keepSelection =
        prev.selectedFactoryId !== null &&
        built.factories.some((factory) => factory.factoryId === prev.selectedFactoryId);
      foreman.set({
        ...built,
        sessions: prev.sessions,
        selectedFactoryId: keepSelection ? prev.selectedFactoryId : built.selectedFactoryId,
      });
    });
  };

  const loadSnapshot = async (hub: SingleProcessHub, stale: () => boolean): Promise<void> => {
    const nextFactories = hub.listFactories();
    const nextAlarms = hub.listAlarms();
    const nextConversations: Record<string, ConversationSnapshot> = {};
    await Promise.all(
      nextFactories.map(async (factory) => {
        const snapshot = await hub.readConversation(factory.id);
        if (snapshot !== null) nextConversations[factory.id] = snapshot;
      }),
    );
    if (stale() || props.hub !== hub) return;
    untracked(() => {
      factories.set(nextFactories);
      alarms.set(nextAlarms);
      conversations.set(nextConversations);
      rebuild();
    });
  };

  effect(() => {
    const hub = props.hub;
    untracked(() => {
      streamingText.set({});
      activityRows.set({});
      activityOpen.set({});
      hubReady.set(false);
      hubFailed.set(false);
    });
    if (hub === null) {
      untracked(() => {
        factories.set([]);
        conversations.set({});
        alarms.set([]);
        workingIds.set(new Set());
        rebuild(new Set());
      });
      const timer = setTimeout(() => hubFailed.set(true), 5000);
      return () => clearTimeout(timer);
    }
    let stale = false;
    const isStale = () => stale;
    void hub
      .whenReady()
      .then(() => {
        if (stale) return;
        untracked(() => hubReady.set(true));
        rebuild();
        return loadSnapshot(hub, isStale);
      })
      .catch(() => {
        if (stale) return;
        untracked(() => hubFailed.set(true));
      });

    const off = hub.bus.onAny((event) => {
      if (stale) return;
      if (event.type === "foreman.frame") {
        const { factoryId, frame } = event;
        untracked(() => {
          if (frame.kind === "text") {
            const current = streamingText();
            streamingText.set({
              ...current,
              [factoryId]: (current[factoryId] ?? "") + frame.text,
            });
          } else {
            const row = frameActivity(frame, formatClockTime(Date.now()));
            const current = activityRows();
            activityRows.set({
              ...current,
              [factoryId]: [...(current[factoryId] ?? []), row],
            });
            rebuild();
          }
        });
        return;
      }
      if (event.type === "foreman.alarm") {
        void loadSnapshot(hub, isStale);
        return;
      }
      if (event.type === "foreman.turn") {
        untracked(() => {
          const nextWorking = new Set(workingIds());
          nextWorking.delete(event.factoryId);
          workingIds.set(nextWorking);
          const nextDrafts = { ...streamingText() };
          delete nextDrafts[event.factoryId];
          streamingText.set(nextDrafts);
          rebuild();
        });
        void loadSnapshot(hub, isStale);
        return;
      }
      if (event.type === "foreman.episode") {
        const factoryId = event.event.factoryId;
        untracked(() => {
          const nextWorking = new Set(workingIds());
          nextWorking.delete(factoryId);
          workingIds.set(nextWorking);
        });
        void loadSnapshot(hub, isStale).then(() => {
          if (stale) return;
          untracked(() => {
            const nextDrafts = { ...streamingText() };
            delete nextDrafts[factoryId];
            streamingText.set(nextDrafts);
          });
        });
      }
    });

    return () => {
      stale = true;
      off();
    };
  });

  effect(() => {
    if (!props.settingsOpen()) props.onMeasureContent?.(560);
  });

  const selected = () => {
    const state = foreman();
    return factoryById(state, state.selectedFactoryId);
  };
  const label = () => {
    const factory = selected();
    return factory === null ? null : displayName(factory, foreman().factories);
  };
  const session = () => {
    const factory = selected();
    return factory === null ? null : sessionOf(foreman(), factory.factoryId);
  };
  const entries = () => {
    const factory = selected();
    return factory === null ? [] : (conversations()[factory.factoryId]?.entries ?? []);
  };
  const streamingDraft = () => {
    const factory = selected();
    return factory === null ? "" : (streamingText()[factory.factoryId] ?? "");
  };
  const isWorking = () => {
    const factory = selected();
    if (factory === null) return false;
    return (
      workingIds().has(factory.factoryId) ||
      session()?.pendingMessage != null ||
      conversations()[factory.factoryId]?.turn.inFlight === true
    );
  };

  const openModelDrawer = (): void => {
    const request = ++modelLoadSeq;
    repoOpen.set(false);
    workerOpen.set(false);
    modelOpen.set(true);
    const hub = props.hub;
    const tier = props.catalogTier;
    const selectedModel = props.modelSelection;
    const factoryId = untracked(() => selected()?.factoryId ?? null);
    drawerView.set(
      modelDrawerState({
        tier,
        catalog: null,
        selected: selectedModel,
        sessionOpen: false,
        advertised: [],
        current: null,
        loading: tier === "catalog",
        error: null,
      }),
    );
    void (async () => {
      let catalog: ExternalBrainModelCatalog | null = null;
      let catalogError: string | null = null;
      let sessionOpen = false;
      let advertised: readonly ExternalBrainModel[] = [];
      let current: ExternalBrainModel | null = null;
      if (tier === "catalog" || tier === "default_only") {
        if (hub !== null) {
          const result = await hub.listModels();
          if (result.ok) catalog = result.value;
          else if (tier === "catalog") catalogError = "暂时无法读取模型目录";
        } else if (tier === "catalog") {
          catalogError = "暂时无法读取模型目录";
        }
      } else if (tier === "session_advertised" && factoryId !== null && hub !== null) {
        const [advertisedResult, currentResult] = await Promise.all([
          hub.advertisedModels(factoryId as FactoryId),
          hub.currentModel(factoryId as FactoryId),
        ]);
        if (advertisedResult.ok) {
          sessionOpen = true;
          advertised = advertisedResult.value;
          current = currentResult.ok ? currentResult.value : null;
        }
      }
      if (request !== modelLoadSeq) return;
      drawerView.set(
        modelDrawerState({
          tier,
          catalog,
          selected: selectedModel,
          sessionOpen,
          advertised,
          current,
          loading: false,
          error: catalogError,
        }),
      );
    })();
  };

  const closeModelDrawer = (): void => {
    modelLoadSeq += 1;
    modelOpen.set(false);
  };

  const globalAlarms = () =>
    alarms().filter((alarm) => alarm.factoryId === null && alarm.acknowledgedAt === null);

  const acknowledgeGlobalAlarm = async (alarmId: string): Promise<void> => {
    const hub = props.hub;
    if (hub === null) return;
    hub.acknowledgeAlarm(alarmId);
    if (props.hub !== hub) return;
    await loadSnapshot(hub, () => false);
  };

  const editMessage = (text: string): void => {
    const factoryId = untracked(() => selected()?.factoryId ?? null);
    if (factoryId !== null) foreman.set(updateMessageDraft(foreman(), factoryId, text));
  };

  const sendMessage = async (factoryId: string): Promise<void> => {
    const hub = props.hub;
    if (hub === null) return;
    const captured = captureMessage(untracked(() => foreman()), factoryId);
    foreman.set(captured.state);
    const command = captured.command;
    if (command === null || command.kind !== "message") return;
    untracked(() => {
      const nextWorking = new Set(workingIds());
      nextWorking.add(command.factoryId);
      workingIds.set(nextWorking);
      const nextDrafts = { ...streamingText() };
      delete nextDrafts[command.factoryId];
      streamingText.set(nextDrafts);
      rebuild(nextWorking);
    });
    const clearWorking = (): void => {
      untracked(() => {
        const nextWorking = new Set(workingIds());
        nextWorking.delete(command.factoryId);
        workingIds.set(nextWorking);
        const nextDrafts = { ...streamingText() };
        delete nextDrafts[command.factoryId];
        streamingText.set(nextDrafts);
        rebuild(nextWorking);
      });
    };
    try {
      const admission = await hub.sendMessage(command.factoryId as FactoryId, command.text);
      if (props.hub !== hub) {
        clearWorking();
        return;
      }
      if (admission.status === "admitted" || admission.status === "duplicate") {
        foreman.set(
          applyMessageReceipt(foreman(), {
            factoryId: command.factoryId,
            text: command.text,
            attemptId: command.attemptId,
            kind: "delivered",
          }).state,
        );
      } else {
        clearWorking();
        foreman.set(
          applyMessageReceipt(foreman(), {
            factoryId: command.factoryId,
            text: command.text,
            attemptId: command.attemptId,
            kind: "refused",
            reason: refusalText(admission.status === "busy" ? "busy" : admission.reason),
          }).state,
        );
      }
      await loadSnapshot(hub, () => false);
    } catch {
      clearWorking();
      if (props.hub !== hub) return;
      foreman.set(
        applyMessageReceipt(foreman(), {
          factoryId: command.factoryId,
          text: command.text,
          attemptId: command.attemptId,
          kind: "refused",
          reason: "发送未完成，请稍后重试",
        }).state,
      );
    }
  };

  const cancelTurn = async (factoryId: string): Promise<void> => {
    const hub = props.hub;
    if (hub === null) return;
    await hub.cancelTurn(factoryId as FactoryId);
    if (props.hub !== hub) return;
    untracked(() => {
      const nextWorking = new Set(workingIds());
      nextWorking.delete(factoryId);
      workingIds.set(nextWorking);
      const nextDrafts = { ...streamingText() };
      delete nextDrafts[factoryId];
      streamingText.set(nextDrafts);
      rebuild(nextWorking);
    });
    await loadSnapshot(hub, () => false);
  };

  const confirmDecision = async (factoryId: string): Promise<void> => {
    const hub = props.hub;
    if (hub === null) return;
    const captured = captureDecision(untracked(() => foreman()), factoryId);
    foreman.set(captured.state);
    const command = captured.command;
    if (command === null || command.kind !== "decision" || command.optionId !== "acknowledge") return;
    const ok = await hub.acknowledgeAlarm(command.decisionId);
    if (props.hub !== hub) return;
    foreman.set(
      applyDecisionReceipt(foreman(), {
        factoryId: command.factoryId,
        decisionId: command.decisionId,
        turnId: command.turnId,
        attemptId: command.attemptId,
        kind: ok ? "confirmed" : "refused",
        reason: ok ? undefined : "暂时无法确认，请稍后重试",
      }).state,
    );
    if (ok) {
      foreman.set(
        updateMessageDraft(foreman(), command.factoryId, sessionOf(foreman(), command.factoryId).messageDraft),
      );
    }
    await loadSnapshot(hub, () => false);
  };

  const createNewFactory = async (): Promise<void> => {
    const hub = props.hub;
    const name = newName().trim();
    if (name === "") return;
    if (hub === null) {
      createFailed.set(true);
      return;
    }
    const created = await hub.createFactory(name);
    if (props.hub !== hub) return;
    if (created === null) {
      createFailed.set(true);
      return;
    }
    await loadSnapshot(hub, () => false);
    if (props.hub !== hub) return;
    foreman.set(selectFactory(foreman(), created.id));
    newName.set("");
    creating.set(false);
    createFailed.set(false);
    filtered.set(false);
  };

  return (
    <View
      testID="foreman-console"
      class="relative h-full w-full flex-col bg-surface font-sans text-(length:--text-copy) text-ink"
    >
      {props.engineAlert != null ? (
        <View
          testID="engine-alert"
          class="flex-row items-center gap-2 border-b border-edge bg-surface-raised px-3 py-2"
        >
          <Text class="min-w-0 flex-1 text-(length:--text-label) text-warn">{props.engineAlert}</Text>
          <Button
            testID="engine-alert-settings"
            accessibilityLabel="打开设置处理驱动引擎"
            onPress={props.onToggleSettings}
            class="min-h-9 shrink-0 items-center justify-center rounded-(--radius-sm) border border-edge-strong px-3 py-1 focus-visible:ring-2 focus-visible:ring-focus"
          >
            <Text class="text-(length:--text-label) font-semibold text-ink">打开设置</Text>
          </Button>
        </View>
      ) : null}
      {props.hub === null || !hubReady() ? (
        <View testID="hub-connecting" class="flex-1 items-center justify-center bg-surface px-6">
          {hubFailed() ? (
            <Text testID="factory-error" class="text-(length:--text-copy) text-warn">
              暂时无法保存工厂，请稍后重试。
            </Text>
          ) : (
            <Text class="text-(length:--text-copy) text-ink-dim">正在连接驱动引擎…</Text>
          )}
        </View>
      ) : props.settingsOpen() ? (
        <ReadinessHull
          login={props.login}
          updater={props.updater}
          onToggleLogin={props.onToggleLogin}
          settingsOpen={() => true}
          onToggleSettings={props.onToggleSettings}
          engineName={props.engineName}
          onChangeEngine={props.onChangeEngine}
          onOpenEngineSwitcher={props.onOpenEngineSwitcher ?? props.onChangeEngine}
          onMeasureContent={props.onMeasureContent}
          modelSummary={props.modelSummary}
          onOpenModel={openModelDrawer}
        />
      ) : (
        <View class="flex-1 flex-row">
          <View class="w-[208px] flex-col border-r border-edge bg-surface-raised">
            <View class="h-[82px] shrink-0 overflow-hidden">
              <FactoryScene stage={2} lit={foreman().factories.length > 0} />
            </View>
            <View class="px-2 pt-2">
              <Button
                testID="new-factory"
                accessibilityLabel="+ 新建工厂"
                onPress={() => {
                  newName.set("");
                  createFailed.set(false);
                  creating.set(!creating());
                }}
                class="min-h-9 w-full items-center justify-center rounded-(--radius-sm) border border-edge-strong px-2 py-1 focus-visible:ring-2 focus-visible:ring-focus"
              >
                <Text class="text-(length:--text-label) font-semibold text-ink">+ 新建工厂</Text>
              </Button>
            </View>
            {creating() ? (
              <View class="gap-2 px-2 pt-2">
                <Input
                  testID="new-factory-input"
                  accessibilityLabel="新工厂名称"
                  maxLength={80}
                  value={newName()}
                  placeholder="输入工厂名称"
                  onChange={(event) => newName.set(event.value)}
                  onSubmit={() => void createNewFactory()}
                  class="min-h-9 w-full rounded-(--radius-sm) border border-edge-strong bg-surface px-2 py-1 text-(length:--text-copy) text-ink focus-visible:ring-2 focus-visible:ring-focus"
                />
                {createFailed() ? (
                  <Text testID="factory-error" class="text-(length:--text-label) text-warn">
                    暂时无法保存工厂，请稍后重试。
                  </Text>
                ) : null}
                <View class="flex-row gap-1">
                  <Button
                    testID="new-factory-create"
                    disabled={newName().trim() === ""}
                    onPress={() => void createNewFactory()}
                    class="min-h-8 flex-1 items-center justify-center rounded-(--radius-sm) bg-accent px-2 py-1 focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-40"
                  >
                    <Text class="text-(length:--text-label) font-semibold text-primary-ink">创建并进入</Text>
                  </Button>
                  <Button
                    testID="new-factory-cancel"
                    onPress={() => {
                      creating.set(false);
                      newName.set("");
                    }}
                    class="min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge px-2 py-1 focus-visible:ring-2 focus-visible:ring-focus"
                  >
                    <Text class="text-(length:--text-label) text-ink-dim">取消</Text>
                  </Button>
                </View>
              </View>
            ) : null}
            <SoftAttentionQueue
              state={foreman()}
              filtered={filtered()}
              onToggleFilter={() => filtered.set(!filtered())}
              onSelectFactory={(factoryId) => foreman.set(selectFactory(foreman(), factoryId))}
            />
          </View>

          <View class="flex-1 flex-col">
            <View class="flex-row items-center gap-2 border-b border-edge px-3 py-2">
              <View class="min-w-0 flex-1 gap-0.5">
                <Text
                  testID="conversation-title"
                  role="header"
                  class="text-(length:--text-heading) font-semibold text-ink"
                >
                  {selected() === null ? "晨星工厂" : (label() ?? "")}
                </Text>
                <Text class="text-(length:--text-label) text-ink-faint">
                  {selected() === null
                    ? `驱动引擎 · ${props.engineName}`
                    : `Foreman · ${selected()!.updatedAt} 更新`}
                </Text>
              </View>
              {selected() === null ? null : (
                <SoftStatusPill
                  status={selected()!.status}
                  label={selected()!.statusText}
                  testID="conversation-status"
                />
              )}
              <Button
                testID="repo-mount-open"
                accessibilityLabel="打开仓库挂载面板"
                onPress={() => {
                  modelOpen.set(false);
                  workerOpen.set(false);
                  repoOpen.set(true);
                }}
                class="min-h-9 shrink-0 items-center justify-center rounded-(--radius-sm) border border-edge-strong px-2 py-1 focus-visible:ring-2 focus-visible:ring-focus"
              >
                <Text class="text-(length:--text-label) text-ink">仓库</Text>
              </Button>
              <Button
                testID="worker-panel-open"
                accessibilityLabel="打开 Worker 面板"
                onPress={() => {
                  modelOpen.set(false);
                  repoOpen.set(false);
                  workerOpen.set(true);
                }}
                class="min-h-9 shrink-0 items-center justify-center rounded-(--radius-sm) border border-edge-strong px-2 py-1 focus-visible:ring-2 focus-visible:ring-focus"
              >
                <Text class="text-(length:--text-label) text-ink">Worker</Text>
              </Button>
              <Button
                testID="model-capsule"
                onPress={openModelDrawer}
                class="min-h-9 items-center justify-center rounded-(--radius-full) border border-edge bg-surface-raised px-3 py-1 focus-visible:ring-2 focus-visible:ring-focus"
              >
                <Text class="text-(length:--text-label) text-ink-dim">{props.modelSummary}</Text>
              </Button>
              <Button
                testID="console-settings"
                accessibilityLabel="打开设置"
                onPress={props.onToggleSettings}
                class="min-h-9 items-center justify-center rounded-(--radius-sm) border border-edge-strong px-3 py-1 focus-visible:ring-2 focus-visible:ring-focus"
              >
                <Text class="text-(length:--text-label) text-ink">设置</Text>
              </Button>
            </View>

            {globalAlarms().map((alarm) => (
              <View
                testID="global-alarm"
                class="flex-row items-center justify-between gap-2 border-b border-edge bg-surface-raised px-3 py-2"
              >
                <Text class="min-w-0 flex-1 text-(length:--text-copy) text-ink">{alarm.reason}</Text>
                <Button
                  testID="global-alarm-ack"
                  onPress={() => void acknowledgeGlobalAlarm(alarm.alarmId)}
                  class="min-h-8 rounded-(--radius-sm) bg-accent px-3 py-1 focus-visible:ring-2 focus-visible:ring-focus"
                >
                  <Text class="text-(length:--text-label) font-semibold text-primary-ink">确认已阅</Text>
                </Button>
              </View>
            ))}

            <Scroll testID="conversation-scroll" class="flex-1" contentClass="gap-3 px-4 py-3">
              {selected() === null || session() === null ? (
                <Text testID="workspace-empty" class="py-4 text-(length:--text-copy) text-ink-dim">
                  暂时还没有工厂。创建一个工厂后，就可以与 Foreman 开始协作。
                </Text>
              ) : (
                <>
                  {entries().length === 0 && streamingDraft() === "" ? (
                    <Text testID="conversation-empty" class="py-2 text-(length:--text-copy) text-ink-faint">
                      还没有对话记录，给 Foreman 留言开始协作。
                    </Text>
                  ) : null}
                  {entries().map((entry) =>
                    entry.role === "human" ? (
                      <View class="self-end rounded-(--radius-md) bg-bubble px-3 py-2">
                        <Text
                          testID={`conversation-human-${entry.sequence}`}
                          class="text-(length:--text-copy) text-ink"
                        >
                          {entry.text}
                        </Text>
                      </View>
                    ) : entry.role === "foreman" ? (
                      <View class="gap-1">
                        <Text class="text-(length:--text-label) font-semibold text-ink-dim">Foreman</Text>
                        <Text
                          testID={`conversation-foreman-${entry.sequence}`}
                          class="text-(length:--text-copy) text-ink"
                        >
                          {entry.text}
                        </Text>
                      </View>
                    ) : (
                      <Text
                        testID={`conversation-failed-${entry.sequence}`}
                        class="text-(length:--text-copy) text-ink-dim"
                      >
                        回复未完成
                      </Text>
                    ),
                  )}
                  {streamingDraft() === "" ? null : (
                    <View class="gap-1">
                      <Text class="text-(length:--text-label) font-semibold text-ink-dim">Foreman</Text>
                      <Text testID="streaming-reply" class="text-(length:--text-copy) text-ink">
                        {streamingDraft()}
                      </Text>
                    </View>
                  )}
                  {selected()!.decision === null ? null : (
                    <SoftDecisionPrompt
                      state={foreman()}
                      factory={selected()!}
                      onSelectOption={(optionId) =>
                        foreman.set(selectDecisionOption(foreman(), selected()!.factoryId, optionId))
                      }
                      onAcknowledge={() =>
                        foreman.set(acknowledgeDecision(foreman(), selected()!.factoryId))
                      }
                      onConfirm={() => void confirmDecision(selected()!.factoryId)}
                    />
                  )}
                  <SoftActivity
                    events={selected()!.activity}
                    open={activityOpen()[selected()!.factoryId] === true}
                    onToggle={() => {
                      const id = selected()!.factoryId;
                      activityOpen.set({ ...activityOpen(), [id]: !activityOpen()[id] });
                    }}
                  />
                </>
              )}
            </Scroll>

            {selected() === null ? null : (
              <View class="border-t border-edge pt-1">
                {isWorking() ? (
                  <View class="flex-row justify-end px-3 pt-1">
                    <Button
                      testID="composer-cancel"
                      onPress={() => void cancelTurn(selected()!.factoryId)}
                      class="min-h-9 items-center justify-center rounded-(--radius-sm) border border-edge-strong px-3 py-1 focus-visible:ring-2 focus-visible:ring-focus"
                    >
                      <Text class="text-(length:--text-label) font-semibold text-ink">停止生成</Text>
                    </Button>
                  </View>
                ) : null}
                <SoftComposer
                  label={label()}
                  draft={session()?.messageDraft ?? ""}
                  readOnlyReason={readOnlyReason(selected())}
                  sending={session()?.pendingMessage != null || isWorking()}
                  refusal={session()?.messageRefusal ?? null}
                  onChangeDraft={editMessage}
                  onSend={() => {
                    const factoryId = selected()?.factoryId;
                    if (factoryId !== undefined) void sendMessage(factoryId);
                  }}
                />
              </View>
            )}
          </View>
        </View>
      )}
      <RepoMountPanel
        hub={props.hub}
        open={repoOpen()}
        onClose={() => repoOpen.set(false)}
      />
      <WorkerPanel
        hub={props.hub}
        factoryId={(selected()?.factoryId ?? null) as FactoryId | null}
        open={workerOpen()}
        onClose={() => workerOpen.set(false)}
      />
      <ModelDrawer
        open={modelOpen()}
        engineName={props.engineName}
        tier={props.catalogTier}
        view={drawerView()}
        selected={props.modelSelection}
        onSelect={props.onSelectModel}
        onClose={closeModelDrawer}
      />
      <EngineSwitcher
        open={props.engineSwitcherOpen?.() ?? false}
        currentEngineId={AGENT_CATALOG.find((item) => item.name === props.engineName)?.entry ?? null}
        onCancel={props.onCancelEngineSwitcher ?? (() => {})}
        onApply={props.onApplyEngine ?? (() => {})}
        client={props.engineSwitcherClient}
      />
    </View>
  );
}
