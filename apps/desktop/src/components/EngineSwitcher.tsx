import { Scroll, Text, View, effect, keymap, signal } from "nsh";
import { Button } from "nsh/base";
import { AgentsHub } from "agents-hub";
import {
  createAgentsHubClient,
  enginePriority,
  type AgentsHubDiscoveryView,
  type AgentsHubEngineClient,
  type AgentsHubRuntimeView,
} from "../agents-hub-engine";
import { agentName } from "../agents-hub-catalog";
import type { EngineChoiceState } from "../engine-flow";

interface EngineSwitcherProps {
  readonly open: boolean;
  readonly currentEngineId: string | null;
  readonly onCancel: () => void;
  readonly onApply: (entry: string) => void | boolean | Promise<void | boolean>;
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

const STATE_GLYPH: Readonly<Record<EngineChoiceState, string>> = {
  ready: "✓",
  pending: "○",
  checking: "⋯",
  auth_unavailable: "!",
  untrusted: "■",
  probe_failed: "×",
};

const STATE_TONE: Readonly<Record<EngineChoiceState, string>> = {
  ready: "text-positive",
  pending: "text-ink-dim",
  checking: "text-accent",
  auth_unavailable: "text-warn",
  untrusted: "text-danger",
  probe_failed: "text-danger",
};

const MAX_PARALLEL_PROBES = 2;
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
  return rows.sort((a, b) => enginePriority(a.entry) - enginePriority(b.entry));
}

function pairRows<T>(items: readonly T[]): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += 2) rows.push(items.slice(i, i + 2));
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

/** In-settings engine selector: bounded parallel probes by curated priority,
 * apply only when the selected engine is ready, or back preserving prefs. */
