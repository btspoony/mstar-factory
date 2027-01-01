import { Scroll, Text, View, effect, keymap, type JSX } from "nsh";
import { Button } from "nsh/base";
import type {
  ExternalBrainModel,
  ExternalBrainModelPreference,
  ExternalBrainProvider,
} from "../../../../packages/hub/src/external-brain-port.ts";
import { selectableModel, type CatalogTier, type ModelDrawerViewState } from "../model-catalog";
import { MiniIcon } from "./RepoMountPanel";

interface ModelDrawerProps {
  readonly open: boolean;
  readonly engineName: string;
  readonly tier: CatalogTier;
  readonly view: ModelDrawerViewState;
  readonly selected: ExternalBrainModelPreference | null;
  readonly onSelect: (pref: ExternalBrainModelPreference | null) => void;
  readonly onRetry?: () => void;
  readonly onClose: () => void;
}

export interface ModalScrimProps {
  readonly testID?: string;
  readonly onPress: () => void;
}

/** Translucent dark scrim (NSH-safe, no CSS blur); pressing it closes the modal. */
export function ModalScrim(props: ModalScrimProps): JSX.Element {
  return (
    <View
      testID={props.testID}
      accessibilityElementsHidden
      focusable={false}
      onPress={props.onPress}
      class="absolute left-0 right-0 top-0 bottom-0 bg-canvas-bg opacity-75"
    />
  );
}

