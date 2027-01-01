import { Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh/base";
import type {
  AgentsHubDiscoveryView,
  AgentsHubEngineClient,
} from "../agents-hub-engine";
import { EngineSwitcher } from "./EngineSwitcher";

type Scenario = "normal" | "allready" | "empty" | "error" | "held";

const scenario = signal<Scenario>("normal");
const open = signal(true);
const applied = signal("none");
const cancels = signal(0);
const closes = signal(0);
const discovers = signal(0);
const probed = signal("none");
const probeCalls = signal<readonly string[]>([]);
const maxProbes = signal(0);
let activeProbes = 0;
let holdActive = false;
let gatePromise: Promise<void> = Promise.resolve();
let releaseGate: (() => void) | null = null;

function holdProbe(): Promise<void> {
  if (!holdActive) return Promise.resolve();
  if (releaseGate === null) {
    gatePromise = new Promise<void>((resolve) => {
      releaseGate = () => {
        holdActive = false;
        releaseGate = null;
        resolve();
      };
    });
  }
  return gatePromise;
}

const RUNTIMES = (["claude", "codex", "dsh", "gemini"] as const).map((entry, index) => ({
  handle: `rt_${String(index + 1).repeat(32)}`,
  entry,
}));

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
      runtimes: RUNTIMES,
      notInstalled: [],
      untrusted: scenario() === "allready" ? [] : ["kimi"],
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
    activeProbes += 1;
    if (activeProbes > maxProbes()) maxProbes.set(activeProbes);
    probed.set(runtime.entry);
    probeCalls.set([...probeCalls(), runtime.entry]);
    if (scenario() === "held") await holdProbe();
    else await Promise.resolve();
    try {
      if (runtime.entry === "codex" && scenario() !== "allready") {
        throw { code: "HOST_AUTH_UNAVAILABLE", message: "fixture auth" };
      }
      return {};
    } finally {
      activeProbes -= 1;
    }
  },
  async close() {
    closes.set(closes() + 1);
  },
};

const FIXTURES: readonly (readonly [Scenario, string])[] = [
  ["normal", "normal"],
  ["allready", "allready"],
  ["empty", "empty"],
  ["error", "error"],
  ["held", "held"],
];

mount(() => (
  <Window id="console" title="EngineSwitcher test" defaultSize={{ width: 1360, height: 860 }} minSize={{ width: 1360, height: 860 }}>
    <View class="relative h-full w-full bg-surface font-sans">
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
      <View class="absolute left-0 top-0 z-50 flex-row items-center gap-1 border-b border-edge bg-chrome-bg px-2 py-1">
        {FIXTURES.map(([value, label]) => (
          <Button testID={`fixture-${label}`} onPress={() => { scenario.set(value); holdActive = value === "held"; open.set(false); }} class="px-2 py-1">
            <Text class="text-(length:--text-label) text-ink">{label}</Text>
          </Button>
        ))}
        <Button testID="fixture-release" onPress={() => { releaseGate?.(); }} class="px-2 py-1">
          <Text class="text-(length:--text-label) text-accent">release</Text>
        </Button>
        <Button testID="fixture-reopen" onPress={() => open.set(true)} class="px-2 py-1">
          <Text class="text-(length:--text-label) text-accent">reopen</Text>
        </Button>
        <Text testID="fixture-state" class="text-(length:--text-label) text-ink-dim">
          {`applied:${applied()} cancels:${cancels()} closes:${closes()} discovers:${discovers()} probed:${probed()} probes:${probeCalls().join(",")} maxprobes:${maxProbes()}`}
        </Text>
      </View>
    </View>
  </Window>
));
