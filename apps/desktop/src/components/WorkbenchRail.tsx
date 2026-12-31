import { Canvas, Path2D, Text, View, token } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { BrandMark } from "./BrandMark";
import type { ConsoleViewId } from "../console-state-ports";

export type WorkbenchRailModuleId = "canvas" | "repos" | "memory" | "team" | "list";

export interface WorkbenchRailProps {
  readonly active: ConsoleViewId;
  readonly pendingDecisionCount: number;
  readonly pendingMemoryCount: number;
  readonly onSelect: (view: ConsoleViewId) => void;
  readonly onPet: () => void;
  readonly petOpen?: boolean;
}

interface IconShape {
  readonly d: string;
  readonly width: number;
  readonly fill?: boolean;
}

export interface WorkbenchRailItemSpec {
  readonly id: WorkbenchRailModuleId | "pet" | "settings";
  readonly label: string;
  readonly shapes: readonly IconShape[];
}

type PrimaryRailItemSpec = WorkbenchRailItemSpec & { readonly id: WorkbenchRailModuleId };

const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-focus";

/** Pure geometric vector shapes on a 20x20 grid (1.5-1.6px strokes), matching prototype p2. */
export const WORKBENCH_RAIL_MODULES: readonly PrimaryRailItemSpec[] = [
  {
    id: "canvas",
    label: "全局画布",
    shapes: [
      { d: "M4 3h3.5A1.5 1.5 0 0 1 9 4.5v3A1.5 1.5 0 0 1 7.5 9H4a1.5 1.5 0 0 1-1.5-1.5v-3A1.5 1.5 0 0 1 4 3Z", width: 1.6 },
      { d: "M12.5 11h3.5a1.5 1.5 0 0 1 1.5 1.5v3a1.5 1.5 0 0 1-1.5 1.5h-3.5a1.5 1.5 0 0 1-1.5-1.5v-3a1.5 1.5 0 0 1 1.5-1.5Z", width: 1.6 },
      { d: "M9 6h3a1.5 1.5 0 0 1 1.5 1.5V11M5.75 9v3.5A1.5 1.5 0 0 0 7.25 14H11", width: 1.5 },
    ],
  },
  {
    id: "repos",
    label: "项目与仓库",
    shapes: [
      { d: "M3 6.2A1.7 1.7 0 0 1 4.7 4.5h3.2l1.6 1.8h5.8A1.7 1.7 0 0 1 17 8v6.3a1.7 1.7 0 0 1-1.7 1.7H4.7A1.7 1.7 0 0 1 3 14.3Z", width: 1.6 },
      { d: "M7.5 11.2h5", width: 1.5 },
    ],
  },
  {
    id: "memory",
    label: "记忆与经验",
    shapes: [
      { d: "M10 3 16.5 6.8 10 10.6 3.5 6.8Z", width: 1.5 },
      { d: "M3.5 10.4 10 14.2l6.5-3.8M3.5 13.6 10 17.2l6.5-3.6", width: 1.5 },
    ],
  },
  {
    id: "team",
    label: "团队分工",
    shapes: [
      { d: "M5.1 7.2a2.3 2.3 0 1 0 4.6 0 2.3 2.3 0 1 0-4.6 0Z", width: 1.6 },
      { d: "M3.2 15.2c.4-2.2 2-3.5 4.2-3.5s3.8 1.3 4.2 3.5", width: 1.6 },
      { d: "M11.9 8.1a1.9 1.9 0 1 0 3.8 0 1.9 1.9 0 1 0-3.8 0Z", width: 1.5 },
      { d: "M12.7 12.2c1.8.1 3.3 1.2 3.8 3", width: 1.5 },
    ],
  },
  {
    id: "list",
    label: "清单视图",
    shapes: [
      { d: "M5 4h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z", width: 1.6 },
      { d: "M3 8h14M7.5 8v8", width: 1.5 },
    ],
  },
];

export const WORKBENCH_RAIL_PET_ITEM: WorkbenchRailItemSpec = {
  id: "pet",
  label: "桌宠",
  shapes: [
    { d: "M7 5.5h6a3 3 0 0 1 3 3v3.5a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3V8.5a3 3 0 0 1 3-3Z", width: 1.6 },
    { d: "M8.5 12.7c.9.6 2.1.6 3 0M10 5.5V3.5", width: 1.5 },
    { d: "M6.8 10a1 1 0 1 0 2 0 1 1 0 1 0-2 0Z", width: 1, fill: true },
    { d: "M11.2 10a1 1 0 1 0 2 0 1 1 0 1 0-2 0Z", width: 1, fill: true },
  ],
};

export const WORKBENCH_RAIL_SETTINGS_ITEM: WorkbenchRailItemSpec = {
  id: "settings",
  label: "偏好设置",
  shapes: [
    { d: "M7.3 10a2.7 2.7 0 1 0 5.4 0 2.7 2.7 0 1 0-5.4 0Z", width: 1.6 },
    { d: "M10 3v1.8M10 15.2V17M3 10h1.8M15.2 10H17M5 5l1.3 1.3M13.7 13.7 15 15M15 5l-1.3 1.3M6.3 13.7 5 15", width: 1.5 },
  ],
};