function formatContextWindow(tokens: number): string {
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}K` : String(tokens);
}

const TIER_LABELS: Record<CatalogTier, string> = {
  catalog: "完整模型目录",
  default_only: "仅默认模型",
  session_advertised: "会话通告",
  unavailable: "引擎默认",
};

const focusRing = "focus-visible:ring-2 focus-visible:ring-focus";

function activeCatalogModel(
  view: Extract<ModelDrawerViewState, { kind: "catalog" }>,
  selected: ExternalBrainModelPreference | null,
): { provider: ExternalBrainProvider; model: ExternalBrainModel } | null {
  if (selected !== null) {
    for (const provider of view.realProviders) {
      if (selected.provider !== undefined && provider.id !== selected.provider) continue;
      const model = provider.models.find((item) => item.modelId === selected.modelId);
      if (model !== undefined) return { provider, model };
    }
  }
  for (const provider of view.realProviders) {
    const fallback = provider.models.find((model) => model.isDefault) ?? provider.models[0];
    if (fallback !== undefined) return { provider, model: fallback };
  }
  return null;
}

/** Four-tier model and Provider picker; host-managed rows stay read-only and never select. */
export function ModelDrawer(props: ModelDrawerProps) {
  effect(() => {
    if (!props.open) return;
    return keymap.bind("escape", () => props.onClose());
  });

  const renderCatalog = (view: Extract<ModelDrawerViewState, { kind: "catalog" }>) => {
    if (view.loading) {
      return (
        <Text testID="model-loading" class="py-4 text-(length:--text-copy) text-ink-dim">
          正在读取模型目录……
        </Text>
      );
    }
    if (view.error !== null) {
      return (
        <View
          testID="model-error"
          class="gap-2 rounded-(--radius-md) border border-edge bg-surface px-3 py-3"
        >
          <Text class="text-(length:--text-copy) text-warn">暂时无法读取模型目录</Text>
          {props.onRetry !== undefined ? (
            <Button
              testID="model-retry"
              onPress={() => props.onRetry?.()}
              class={`min-h-9 self-start items-center justify-center rounded-(--radius-md) border border-edge-strong bg-surface-raised px-3 py-1 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-ink">重试</Text>
            </Button>
          ) : null}
        </View>
      );
    }
    const active = activeCatalogModel(view, props.selected);
    return (
      <>
        <View testID="model-drawer-real-providers" role="radiogroup" class="gap-2">
          <Button
            testID="model-option-follow-default"
            role="radio"
            accessibilityState={{ checked: props.selected === null }}
            onPress={() => props.onSelect(null)}
            class={`min-h-11 w-full flex-row items-center gap-2 rounded-(--radius-md) border px-3 py-2 ${focusRing} ${
              props.selected === null ? "border-accent bg-bubble" : "border-edge bg-surface"
            }`}
          >
            <MiniIcon name="catalog" tone={props.selected === null ? "ink" : "ink-dim"} />
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-(length:--text-copy) font-semibold text-ink">跟随引擎默认</Text>
              <Text class="text-(length:--text-label) text-ink-faint">由驱动引擎自动选择模型</Text>
            </View>
          </Button>
          <View class="flex-row items-center justify-between">
            <Text class="text-(length:--text-label) font-semibold text-ink-dim">可选 Provider</Text>
            <Text class="text-(length:--text-label) text-accent">可透传覆盖</Text>
          </View>
          {view.realProviders.map((provider) => (
            <View testID={`model-provider-${provider.id}`} class="gap-1.5">
              <Text class="text-(length:--text-label) text-ink-faint">
                {provider.displayName ?? provider.id}
              </Text>
              {provider.models.map((model) => {
                const checked =
                  props.selected?.modelId === model.modelId &&
                  (props.selected.provider === undefined || props.selected.provider === provider.id);
                return (
                  <Button
                    testID={`model-option-${provider.id}-${model.modelId}`}
                    role="radio"
                    accessibilityState={{ checked }}
                    onPress={() => {
                      const next = selectableModel({ provider, model });
                      if (next !== null) props.onSelect(next);
                    }}
                    class={`min-h-11 w-full flex-col items-start gap-0.5 rounded-(--radius-md) border px-3 py-2 ${focusRing} ${
                      checked ? "border-accent bg-bubble" : "border-edge bg-surface"
                    }`}
                  >
                    <View class="flex-row items-center gap-2">
                      <Text class="text-(length:--text-copy) font-semibold text-ink">
                        {model.displayName ?? model.modelId}
                      </Text>
                      {model.isDefault ? (
                        <Text class="text-(length:--text-label) text-accent">默认</Text>
                      ) : null}
                    </View>
                    <Text class="text-(length:--text-label) text-ink-faint">{model.modelId}</Text>
                  </Button>
                );
              })}
            </View>
          ))}
        </View>

        {active !== null ? (
          <View
            testID="model-meta-panel"
            class="gap-2 rounded-(--radius-md) border border-edge bg-surface px-3 py-2"
          >
            <View class="gap-1">
              <Text class="text-(length:--text-label) font-semibold text-ink-dim">模型元信息</Text>
              <Text class="text-(length:--text-label) text-ink-faint">
                只读元信息 · 当前版本暂不支持覆盖
              </Text>
            </View>
            <View class="flex-row flex-wrap gap-1">
              {active.model.contextWindow !== undefined ? (
                <Text class="rounded-(--radius-full) bg-bubble px-2 py-0.5 text-(length:--text-label) text-ink-dim">
                  {`上下文：${formatContextWindow(active.model.contextWindow)}`}
                </Text>
              ) : null}
              {active.model.capabilities.map((capability) => (
                <Text
                  class="rounded-(--radius-full) bg-bubble px-2 py-0.5 text-(length:--text-label) text-ink-dim"
                >
                  {capability}
                </Text>
              ))}
            </View>
            {active.model.reasoningEfforts.length > 0 ? (
              <Text class="text-(length:--text-label) text-ink-dim">
                {`推理强度：${active.model.reasoningEfforts.join(" / ")}`}
              </Text>
            ) : null}
          </View>
        ) : null}

        {view.managedProviders.length > 0 ? (
          <View testID="model-drawer-managed-providers" class="gap-2">
            <Text class="text-(length:--text-label) font-semibold text-ink-dim">
              宿主账号托管 · 只读
            </Text>
            {view.managedProviders.map((provider) => (
              <View class="gap-1.5">
                <Text class="text-(length:--text-label) text-ink-faint">
                  {provider.displayName ?? provider.id}
                </Text>
                {provider.models.map((model) => (
                  <Button
                    testID={`model-option-${provider.id}-${model.modelId}`}
                    role="radio"
                    disabled={true}
                    accessibilityState={{ checked: false, disabled: true }}
                    class="min-h-11 w-full flex-col items-start gap-0.5 rounded-(--radius-md) border border-edge bg-surface px-3 py-2 opacity-60"
                  >
                    <View class="flex-row items-center gap-2">
                      <Text class="text-(length:--text-copy) text-ink-dim">
                        {model.displayName ?? model.modelId}
                      </Text>
                      <Text class="text-(length:--text-label) text-ink-faint">不可选为覆盖 ID</Text>
                    </View>
                    <Text class="text-(length:--text-label) text-ink-faint">{model.modelId}</Text>
                  </Button>
                ))}
              </View>
            ))}
          </View>
        ) : null}
      </>
    );
  };

  const renderBody = () => {
    const view = props.view;
    if (view.kind === "catalog") return renderCatalog(view);
    if (view.kind === "default_only") {
      return (
        <View
          testID="model-default-only"
          class="gap-2 rounded-(--radius-md) border border-edge bg-surface px-3 py-3"
        >
          <View class="flex-row items-center gap-2">
            <Text class="text-(length:--text-heading) font-semibold text-ink">
              {view.defaultModel ?? "默认模型"}
            </Text>
            <Text class="text-(length:--text-label) text-accent">默认</Text>
          </View>
          <Text class="text-(length:--text-label) text-ink-dim">
            {`Provider：${view.defaultProvider ?? "引擎默认"}`}
          </Text>
          <Text class="text-(length:--text-copy) text-ink-dim">
            当前驱动引擎直接沿用宿主默认配置运行，无需在此另行切换模型。
          </Text>
        </View>
      );
    }
    if (view.kind === "session_advertised") {
      if (!view.sessionOpen) {
        return (
          <View
            testID="model-session-closed"
            class="gap-2 rounded-(--radius-md) border border-edge bg-surface px-3 py-3"
          >
            <Text class="self-start rounded-(--radius-full) bg-bubble px-2 py-0.5 text-(length:--text-label) text-ink-dim">
              会话尚未建立
            </Text>
            <Text class="text-(length:--text-heading) font-semibold text-ink">
              会话建立后自动读取模型
            </Text>
            <Text class="text-(length:--text-copy) text-ink-dim">
              {`${props.engineName} 会在打开会话后通告当前可用的模型列表与默认选择。`}
            </Text>
          </View>
        );
      }
      return (
        <View role="radiogroup" class="gap-2">
          <Text class="text-(length:--text-label) font-semibold text-ink-dim">
            会话已打开 · 可用模型
          </Text>
          <Button
            testID="model-option-follow-default"
            role="radio"
            accessibilityState={{ checked: props.selected === null }}
            onPress={() => props.onSelect(null)}
            class={`min-h-11 w-full flex-row items-center gap-2 rounded-(--radius-md) border px-3 py-2 ${focusRing} ${
              props.selected === null ? "border-accent bg-bubble" : "border-edge bg-surface"
            }`}
          >
            <MiniIcon name="catalog" tone={props.selected === null ? "ink" : "ink-dim"} />
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-(length:--text-copy) font-semibold text-ink">跟随引擎默认</Text>
              <Text class="text-(length:--text-label) text-ink-faint">由驱动引擎自动选择模型</Text>
            </View>
          </Button>
          {view.advertised.map((model) => {
            const checked = props.selected?.modelId === model.modelId;
            return (
              <Button
                testID={`model-option-${model.modelId}`}
                role="radio"
                accessibilityState={{ checked }}
                onPress={() => props.onSelect({ modelId: model.modelId })}
                class={`min-h-11 w-full flex-col items-start gap-0.5 rounded-(--radius-md) border px-3 py-2 ${focusRing} ${
                  checked ? "border-accent bg-bubble" : "border-edge bg-surface"
                }`}
              >
                <View class="flex-row items-center gap-2">
                  <Text class="text-(length:--text-copy) font-semibold text-ink">
                    {model.displayName ?? model.modelId}
                  </Text>
                  {model.modelId === view.current?.modelId ? (
                    <Text class="text-(length:--text-label) text-accent">当前会话模型</Text>
                  ) : null}
                </View>
                <Text class="text-(length:--text-label) text-ink-faint">{model.modelId}</Text>
              </Button>
            );
          })}
        </View>
      );
    }
    return (
      <View
        testID="model-unavailable"
        class="gap-2 rounded-(--radius-md) border border-edge bg-surface px-3 py-3"
      >
        <Text class="text-(length:--text-heading) font-semibold text-ink">使用引擎默认模型</Text>
        <Text class="text-(length:--text-copy) text-ink-dim">
          {`${props.engineName} 当前未向控制台公开可选模型列表，任务将直接按引擎自身的默认模型配置执行。`}
        </Text>
      </View>
    );
  };

  const renderFooterNote = () => {
    const view = props.view;
    if (view.kind === "default_only") {
      return (
        <Text testID="model-drawer-footer-note" class="text-(length:--text-label) text-ink-dim">
          {`使用默认：${view.defaultModel ?? "默认模型"}`}
        </Text>
      );
    }
    if (view.kind === "session_advertised") {
      return (
        <Text testID="model-drawer-footer-note" class="text-(length:--text-label) text-ink-dim">
          {view.sessionOpen
            ? `当前会话：${props.selected?.modelId ?? view.current?.modelId ?? "默认模型"}`
            : "等待会话建立"}
        </Text>
      );
    }
    if (view.kind === "unavailable") {
      return (
        <Text testID="model-drawer-footer-note" class="text-(length:--text-label) text-ink-dim">
          使用引擎默认模型
        </Text>
      );
    }
    return (
      <View class="min-w-0 flex-col gap-0.5">
        <Text class="text-(length:--text-label) text-ink-faint">已保存偏好</Text>
        <Text testID="model-drawer-footer-note" class="text-(length:--text-label) text-ink-dim">
          {props.selected ? `已选：${props.selected.modelId}` : "默认模型"}
        </Text>
      </View>
    );
  };

  return (
    <>
      {props.open ? (
        <View class="absolute left-0 right-0 top-0 bottom-0 flex-row justify-end">
          <ModalScrim testID="model-drawer-backdrop" onPress={props.onClose} />
          <View
            testID="model-drawer"
            role="dialog"
            accessibilityLabel="模型与 Provider"
            class="h-full w-[364px] flex-col border-l border-edge-strong bg-surface-raised"
          >
            <View class="flex-row items-center gap-2 border-b border-edge px-3 py-3">
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-(length:--text-heading) font-semibold text-ink">模型与 Provider</Text>
                <Text testID="model-drawer-subtitle" class="text-(length:--text-label) text-ink-dim">
                  {`驱动引擎：${props.engineName} · ${TIER_LABELS[props.tier]}`}
                </Text>
              </View>
            </View>

            <Scroll testID="model-drawer-scroll" class="min-h-0 flex-1" contentClass="gap-3 px-3 py-3">
              {renderBody()}
            </Scroll>

            <View class="flex-row items-center gap-2 border-t border-edge px-3 py-2">
              <View class="min-w-0 flex-1">{renderFooterNote()}</View>
              <Button
                testID="model-drawer-done"
                onPress={props.onClose}
                class={`min-h-9 items-center justify-center rounded-(--radius-md) bg-bubble px-4 py-1 ${focusRing}`}
              >
                <Text class="text-(length:--text-label) font-semibold text-accent">完成</Text>
              </Button>
            </View>
          </View>
        </View>
      ) : null}
    </>
  );
}
