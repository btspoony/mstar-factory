import { Clipboard, Scroll, Text, View, announce, effect, keymap, signal, untracked } from "nsh";
import { Button } from "nsh/base";
import { AgentsHub } from "agents-hub";
import {
  createAgentsHubClient,
  enginePriority,
  recoveryCopy,
  type AgentsHubDiscoveryView,
  type AgentsHubEngineClient,
  type AgentsHubRuntimeView,
} from "../agents-hub-engine";
import { AGENT_CATALOG, agentByEntry, agentName } from "../agents-hub-catalog";
import type { EngineChoiceState } from "../engine-flow";
import { ONBOARDING_CONTENT } from "../onboarding-window";
import {
  COPIED_LABEL,
  COPY_COMMAND_ACCESSIBLE_LABEL,
  COPY_COMMAND_LABEL,
  COPY_FAILED_LABEL,
  COPY_UNCONFIRMED_LABEL,
  copyGuideCommand,
  type GuideCopyResult,
} from "../guide-copy";
import { FactoryScene } from "./FactoryScene";
import { DecorativeGlyph, EngineBadgeMark, MiniIcon } from "./OnboardingView";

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

const STATE_HINT: Readonly<Record<EngineChoiceState, string>> = {
  ready: "确认应用后，将使用这个驱动引擎。",
  pending: "已排队，将在当前检查完成后开始。",
  checking: "正在检查本机连接和授权状态……",
  auth_unavailable: "在终端运行命令，登录后重新检查。",
  untrusted: "在终端查看入口位置，核对来源和文件权限后重新检查。",
  probe_failed: "暂时无法确认运行状态。请先在终端检查可执行文件的位置。",
};

const MAX_PARALLEL_PROBES = 2;
const focusRing = "focus-visible:ring-2 focus-visible:ring-focus";
// Explicit basis-0 keeps both cells of a two-column row strictly equal regardless of content.
const GRID_CELL = { flexGrow: 1, flexShrink: 1, flexBasis: 0 } as const;
// Matches the card box so the odd trailing cell shares the two-column width exactly.
const GRID_PLACEHOLDER = "min-h-[64px] min-w-0 rounded-(--radius-sm) border border-edge-strong px-2 py-2";
// The selection card reuses the compact onboarding surface (800 x 560), centered in the console.
const CARD_BOX = ONBOARDING_CONTENT;

const BLOCKED_STATE: Readonly<Record<EngineChoiceState, boolean>> = {
  ready: false,
  pending: false,
  checking: false,
  auth_unavailable: true,
  untrusted: true,
  probe_failed: true,
};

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

/** In-settings engine selector: split-grid bounded parallel probes by curated priority,
 * apply only when the selected engine is ready, or back preserving prefs. */
