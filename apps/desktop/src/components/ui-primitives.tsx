import { Canvas, Path2D, Text, View, token, type JSX, type ViewProps } from "nsh";
import { Button } from "nsh/base";

export const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-focus";
// Explicit basis-0 keeps both cells of a two-column row strictly equal regardless of content.
export const GRID_CELL = { flexGrow: 1, flexShrink: 1, flexBasis: 0 } as const;
// Matches the card box so the odd trailing cell shares the two-column width exactly.
export const GRID_PLACEHOLDER = "min-h-[64px] min-w-0 rounded-(--radius-sm) border border-edge-strong px-2 py-2";

export function pairRows<T>(items: readonly T[]): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += 2) rows.push(items.slice(i, i + 2));
  return rows;
}

const PATH_CACHE = new Map<string, Path2D>();

export function cachedPath(d: string): Path2D {
  let path = PATH_CACHE.get(d);
  if (path === undefined) {
    path = new Path2D(d);
    PATH_CACHE.set(d, path);
  }
  return path;
}

const MINI_ICON_SIDE = 12;

const MINI_ICON_PATHS = {
  scan: "M20 10a8.2 8.2 0 0 0-14-4L3 9m0-5v5h5m-4 5a8.2 8.2 0 0 0 14 4l3-3m0 5v-5h-5",
  catalog: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  next: "m9 6 6 6-6 6",
  copy: "M8 8h12v13H8zM15 5V3H3v12h2",
  laptop: "M4 16V5h16v11M2 18h20l-1 2H3z",
  desk: "M4 5h16v12H4ZM2 20h20m-12 0h4",
  info: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 11v6m0-10v.4",
} as const;

export type MiniIconName = keyof typeof MINI_ICON_PATHS;

/** 12x12 token-only line icon ported from onboarding-p1.html `paths`. */
export function MiniIcon(props: {
  readonly name: MiniIconName;
  readonly tone?: "ink" | "ink-dim";
  readonly rotate?: number;
  readonly testID?: string;
}) {
  const path = cachedPath(MINI_ICON_PATHS[props.name]);
  return (
    <Canvas
      testID={props.testID}
      accessibilityElementsHidden
      style={{ width: MINI_ICON_SIDE, height: MINI_ICON_SIDE, pointerEvents: "none" }}
      draw={(cx, box) => {
        cx.save();
        cx.scale(box.width / 24, box.height / 24);
        if (props.rotate !== undefined) {
          cx.translate(12, 12);
          cx.rotate((props.rotate * Math.PI) / 180);
          cx.translate(-12, -12);
        }
        cx.strokeStyle = token(props.tone ?? "ink-dim");
        cx.lineWidth = 1.8;
        cx.lineCap = "round";
        cx.lineJoin = "round";
        cx.stroke(path);
        cx.restore();
      }}
    />
  );
}

/** Decorative glyph kept out of the accessibility tree; pair it with readable state text. */
export function DecorativeGlyph(props: {
  readonly glyph: string;
  readonly testID?: string;
  readonly class?: string;
}) {
  return (
    <Text testID={props.testID} accessibilityElementsHidden class={props.class}>
      {props.glyph}
    </Text>
  );
}

export interface EngineBadgeIcon {
  readonly viewBox: string;
  readonly paths: readonly {
    readonly d: string;
    readonly fillRule: "nonzero" | "evenodd";
    readonly stroke: boolean;
    readonly strokeWidth?: number | null;
  }[];
  readonly initials?: string | null;
}

function parseIconViewBox(viewBox: string): { x: number; y: number; width: number; height: number } {
  const parts = viewBox.trim().split(/[\s,]+/).map(Number);
  if (parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0) {
    return { x: parts[0], y: parts[1], width: parts[2], height: parts[3] };
  }
  return { x: 0, y: 0, width: 24, height: 24 };
}

