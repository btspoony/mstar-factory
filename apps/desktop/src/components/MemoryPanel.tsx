import { Text, View, signal } from "nsh";
import { Button, Input } from "nsh/base";
import type { MindcoreCandidateUiPort } from "../console-state-ports";
import { DEFAULT_ASSISTANT_NAME, stripMstarIntentBlock } from "../console-state-copy";
import { DecorativeGlyph, SegmentedTabs, SettingsRow, SettingsSection } from "./ui-primitives";

export interface MemoryPanelScope {
  readonly id: string;
  readonly label: string;
  readonly isGlobal?: boolean;
}

export interface MemoryPanelItem {
  readonly id: string;
  readonly scopeId: string;
  readonly scopeLabel: string;
  readonly text: string;
  readonly status: "pending" | "kept";
  readonly meta?: string;
  readonly isGlobal?: boolean;
}

export interface MemoryPanelProps {
  readonly scopeId: string;
  readonly scopes: readonly MemoryPanelScope[];
  readonly items: readonly MemoryPanelItem[];
  readonly inDrawer?: boolean;
  readonly actionNotice?: string | null;
  readonly onScopeChange: (scopeId: string) => void;
  readonly onKeep: (item: MemoryPanelItem) => void;
  readonly onIgnore: (item: MemoryPanelItem) => void;
  readonly onKeepAll: (scopeId: string) => void;
  readonly onSync: (item: MemoryPanelItem, targetScopeId: string) => void;
  readonly detailMode?: boolean;
  readonly assistantName?: string;
  readonly mindcoreLiveConnected?: boolean;
  readonly mcpBinaryAvailable?: boolean;
  readonly mcpCommandHint?: string;
}

export function memoryMcpStatusText(mcpBinaryAvailable?: boolean): string {
  if (mcpBinaryAvailable === true) return "mstar-factory-mind MCP：可用（stdio）";
  if (mcpBinaryAvailable === false) return "mstar-factory-mind MCP：未就绪";
  return "mstar-factory-mind MCP：状态未提供";
}

export function memoryNoticeText(
  actionNotice: string | null | undefined,
  detailMode?: boolean,
): string | null {
  if (actionNotice == null || actionNotice.trim() === "") return null;
  const stripped = stripMstarIntentBlock(actionNotice);
  if (detailMode === true) return stripped;
  return stripped
    .replace(/Mindcore/g, "偏好库")
    .replace(/Herdr/g, "终端")
    .replace(/MStar View/g, "在线预览");
}

export interface MemorySyncResult {
  readonly ok: boolean;
  readonly message: string;
}

/**
 * Syncs one kept preference into another factory using the real cross-factory
 * preview + explicit adopt port. Never writes local-only state to fake success.
 */
export async function syncKeptMemoryItem(
  port: MindcoreCandidateUiPort,
  sourceScopeId: string,
  itemText: string,
  targetScopeId: string,
): Promise<MemorySyncResult> {
  if (targetScopeId.trim() === "") {
    return { ok: false, message: "当前暂无其他可同步的项目，本次未同步。" };
  }
  if (targetScopeId === sourceScopeId) {
    return { ok: false, message: "目标项目与当前项目相同，未执行同步。" };
  }
  if (typeof port.adoptPreview !== "function" || typeof port.adopt !== "function") {
    return { ok: false, message: "跨项目经验同步接口尚未接入，本次未同步。" };
  }

  try {
    const previewRes = await port.adoptPreview(targetScopeId, sourceScopeId);
    if (!previewRes.ok) {
      return { ok: false, message: previewRes.message };
    }
    const preview = previewRes.preview;
    const records = preview?.records ?? [];
    const needle = itemText.trim();
    const match = needle === "" ? undefined : records.find((record) => record.text.trim() === needle);
    if (preview === undefined || match === undefined) {
      return {
        ok: false,
        message:
          records.length === 0
            ? "来源项目暂无可同步的经验记录，本次未同步。"
            : "未在来源项目中找到与这条偏好匹配的可同步记录，本次未同步。",
      };
    }
    const adoptRes = await port.adopt(
      targetScopeId,
      preview.sourceMindId,
      match.kind === "record" ? { recordId: match.id } : { entryId: match.id },
    );
    return { ok: adoptRes.ok, message: adoptRes.message };
  } catch {
    return { ok: false, message: "同步偏好时发生异常，本次未写入。" };
  }
}

