import { Text, View, mount, signal, untracked } from "nsh";
import { Button } from "nsh/base";
import { Window } from "nsh/desktop";
import type { WorkerSnapshot } from "../../../../packages/hub/src/bus.ts";
import { createBus } from "../../../../packages/hub/src/bus.ts";
import type { FactoryId } from "../../../../packages/node/src/domain/ids.ts";
import type { WorktreeInfo } from "../factory-exec";
import type { SingleProcessHub } from "../single-process-hub";
import { WorkerPanel } from "./WorkerPanel";

const FACTORY_ID = "factory-1" as FactoryId;
const lastKill = signal("");
const calls = signal<readonly string[]>([]);
const listCalls = signal<readonly string[]>([]);
const lastAlarm = signal("");
const headMoved = signal(false);

function labelsFor(cellId: string, orderId: string) {
  return {
    factory_id: FACTORY_ID,
    order_id: orderId,
    cell_id: cellId,
    dispatch_id: `${orderId}/${cellId}/1`,
    session_role: "worker",
    attempt_no: "1",
    owner_app: "mstar-factory",
  };
}

function createWorkerHub(): SingleProcessHub {
  const bus = createBus();
  const record = (entry: string): void => {
    calls.set([...calls(), entry]);
  };
  bus.on("foreman.alarm", (event) => lastAlarm.set(event.alarm.reason));
  const workers: WorkerSnapshot[] = [
    {
      address: "t101",
      name: "alpha-worker",
      state: "working",
      labels: labelsFor("cell-a", "order-1"),
    },
    {
      address: "t102",
      name: "beta-worker",
      state: "working",
      labels: labelsFor("cell-b", "order-2"),
    },
    {
      address: "t103",
      name: "gamma-worker",
      state: "finished",
      labels: labelsFor("cell-c", "order-3"),
    },
  ];
  const killAttempts: Record<string, number> = {};
  const reclaimAttempts: Record<string, number> = {};
  const worktreeFor = (cellId: string): WorktreeInfo => ({
    worktreeHandle:
      cellId === "cell-a"
        ? "wt_aaaaaaaaaaaaaaaa"
        : cellId === "cell-b"
          ? "wt_bbbbbbbbbbbbbbbb"
          : "wt_cccccccccccccccc",
    factoryId: FACTORY_ID,
    cellId,
    branch: `factory/${FACTORY_ID}/${cellId}`,
    baseHead: "abc123def456",
    identity: {
      dev: 1,
      ino: cellId === "cell-a" ? 11 : cellId === "cell-b" ? 22 : 33,
      birthtimeMs: 1700000000000,
    },
  });

  return {
    bus,
    store: null as unknown as SingleProcessHub["store"],
    episodes: null,
    reasoner: null,
    activeWork: () => 0,
    whenReady: async () => {},
    turnActive: () => false,
    drain: async () => {},
    resume: async () => {},
    dispose: async () => {},
    listFactories: () => [],
    createFactory: async () => null,
    prepareFactory: async () => {},
    readConversation: async () => null,
    sendMessage: async () => ({ status: "refused", reason: "unavailable" }),
    cancelTurn: async () => {},
    listAlarms: () => [],
    acknowledgeAlarm: () => false,
    listModels: async () => ({ ok: false, code: "UNSUPPORTED", message: "fixture" }),
    advertisedModels: async () => ({ ok: false, code: "UNSUPPORTED", message: "fixture" }),
    currentModel: async () => ({ ok: false, code: "UNSUPPORTED", message: "fixture" }),
    listMountedRepos: () => [
      {
        repoHandle: "repo_main",
        displayName: "alpha",
        defaultBranch: "main",
        headCommit: "abc123def456",
        ignoresMstar: true,
      },
    ],
    listWorkers: async (request) => {
      untracked(() =>
        listCalls.set([...listCalls(), `includeFinished:${String(request.includeFinished === true)}`]),
      );
      return {
        ok: true,
        value: {
          workers:
            request.factoryId === FACTORY_ID
              ? workers
                  .filter((w) => request.includeFinished === true || w.state !== "finished")
                  .map((w) => ({ ...w }))
              : [],
        },
      };
    },
    readWorker: async (request) => ({
      ok: true,
      value: { text: `output for ${request.address}\nline two of worker log` },
    }),
    worktreeStatus: async (handle) => ({
      ok: true,
      value: { text: `branch.status for ${handle}\n1 file modified` },
    }),
    diffSummary: async (handle) => ({
      ok: true,
      value: { statText: `diff stat for ${handle}: 3 insertions(+)` },
    }),
    openWorktree: async (request) => {
      if (request.repoHandle !== "repo_main") return { ok: false, code: "WORKTREE_NOT_OWNED" };
      return { ok: true, value: worktreeFor(request.cellId) };
    },
    verifyWorkerHead: async (worktreeHandle, dispatchId) => {
      record(`verify:${worktreeHandle}:${dispatchId}`);
      if (!headMoved()) return { ok: true };
      bus.emit({
        type: "foreman.alarm",
        alarm: {
          alarmId: "alarm-base-head",
          factoryId: FACTORY_ID,
          reason: "BASE_HEAD_CHANGED",
          createdAt: "2026-12-25T00:00:00.000Z",
          acknowledgedAt: null,
        },
      });
      return { ok: false, code: "BASE_HEAD_CHANGED" };
    },
    killWorker: async (request) => {
      record(`kill:${request.address}`);
      lastKill.set(
        `${request.address}|${request.expectedFactoryId}|${request.expectedCellId}|${request.expectedDispatchId}`,
      );
      killAttempts[request.address] = (killAttempts[request.address] ?? 0) + 1;
      if (request.address === "t101" && killAttempts[request.address] === 1) {
        return { ok: false, code: "LABEL_MISMATCH" };
      }
      if (workers.find((w) => w.address === request.address)?.state === "finished") {
        return { ok: false, code: "WORKER_NOT_FOUND" };
      }
      const index = workers.findIndex((w) => w.address === request.address);
      if (index >= 0) workers.splice(index, 1);
      return { ok: true, value: { killed: true, state: "finished" } };
    },
    removeWorktree: async (request) => {
      const cellId =
        request.worktreeHandle === "wt_aaaaaaaaaaaaaaaa"
          ? "cell-a"
          : request.worktreeHandle === "wt_bbbbbbbbbbbbbbbb"
            ? "cell-b"
            : "cell-c";
      record(`remove:${cellId}`);
      const expectedIno = cellId === "cell-a" ? 11 : cellId === "cell-b" ? 22 : 33;
      if (
        request.expectIdentity.ino !== expectedIno ||
        request.expectIdentity.birthtimeMs !== 1700000000000
      ) {
        return { ok: false, code: "WORKTREE_NOT_OWNED" };
      }
      reclaimAttempts[cellId] = (reclaimAttempts[cellId] ?? 0) + 1;
      if (cellId === "cell-b" && reclaimAttempts[cellId] === 1) {
        return { ok: false, code: "WORKTREE_NOT_OWNED" };
      }
      // Removing a worktree never removes a worker: only killWorker ends a live terminal.
      return { ok: true, value: { removed: true } };
    },
  };
}

const hub = createWorkerHub();
const open = signal(true);

mount(() => (
  <Window
    id="worker-panel-test"
    title="WorkerPanel test"
    defaultSize={{ width: 720, height: 560 }}
    minSize={{ width: 720, height: 560 }}
  >
    <View class="relative h-full w-full bg-surface">
      <Button testID="worker-reopen" onPress={() => open.set(true)}>
        <Text class="text-(length:--text-copy) text-ink">重开</Text>
      </Button>
      <Text testID="worker-last-kill">{lastKill()}</Text>
      <Text testID="worker-last-alarm">{lastAlarm()}</Text>
      <Text testID="worker-calls">{calls().join(",")}</Text>
      <Text testID="worker-list-calls">{listCalls().join(",")}</Text>
      <WorkerPanel
        hub={hub}
        factoryId={FACTORY_ID}
        open={open()}
        onClose={() => open.set(false)}
      />
      <Button testID="worker-move-head" onPress={() => headMoved.set(true)}>
        <Text class="text-(length:--text-copy) text-ink">移动基点</Text>
      </Button>
    </View>
  </Window>
));
