import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh/base";
import { PetDock, type PetActivity } from "./PetDock";
import { PET_CUE_LABELS } from "../console-state-scene";
import type { PetCue, PetCueKind } from "./scene-ir-contract";
import {
  DEFAULT_PET_SKIN_RENDERER,
  DEFAULT_PET_THEMES,
  type PetSkinRenderer,
  type PetThemeConfig,
} from "./pet-skin";

const ACTIVITIES: Record<string, PetActivity> = {
  idle: { mode: "idle", label: "待命", count: 0 },
  working: { mode: "working", label: "运行中", count: 0 },
  workers: { mode: "working", label: "运行中", count: 0, activeWorkers: 2 },
  "needs-attention": {
    mode: "needs-attention",
    label: "待我处理",
    count: 3,
    pendingLabel: "3 项待拍板 · CI 缓存交付",
  },
  "renamed-pending": {
    mode: "needs-attention",
    label: "待我处理",
    count: 2,
    assistantName: "星仔",
    pendingLabel: "2 项待拍板 · 权限确认",
  },
};

const activity = signal<PetActivity>(ACTIVITIES.idle);
const assistantName = signal<string | undefined>(undefined);
const opens = signal(0);
const cueOverride = signal<PetCue | undefined>(undefined);
const skinEnabled = signal(false);
const themeOverride = signal<PetThemeConfig | undefined>(undefined);
const drawSnapshot = signal("none");

let lastDraw = "none";
const recordingSkin: PetSkinRenderer = {
  id: "recording-skin",
  draw(cx, size, cue, theme) {
    lastDraw = `${cue}|${theme.id}|${size.width}x${size.height}`;
    DEFAULT_PET_SKIN_RENDERER.draw(cx, size, cue, theme);
    queueMicrotask(() => drawSnapshot.set(lastDraw));
  },
};

const CUE_BUTTONS: readonly { readonly testID: string; readonly kind: PetCueKind }[] = [
  { testID: "pet-cue-idle", kind: "idle" },
  { testID: "pet-cue-working", kind: "working" },
  { testID: "pet-cue-collaborating", kind: "collaborating" },
  { testID: "pet-cue-deliverable", kind: "deliverable_ready" },
  { testID: "pet-cue-needs-control", kind: "needs_control" },
  { testID: "pet-cue-taking-over", kind: "taking_over" },
];

mount(() => (
  <Window
    id="pet-test"
    kind="overlay"
    defaultSize={{ width: 64, height: 64 }}
    pointerEvents="box-none"
  >
    <View class="relative h-16 w-16">
      <PetDock
        onOpenConsole={() => opens.set(opens() + 1)}
        activity={activity()}
        assistantName={assistantName()}
        cue={cueOverride()}
        skinRenderer={skinEnabled() ? recordingSkin : undefined}
        theme={themeOverride()}
      />
      <View
        style={{ position: "absolute", left: 0, top: 0, opacity: 0, pointerEvents: "none" }}
      >
        <Text testID="pet-cue-label">{cueOverride()?.label ?? "no-cue"}</Text>
        <Text testID="pet-draw-snapshot">{drawSnapshot()}</Text>
        <Text testID="pet-opens">{`opens:${opens()}`}</Text>
      </View>
      <View class="absolute left-0 right-0 top-4 flex-row justify-between">
        {CUE_BUTTONS.map((item) => (
          <Button
            testID={item.testID}
            accessibilityLabel={item.kind}
            onPress={() => {
              cueOverride.set({ kind: item.kind, label: PET_CUE_LABELS[item.kind] });
              skinEnabled.set(true);
            }}
            class="h-3 w-2 items-center justify-center bg-bubble"
          >
            <Text class="text-(length:--text-label) text-ink" />
          </Button>
        ))}
      </View>
      <View class="absolute bottom-4 left-0 flex-row gap-1">
        <Button
          testID="pet-enable-skin"
          onPress={() => skinEnabled.set(true)}
          class="h-3 w-4 items-center justify-center bg-bubble"
        >
          <Text class="text-(length:--text-label) text-ink">s</Text>
        </Button>
        <Button
          testID="pet-alt-theme"
          onPress={() => {
            themeOverride.set(DEFAULT_PET_THEMES[1]);
            skinEnabled.set(true);
          }}
          class="h-3 w-4 items-center justify-center bg-bubble"
        >
          <Text class="text-(length:--text-label) text-ink">t</Text>
        </Button>
        <Button
          testID="pet-both-badges"
          onPress={() => {
            cueOverride.set(undefined);
            activity.set({
              mode: "needs-attention",
              label: "待我处理",
              count: 2,
              activeWorkers: 2,
              pendingLabel: "2 项待拍板",
            });
          }}
          class="h-3 w-4 items-center justify-center bg-bubble"
        >
          <Text class="text-(length:--text-label) text-ink">b</Text>
        </Button>
      </View>
      <View class="absolute bottom-0 left-0 right-0 flex-row justify-between">
        <Button
          testID="pet-activity-idle"
          accessibilityLabel="切换 idle"
          onPress={() => {
            assistantName.set(undefined);
            activity.set(ACTIVITIES.idle);
          }}
          class="h-4 w-3 items-center justify-center bg-bubble"
        >
          <Text class="text-(length:--text-label) text-ink">i</Text>
        </Button>
        <Button
          testID="pet-activity-working"
          accessibilityLabel="切换 working"
          onPress={() => {
            assistantName.set(undefined);
            activity.set(ACTIVITIES.working);
          }}
          class="h-4 w-3 items-center justify-center bg-bubble"
        >
          <Text class="text-(length:--text-label) text-ink">w</Text>
        </Button>
        <Button
          testID="pet-activity-needs-attention"
          accessibilityLabel="切换 needs-attention"
          onPress={() => {
            assistantName.set(undefined);
            activity.set(ACTIVITIES["needs-attention"]);
          }}
          class="h-4 w-3 items-center justify-center bg-bubble"
        >
          <Text class="text-(length:--text-label) text-ink">n</Text>
        </Button>
        <Button
          testID="pet-activity-workers"
          accessibilityLabel="切换 workers"
          onPress={() => {
            assistantName.set(undefined);
            activity.set(ACTIVITIES.workers);
          }}
          class="h-4 w-3 items-center justify-center bg-bubble"
        >
          <Text class="text-(length:--text-label) text-ink">2</Text>
        </Button>
        <Button
          testID="pet-activity-renamed"
          accessibilityLabel="切换 renamed"
          onPress={() => {
            assistantName.set(undefined);
            activity.set(ACTIVITIES["renamed-pending"]);
          }}
          class="h-4 w-3 items-center justify-center bg-bubble"
        >
          <Text class="text-(length:--text-label) text-ink">r</Text>
        </Button>
        <Button
          testID="pet-prop-rename"
          accessibilityLabel="切换 prop rename"
          onPress={() => assistantName.set("阿星")}
          class="h-4 w-3 items-center justify-center bg-bubble"
        >
          <Text class="text-(length:--text-label) text-ink">p</Text>
        </Button>
      </View>
    </View>
  </Window>
));
