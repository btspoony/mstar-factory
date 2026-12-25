import { Scroll, Text, View, effect, keymap, signal } from "nsh";
import { Button } from "nsh/base";
import { AgentsHub } from "agents-hub";
import {
  createAgentsHubClient,
  type AgentsHubDiscoveryView,
  type AgentsHubEngineClient,
  type AgentsHubRuntimeView,
} from "../agents-hub-engine";
import { agentName } from "../agents-hub-catalog";
import type { EngineChoiceState } from "../engine-flow";

export interface EngineSwitcherProps {
  readonly open: boolean;
  readonly currentEngineId: string | null;
  readonly onCancel: () => void;
  readonly onApply: (entry: string) => void;
  readonly client?: AgentsHubEngineClient;
}

interface SwitcherRow {
  readonly entry: string;
  readonly runtime: AgentsHubRuntimeView | null;
  readonly state: EngineChoiceState;
}

const STATE_TEXT: Readonly<Record<EngineChoiceState, string>> = {
  ready: "已就绪",
  pending: "待检测",
  checking: "检查中",
  auth_unavailable: "需登录",
  untrusted: "未通过信任",
  probe_failed: "探测失败",
};

const focusRing = "focus-visible:ring-2 focus-visible:ring-focus";

function rowsFromDiscovery(discovery: AgentsHubDiscoveryView): SwitcherRow[] {
  const agentic = new Set(
    discovery.adaptations
      .filter((item) => item.supportedProfiles.includes("agentic"))
      .map((item) => item.entry),
  );
  const rows: SwitcherRow[] = [];
  const seen = new Set<string>();
  for (const runtime of discovery.runtimes) {
    if (!agentic.has(runtime.entry) || seen.has(runtime.entry)) continue;
    seen.add(runtime.entry);
    rows.push({ entry: runtime.entry, runtime, state: "pending" });
  }
  for (const entry of discovery.untrusted) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    rows.push({ entry, runtime: null, state: "untrusted" });
  }
  for (const entry of discovery.probeFailed) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    rows.push({ entry, runtime: null, state: "probe_failed" });
  }
  return rows;
}

function failureState(error: unknown): EngineChoiceState {
  let code: string | null = AgentsHub.parseRefusal(error)?.code ?? null;
  if (code === null && typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    code = error.code;
  }
  if (code === "HOST_AUTH_UNAVAILABLE") return "auth_unavailable";
  if (code === "UNTRUSTED_FILE") return "untrusted";
  return "probe_failed";
}

