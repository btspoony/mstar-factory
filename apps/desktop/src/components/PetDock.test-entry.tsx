import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh/base";
import { PetDock, type PetActivity } from "./PetDock";

const ACTIVITIES: Record<string, PetActivity> = {
  idle: { mode: "idle", label: "待命", count: 0 },
  working: { mode: "working", label: "运行中", count: 0 },
  workers: { mode: "working", label: "运行中", count: 0, activeWorkers: 2 },
  "needs-attention": { mode: "needs-attention", label: "待我处理", count: 3 },
};

const activity = signal<PetActivity>(ACTIVITIES.idle);
const opens = signal(0);

mount(() => (
  <Window
    id="pet-test"
    kind="overlay"
    defaultSize={{ width: 64, height: 64 }}
    pointerEvents="box-none"
  >
    <View class="relative h-16 w-16">
      <PetDock onOpenConsole={() => opens.set(opens() + 1)} activity={activity()} />
      <Text testID="pet-opens" class="absolute right-0 top-0 text-(length:--text-label) text-ink">
        {`opens:${opens()}`}
      </Text>
      <View class="absolute bottom-0 left-0 right-0 flex-row justify-between">
        <Button
          testID="pet-activity-idle"
          accessibilityLabel="切换 idle"
          onPress={() => activity.set(ACTIVITIES.idle)}
          class="h-4 w-5 items-center justify-center bg-bubble"
        >
          <Text class="text-(length:--text-label) text-ink">i</Text>
        </Button>
        <Button
          testID="pet-activity-working"
          accessibilityLabel="切换 working"
          onPress={() => activity.set(ACTIVITIES.working)}
          class="h-4 w-5 items-center justify-center bg-bubble"
        >
          <Text class="text-(length:--text-label) text-ink">w</Text>
        </Button>
        <Button
          testID="pet-activity-needs-attention"
          accessibilityLabel="切换 needs-attention"
          onPress={() => activity.set(ACTIVITIES["needs-attention"])}
          class="h-4 w-5 items-center justify-center bg-bubble"
        >
          <Text class="text-(length:--text-label) text-ink">n</Text>
        </Button>
        <Button
          testID="pet-activity-workers"
          accessibilityLabel="切换 workers"
          onPress={() => activity.set(ACTIVITIES.workers)}
          class="h-4 w-5 items-center justify-center bg-bubble"
        >
          <Text class="text-(length:--text-label) text-ink">2</Text>
        </Button>
      </View>
    </View>
  </Window>
));
