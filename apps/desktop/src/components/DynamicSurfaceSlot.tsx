import { View, type ViewProps } from "nsh";
import type {
  DynamicSurfaceContext,
  DynamicSurfaceSlotProps,
} from "../console-state-ports";
import type { LiveRefDataSource } from "../openui/live-ref";
import {
  OpenUISurfaceRenderer,
  type OpenUIActionHandler,
  type OpenUISurfaceItem,
} from "../openui/OpenUISurfaceRenderer";

interface DynamicSurfaceSlotViewProps
  extends Omit<DynamicSurfaceSlotProps, "context"> {
  readonly context?: DynamicSurfaceContext;
  readonly render?: ((ctx: DynamicSurfaceContext) => unknown) | null;
  readonly surfaces?: readonly OpenUISurfaceItem[];
  readonly liveSource?: LiveRefDataSource;
  readonly narrow?: boolean;
  readonly decisionSelections?: Readonly<Record<string, string | null>>;
  readonly onSelectDecisionOption?: (key: string, optionId: string) => void;
  readonly onAction?: OpenUIActionHandler;
  readonly onPinToggle?: (surfaceId: string, nextPinned: boolean) => void;
  readonly onDismiss?: (surfaceId: string) => void;
}

const EMPTY_LIVE_SOURCE: LiveRefDataSource = {
  clusters: [],
  pendingL2Cards: [],
};

const NOOP_ACTION: OpenUIActionHandler = () => {};

/**
 * Dynamic surface slot for OpenUI boards on the canvas.
 * Preserves 100% backwards compatibility with V3:
 * - Renders custom output when `render` and `context` are supplied.
 * - Renders strictly nothing when `surfaces` is empty/absent and no custom `render` is given.
 * - Renders sanitized OpenUI surfaces through `OpenUISurfaceRenderer` when `surfaces` is non-empty.
 * - Never clamps height: the hosting shell decides available space and the board scrolls.
 */
export function DynamicSurfaceSlot(props: DynamicSurfaceSlotViewProps) {
  const hasCustomRender = () => Boolean(props.render && props.context);
  const hasSurfaces = () => Boolean(props.surfaces && props.surfaces.length > 0);
  const slotClass = () => props.className ?? "mt-4 min-h-0 flex-col gap-3";

  return hasCustomRender() ? (
    <View testID="dynamic-surface-slot" class={props.className}>
      {props.render?.(props.context as DynamicSurfaceContext) as ViewProps["children"]}
    </View>
  ) : hasSurfaces() ? (
    <View testID="dynamic-surface-slot" class={slotClass()}>
      {(props.surfaces ?? []).map((surface) => (
        <OpenUISurfaceRenderer
          surface={surface}
          liveSource={props.liveSource ?? EMPTY_LIVE_SOURCE}
          narrow={props.narrow}
          assistantName={props.context?.assistantName}
          decisionSelections={props.decisionSelections}
          onSelectDecisionOption={props.onSelectDecisionOption}
          onAction={props.onAction ?? NOOP_ACTION}
          onPinToggle={props.onPinToggle}
          onDismiss={props.onDismiss}
        />
      ))}
    </View>
  ) : null;
}
