import { View, type ViewProps } from "nsh";
import type {
  DynamicSurfaceContext,
  DynamicSurfaceSlotProps,
} from "../console-state-ports";

export interface DynamicSurfaceSlotViewProps
  extends Omit<DynamicSurfaceSlotProps, "context"> {
  readonly context?: DynamicSurfaceContext;
  readonly render?: ((ctx: DynamicSurfaceContext) => unknown) | null;
}

/**
 * Reserved thin no-op slot for Track V4 dynamic surfaces (OpenUI).
 * Renders strictly nothing when no renderer or context is provided so V3 layout
 * and visual output remain completely unchanged.
 */
export function DynamicSurfaceSlot(props: DynamicSurfaceSlotViewProps) {
  return props.render && props.context ? (
    <View testID="dynamic-surface-slot" class={props.className}>
      {props.render(props.context) as ViewProps["children"]}
    </View>
  ) : null;
}
