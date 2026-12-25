import { Scroll, Text, View, effect, keymap, signal, untracked } from "nsh";
import { Button } from "nsh/base";
import type { FactoryId } from "../../../../packages/node/src/domain/ids.ts";
import type { WorkerSnapshot } from "../../../../packages/hub/src/bus.ts";
import type { WorktreeInfo } from "../factory-exec";
import type { SingleProcessHub } from "../single-process-hub";
import { factoryRefusalText } from "../console-state";

export interface WorkerPanelProps {
  readonly hub: SingleProcessHub | null;
  readonly factoryId: FactoryId | null;
  readonly open: boolean;
  readonly onClose: () => void;
}

const focusRing = "focus-visible:ring-2 focus-visible:ring-focus";
const actionButton = `min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong px-3 py-1 ${focusRing}`;

async function resolveWorktree(
  hub: SingleProcessHub,
  factoryId: string,
  cellId: string,
): Promise<{ ok: true; value: WorktreeInfo } | { ok: false; code: string }> {
  if (hub.openWorktree === undefined) return { ok: false, code: "WORKTREE_NOT_OWNED" };
  const repos = hub.listMountedRepos?.() ?? [];
  if (repos.length === 0) return { ok: false, code: "REPO_NOT_ATTACHED" };
  let code = "WORKTREE_NOT_OWNED";
  for (const repo of repos) {
    const opened = await hub.openWorktree({ repoHandle: repo.repoHandle, factoryId, cellId });
    if (opened.ok) return opened;
    code = opened.code;
  }
  return { ok: false, code };
}