export function EngineSwitcher(props: EngineSwitcherProps) {
  const phase = signal<"scanning" | "ready" | "empty" | "error">("scanning");
  const rows = signal<readonly SwitcherRow[]>([]);
  const selectedEntry = signal<string | null>(null);
  const applying = signal(false);
  const catalogOpen = signal(false);
  const copyFeedback = signal<{ readonly entry: string; readonly result: GuideCopyResult } | null>(null);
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
    catalogOpen.set(false);
    copyFeedback.set(null);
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
    selectedEntry.set(null);
    const probeable = next.filter((row) => row.runtime !== null && row.state === "pending");
    queue = probeable.map((row) => row.entry);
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

  // Only a pending row may enter the probe queue; a settled row is selected as-is.
  const selectRow = (row: SwitcherRow): void => {
    selectedEntry.set(row.entry);
    copyFeedback.set(null);
    if (row.state !== "pending" || row.runtime === null || activeClient === null) return;
    queue = [row.entry, ...queue.filter((entry) => entry !== row.entry)];
    pumpProbes(activeClient, generation);
  };

  // Deliberate recheck: a runtime row re-enters the probe queue; a discovery-only row rescans.
  const recheck = (row: SwitcherRow): void => {
    if (activeClient === null) return;
    selectedEntry.set(row.entry);
    copyFeedback.set(null);
    if (row.runtime === null) {
      void scan(activeClient);
      return;
    }
    patchRow(row.entry, "pending");
    queue = [row.entry, ...queue.filter((entry) => entry !== row.entry)];
    pumpProbes(activeClient, generation);
  };

  const copyRecovery = (entry: string, command: string): void => {
    void copyGuideCommand({ command }, Clipboard).then((result) => {
      if (result === "missing") return;
      untracked(() => copyFeedback.set({ entry, result }));
      if (result === "copied") announce(COPIED_LABEL);
    });
  };

  const selectedRow = (): SwitcherRow | null =>
    rows().find((row) => row.entry === selectedEntry()) ?? null;

  const recoveryRow = (): SwitcherRow | null => {
    const selected = selectedRow();
    if (selected !== null && BLOCKED_STATE[selected.state]) return selected;
    return rows().find((row) => BLOCKED_STATE[row.state]) ?? null;
  };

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

  const rescanButton = () => (
    <Button
      testID="engine-switcher-rescan"
      accessibilityLabel="重新扫描驱动引擎"
      onPress={() => {
        if (activeClient !== null) void scan(activeClient);
      }}
      class={`min-h-9 shrink-0 flex-row items-center justify-center gap-1.5 rounded-(--radius-xs) px-2 py-1 hover:bg-surface-hover ${focusRing}`}
    >
      <MiniIcon name="scan" />
      <Text class="text-(length:--text-label) text-ink-dim">重新扫描</Text>
    </Button>
  );

  const card = (row: SwitcherRow) => {
    const selected = selectedEntry() === row.entry;
    const status = STATE_TEXT[row.state];
    const tone = STATE_TONE[row.state];
    const protocol = agentByEntry(row.entry)?.transportLabel ?? "";
    const current = props.currentEngineId === row.entry;
    return (
      <Button
        testID={`engine-switcher-row-${row.entry}`}
        role="option"
        selected={selected}
        accessibilityLabel={`${agentName(row.entry)}：${status}`}
        accessibilityState={{ selected }}
        disabled={applying()}
        onPress={() => selectRow(row)}
        style={GRID_CELL}
        class={`min-h-[64px] min-w-0 flex-col justify-center gap-1 rounded-(--radius-sm) border px-2 py-2 ${focusRing} ${
          selected ? "border-accent bg-bubble" : "border-edge-strong bg-surface-raised"
        }`}
      >
        <View class="min-w-0 flex-row items-center gap-1.5">
          <EngineBadgeMark entry={row.entry} size={20} tone={selected ? "accent" : "ink-dim"} />
          <Text
            testID={`engine-switcher-name-${row.entry}`}
            style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
            class={`min-w-0 flex-1 text-(length:--text-ui) font-semibold ${selected ? "text-accent" : "text-ink"}`}
          >
            {agentName(row.entry)}
          </Text>
        </View>
        <View class="min-w-0 flex-row items-center gap-1">
          {protocol.length > 0 ? (
            <Text
              testID={`engine-switcher-protocol-${row.entry}`}
              style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
              class="min-w-0 flex-1 text-(length:--text-label) text-ink-dim"
            >
              {protocol}
            </Text>
          ) : null}
          {protocol.length > 0 ? <View class="self-stretch w-px shrink-0 bg-edge-strong" /> : null}
          {current ? (
            <View
              testID={`engine-switcher-current-${row.entry}`}
              accessibilityLabel="当前使用"
              class="shrink-0 rounded-(--radius-full) border border-edge-strong bg-bubble px-2 py-0.5"
            >
              <Text class="text-(length:--text-label) font-semibold text-accent">当前使用</Text>
            </View>
          ) : null}
          <View
            testID={`engine-switcher-state-${row.entry}`}
            accessibilityLabel={status}
            class="shrink-0 flex-row items-center gap-1"
          >
            {row.state === "ready" ? (
              <View
                testID={`engine-switcher-ready-dot-${row.entry}`}
                accessibilityElementsHidden
                class="min-h-2 min-w-2 shrink-0 rounded-(--radius-full) bg-positive"
              />
            ) : (
              <>
                <DecorativeGlyph
                  glyph={STATE_GLYPH[row.state]}
                  class={`text-(length:--text-label) font-semibold ${tone}`}
                />
                <Text class={`text-(length:--text-label) font-semibold ${tone}`}>{status}</Text>
              </>
            )}
          </View>
        </View>
      </Button>
    );
  };

  const group = (title: string, items: readonly SwitcherRow[], withRescan: boolean, withCatalogToggle: boolean) => {
    const pairs = pairRows(items);
    return (
      <View class="gap-2">
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-1.5">
            <Text class="text-(length:--text-heading) font-semibold text-ink">{title}</Text>
            <Text class="text-(length:--text-label) text-ink-dim">{String(items.length)}</Text>
          </View>
          {withRescan ? rescanButton() : null}
        </View>
        <View role="listbox" accessibilityLabel={`${title}的驱动引擎`} class="gap-2">
          {pairs.map((pair, index) => (
            <View class="flex-row gap-2">
              {pair.map((row) => card(row))}
              {pair.length === 1 ? (
                index === pairs.length - 1 && withCatalogToggle
                  ? catalogToggle(true)
                  : <View class={GRID_PLACEHOLDER} style={{ ...GRID_CELL, opacity: 0 }} />
              ) : null}
            </View>
          ))}
        </View>
      </View>
    );
  };

  const catalogToggle = (inCard = false) => (
    <Button
      testID="engine-switcher-catalog-toggle"
      expanded={catalogOpen()}
      accessibilityLabel={`查看全部 26 个支持列表，${catalogOpen() ? "收起" : "展开"}`}
      onPress={() => catalogOpen.set(!catalogOpen())}
      style={inCard ? GRID_CELL : undefined}
      class={`${
        inCard ? "min-h-[64px] min-w-0 gap-1 px-2" : "min-h-10 w-full gap-2 px-3"
      } flex-row items-center justify-center rounded-(--radius-sm) border border-dashed border-edge-strong bg-surface-raised py-2 hover:bg-surface-hover ${focusRing}`}
    >
      {inCard ? null : <MiniIcon name="catalog" />}
      <Text
        style={inCard ? { numberOfLines: 2, textAlign: "center" } : undefined}
        class={`${inCard ? "min-w-0 " : ""}text-(length:--text-label) font-semibold text-ink-dim`}
      >
        {catalogOpen() ? "收起列表" : "查看全部 26 个支持列表"}
      </Text>
      <MiniIcon name="next" rotate={catalogOpen() ? 90 : 0} />
    </Button>
  );

  const catalogList = () => (
    <View
      testID="engine-switcher-catalog-list"
      role="list"
      accessibilityLabel="全部 26 个支持的驱动引擎"
      class="gap-2"
    >
      {AGENT_CATALOG.map((item) => (
        <View
          testID={`engine-switcher-catalog-item-${item.entry}`}
          accessibilityLabel={`${item.name}，${item.transportLabel}`}
          class="flex-row items-start gap-2 rounded-(--radius-sm) border border-edge bg-surface-raised px-3 py-2"
        >
          <EngineBadgeMark entry={item.entry} size={20} />
          <View class="min-w-0 flex-1 gap-0.5">
            <Text
              style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
              class="text-(length:--text-copy) font-semibold text-ink"
            >
              {item.name}
            </Text>
            <Text class="text-(length:--text-label) leading-[1.4] text-ink-dim">{item.guidance}</Text>
          </View>
          <View class="shrink-0 rounded-(--radius-full) border border-edge-strong bg-bubble px-2 py-0.5">
            <Text class="text-(length:--text-label) font-semibold text-ink-dim">{item.transportLabel}</Text>
          </View>
        </View>
      ))}
    </View>
  );

  const recovery = (row: SwitcherRow) => {
    const copy = recoveryCopy(row.entry, row.state);
    if (copy === null) return null;
    const command = copy.command;
    const feedback = copyFeedback()?.entry === row.entry ? copyFeedback()!.result : null;
    const alert =
      feedback === "failed"
        ? COPY_FAILED_LABEL
        : feedback === "unconfirmed"
          ? COPY_UNCONFIRMED_LABEL
          : null;
    return (
      <View
        testID={`engine-switcher-recovery-${row.entry}`}
        class="gap-1.5 rounded-(--radius-sm) border border-warn bg-surface-raised px-3 py-2"
      >
        <Text
          testID={`engine-switcher-recovery-title-${row.entry}`}
          class="text-(length:--text-label) font-semibold text-ink"
        >
          {copy.title}
        </Text>
        <Text
          testID={`engine-switcher-recovery-hint-${row.entry}`}
          class="text-(length:--text-label) leading-[1.5] text-ink-dim"
        >
          {copy.step}
        </Text>
        {command === null ? null : (
          <View class="gap-1">
            <View class="flex-row items-center gap-2 rounded-(--radius-xs) border border-edge bg-code-bg pl-2.5 pr-1 py-1">
              <View selectable class="flex-1">
                <Text
                  testID={`engine-switcher-recovery-command-${row.entry}`}
                  class="font-mono text-(length:--text-label) text-ink"
                >
                  {command}
                </Text>
              </View>
              <Button
                testID={`engine-switcher-recovery-copy-${row.entry}`}
                hitSlop={5}
                accessibilityLabel={COPY_COMMAND_ACCESSIBLE_LABEL}
                onPress={() => copyRecovery(row.entry, command)}
                class={`min-h-8 flex-row items-center justify-center gap-1 rounded-(--radius-xs) px-2.5 py-1 hover:bg-surface-hover ${focusRing}`}
              >
                <MiniIcon name="copy" tone={feedback === "copied" ? "ink" : "ink-dim"} />
                <Text class={`text-(length:--text-label) ${feedback === "copied" ? "text-positive" : "text-ink"}`}>
                  {feedback === "copied" ? COPIED_LABEL : COPY_COMMAND_LABEL}
                </Text>
              </Button>
            </View>
            {alert === null ? null : (
              <Text
                testID={`engine-switcher-recovery-feedback-${row.entry}`}
                accessibilityLiveRegion="polite"
                class={`text-(length:--text-label) ${feedback === "failed" ? "text-danger" : "text-warn"}`}
              >
                {alert}
              </Text>
            )}
          </View>
        )}
        <Button
          testID={`engine-switcher-recheck-${row.entry}`}
          accessibilityLabel={`重新检查 ${agentName(row.entry)}`}
          onPress={() => recheck(row)}
          class={`min-h-9 self-start flex-row items-center justify-center gap-1.5 rounded-(--radius-xs) border border-edge-strong bg-surface-raised px-3 py-1 hover:bg-surface-hover ${focusRing}`}
        >
          <MiniIcon name="scan" tone="ink" />
          <Text class="text-(length:--text-label) font-semibold text-ink">重新检查</Text>
        </Button>
      </View>
    );
  };

  const selectedDetail = (row: SwitcherRow) => {
    const protocol = agentByEntry(row.entry)?.transportLabel ?? "";
    return (
      <View testID="engine-switcher-detail" class="gap-1.5">
        <View class="min-w-0 flex-row items-center gap-2">
          <EngineBadgeMark entry={row.entry} size={20} tone="accent" />
          <Text
            testID={`engine-switcher-detail-name-${row.entry}`}
            class="min-w-0 flex-1 text-(length:--text-heading) font-semibold text-ink"
          >
            {agentName(row.entry)}
          </Text>
        </View>
        <View class="min-w-0 flex-row items-center gap-2">
          {protocol.length > 0 ? (
            <Text
              testID={`engine-switcher-detail-protocol-${row.entry}`}
              style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
              class="min-w-0 flex-1 text-(length:--text-label) text-ink-dim"
            >
              {protocol}
            </Text>
          ) : null}
          {protocol.length > 0 ? <View class="self-stretch w-px shrink-0 bg-edge-strong" /> : null}
          <View
            testID={`engine-switcher-detail-state-${row.entry}`}
            accessibilityLabel={STATE_TEXT[row.state]}
            class="shrink-0 flex-row items-center gap-1"
          >
            {row.state === "ready" ? (
              <View
                testID={`engine-switcher-detail-ready-dot-${row.entry}`}
                accessibilityElementsHidden
                class="min-h-2 min-w-2 shrink-0 rounded-(--radius-full) bg-positive"
              />
            ) : (
              <>
                <DecorativeGlyph
                  glyph={STATE_GLYPH[row.state]}
                  class={`text-(length:--text-label) font-semibold ${STATE_TONE[row.state]}`}
                />
                <Text class={`text-(length:--text-label) font-semibold ${STATE_TONE[row.state]}`}>
                  {STATE_TEXT[row.state]}
                </Text>
              </>
            )}
          </View>
        </View>
        <Text class="text-(length:--text-label) leading-[1.5] text-ink-dim">{STATE_HINT[row.state]}</Text>
      </View>
    );
  };

  const readyLegend = () => (
    <View
      testID="engine-switcher-ready-legend"
      class="shrink-0 flex-row items-center justify-between gap-2 px-3 pb-2 pt-1"
    >
      <View class="flex-row items-center gap-1.5">
        <View
          testID="engine-switcher-ready-legend-dot"
          accessibilityElementsHidden
          class="min-h-2 min-w-2 shrink-0 rounded-(--radius-full) bg-positive"
        />
        <Text class="text-(length:--text-label) text-ink-dim">已就绪</Text>
      </View>
      <Text class="text-(length:--text-label) text-ink-dim">仅列出本机已安装的驱动引擎</Text>
    </View>
  );

  /** p1 Tab 5 Option A: a flat top-line environment summary above the settings hint. */
  const environmentSummary = () => {
    const ready = rows().filter((row) => row.state === "ready").length;
    const attention = blockedRows().length;
    return (
      <View class="shrink-0 px-4">
        <View testID="engine-switcher-summary" class="gap-1.5 border-t border-edge pt-3 pb-2">
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-1.5">
              <MiniIcon name="desk" />
              <Text class="text-(length:--text-label) font-semibold text-ink">本机环境</Text>
            </View>
            <Text testID="engine-switcher-summary-counts" class="shrink-0 text-(length:--text-label) text-ink-dim">
              {`已就绪 ${ready} · 需处理 ${attention}`}
            </Text>
          </View>
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-(length:--text-label) text-ink-dim">切换范围</Text>
            <Text class="text-(length:--text-label) text-ink">之后的新任务</Text>
          </View>
        </View>
      </View>
    );
  };

  const applyDisabled = (): boolean => applying() || selectedRow()?.state !== "ready";
  const usableRows = () =>
    rows().filter((row) => row.state === "ready" || row.state === "pending" || row.state === "checking");
  const blockedRows = () =>
    rows().filter((row) => row.state === "auth_unavailable" || row.state === "untrusted" || row.state === "probe_failed");
  const choicesView = () => {
    const usable = usableRows();
    const blocked = blockedRows();
    const toggleInUsable = blocked.length === 0 && usable.length % 2 === 1;
    const toggleInBlocked = blocked.length % 2 === 1;
    const toggleInline = rows().length > 0 && (toggleInUsable || toggleInBlocked);
    return (
      <View class="gap-3">
        <View role="group" accessibilityLabel="本机已发现的驱动引擎" class="gap-3">
          {usable.length > 0 ? group("已安装可用", usable, true, toggleInUsable) : null}
          {blocked.length > 0 ? group("需要处理", blocked, usable.length === 0, toggleInBlocked) : null}
        </View>
        {toggleInline ? null : catalogToggle(false)}
      </View>
    );
  };

  return (
    <>
      {props.open ? (
        <View
          testID="engine-switcher"
          class="absolute left-0 right-0 top-0 bottom-0 flex-row items-center justify-center bg-zone-bg"
        >
          <View
            testID="engine-switcher-card"
            role="dialog"
            accessibilityLabel="更换驱动引擎"
            style={CARD_BOX}
            class="min-h-0 flex-row overflow-hidden rounded-(--radius-md) bg-surface ring-1 ring-edge-strong"
          >
            <View
              testID="engine-switcher-left"
              class="w-[392px] min-h-0 shrink-0 flex-col border-r border-edge bg-chrome-bg"
            >
              <View class="shrink-0 flex-row items-center gap-2 px-4 pt-3 pb-2">
                <Button
                  testID="engine-switcher-back"
                  accessibilityLabel="返回设置"
                  onPress={props.onCancel}
                  class={`min-h-9 shrink-0 items-center justify-center rounded-(--radius-xs) border border-edge bg-surface-raised px-3 py-1 hover:bg-surface-hover ${focusRing}`}
                >
                  <View class="flex-row items-center gap-1">
                    <DecorativeGlyph glyph="‹" class="text-(length:--text-label) text-ink-dim" />
                    <Text class="text-(length:--text-label) text-ink-dim">返回</Text>
                  </View>
                </Button>
                <Text
                  style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
                  class="min-w-0 flex-1 text-(length:--text-title) font-semibold text-ink"
                >
                  更换驱动引擎
                </Text>
              </View>
              <View class="shrink-0 items-center px-4 pb-2">
                <FactoryScene stage={2} lit />
              </View>
              <Scroll
                testID="engine-switcher-detail-scroll"
                class="min-h-0 flex-1"
                contentClass="gap-2 px-4 pt-3 pb-2"
              >
                {selectedRow() === null ? (
                  <View testID="engine-switcher-idle" class="gap-1">
                    <View class="flex-row items-center gap-1.5">
                      <DecorativeGlyph
                        glyph="✦"
                        testID="engine-switcher-idle-mark"
                        class="text-(length:--text-heading) text-ink"
                      />
                      <Text testID="engine-switcher-idle-title" class="text-(length:--text-heading) font-semibold text-ink">
                        选择新的驱动引擎
                      </Text>
                    </View>
                    <Text testID="engine-switcher-idle-hint" class="text-(length:--text-label) leading-[1.5] text-ink-dim">
                      选择已就绪的驱动引擎，确认后生效。
                    </Text>
                  </View>
                ) : (
                  selectedDetail(selectedRow()!)
                )}
              </Scroll>
              {rows().length > 0 ? environmentSummary() : null}
              <View class="shrink-0 gap-1.5 border-t border-edge px-4 pt-2 pb-3">
                <View testID="engine-switcher-hint" class="min-w-0 flex-row items-center justify-center gap-1.5">
                  <MiniIcon name="info" testID="engine-switcher-hint-icon" />
                  <Text
                    style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
                    class="min-w-0 text-(length:--text-label) text-ink-dim"
                  >
                    切换不会中断正在执行的任务
                  </Text>
                </View>
                <Button
                  testID="engine-switcher-apply"
                  accessibilityLabel="确认应用驱动引擎"
                  disabled={applyDisabled()}
                  onPress={applySelected}
                  class={`min-h-10 w-full items-center justify-center rounded-(--radius-xs) px-4 py-2 ${focusRing} ${
                    applyDisabled()
                      ? "border border-edge-strong bg-surface-hover"
                      : "bg-accent"
                  }`}
                >
                  <Text
                    class={`text-(length:--text-label) font-semibold ${
                      applyDisabled() ? "text-ink-dim" : "text-primary-ink"
                    }`}
                  >
                    {applying() ? "正在保存……" : "确认应用"}
                  </Text>
                </Button>
              </View>
            </View>
            <View testID="engine-switcher-list" class="min-h-0 min-w-0 flex-1 flex-col bg-surface">
              {phase() === "scanning" ? (
                <View class="min-h-0 flex-1 flex-col">
                  <View class="shrink-0 flex-row items-center justify-end px-4 pt-3">{rescanButton()}</View>
                  <View class="flex-1 items-center justify-center gap-2 px-4">
                    <DecorativeGlyph
                      glyph="⋯"
                      testID="engine-switcher-scanning-mark"
                      class="text-(length:--text-heading) font-semibold text-accent"
                    />
                    <Text testID="engine-switcher-scanning" class="text-(length:--text-copy) text-ink-dim">
                      正在扫描本机驱动引擎……
                    </Text>
                  </View>
                </View>
              ) : phase() === "error" ? (
                <View class="min-h-0 flex-1 flex-col">
                  <View class="shrink-0 flex-row items-center justify-end px-4 pt-3">{rescanButton()}</View>
                  <View class="gap-2 px-4 py-4">
                    <Text testID="engine-switcher-error" class="text-(length:--text-copy) text-ink-dim">
                      暂时无法扫描本机驱动引擎，请点击重新扫描再试。
                    </Text>
                  </View>
                </View>
              ) : phase() === "empty" ? (
                <View class="min-h-0 flex-1 flex-col">
                  <View class="shrink-0 flex-row items-center justify-end px-4 pt-3">{rescanButton()}</View>
                  <View class="gap-2 px-4 py-4">
                    <View class="flex-row items-center gap-1.5">
                      <MiniIcon name="laptop" />
                      <Text testID="engine-switcher-empty" class="min-w-0 flex-1 text-(length:--text-copy) text-ink-dim">
                        未找到可用的驱动引擎，请点击重新扫描再试。
                      </Text>
                    </View>
                  </View>
                </View>
              ) : (
                <>
                  <Scroll testID="engine-switcher-scroll" class="min-h-0 flex-1" contentClass="gap-3 px-3 pt-3 pb-3">
                    {catalogOpen() ? (
                      <View class="gap-2">
                        <View class="flex-row items-center justify-between gap-2">
                          <Text class="text-(length:--text-heading) font-semibold text-ink">全部 26 个驱动引擎</Text>
                          {rescanButton()}
                        </View>
                        {catalogToggle(false)}
                        {catalogList()}
                      </View>
                    ) : (
                      <View class="gap-3">
                        {choicesView()}
                        {recoveryRow() === null ? null : recovery(recoveryRow()!)}
                      </View>
                    )}
                  </Scroll>
                  {!catalogOpen() && recoveryRow() === null ? readyLegend() : null}
                </>
              )}
            </View>
          </View>
        </View>
      ) : null}
    </>
  );
}
