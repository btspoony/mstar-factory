/**
 * Recursive OpenUI surface renderer mapping sanitized AST trees strictly onto
 * the closed 12-component Factory Soft Dark preset library.
 */
import { Text, View, signal, type ViewProps } from "nsh";
import { Button } from "nsh/base";
import type { SafeOpenUIAction } from "./actions";
import type { LiveRefDataSource } from "./live-ref";
import type {
  OpenUIBoardOutcome,
  OpenUIFallbackOutcome,
  SanitizedOpenUINode,
} from "./parser";
import {
  ActionBar,
  ArtifactLink,
  Callout,
  CanvasBoard,
  Checklist,
  CompareTable,
  DecisionCard,
  FactoryLiveCard,
  MetricStrip,
  MindCandidateCard,
  SplitGrid,
  Timeline,
  type OpenUIChecklistItem,
  type OpenUIDecisionOption,
  type OpenUIMetricItem,
  type OpenUITimelineItem,
  type OpenUITone,
} from "./presets";

export interface OpenUISurfaceItem {
  readonly surfaceId: string;
  readonly outcome: OpenUIBoardOutcome | OpenUIFallbackOutcome;
  readonly pinned: boolean;
  readonly streaming?: boolean;
}

export interface OpenUIActionMeta {
  readonly surfaceId: string;
  readonly originComponent: "DecisionCard" | "ActionBar" | "ArtifactLink";
  readonly decisionOptionId?: string;
  readonly decisionBundle?: string;
  readonly decisionCardId?: string;
  readonly humanConfirmed?: boolean;
  readonly source?: "owner_click";
}

export type OpenUIActionHandler = (
  action: SafeOpenUIAction,
  meta: OpenUIActionMeta,
) => void;

export interface OpenUISurfaceRendererProps {
  readonly surface: OpenUISurfaceItem;
  readonly liveSource: LiveRefDataSource;
  readonly narrow?: boolean;
  readonly assistantName?: string;
  readonly decisionSelections?: Readonly<Record<string, string | null>>;
  readonly onSelectDecisionOption?: (key: string, optionId: string) => void;
  readonly onAction: OpenUIActionHandler;
  readonly onPinToggle?: (surfaceId: string, nextPinned: boolean) => void;
  readonly onDismiss?: (surfaceId: string) => void;
}

const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-focus";

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asTone(value: unknown): OpenUITone | undefined {
  if (value === "info" || value === "warn" || value === "danger" || value === "positive") {
    return value;
  }
  return undefined;
}

function asChildNodes(value: unknown): readonly SanitizedOpenUINode[] {
  if (!Array.isArray(value)) return [];
  const out: SanitizedOpenUINode[] = [];
  for (const item of value) {
    if (
      typeof item === "object" &&
      item !== null &&
      (item as { type?: unknown }).type === "element" &&
      typeof (item as { typeName?: unknown }).typeName === "string"
    ) {
      out.push(item as SanitizedOpenUINode);
    }
  }
  return out;
}