export function WorkerPanel(props: WorkerPanelProps) {
  const workers = signal<readonly WorkerSnapshot[]>([]);
  const panelError = signal<string | null>(null);
  const outputs = signal<Readonly<Record<string, string | undefined>>>({});
  const diffs = signal<Readonly<Record<string, string | undefined>>>({});
  const rowErrors = signal<Readonly<Record<string, string | undefined>>>({});

  const setRowError = (address: string, code: string | null): void => {
    rowErrors.set({
      ...rowErrors(),
      [address]: code === null ? undefined : factoryRefusalText(code),
    });
  };

  const refreshWorkers = async (): Promise<void> => {
    const hub = props.hub;
    const factoryId = props.factoryId;
    if (hub?.listWorkers === undefined || factoryId === null) {
      untracked(() => workers.set([]));
      return;
    }
    const result = await hub.listWorkers({ factoryId, includeFinished: true });
    if (props.hub !== hub || props.factoryId !== factoryId) return;
    if (result.ok) {
      untracked(() => {
        workers.set(result.value.workers);
        panelError.set(null);
      });
    } else {
      panelError.set(factoryRefusalText(result.code));
    }
  };

  effect(() => {
    if (!props.open) return;
    return keymap.bind("escape", () => props.onClose());
  });

  effect(() => {
    if (!props.open) return;
    const hub = props.hub;
    void props.factoryId;
    untracked(() => {
      outputs.set({});
      diffs.set({});
      rowErrors.set({});
    });
    void refreshWorkers();
    const off = hub?.bus.onAny((event) => {
      if (event.type === "foreman.worker" && event.factoryId === props.factoryId) {
        void refreshWorkers();
      }
    });
    return () => off?.();
  });

  const readOutput = async (worker: WorkerSnapshot): Promise<void> => {
    const hub = props.hub;
    const factoryId = props.factoryId ?? worker.labels.factory_id;
    if (hub?.readWorker === undefined || factoryId === null) {
      setRowError(worker.address, "IO_FAILED");
      return;
    }
    const result = await hub.readWorker({
      address: worker.address,
      expectedFactoryId: factoryId,
      lines: 80,
    });
    if (props.hub !== hub) return;
    if (!result.ok) {
      setRowError(worker.address, result.code);
      return;
    }
    setRowError(worker.address, null);
    outputs.set({ ...outputs(), [worker.address]: result.value.text });
  };

  const showStatus = async (worker: WorkerSnapshot): Promise<void> => {
    const hub = props.hub;
    const factoryId = props.factoryId ?? worker.labels.factory_id;
    if (hub?.worktreeStatus === undefined || hub.diffSummary === undefined || factoryId === null) {
      setRowError(worker.address, "IO_FAILED");
      return;
    }
    const resolved = await resolveWorktree(hub, factoryId, worker.labels.cell_id);
    if (props.hub !== hub) return;
    if (!resolved.ok) {
      setRowError(worker.address, resolved.code);
      return;
    }
    const handle = resolved.value.worktreeHandle;
    if (hub.verifyWorkerHead !== undefined) {
      const verified = await hub.verifyWorkerHead(handle, worker.labels.dispatch_id);
      if (props.hub !== hub) return;
      if (!verified.ok) {
        setRowError(worker.address, verified.code);
        return;
      }
    }
    const status = await hub.worktreeStatus(handle);
    if (props.hub !== hub) return;
    if (!status.ok) {
      setRowError(worker.address, status.code);
      return;
    }
    const diff = await hub.diffSummary(handle);
    if (props.hub !== hub) return;
    if (!diff.ok) {
      setRowError(worker.address, diff.code);
      return;
    }
    setRowError(worker.address, null);
    diffs.set({ ...diffs(), [worker.address]: `${status.value.text}\n${diff.value.statText}` });
  };

  const kill = async (worker: WorkerSnapshot): Promise<void> => {
    const hub = props.hub;
    if (hub?.killWorker === undefined) {
      setRowError(worker.address, "IO_FAILED");
      return;
    }
    const result = await hub.killWorker({
      address: worker.address,
      expectedFactoryId: worker.labels.factory_id,
      expectedCellId: worker.labels.cell_id,
      expectedDispatchId: worker.labels.dispatch_id,
    });
    if (props.hub !== hub) return;
    if (!result.ok) {
      setRowError(worker.address, result.code);
      return;
    }
    setRowError(worker.address, null);
    await refreshWorkers();
  };

  const reclaim = async (worker: WorkerSnapshot): Promise<void> => {
    const hub = props.hub;
    const factoryId = props.factoryId ?? worker.labels.factory_id;
    if (hub?.removeWorktree === undefined || hub.killWorker === undefined || factoryId === null) {
      setRowError(worker.address, "IO_FAILED");
      return;
    }
    const resolved = await resolveWorktree(hub, factoryId, worker.labels.cell_id);
    if (props.hub !== hub) return;
    if (!resolved.ok) {
      setRowError(worker.address, resolved.code);
      return;
    }
    const handle = resolved.value.worktreeHandle;
    if (hub.verifyWorkerHead !== undefined) {
      const verified = await hub.verifyWorkerHead(handle, worker.labels.dispatch_id);
      if (props.hub !== hub) return;
      if (!verified.ok) {
        setRowError(worker.address, verified.code);
        return;
      }
    }
    // A live worker is killed before its worktree is removed, so reclaim never leaves an orphan.
    const killed = await hub.killWorker({
      address: worker.address,
      expectedFactoryId: worker.labels.factory_id,
      expectedCellId: worker.labels.cell_id,
      expectedDispatchId: worker.labels.dispatch_id,
    });
    if (props.hub !== hub) return;
    if (!killed.ok) {
      // An already-finished worker may refuse kill (WORKER_NOT_FOUND); its worktree can still be reclaimed.
      const workerNotLive =
        killed.code === "WORKER_NOT_FOUND" ||
        worker.state === "finished" ||
        worker.state === "exited" ||
        worker.state === "closed";
      if (!workerNotLive) {
        setRowError(worker.address, killed.code);
        return;
      }
    }
    const removed = await hub.removeWorktree({
      worktreeHandle: handle,
      expectIdentity: resolved.value.identity,
    });
    if (props.hub !== hub) return;
    if (!removed.ok) {
      setRowError(worker.address, removed.code);
      return;
    }
    setRowError(worker.address, null);
    outputs.set({ ...outputs(), [worker.address]: undefined });
    diffs.set({ ...diffs(), [worker.address]: undefined });
    await refreshWorkers();
  };

  return (
    <>
      {props.open ? (
        <View
          testID="worker-panel"
          role="dialog"
          accessibilityLabel="Worker 状态"
          class="absolute left-0 right-0 top-0 bottom-0 flex-col bg-surface"
        >
          <View class="flex-row items-center gap-2 border-b border-edge px-4 py-3">
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-(length:--text-heading) font-semibold text-ink">活跃 Worker</Text>
              <Text class="text-(length:--text-label) text-ink-dim">
                查看当前工厂的 Worker 输出、工作树差异并安全回收
              </Text>
            </View>
            <Button testID="worker-refresh" onPress={() => void refreshWorkers()} class={actionButton}>
              <Text class="text-(length:--text-label) text-ink">刷新</Text>
            </Button>
            <Button testID="worker-panel-close" onPress={props.onClose} class={actionButton}>
              <Text class="text-(length:--text-label) text-ink">关闭</Text>
            </Button>
          </View>

          {panelError() !== null ? (
            <View class="border-b border-edge px-4 py-2">
              <Text testID="worker-panel-error" class="text-(length:--text-label) text-warn">
                {panelError()}
              </Text>
            </View>
          ) : null}

          <Scroll testID="worker-panel-scroll" class="flex-1" contentClass="gap-3 px-4 py-3">
            {workers().length === 0 ? (
              <Text testID="worker-empty" class="py-4 text-(length:--text-copy) text-ink-dim">
                当前没有活跃 Worker
              </Text>
            ) : (
              workers().map((worker) => (
                <View
                  testID={`worker-row-${worker.address}`}
                  class="gap-2 rounded-(--radius-md) border border-edge bg-surface-raised p-3"
                >
                  <View class="flex-row items-center gap-2">
                    <Text class="min-w-0 flex-1 text-(length:--text-copy) font-semibold text-ink">
                      {worker.address}
                    </Text>
                    {worker.name !== undefined ? <Text class="text-(length:--text-label) text-ink-dim">{worker.name}</Text> : null}
                    <Text class="text-(length:--text-label) text-accent">{worker.state}</Text>
                  </View>
                  <Text class="text-(length:--text-label) text-ink-faint">
                    {Object.entries(worker.labels)
                      .map(([key, value]) => `${key}=${value}`)
                      .join("  ")}
                  </Text>
                  {rowErrors()[worker.address] !== undefined ? (
                    <Text
                      testID={`worker-error-${worker.address}`}
                      class="text-(length:--text-label) text-warn"
                    >
                      {rowErrors()[worker.address]}
                    </Text>
                  ) : null}
                  <View class="flex-row flex-wrap gap-2">
                    <Button
                      testID={`worker-read-${worker.address}`}
                      onPress={() => void readOutput(worker)}
                      class={actionButton}
                    >
                      <Text class="text-(length:--text-label) text-ink">读取</Text>
                    </Button>
                    <Button
                      testID={`worker-status-${worker.address}`}
                      onPress={() => void showStatus(worker)}
                      class={actionButton}
                    >
                      <Text class="text-(length:--text-label) text-ink">状态</Text>
                    </Button>
                    <Button
                      testID={`worker-kill-${worker.address}`}
                      onPress={() => void kill(worker)}
                      class={actionButton}
                    >
                      <Text class="text-(length:--text-label) text-ink">停止</Text>
                    </Button>
                    <Button
                      testID={`worker-reclaim-${worker.address}`}
                      onPress={() => void reclaim(worker)}
                      class={actionButton}
                    >
                      <Text class="text-(length:--text-label) text-ink">回收</Text>
                    </Button>
                  </View>
                  {outputs()[worker.address] !== undefined ? (
                    <Text
                      testID={`worker-output-${worker.address}`}
                      class="text-(length:--text-copy) text-ink"
                    >
                      {outputs()[worker.address]}
                    </Text>
                  ) : null}
                  {diffs()[worker.address] !== undefined ? (
                    <Text
                      testID={`worker-diff-${worker.address}`}
                      class="text-(length:--text-label) text-ink-dim"
                    >
                      {diffs()[worker.address]}
                    </Text>
                  ) : null}
                </View>
              ))
            )}
          </Scroll>
        </View>
      ) : null}
    </>
  );
}