const focusRing = "focus-visible:ring-2 focus-visible:ring-focus";

type MemoryStatusFilter = "all" | "kept" | "pending";

const STATUS_FILTER_OPTIONS: readonly {
  readonly value: MemoryStatusFilter;
  readonly label: string;
  readonly testID: string;
}[] = [
  { value: "all", label: "全部", testID: "memory-filter-all" },
  { value: "kept", label: "已生效", testID: "memory-filter-kept" },
  { value: "pending", label: "待确认", testID: "memory-filter-pending" },
];

/**
 * Shared modular MemoryPanel reused by the 记忆与经验 module page and the
 * Canvas slide-over drawer. All data and callbacks are injected via props.
 */
export function MemoryPanel(props: MemoryPanelProps) {
  const assistantName = () => props.assistantName ?? DEFAULT_ASSISTANT_NAME;
  const query = signal("");
  const statusFilter = signal<MemoryStatusFilter>("all");
  const inDrawer = () => props.inDrawer === true;

  const scopeTabs = (): readonly MemoryPanelScope[] => {
    const concrete = props.scopes.filter((scope) => scope.id !== "all");
    return inDrawer() ? concrete : [{ id: "all", label: "全部" }, ...concrete];
  };

  const effectiveScopeId = (): string => {
    const current = props.scopeId;
    if (inDrawer() && current === "all") {
      return scopeTabs()[0]?.id ?? "all";
    }
    return current;
  };

  const scopedItems = (): readonly MemoryPanelItem[] => {
    const scope = effectiveScopeId();
    return scope === "all" ? props.items : props.items.filter((item) => item.scopeId === scope);
  };

  const matchingItems = (): readonly MemoryPanelItem[] => {
    const needle = query().trim().toLowerCase();
    if (needle === "") return scopedItems();
    return scopedItems().filter(
      (item) =>
        item.text.toLowerCase().includes(needle) ||
        item.scopeLabel.toLowerCase().includes(needle),
    );
  };

  const pendingItems = () =>
    statusFilter() === "kept"
      ? []
      : matchingItems().filter((item) => item.status === "pending");
  const scopePendingItems = () => scopedItems().filter((item) => item.status === "pending");
  const keptItems = () =>
    statusFilter() === "pending"
      ? []
      : matchingItems().filter((item) => item.status === "kept");

  const syncTargets = (item: MemoryPanelItem): readonly MemoryPanelScope[] =>
    props.scopes.filter(
      (scope) => scope.id !== "all" && scope.id !== item.scopeId && scope.isGlobal !== true,
    );

  return (
    <View
      testID={inDrawer() ? "memory-panel-drawer" : "memory-panel"}
      class={inDrawer() ? "gap-3" : "w-full max-w-[920px] self-center gap-4"}
    >
      {!inDrawer() ? (
        <View class="gap-1 px-1">
          <Text testID="memory-page-title" class="text-(length:--text-title) font-semibold text-ink">
            记忆与经验
          </Text>
          <Text testID="memory-page-subtitle" class="text-(length:--text-label) text-ink-dim">
            {`管理${assistantName()}在每个项目中记住的偏好。`}
          </Text>
        </View>
      ) : null}

      {props.detailMode === true ? (
        <View
          testID="memory-denoise-banner"
          class="gap-1.5 rounded-(--radius-md) border border-edge bg-surface-raised px-3 py-2.5"
        >
          <Text
            testID="memory-denoise-hint"
            class="text-(length:--text-label) font-semibold text-ink-dim"
          >
            已去噪：仅沉淀规矩/决定/纠偏
          </Text>
          <View class="flex-row flex-wrap items-center gap-2">
            <Text testID="memory-version-status" class="text-(length:--text-label) text-ink-faint">
              {`Mindcore 0.6.2${
                props.mindcoreLiveConnected === true
                  ? " · 实时已连接"
                  : props.mindcoreLiveConnected === false
                    ? " · 暂未实时连接"
                    : ""
              }`}
            </Text>
            <Text testID="memory-mcp-status" class="text-(length:--text-label) text-ink-faint">
              {memoryMcpStatusText(props.mcpBinaryAvailable)}
            </Text>
            <Text testID="memory-mcp-hint" class="text-(length:--text-label) text-ink-faint">
              {props.mcpCommandHint !== undefined && props.mcpCommandHint.trim() !== ""
                ? props.mcpCommandHint
                : "stdio 接入命令未提供"}
            </Text>
          </View>
        </View>
      ) : null}

      <View class="flex-row flex-wrap items-center gap-2">
        <Input
          testID="memory-search-input"
          accessibilityLabel="搜索偏好"
          value={query()}
          placeholder="搜索偏好…"
          onChange={(event) => query.set(event.value)}
          class={`min-h-9 min-w-[180px] flex-1 rounded-(--radius-xs) border border-edge-strong bg-code-bg px-2.5 py-1 text-(length:--text-label) text-ink ${focusRing}`}
        />
        <SegmentedTabs
          options={STATUS_FILTER_OPTIONS}
          value={statusFilter()}
          onChange={(next: MemoryStatusFilter) => statusFilter.set(next)}
          accessibilityLabel="偏好状态"
          testID="memory-filter"
        />
      </View>

      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <View
          role="tablist"
          accessibilityLabel="偏好范围筛选"
          class="min-w-0 flex-row flex-wrap items-center gap-1.5"
        >
          {scopeTabs().map((tab) => {
            const selected = effectiveScopeId() === tab.id;
            return (
              <Button
                testID={tab.id === "all" ? "memory-scope-all" : `memory-scope-${tab.id}`}
                role="tab"
                accessibilityState={{ selected }}
                onPress={() => props.onScopeChange(tab.id)}
                class={`min-h-7 items-center justify-center rounded-(--radius-full) border px-2.5 py-0.5 ${focusRing} ${
                  selected ? "border-accent bg-bubble" : "border-edge bg-surface-raised"
                }`}
              >
                <Text
                  class={`text-(length:--text-label) ${
                    selected ? "font-semibold text-accent" : "text-ink-dim"
                  }`}
                >
                  {tab.label}
                </Text>
              </Button>
            );
          })}
        </View>
        <Button
          testID="memory-keep-all"
          disabled={scopePendingItems().length === 0}
          onPress={() => props.onKeepAll(effectiveScopeId())}
          class={`min-h-8 items-center justify-center rounded-(--radius-sm) border px-3 py-1 disabled:opacity-40 ${focusRing} ${
            scopePendingItems().length === 0 ? "border-edge bg-surface-raised" : "border-positive bg-bubble"
          }`}
        >
          <Text
            class={`text-(length:--text-label) font-semibold ${
              scopePendingItems().length === 0 ? "text-ink-dim" : "text-positive"
            }`}
          >
            {`全部记住（${scopePendingItems().length}）`}
          </Text>
        </Button>
      </View>

      {memoryNoticeText(props.actionNotice, props.detailMode) !== null ? (
        <View
          testID="memory-panel-notice"
          class="rounded-(--radius-sm) border border-edge bg-bubble px-3 py-2"
        >
          <Text class="text-(length:--text-label) text-accent">
            {memoryNoticeText(props.actionNotice, props.detailMode)}
          </Text>
        </View>
      ) : null}

      <View class="gap-3">
        {statusFilter() !== "pending" ? (
          <SettingsSection testID="memory-kept-section">
            <View class="flex-row items-center justify-between gap-2 px-1">
              <View class="flex-row items-center gap-2">
                <Text class="text-(length:--text-copy) font-semibold text-ink">已生效偏好</Text>
                <View class="rounded-(--radius-full) border border-positive bg-surface px-2 py-0.5">
                  <Text class="text-(length:--text-label) text-positive">
                    {String(keptItems().length)}
                  </Text>
                </View>
              </View>
              <Text class="text-(length:--text-label) text-ink-faint">已记住的偏好</Text>
            </View>
            {keptItems().length === 0 ? (
              <Text class="px-1 text-(length:--text-label) text-ink-faint">
                {query().trim() !== "" ? "没有匹配的偏好。" : "暂无已生效偏好。"}
              </Text>
            ) : (
              keptItems().map((item) => (
                <SettingsRow testID={`memory-kept-${item.id}`}>
                  <View class="min-w-0 flex-1 flex-row items-start gap-2">
                    <DecorativeGlyph
                      glyph="✓"
                      class="text-(length:--text-label) font-semibold text-positive"
                    />
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="text-(length:--text-label) text-ink-faint">{item.scopeLabel}</Text>
                      <Text class="text-(length:--text-copy) text-ink">
                        {stripMstarIntentBlock(item.text)}
                      </Text>
                    </View>
                  </View>
                  {item.isGlobal === true ? (
                    <View class="shrink-0 rounded-(--radius-full) border border-edge bg-surface px-2 py-0.5">
                      <Text class="text-(length:--text-label) text-ink-faint">全局</Text>
                    </View>
                  ) : syncTargets(item).length > 0 ? (
                    <View class="shrink-0 flex-row flex-wrap items-center justify-end gap-1">
                      {syncTargets(item).map((target) => (
                        <Button
                          testID={`memory-sync-${item.id}-${target.id}`}
                          onPress={() => props.onSync(item, target.id)}
                          class={`min-h-7 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5 ${focusRing}`}
                        >
                          <Text class="text-(length:--text-label) text-ink-dim">
                            {`同步到其他项目 · ${target.label}`}
                          </Text>
                        </Button>
                      ))}
                    </View>
                  ) : null}
                </SettingsRow>
              ))
            )}
          </SettingsSection>
        ) : null}

        {statusFilter() !== "kept" ? (
          <SettingsSection testID="memory-pending-section">
            <View class="flex-row items-center justify-between gap-2 px-1">
              <View class="flex-row items-center gap-2">
                <Text class="text-(length:--text-copy) font-semibold text-ink-dim">待确认候选</Text>
                <View class="rounded-(--radius-full) border border-warn bg-surface px-2 py-0.5">
                  <Text class="text-(length:--text-label) text-warn">
                    {String(pendingItems().length)}
                  </Text>
                </View>
              </View>
              <Text class="text-(length:--text-label) text-ink-faint">确认后才会生效</Text>
            </View>
            {pendingItems().length === 0 ? (
              <Text class="px-1 text-(length:--text-label) text-ink-faint">
                {query().trim() !== "" ? "没有匹配的偏好。" : "暂无待确认候选。"}
              </Text>
            ) : (
              pendingItems().map((item) => (
                <SettingsRow testID={`memory-candidate-${item.id}`}>
                  <View class="min-w-0 flex-1 gap-0.5">
                    <View class="flex-row flex-wrap items-center gap-2">
                      <Text class="text-(length:--text-label) text-ink-faint">{item.scopeLabel}</Text>
                      {item.meta !== undefined ? (
                        <Text class="text-(length:--text-label) text-ink-faint">{item.meta}</Text>
                      ) : null}
                    </View>
                    <Text class="text-(length:--text-copy) text-ink">
                      {stripMstarIntentBlock(item.text)}
                    </Text>
                  </View>
                  <View class="shrink-0 flex-row items-center gap-2">
                    <Button
                      testID={`memory-drop-${item.id}`}
                      onPress={() => props.onIgnore(item)}
                      class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface px-2.5 py-1 ${focusRing}`}
                    >
                      <Text class="text-(length:--text-label) text-ink-dim">忽略</Text>
                    </Button>
                    <Button
                      testID={`memory-promote-${item.id}`}
                      onPress={() => props.onKeep(item)}
                      class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-positive bg-bubble px-2.5 py-1 ${focusRing}`}
                    >
                      <Text class="text-(length:--text-label) font-semibold text-positive">确认</Text>
                    </Button>
                  </View>
                </SettingsRow>
              ))
            )}
          </SettingsSection>
        ) : null}
      </View>
    </View>
  );
}
