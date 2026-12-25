import { mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { createBus } from "../../../../packages/hub/src/bus.ts";
import type { ForemanAlarm } from "../../../../packages/hub/src/foreman-alarms.ts";
import type { ConversationSnapshot } from "../../../../packages/hub/src/foreman-conversation.ts";
import type { Factory } from "../../../../packages/node/src/domain/factory.ts";
import type { FactoryId } from "../../../../packages/node/src/domain/ids.ts";
import type { CellId } from "../../../../packages/node/src/domain/ids.ts";
import type { ForemanConsoleProps } from "./ForemanConsole";
import { ForemanConsole } from "./ForemanConsole";
import type { SingleProcessHub } from "../single-process-hub";
import type { LoginState } from "../login";
import type { UpdaterState } from "../updater";

function createFakeHub(): SingleProcessHub {
  const bus = createBus();
  const factories: Factory[] = [];
  const conversations = new Map<string, ConversationSnapshot["entries"][number][]>();
  let alarms: ForemanAlarm[] = [];
  const working = new Set<string>();
  let factoryCounter = 0;
  let alarmCounter = 0;
  let turnCounter = 0;
  let entrySeq = 0;

  const emitFrame = (
    factoryId: string,
    frame:
      | { kind: "text"; text: string }
      | { kind: "thought"; text: string }
      | { kind: "tool_call"; callId: string; name: string }
      | { kind: "status"; status: string },
  ) => bus.emit({ type: "foreman.frame", factoryId, frame });

  const pushEntry = (factoryId: string, role: "human" | "foreman" | "turn-failed", text: string) => {
    entrySeq += 1;
    const list = conversations.get(factoryId) ?? [];
    conversations.set(factoryId, [
      ...list,
      { sequence: entrySeq, occurredAt: new Date().toISOString(), role, text },
    ]);
    return entrySeq;
  };

  return {
    bus,
    store: null as unknown as SingleProcessHub["store"],
    episodes: null,
    reasoner: null,
    activeWork: () => working.size,
    drain: async () => {},
    resume: async () => {},
    dispose: async () => {},
    listFactories: () => [...factories],
    createFactory: async (name) => {
      const trimmed = name.trim();
      if (trimmed === "" || trimmed.length > 80) return null;
      factoryCounter += 1;
      const created: Factory = {
        id: `factory-${factoryCounter}` as FactoryId,
        name: trimmed,
        charterPath: null,
        runState: "running",
      };
      factories.push(created);
      return created;
    },
    prepareFactory: async () => {},
    readConversation: async (factoryId) => {
      const factory = factories.find((item) => item.id === factoryId);
      if (!factory) return null;
      return {
        factoryName: factory.name,
        entries: conversations.get(factoryId) ?? [],
        turn: { inFlight: working.has(factoryId), humanSequence: null },
      };
    },
    sendMessage: async (factoryId, text) => {
      const humanSequence = pushEntry(factoryId, "human", text);
      if (text.includes("告警")) {
        const at = new Date().toISOString();
        const alarm: ForemanAlarm = {
          alarmId: `alarm-${++alarmCounter}`,
          factoryId,
          reason: "模型请求超时，需要确认已恢复",
          createdAt: at,
          acknowledgedAt: null,
        };
        alarms = [alarm, ...alarms];
        bus.emit({ type: "foreman.alarm", alarm });
        return { status: "admitted", turnId: `turn-${humanSequence}`, humanSequence };
      }
      working.add(factoryId);
      emitFrame(factoryId, { kind: "thought", text: "先核对目录结构" });
      emitFrame(factoryId, { kind: "tool_call", callId: "call-1", name: "list_files" });
      emitFrame(factoryId, { kind: "status", status: "failed" });
      emitFrame(factoryId, { kind: "text", text: "正在整理变更，" });
      emitFrame(factoryId, { kind: "text", text: "稍等片刻。" });
      return { status: "admitted", turnId: `turn-${++turnCounter}`, humanSequence };
    },
    cancelTurn: async (factoryId) => {
      if (!working.delete(factoryId)) return;
      pushEntry(factoryId, "turn-failed", "");
      bus.emit({
        type: "foreman.episode",
        event: {
          factoryId: factoryId as FactoryId,
          cellId: "cell-1" as CellId,
          status: "aborted",
        },
      });
    },
    listAlarms: () => alarms,
    acknowledgeAlarm: (alarmId) => {
      const target = alarms.find((alarm) => alarm.alarmId === alarmId && alarm.acknowledgedAt === null);
      if (!target) return false;
      alarms = alarms.map((alarm) =>
        alarm.alarmId === alarmId ? { ...alarm, acknowledgedAt: new Date().toISOString() } : alarm,
      );
      return true;
    },
    listModels: async () => ({ ok: false, code: "UNSUPPORTED", message: "fixture hub does not list models" }),
    advertisedModels: async () => ({ ok: false, code: "UNSUPPORTED", message: "fixture hub has no session models" }),
    currentModel: async () => ({ ok: false, code: "UNSUPPORTED", message: "fixture hub has no current model" }),
  };
}

const hub = createFakeHub();
const settingsOpen = signal(false);
const login = signal<LoginState>("off");
const updaterState = signal<UpdaterState>({
  status: "idle",
  lock: null,
  updateVersion: null,
  received: null,
  total: null,
  code: null,
  reason: null,
  rollback: null,
  recovery: null,
  recoveryCode: null,
  recoveryReason: null,
});

mount(() => (
  <Window id="console" title="ForemanConsole test" defaultSize={{ width: 720, height: 560 }} minSize={{ width: 720, height: 560 }}>
    <ForemanConsole
      hub={hub}
      engineName="Claude Code"
      modelSummary="Claude Code · 默认模型"
      settingsOpen={settingsOpen}
      onToggleSettings={() => settingsOpen.set(!settingsOpen())}
      onOpenModel={() => {}}
      login={login}
      onToggleLogin={() => login.set(login() === "off" ? "on" : "off")}
      updater={{
        updater: updaterState,
        onCheckUpdate: () => {},
        onDownloadUpdate: () => {},
        onRestartToUpdate: () => {},
        onSettleUpdate: () => {},
        onWithdrawUpdate: () => {},
      }}
      onChangeEngine={() => {}}
    />
  </Window>
));