/** Monochrome token-only engine icon; callers pass the agents-hub icon view. */
export function EngineBadgeMark(props: {
  readonly entry: string;
  readonly icon: EngineBadgeIcon;
  readonly size?: number;
  readonly tone?: "accent" | "ink-dim";
}) {
  const size = props.size ?? 20;
  const icon = props.icon;
  const viewBox = parseIconViewBox(icon.viewBox);
  return (
    <Canvas
      testID={`engine-mark-${props.entry}`}
      accessibilityElementsHidden
      style={{ width: size, height: size, pointerEvents: "none" }}
      draw={(cx, box) => {
        const color = token(props.tone ?? "ink-dim");
        cx.save();
        cx.fillStyle = color;
        cx.strokeStyle = color;
        cx.lineCap = "round";
        cx.lineJoin = "round";
        if (icon.paths.length === 0) {
          cx.font = `600 ${Math.round(size * 0.42)}px sans-serif`;
          cx.textAlign = "center";
          cx.textBaseline = "middle";
          cx.fillText(icon.initials ?? "?", box.width / 2, box.height / 2);
        } else {
          cx.scale(box.width / viewBox.width, box.height / viewBox.height);
          cx.translate(-viewBox.x, -viewBox.y);
          for (const glyph of icon.paths) {
            const p = cachedPath(glyph.d);
            if (glyph.stroke) {
              cx.lineWidth = glyph.strokeWidth ?? 1.5;
              cx.stroke(p);
            } else {
              cx.fill(p, glyph.fillRule);
            }
          }
        }
        cx.restore();
      }}
    />
  );
}

export interface SectionLabelProps {
  readonly label: string;
  readonly count?: number | string;
  readonly testID?: string;
}

/** Small group label shared by secondary modules. */
export function SectionLabel(props: SectionLabelProps): JSX.Element {
  return (
    <View testID={props.testID} class="flex-row items-center gap-2 px-1">
      <Text class="text-(length:--text-label) font-semibold text-ink-dim">{props.label}</Text>
      {props.count !== undefined ? (
        <Text class="text-(length:--text-label) text-ink-faint">{String(props.count)}</Text>
      ) : null}
    </View>
  );
}

export interface SettingsSectionProps {
  readonly title?: string;
  readonly subtitle?: string;
  readonly testID?: string;
  readonly actions?: ViewProps["children"];
  readonly children?: ViewProps["children"];
}

/** Card boundary on canvas-bg; nested rows use tone only (no cards-in-cards). */
export function SettingsSection(props: SettingsSectionProps): JSX.Element {
  return (
    <View testID={props.testID} class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3">
      {props.title !== undefined || props.actions !== undefined ? (
        <View class="flex-row items-start gap-2 px-1">
          <View class="min-w-0 flex-1 gap-0.5">
            {props.title !== undefined ? (
              <Text class="text-(length:--text-heading) font-semibold text-ink">{props.title}</Text>
            ) : null}
            {props.subtitle !== undefined ? (
              <Text class="text-(length:--text-label) text-ink-dim">{props.subtitle}</Text>
            ) : null}
          </View>
          {props.actions}
        </View>
      ) : null}
      {props.children}
    </View>
  );
}

export interface SettingsRowProps {
  readonly testID?: string;
  readonly class?: string;
  readonly children?: ViewProps["children"];
}

/** Nested row separated from its section card by surface-raised tone alone. */
export function SettingsRow(props: SettingsRowProps): JSX.Element {
  return (
    <View
      testID={props.testID}
      class={`min-h-11 flex-row items-center gap-3 rounded-(--radius-sm) bg-surface-raised px-3 py-2 ${props.class ?? ""}`}
    >
      {props.children}
    </View>
  );
}

export interface SegmentedTabsOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly testID?: string;
}

export interface SegmentedTabsProps<T extends string> {
  readonly options: readonly SegmentedTabsOption<T>[];
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
}