export function EngineSwitcher(props: EngineSwitcherProps) {
  const phase = signal<"scanning" | "ready" | "empty" | "error">("scanning");
  const rows = signal<readonly SwitcherRow[]>([]);
  const selectedEntry = signal<string | null>(null);
  const applying = signal(false);
  let generation = 0;
  let activeClient: AgentsHubEngineClient | null = null;
  let activeProbes = 0;
  let queue: string[] = [];

  const patchRow = (entry: string, state: EngineChoiceState): void => {
    rows.set(rows().map((row) => (row.entry === entry ? { ...row, state } : row)));
  };

  const pumpProbes = (client: AgentsHubEngineClient, gen: number): void => {
    if (gen !== generation) return;
    while (activeProbes < MAX_PARALLEL_PROBES && queue.length > 0) {
      const entry = queue.shift()!;
      const row = rows().find((item) => item.entry === entry);
      if (row === undefined || row.runtime === null || row.state !== "pending") continue;
      activeProbes += 1;
      patchRow(entry, "checking");
      const runtime = row.runtime;
      void (async () => {
        let next: EngineChoiceState = "ready";
        try {
          await client.probeFor(runtime, "agentic");
        } catch (error) {
          next = failureState(error);
        }
        activeProbes -= 1;
        if (gen !== generation) {
          if (activeClient !== null) pumpProbes(activeClient, generation);
          return;
        }
        patchRow(entry, next);
        pumpProbes(client, gen);
      })();
    }
  };

  const scan = async (client: AgentsHubEngineClient): Promise<void> => {
    const gen = ++generation;
    phase.set("scanning");
    rows.set([]);
    selectedEntry.set(null);
    applying.set(false);
    queue = [];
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
    const probeable = next.filter((row) => row.runtime !== null && row.state === "pending");
    const first = probeable.find((row) => row.entry === preferred);
    queue = (first ? [first, ...probeable.filter((row) => row !== first)] : probeable).map((row) => row.entry);
    pumpProbes(client, gen);
  };

  effect(() => {
    if (!props.open) return;
    const gen = ++generation;
    const client = props.client ?? createAgentsHubClient();
    activeClient = client;
    queueMicrotask(() => {
      if (gen === generation) void scan(client);
    });
    return () => {
      generation += 1;
      activeClient = null;
      queue = [];
      void client.close?.();
    };
  });

  effect(() => {
    if (!props.open) return;
    return keymap.bind("escape", () => props.onCancel());
  });

  const selectRow = (row: SwitcherRow): void => {
    selectedEntry.set(row.entry);
    if (row.runtime === null || activeClient === null || row.state === "checking") return;
    if (row.state !== "pending") patchRow(row.entry, "pending");
    queue = [row.entry, ...queue.filter((entry) => entry !== row.entry)];
    pumpProbes(activeClient, generation);
  };

  const selectedRow = (): SwitcherRow | null =>
    rows().find((row) => row.entry === selectedEntry()) ?? null;

  const applySelected = (): void => {
    const row = selectedRow();
    if (row === null || row.state !== "ready" || applying()) return;
    let result: void | boolean | Promise<void | boolean>;
    try {
      result = props.onApply(row.entry);
    } catch {
      return;
    }
    if (typeof result === "object" && result !== null && "then" in result) {
      applying.set(true);
      void Promise.resolve(result).then(
        () => applying.set(false),
        () => applying.set(false),
      );
    }
  };

  const card = (row: SwitcherRow) => {
    const selected = selectedEntry() === row.entry;
    const status = STATE_TEXT[row.state];
    const tone = STATE_TONE[row.state];
    return (
      <Button
        testID={`engine-switcher-row-${row.entry}`}
        role="option"
        accessibilityLabel={`${agentName(row.entry)}：${status}`}
        accessibilityState={{ selected }}
        disabled={applying()}
        onPress={() => selectRow(row)}
        class={`min-h-[72px] min-w-0 flex-1 flex-row items-center gap-2.5 rounded-(--radius-sm) border px-3 py-2 ${focusRing} ${
          selected ? "border-accent bg-bubble" : "border-edge-strong bg-surface-raised"
        }`}
      >
        <View
          class={`h-[14px] w-[14px] shrink-0 items-center justify-center rounded-(--radius-full) border ${
            selected ? "border-accent bg-accent" : "border-ink-faint"
          }`}
        >
          {selected ? <View class="h-[6px] w-[6px] rounded-(--radius-full) bg-primary-ink" /> : null}
        </View>
        <View class="min-w-0 flex-1 items-start gap-1">
          <Text
            class={`text-(length:--text-heading) font-semibold ${selected ? "text-accent" : "text-ink"}`}
          >
            {agentName(row.entry)}
          </Text>
          <View
            testID={`engine-switcher-state-${row.entry}`}
            class="flex-row items-center gap-1"
          >
            <Text class={`text-(length:--text-label) font-semibold ${tone}`}>
              {STATE_GLYPH[row.state]}
            </Text>
            <Text class={`text-(length:--text-label) font-semibold ${tone}`}>{status}</Text>
          </View>
        </View>
      </Button>
    );
  };

  const group = (title: string, items: readonly SwitcherRow[]) => (
    <View class="gap-2">
      <View class="flex-row items-center gap-1.5">
        <Text class="text-(length:--text-heading) font-semibold text-ink">{title}</Text>
        <Text class="text-(length:--text-label) text-ink-dim">{String(items.length)}</Text>
      </View>
      <View role="listbox" accessibilityLabel={`${title}的驱动引擎`} class="gap-2">
        {pairRows(items).map((pair) => (
          <View class="flex-row gap-2">{pair.map((row) => card(row))}</View>
        ))}
      </View>
    </View>
  );

  const applyDisabled = (): boolean => applying() || selectedRow()?.state !== "ready";
  const usableRows = () =>
    rows().filter((row) => row.state === "ready" || row.state === "pending" || row.state === "checking");
  const blockedRows = () =>
    rows().filter((row) => row.state === "auth_unavailable" || row.state === "untrusted" || row.state === "probe_failed");

  return (
    <>
      {props.open ? (
        <View
          testID="engine-switcher"
          role="dialog"
          accessibilityLabel="更换驱动引擎"
          class="absolute left-0 right-0 top-0 bottom-0 flex-col bg-surface"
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
                if (activeClient !== null) void scan(activeClient);
              }}
              class={`min-h-9 items-center justify-center rounded-(--radius-sm) border border-edge-strong px-3 py-1 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) text-ink">重新扫描</Text>
            </Button>
          </View>

          {phase() === "scanning" ? (
            <Text testID="engine-switcher-scanning" class="px-4 py-4 text-(length:--text-copy) text-ink-dim">
              正在扫描本机驱动引擎……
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
            <Scroll testID="engine-switcher-scroll" class="flex-1" contentClass="gap-3 p-4">
              <View role="listbox" accessibilityLabel="本机已发现的驱动引擎" class="gap-3">
                {usableRows().length > 0 ? group("已安装可用", usableRows()) : null}
                {blockedRows().length > 0 ? group("需要处理", blockedRows()) : null}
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
              disabled={applyDisabled()}
              onPress={applySelected}
              class={`min-h-10 items-center justify-center rounded-(--radius-sm) bg-accent px-4 py-2 disabled:opacity-40 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                {applying() ? "正在保存……" : "确认应用"}
              </Text>
            </Button>
          </View>
        </View>
      ) : null}
    </>
  );
}