const PATH_CACHE = new Map<string, Path2D>();

function cachedPath(d: string): Path2D {
  let path = PATH_CACHE.get(d);
  if (path === undefined) {
    path = new Path2D(d);
    PATH_CACHE.set(d, path);
  }
  return path;
}

function badgeLabel(count: number): string {
  if (count > 99) return "99+";
  return String(Math.max(0, Math.floor(count)));
}

function RailIcon(props: { readonly item: WorkbenchRailItemSpec; readonly active: () => boolean }) {
  return (
    <Canvas
      testID={`rail-icon-${props.item.id}`}
      accessibilityElementsHidden
      style={{ width: 20, height: 20, pointerEvents: "none" }}
      draw={(cx, size) => {
        const color = props.active() ? token("accent") : token("ink-faint");
        cx.save();
        cx.scale(size.width / 20, size.height / 20);
        cx.lineCap = "round";
        cx.lineJoin = "round";
        cx.strokeStyle = color;
        cx.fillStyle = color;
        for (const shape of props.item.shapes) {
          if (shape.fill) {
            cx.fill(cachedPath(shape.d));
          } else {
            cx.lineWidth = shape.width;
            cx.stroke(cachedPath(shape.d));
          }
        }
        cx.restore();
      }}
    />
  );
}

function RailButton(props: {
  readonly item: WorkbenchRailItemSpec;
  readonly active: () => boolean;
  readonly badgeCount?: number;
  readonly badgeTone?: "warn" | "accent";
  readonly onPress: () => void;
}) {
  const count = () => Math.max(0, props.badgeCount ?? 0);
  return (
    <Button
      testID={`rail-item-${props.item.id}`}
      tooltip={
        <Tooltip
          testID={`rail-tooltip-${props.item.id}`}
          placement="right"
          offset={10}
          delay={0}
          class="rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2 py-1"
        >
          <Text class="text-(length:--text-label) text-ink">{props.item.label}</Text>
        </Tooltip>
      }
      selected={props.active()}
      accessibilityLabel={props.item.label}
      accessibilityState={{ selected: props.active(), pressed: props.active() }}
      onPress={props.onPress}
      class={`relative h-[38px] w-10 items-center justify-center rounded-(--radius-md) ${FOCUS_RING} ${
        props.active()
          ? "border border-edge-strong bg-surface-raised"
          : "hover:bg-surface-hover"
      }`}
    >
      {props.active() ? (
        <View
          testID={`rail-active-bar-${props.item.id}`}
          accessibilityElementsHidden
          class="absolute -left-2 bottom-2 top-2 w-[3px] rounded-r bg-accent"
        />
      ) : null}
      <RailIcon item={props.item} active={props.active} />
      {count() > 0 ? (
        <View
          testID={`rail-badge-${props.item.id}`}
          class={`absolute right-0.5 top-0.5 h-4 min-w-4 items-center justify-center rounded-(--radius-full) px-1 ${
            props.badgeTone === "accent" ? "bg-accent" : "bg-warn"
          }`}
        >
          <Text class="text-primary-ink" style={{ fontSize: 10 }}>
            {badgeLabel(count())}
          </Text>
        </View>
      ) : null}
    </Button>
  );
}

/** 56px pure-icon workbench rail: 5 primary modules on top, pet + settings tools pinned to bottom. */
export function WorkbenchRail(props: WorkbenchRailProps) {
  return (
    <View
      testID="workbench-rail"
      role="navigation"
      accessibilityLabel="工作台导航"
      class="w-[56px] shrink-0 flex-col items-center gap-1 border-r border-edge bg-chrome-bg py-2"
    >
      <View class="mb-2">
        <BrandMark size={32} testID="rail-brand-mark" />
      </View>
      {WORKBENCH_RAIL_MODULES.map((item) => (
        <RailButton
          item={item}
          active={() => props.active === item.id}
          badgeCount={
            item.id === "canvas"
              ? props.pendingDecisionCount
              : item.id === "memory"
                ? props.pendingMemoryCount
                : 0
          }
          badgeTone={item.id === "memory" ? "accent" : "warn"}
          onPress={() => props.onSelect(item.id)}
        />
      ))}
      <View class="flex-1" />
      <View testID="rail-divider" class="my-1 h-px w-[26px] bg-edge" />
      <View class="flex-col items-center gap-1">
        <RailButton
          item={WORKBENCH_RAIL_PET_ITEM}
          active={() => props.petOpen === true}
          onPress={props.onPet}
        />
        <RailButton
          item={WORKBENCH_RAIL_SETTINGS_ITEM}
          active={() => props.active === "settings"}
          onPress={() => props.onSelect("settings")}
        />
      </View>
    </View>
  );
}