/** Native tab strip used by unified in-page settings and secondary modules. */
export function SegmentedTabs<T extends string>(props: SegmentedTabsProps<T>): JSX.Element {
  return (
    <View
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      class="flex-row items-center gap-0.5 self-start rounded-(--radius-sm) bg-canvas-bg p-0.5"
    >
      {props.options.map((option) => {
        const selected = option.value === props.value;
        return (
          <Button
            testID={option.testID}
            accessibilityState={{ selected }}
            onPress={() => props.onChange(option.value)}
            class={`min-h-6 items-center justify-center rounded-(--radius-xs) px-2.5 py-0.5 ${FOCUS_RING} ${
              selected ? "bg-surface-hover" : ""
            }`}
          >
            <Text class={`text-(length:--text-label) ${selected ? "font-semibold text-ink" : "text-ink-dim"}`}>
              {option.label}
            </Text>
          </Button>
        );
      })}
    </View>
  );
}

export interface ToggleRowProps {
  readonly testID: string;
  readonly label: string;
  readonly labelClassName?: string;
  readonly labelTestID?: string;
  readonly detail?: string;
  readonly lead?: ViewProps["children"];
  readonly state: string;
  readonly stateTestID?: string;
  readonly actionLabel: string;
  readonly toggleTestID: string;
  readonly checked: boolean;
  readonly accessibilityLabel: string;
  readonly disabled?: boolean;
  readonly onToggle: () => void;
}

/** Boolean setting row: current state reads on the left, the action verb on the right. */
export function ToggleRow(props: ToggleRowProps): JSX.Element {
  return (
    <SettingsRow testID={props.testID} class="flex-wrap">
      <View class="min-w-0 flex-1 gap-1">
        <View class="flex-row flex-wrap items-center gap-2">
          <Text
            testID={props.labelTestID}
            class={props.labelClassName ?? "w-24 shrink-0 text-(length:--text-label) text-ink-faint"}
          >
            {props.label}
          </Text>
          {props.lead}
          <Text testID={props.stateTestID} class="text-(length:--text-copy) text-ink-dim">
            {props.state}
          </Text>
        </View>
        {props.detail !== undefined ? (
          <Text class="text-(length:--text-label) text-ink-dim">{props.detail}</Text>
        ) : null}
      </View>
      <Button
        testID={props.toggleTestID}
        accessibilityLabel={props.accessibilityLabel}
        role="switch"
        accessibilityState={{ checked: props.checked }}
        disabled={props.disabled}
        onPress={props.onToggle}
        class={`min-h-7 items-center justify-center rounded-(--radius-full) border px-3 py-1 disabled:opacity-40 ${FOCUS_RING} ${
          props.checked ? "border-accent bg-bubble" : "border-edge-strong bg-surface"
        }`}
      >
        <Text
          class={`text-(length:--text-label) font-semibold ${
            props.checked ? "text-accent" : "text-ink-dim"
          }`}
        >
          {props.actionLabel}
        </Text>
      </Button>
    </SettingsRow>
  );
}

export interface DisclosureButtonProps {
  readonly testID: string;
  readonly label: string;
  readonly expanded: boolean;
  readonly onPress: () => void;
  readonly class?: string;
}

/** Disclosure trigger; the chevron stays out of the accessibility tree. */
export function DisclosureButton(props: DisclosureButtonProps): JSX.Element {
  return (
    <Button
      testID={props.testID}
      expanded={props.expanded}
      onPress={props.onPress}
      class={`w-full flex-row items-center justify-between gap-2 rounded-(--radius-sm) bg-surface-raised ${FOCUS_RING} ${props.class ?? ""}`}
    >
      <Text class="min-w-0 flex-1 text-left text-(length:--text-label) font-semibold text-ink-dim">
        {props.label}
      </Text>
      <View class="shrink-0 flex-row items-center gap-1">
        <Text class="text-(length:--text-label) text-ink-faint">
          {props.expanded ? "收起" : "展开"}
        </Text>
        <DecorativeGlyph
          glyph={props.expanded ? "▴" : "▾"}
          class="text-(length:--text-label) text-ink-faint"
        />
      </View>
    </Button>
  );
}