export function OpenUISurfaceRenderer(props: OpenUISurfaceRendererProps) {
  // Keeps in-progress human selections isolated per renderer instance when
  // uncontrolled so live snapshot updates never wipe an unconfirmed choice.
  const localDecisionSelections = signal<Readonly<Record<string, string | null>>>({});

  function selectDecisionOption(surfaceId: string, cardKey: string, optionId: string): void {
    const fullKey = `${surfaceId}:${cardKey}`;
    if (props.onSelectDecisionOption) {
      props.onSelectDecisionOption(fullKey, optionId);
    } else {
      localDecisionSelections.set({
        ...localDecisionSelections(),
        [fullKey]: optionId,
      });
    }
  }

  function currentDecisionSelection(surfaceId: string, cardKey: string): string | null {
    const fullKey = `${surfaceId}:${cardKey}`;
    if (props.onSelectDecisionOption) {
      return props.decisionSelections?.[fullKey] ?? null;
    }
    return localDecisionSelections()[fullKey] ?? null;
  }

  function renderNode(
    node: SanitizedOpenUINode,
    keyPath: string,
    boardMeta: {
      readonly surfaceId: string;
      readonly pinned: boolean;
      readonly streaming: boolean;
      readonly liveRefCount: number;
      readonly warningCount: number;
    },
  ): ViewProps["children"] {
    const p = node.props;

    switch (node.typeName) {
      case "CanvasBoard": {
        const children = asChildNodes(p.children);
        return (
          <CanvasBoard
            surfaceId={boardMeta.surfaceId}
            boardId={asOptionalString(p.boardId)}
            title={asString(p.title, "动态画板")}
            subtitle={asOptionalString(p.subtitle)}
            summary={asOptionalString(p.summary)}
            pinned={props.surface.pinned}
            streaming={Boolean(
              props.surface.streaming ??
                (props.surface.outcome.kind === "board"
                  ? props.surface.outcome.streaming
                  : false),
            )}
            liveRefCount={boardMeta.liveRefCount}
            warningCount={boardMeta.warningCount}
            onPinToggle={
              props.onPinToggle
                ? (nextPinned) => props.onPinToggle?.(boardMeta.surfaceId, nextPinned)
                : undefined
            }
            onDismiss={
              props.onDismiss ? () => props.onDismiss?.(boardMeta.surfaceId) : undefined
            }
          >
            {children.map((child, idx) =>
              renderNode(child, `${keyPath}.${child.typeName}[${idx}]`, boardMeta),
            )}
          </CanvasBoard>
        );
      }

      case "SplitGrid": {
        const children = asChildNodes(p.children);
        const columns = typeof p.columns === "number" ? p.columns : 2;
        return (
          <SplitGrid columns={columns} narrow={props.narrow}>
            {children.map((child, idx) =>
              renderNode(child, `${keyPath}.${child.typeName}[${idx}]`, boardMeta),
            )}
          </SplitGrid>
        );
      }

      case "MetricStrip": {
        const rawItems = Array.isArray(p.items) ? p.items : [];
        const items: OpenUIMetricItem[] = [];
        for (const item of rawItems) {
          if (typeof item !== "object" || item === null) continue;
          const rec = item as Record<string, unknown>;
          items.push({
            label: asString(rec.label),
            value:
              typeof rec.value === "number" || typeof rec.value === "string"
                ? rec.value
                : "",
            tone: asTone(rec.tone),
            queryRef: asOptionalString(rec.queryRef),
          });
        }
        return <MetricStrip items={items} liveSource={props.liveSource} />;
      }

      case "CompareTable": {
        const columns = Array.isArray(p.columns)
          ? p.columns.map((col) => String(col))
          : [];
        const rows = Array.isArray(p.rows)
          ? p.rows.map((row) =>
              Array.isArray(row)
                ? row.map((cell) =>
                    typeof cell === "boolean" || typeof cell === "number" || typeof cell === "string"
                      ? cell
                      : String(cell ?? ""),
                  )
                : [],
            )
          : [];
        return (
          <CompareTable
            caption={asOptionalString(p.caption)}
            columns={columns}
            rows={rows}
          />
        );
      }

      case "DecisionCard": {
        const cardId = asOptionalString(p.cardId);
        const cardKey = cardId ?? node.componentId ?? keyPath;
        const bundle = asOptionalString(p.bundle);
        const rawOptions = Array.isArray(p.options) ? p.options : [];
        const options: OpenUIDecisionOption[] = [];
        for (const opt of rawOptions) {
          if (typeof opt !== "object" || opt === null) continue;
          const rec = opt as Record<string, unknown>;
          const id = asString(rec.id);
          if (id.length === 0) continue;
          options.push({
            id,
            label: asString(rec.label, id),
            detail: asString(rec.detail),
          });
        }
        const tone = p.tone === "blocked" ? "blocked" : "attention";
        return (
          <DecisionCard
            cardKey={cardKey}
            cardId={cardId}
            bundle={bundle}
            title={asString(p.title, "待确认决策")}
            action={asString(p.action)}
            target={asString(p.target)}
            scope={asString(p.scope)}
            risk={asString(p.risk)}
            reversible={asString(p.reversible)}
            tone={tone}
            options={options}
            liveSource={props.liveSource}
            selectedOptionId={currentDecisionSelection(boardMeta.surfaceId, cardKey)}
            onSelectOption={(ck, optionId) =>
              selectDecisionOption(boardMeta.surfaceId, ck, optionId)
            }
            onConfirm={(payload) => {
              props.onAction(
                {
                  action: "decide_l2",
                  label: "确认拍板",
                  params: {
                    cardId: payload.cardId,
                    ...(payload.bundle ? { bundle: payload.bundle } : {}),
                  },
                  requiresHumanConfirmation: true,
                  navigationOnly: false,
                },
                {
                  surfaceId: boardMeta.surfaceId,
                  originComponent: "DecisionCard",
                  decisionOptionId: payload.optionId,
                  decisionBundle: payload.bundle,
                  decisionCardId: payload.cardId,
                  humanConfirmed: true,
                  source: "owner_click",
                },
              );
            }}
          />
        );
      }

      case "FactoryLiveCard": {
        return (
          <FactoryLiveCard
            factoryId={asOptionalString(p.factoryId)}
            laneId={asOptionalString(p.laneId)}
            title={asOptionalString(p.title)}
            note={asOptionalString(p.note)}
            queryRef={asOptionalString(p.queryRef)}
            liveSource={props.liveSource}
          />
        );
      }

      case "ArtifactLink": {
        const targetType = p.targetType === "mind" ? "mind" : "mstar_view";
        return (
          <ArtifactLink
            label={asString(p.label)}
            targetType={targetType}
            factoryId={asOptionalString(p.factoryId)}
            nodeId={asOptionalString(p.nodeId)}
            path={asOptionalString(p.path)}
            planId={asOptionalString(p.planId)}
            onAction={(action) =>
              props.onAction(action, {
                surfaceId: boardMeta.surfaceId,
                originComponent: "ArtifactLink",
              })
            }
          />
        );
      }

      case "Checklist": {
        const rawItems = Array.isArray(p.items) ? p.items : [];
        const items: OpenUIChecklistItem[] = [];
        for (const item of rawItems) {
          if (typeof item !== "object" || item === null) continue;
          const rec = item as Record<string, unknown>;
          const status =
            rec.status === "pass" ||
            rec.status === "warn" ||
            rec.status === "blocked" ||
            rec.status === "pending"
              ? rec.status
              : "pending";
          items.push({
            label: asString(rec.label),
            status,
            detail: asOptionalString(rec.detail),
          });
        }
        return <Checklist title={asOptionalString(p.title)} items={items} />;
      }

      case "Timeline": {
        const rawItems = Array.isArray(p.items) ? p.items : [];
        const items: OpenUITimelineItem[] = [];
        for (const item of rawItems) {
          if (typeof item !== "object" || item === null) continue;
          const rec = item as Record<string, unknown>;
          items.push({
            at: asString(rec.at),
            label: asString(rec.label),
            detail: asOptionalString(rec.detail),
            tone: asTone(rec.tone),
          });
        }
        return <Timeline title={asOptionalString(p.title)} items={items} />;
      }

      case "MindCandidateCard": {
        return (
          <MindCandidateCard
            factoryId={asOptionalString(p.factoryId)}
            title={asOptionalString(p.title)}
            queryRef={asOptionalString(p.queryRef)}
            liveSource={props.liveSource}
            onAction={(action) =>
              props.onAction(action, {
                surfaceId: boardMeta.surfaceId,
                originComponent: "ArtifactLink",
              })
            }
          />
        );
      }

      case "Callout": {
        return (
          <Callout
            tone={asTone(p.tone)}
            title={asOptionalString(p.title)}
            body={asString(p.body)}
          />
        );
      }

      case "ActionBar": {
        const rawActions = Array.isArray(p.actions) ? p.actions : [];
        return (
          <ActionBar
            actions={rawActions as readonly SafeOpenUIAction[]}
            onAction={(action) =>
              props.onAction(action, {
                surfaceId: boardMeta.surfaceId,
                originComponent: "ActionBar",
              })
            }
          />
        );
      }

      default:
        return null;
    }
  }

  const isFallback = () => props.surface.outcome.kind === "fallback";
  const fallbackOutcome = () => props.surface.outcome as OpenUIFallbackOutcome;
  const boardOutcome = () => props.surface.outcome as OpenUIBoardOutcome;

  return isFallback() ? (
    <View
      testID={`openui-fallback-${props.surface.surfaceId}`}
      class="gap-2.5 rounded-(--radius-lg) border border-warn bg-surface p-4"
    >
      <Callout
        tone="warn"
        title="动态看板已安全降级为文本卡片"
        body={`${fallbackOutcome().summary}\n原因：${fallbackOutcome().reason}`}
      />
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <Text class="text-(length:--text-label) text-ink-faint">
          {fallbackOutcome().warnings.length > 0
            ? `已拦截 ${fallbackOutcome().warnings.length} 项异常诊断`
            : "原始回复未丢失"}
        </Text>
        {props.onDismiss ? (
          <Button
            testID={`openui-fallback-dismiss-${props.surface.surfaceId}`}
            onPress={() => props.onDismiss?.(props.surface.surfaceId)}
            class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-3 py-1 ${FOCUS_RING}`}
          >
            <Text class="text-(length:--text-label) font-semibold text-ink">
              收起
            </Text>
          </Button>
        ) : null}
      </View>
    </View>
  ) : (
    renderNode(boardOutcome().root, boardOutcome().surfaceId, {
      surfaceId: props.surface.surfaceId,
      pinned: props.surface.pinned,
      streaming: Boolean(props.surface.streaming ?? boardOutcome().streaming),
      liveRefCount: boardOutcome().liveRefs.length,
      warningCount: boardOutcome().warnings.length,
    })
  );
}
