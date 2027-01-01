import { Canvas, Path2D, Text, View, token, type JSX, type ViewProps } from "nsh";
import { Button } from "nsh/base";

const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-focus";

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
    <View
      testID={props.testID}
      class="min-h-11 flex-row items-center gap-3 rounded-(--radius-sm) bg-surface-raised px-3 py-2 flex-wrap"
    >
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
    </View>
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
