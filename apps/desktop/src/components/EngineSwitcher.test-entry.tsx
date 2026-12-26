import { Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh/base";
import type {
  AgentsHubDiscoveryView,
  AgentsHubEngineClient,
} from "../agents-hub-engine";
import { EngineSwitcher } from "./EngineSwitcher";

type Scenario = "normal" | "empty" | "error";

const scenario = signal<Scenario>("normal");
const open = signal(true);
const applied = signal("none");
const cancels = signal(0);
const closes = signal(0);
const discovers = signal(0);
const probed = signal("none");
const probeCalls = signal<readonly string[]>([]);

const fakeClient: AgentsHubEngineClient = {
  async discover(): Promise<AgentsHubDiscoveryView> {
    discovers.set(discovers() + 1);
    if (scenario() === "error") throw new Error("fixture discover failure");
    if (scenario() === "empty") {
      return {
        runtimes: [],
        notInstalled: ["claude", "codex"],
        untrusted: [],
        probeFailed: [],
        adaptations: [],
      };
    }
    return {
      runtimes: [
        { handle: `rt_${"1".repeat(32)}`, entry: "claude" },
        { handle: `rt_${"2".repeat(32)}`, entry: "codex" },
        { handle: `rt_${"3".repeat(32)}`, entry: "dsh" },
        { handle: `rt_${"4".repeat(32)}`, entry: "gemini" },
      ],
      notInstalled: [],
      untrusted: ["kimi"],
      probeFailed: [],
      adaptations: [
        { entry: "claude", supportedProfiles: ["agentic"], catalogTier: "unavailable" },
        { entry: "codex", supportedProfiles: ["agentic"], catalogTier: "default_only" },
        { entry: "dsh", supportedProfiles: ["agentic"], catalogTier: "default_only" },
        { entry: "gemini", supportedProfiles: ["chat"], catalogTier: "catalog" },
      ],
    };
  },
  async probeFor(runtime) {
    probed.set(runtime.entry);
    probeCalls.set([...probeCalls(), runtime.entry]);
    if (runtime.entry === "codex") {
      throw { code: "HOST_AUTH_UNAVAILABLE", message: "fixture auth" };
    }
    return {};
  },
  async close() {
    closes.set(closes() + 1);
  },
};

mount(() => (
  <Window id="console" title="EngineSwitcher test" defaultSize={{ width: 720, height: 560 }} minSize={{ width: 720, height: 560 }}>
    <View class="h-full flex-col bg-surface font-sans">
      <View class="flex-row items-center gap-2 border-b border-edge px-2 py-1">
        <Button testID="fixture-normal" onPress={() => { scenario.set("normal"); open.set(false); }} class="px-2 py-1">
          <Text class="text-(length:--text-label) text-ink">normal</Text>
        </Button>
        <Button testID="fixture-empty" onPress={() => { scenario.set("empty"); open.set(false); }} class="px-2 py-1">
          <Text class="text-(length:--text-label) text-ink">empty</Text>
        </Button>
        <Button testID="fixture-error" onPress={() => { scenario.set("error"); open.set(false); }} class="px-2 py-1">
          <Text class="text-(length:--text-label) text-ink">error</Text>
        </Button>
        <Button testID="fixture-reopen" onPress={() => open.set(true)} class="px-2 py-1">
          <Text class="text-(length:--text-label) text-accent">reopen</Text>
        </Button>
        <Text testID="fixture-state" class="text-(length:--text-label) text-ink-dim">
          {`applied:${applied()} cancels:${cancels()} closes:${closes()} discovers:${discovers()} probed:${probed()} probes:${probeCalls().join(",")}`}
        </Text>
      </View>
      <View class="relative flex-1">
        <EngineSwitcher
          open={open()}
          currentEngineId="claude"
          onCancel={() => {
            cancels.set(cancels() + 1);
            open.set(false);
          }}
          onApply={(entry) => {
            applied.set(entry);
            open.set(false);
          }}
          client={fakeClient}
        />
      </View>
    </View>
  </Window>
));