/** In-settings engine selector: scan, probe on select, apply when ready, or back preserving prefs. */
export function EngineSwitcher(props: EngineSwitcherProps) {
  const phase = signal<"scanning" | "ready" | "empty" | "error">("scanning");
  const rows = signal<readonly SwitcherRow[]>([]);
  const selectedEntry = signal<string | null>(null);
  let generation = 0;
  let activeClient: AgentsHubEngineClient | null = null;

  const patchRow = (entry: string, state: EngineChoiceState): void => {
    rows.set(rows().map((row) => (row.entry === entry ? { ...row, state } : row)));
  };

  const probeRuntime = async (
    client: AgentsHubEngineClient,
    gen: number,
    runtime: AgentsHubRuntimeView,
  ): Promise<void> => {
    patchRow(runtime.entry, "checking");
    let next: EngineChoiceState = "ready";
    try {
      await client.probeFor(runtime, "agentic");
    } catch (error) {
      next = failureState(error);
    }
    if (gen !== generation) return;
    patchRow(runtime.entry, next);
  };

  const scan = async (client: AgentsHubEngineClient, gen: number): Promise<void> => {
    phase.set("scanning");
    rows.set([]);
    selectedEntry.set(null);
    let discovery: AgentsHubDiscoveryView | null = null;
    try {
      discovery = await client.discover();
    } catch {
      discovery = null;
    }
    if (gen !== generation) return;
    if (discovery === null) {
      phase.set("error");
      return;
    }
    const next = rowsFromDiscovery(discovery);
    if (next.length === 0) {
      phase.set("empty");
      return;
    }
    rows.set(next);
    phase.set("ready");
    const preferred =
      props.currentEngineId !== null && next.some((row) => row.entry === props.currentEngineId)
        ? props.currentEngineId
        : next[0].entry;
    selectedEntry.set(preferred);
    const target = next.find((row) => row.entry === preferred);
    if (target?.runtime != null) void probeRuntime(client, gen, target.runtime);
  };

  effect(() => {
    if (!props.open) return;
    const gen = ++generation;
    const client = props.client ?? createAgentsHubClient();
    activeClient = client;
    queueMicrotask(() => {
      if (gen === generation) void scan(client, gen);
    });
    return () => {
      generation += 1;
      activeClient = null;
      void client.close?.();
    };
  });

  effect(() => {
    if (!props.open) return;
    return keymap.bind("escape", () => props.onCancel());
  });

  const selectRow = (row: SwitcherRow): void => {
    if (selectedEntry() === row.entry) return;
    selectedEntry.set(row.entry);
    if (row.runtime !== null && activeClient !== null) {
      void probeRuntime(activeClient, generation, row.runtime);
    }
  };

  const selectedRow = (): SwitcherRow | null =>
    rows().find((row) => row.entry === selectedEntry()) ?? null;

  return (
    <>
      {props.open ? (
    <View
      testID="engine-switcher"
      role="dialog"
      accessibilityLabel="更换驱动引擎"
      class="absolute left-0 right-0 top-0 bottom-0 flex-col bg-surface-raised"
    >
      <View class="flex-row items-center gap-2 border-b border-edge px-4 py-3">
        <Button
          testID="engine-switcher-back"
          accessibilityLabel="返回设置"
          onPress={props.onCancel}
          class={`min-h-9 items-center justify-center rounded-(--radius-sm) border border-edge px-3 py-1 ${focusRing}`}
        >
          <Text class="text-(length:--text-label) text-ink-dim">‹ 返回</Text>
        </Button>
        <View class="min-w-0 flex-1">
          <Text class="text-(length:--text-heading) font-semibold text-ink">更换驱动引擎</Text>
        </View>
        <Button
          testID="engine-switcher-rescan"
          accessibilityLabel="重新扫描驱动引擎"
          onPress={() => {
            if (activeClient !== null) void scan(activeClient, generation);
          }}
          class={`min-h-9 items-center justify-center rounded-(--radius-sm) border border-edge-strong px-3 py-1 ${focusRing}`}
        >
          <Text class="text-(length:--text-label) text-ink">重新扫描</Text>
        </Button>
      </View>

      {phase() === "scanning" ? (
        <Text testID="engine-switcher-scanning" class="px-4 py-4 text-(length:--text-copy) text-ink-dim">
          正在扫描本机驱动引擎…
        </Text>
      ) : phase() === "error" ? (
        <View class="gap-2 px-4 py-4">
          <Text testID="engine-switcher-error" class="text-(length:--text-copy) text-ink-dim">
            暂时无法扫描本机驱动引擎，请点击重新扫描再试。
          </Text>
        </View>
      ) : phase() === "empty" ? (
        <View class="gap-2 px-4 py-4">
          <Text testID="engine-switcher-empty" class="text-(length:--text-copy) text-ink-dim">
            未找到可用的驱动引擎，请点击重新扫描再试。
          </Text>
        </View>
      ) : (
        <Scroll testID="engine-switcher-scroll" class="flex-1" contentClass="gap-2 p-4">
          <View role="radiogroup" class="gap-2">
            {rows().map((row) => {
              const selected = selectedEntry() === row.entry;
              const status = STATE_TEXT[row.state];
              return (
                <Button
                  testID={`engine-switcher-row-${row.entry}`}
                  role="option"
                  accessibilityLabel={`${agentName(row.entry)}：${status}`}
                  accessibilityState={{ selected }}
                  onPress={() => selectRow(row)}
                  class={`min-h-11 w-full flex-row items-center justify-between gap-2 rounded-(--radius-md) border px-3 py-2 ${focusRing} ${
                    selected ? "border-accent bg-bubble" : "border-edge bg-surface"
                  }`}
                >
                  <Text class="text-(length:--text-copy) font-semibold text-ink">
                    {agentName(row.entry)}
                  </Text>
                  <Text
                    testID={`engine-switcher-state-${row.entry}`}
                    class={`text-(length:--text-label) ${row.state === "ready" ? "text-positive" : row.state === "pending" || row.state === "checking" ? "text-ink-dim" : "text-warn"}`}
                  >
                    {status}
                  </Text>
                </Button>
              );
            })}
          </View>
        </Scroll>
      )}

      <View class="flex-row items-center justify-between gap-3 border-t border-edge px-4 py-3">
        <Text class="min-w-0 flex-1 text-(length:--text-label) text-ink-dim">
          {`当前：${props.currentEngineId === null ? "未设置" : agentName(props.currentEngineId)}`}
        </Text>
        <Button
          testID="engine-switcher-apply"
          accessibilityLabel="确认应用驱动引擎"
          disabled={selectedRow()?.state !== "ready"}
          onPress={() => {
            const row = selectedRow();
            if (row !== null && row.state === "ready") props.onApply(row.entry);
          }}
          class={`min-h-10 items-center justify-center rounded-(--radius-sm) bg-accent px-4 py-2 disabled:opacity-40 ${focusRing}`}
        >
          <Text class="text-(length:--text-label) font-semibold text-primary-ink">确认应用</Text>
        </Button>
      </View>
    </View>
      ) : null}
    </>
  );
}
