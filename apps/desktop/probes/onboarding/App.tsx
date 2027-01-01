import { effect, mount, signal, Text, View, untracked } from "nsh";
import { Application, Window, type WindowRef } from "nsh/desktop";
import { Button } from "nsh/base";
import {
  createAgentsHubEngine,
  type AgentsHubEngineClient,
  type AgentsHubRuntimeView,
} from "../../src/agents-hub-engine";
import { OnboardingView } from "../../src/components/OnboardingView";
import { ReadinessHull } from "../../src/components/ReadinessHull";
import {
  createEngineFlow,
  type FactoryEngine,
  type FactoryJourneyViewModel,
} from "../../src/engine-flow";
import { closeDisposition } from "../../src/onboarding-window";
import type { LoginState } from "../../src/login";
import { appUpdater } from "../../src/updater";

// Deterministic local fixture probe for the guided journey and the post-setup Hub.
// Never imported by production App.tsx: it drives the real OnboardingView,
// ReadinessHull, engine selection and driving-engine journey with a fake client, no
// timers pretending to be production progress, no shell, no credentials and no
// real installation. The control strip below the framed 800 x 560 product view
// is probe-only and must never ship.

const CLAUDE: AgentsHubRuntimeView = { handle: `rt_${"1".repeat(32)}`, entry: "claude" };
const CODEX: AgentsHubRuntimeView = { handle: `rt_${"2".repeat(32)}`, entry: "codex" };
const DEEPSEEK: AgentsHubRuntimeView = { handle: `rt_${"3".repeat(32)}`, entry: "dsh" };
const OPENCODE: AgentsHubRuntimeView = { handle: `rt_${"4".repeat(32)}`, entry: "opencode" };
const OMP: AgentsHubRuntimeView = { handle: `rt_${"5".repeat(32)}`, entry: "omp" };

type ProbeScenario =
  | "multi-mixed"
  | "single-ready"
  | "omp-ready"
  | "auth-unavailable"
  | "untrusted-and-probe-failed"
  | "none-installed"
  | "write-failure"
  | "command";

const SCENARIOS: readonly { readonly id: ProbeScenario; readonly label: string }[] = [
  { id: "multi-mixed", label: "多引擎混合" },
  { id: "single-ready", label: "单引擎就绪" },
  { id: "omp-ready", label: "OMP 单行" },
  { id: "auth-unavailable", label: "需登录" },
  { id: "untrusted-and-probe-failed", label: "信任与探测失败" },
  { id: "none-installed", label: "未安装任何引擎" },
  { id: "write-failure", label: "写盘失败" },
  { id: "command", label: "探针命令指引" },
];

// Probe-only synthetic journey: exercises the copy control without any production guide command.
const PROBE_GUIDE = "probe-guide";
const probeGuideView: FactoryJourneyViewModel = {
  scene: "no-runtimes",
  stage: 0,
  litFactory: false,
  title: "探针命令指引",
  busy: false,
  needsAttention: true,
  rows: [],
  choices: [],
  curated: [],
  catalog: [],
  selectedEngine: null,
  empty: false,
  guide: {
    title: "探针命令指引",
    steps: [
      { detail: "以下仅为探针专用指引，不随产品发布。" },
      { detail: "探针专用命令：", command: "echo mstar-probe-command" },
    ],
  },
  finished: false,
  primaryAction: null,
  secondaryAction: null,
  conversationReady: false,
  dispatchReady: false,
};
const probeGuideEngine: FactoryEngine = {
  descriptor: {
    id: PROBE_GUIDE,
    label: "探针指引",
    optionLabel: "探针指引",
  },
  create() {
    return {
      state: () => probeGuideView,
      start() {},
      setFocused() {},
      reopenSnapshot: () => probeGuideView,
      reset: () => probeGuideView,
      subscribe: () => () => {},
      dispose() {},
    };
  },
};

const adaptation = (entry: string) => ({
  entry,
  supportedProfiles: ["agentic"],
});

function createFixture(initial: ProbeScenario = "none-installed") {
  let scenario = initial;
  let hold = false;
  let releaseGate: (() => void) | null = null;

  const release = () => {
    const gate = releaseGate;
    releaseGate = null;
    gate?.();
  };

  const client: AgentsHubEngineClient = {
    async discover() {
      if (hold) {
        hold = false;
        await new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
      }
      if (scenario === "multi-mixed") {
        return {
          runtimes: [CLAUDE, CODEX, DEEPSEEK, OPENCODE],
          notInstalled: [],
          untrusted: [],
          probeFailed: [],
          adaptations: [
            adaptation("claude"),
            adaptation("codex"),
            adaptation("dsh"),
            adaptation("opencode"),
          ],
        };
      }
      if (scenario === "omp-ready") {
        return {
          runtimes: [OMP],
          notInstalled: [],
          untrusted: [],
          probeFailed: [],
          adaptations: [adaptation("omp")],
        };
      }
      if (scenario === "single-ready" || scenario === "write-failure") {
        return {
          runtimes: [CLAUDE],
          notInstalled: [],
          untrusted: [],
          probeFailed: [],
          adaptations: [adaptation("claude")],
        };
      }
      if (scenario === "auth-unavailable") {
        return {
          runtimes: [CODEX],
          notInstalled: [],
          untrusted: [],
          probeFailed: [],
          adaptations: [adaptation("codex")],
        };
      }
      if (scenario === "untrusted-and-probe-failed") {
        return {
          runtimes: [],
          notInstalled: [],
          untrusted: ["kimi"],
          probeFailed: ["dsh"],
          adaptations: [],
        };
      }
      return {
        runtimes: [],
        notInstalled: ["claude", "codex", "dsh", "opencode", "kimi", "cursor-agent"],
        untrusted: [],
        probeFailed: [],
        adaptations: [],
      };
    },
    async probeFor(runtime) {
      if (runtime.entry === "codex" && (scenario === "multi-mixed" || scenario === "auth-unavailable")) {
        throw { code: "HOST_AUTH_UNAVAILABLE", message: "fixture host auth unavailable" };
      }
      return {};
    },
    async close() {},
  };

  return {
    client,
    select(next: ProbeScenario) {
      scenario = next;
      hold = false;
      release();
    },
    holdNext() {
      hold = true;
    },
  };
}

const fixture = createFixture();
let failNextWrite = false;
const engines = createEngineFlow({
  engines: [
    createAgentsHubEngine({
      client: fixture.client,
      // Deterministic failed-save stay-on-page scenario for visual capture and retry tests.
      onSetupComplete: () => {
        if (failNextWrite) {
          failNextWrite = false;
          return false;
        }
        return true;
      },
    }),
    probeGuideEngine,
  ],
});
const journey = signal(engines.state());
const scenario = signal<ProbeScenario>("none-installed");
const settingsOpen = signal(false);
const login = signal<LoginState>("off");
const updater = appUpdater();

effect(() => {
  void updater.onAppMount();
});

let consoleWindow: WindowRef | null = null;

effect(() => {
  Application.on("reopen", () => {
    engines.reopenSnapshot();
    consoleWindow?.show();
    consoleWindow?.focus();
  });
  const unsubscribe = engines.subscribe(() => untracked(() => journey.set(engines.state())));
  untracked(() => journey.set(engines.state()));
  engines.start();
  return unsubscribe;
});

/** Probe-only scenario change: select the fixture answer, reset the journey to stopped,
 *  and let the product's own 重新扫描 action start the next bounded check. */
function chooseScenario(next: ProbeScenario) {
  scenario.set(next);
  if (next === "command") {
    engines.select(PROBE_GUIDE);
    journey.set(engines.state());
    return;
  }
  if (next === "write-failure") failNextWrite = true;
  fixture.select(next);
  if (engines.state().engine.id !== "agents-hub") engines.select("agents-hub");
  engines.reset();
  journey.set(engines.state());
}

mount(() => (
    <Window
      id="console"
      defaultSize={{ width: 800, height: 700 }}
    activate={false}
    closeOnPress={false}
    ref={(node) => {
      consoleWindow = node;
    }}
    // The probe answers close with the product's own decision: quit before the Hub, hide after.
    onClosePress={() => {
      if (closeDisposition(journey().finished) === "quit") Application.quit();
      else consoleWindow?.hide();
    }}
  >
    <View class="flex-1 flex-col bg-[#0c131f]">
      <View testID="probe-surface" class="h-[560px] w-full">
        {journey().finished ? (
          <ReadinessHull
            login={login}
            updater={{
              updater: updater.state,
              onCheckUpdate: () => void updater.check(),
              onDownloadUpdate: () => void updater.download(),
              onRestartToUpdate: () => void updater.restart(),
              onSettleUpdate: () => void updater.settle(),
              onWithdrawUpdate: () => void updater.withdraw(),
            }}
            onToggleLogin={() => login.set(login() === "on" ? "off" : "on")}
            settingsOpen={settingsOpen}
            onToggleSettings={() => settingsOpen.set(!settingsOpen())}
            engineName={journey().selectedEngine ?? "驱动引擎"}
            onChangeEngine={() => {
              settingsOpen.set(false);
              engines.restart();
              journey.set(engines.state());
            }}
          />
        ) : (
          <OnboardingView flow={engines} />
        )}
      </View>
      <View testID="probe-controls" class="flex-1 flex-row flex-wrap content-start items-center gap-2 border-t border-edge px-3 py-2">
        <Text class="w-full text-(length:--text-label) text-ink-faint">
          {`探针控制（非产品界面） · 场景 ${scenario()}`}
        </Text>
        {SCENARIOS.map((item) => (
          <Button
            testID={`probe-${item.id}`}
            onPress={() => chooseScenario(item.id)}
            class="min-h-7 rounded-(--radius-sm) border border-edge px-2 py-0.5 focus-visible:ring-2 focus-visible:ring-focus"
          >
            <Text class="text-(length:--text-label) text-ink-dim">{item.label}</Text>
          </Button>
        ))}
        <Button
          testID="probe-hold"
          onPress={() => fixture.holdNext()}
          class="min-h-7 rounded-(--radius-sm) border border-edge px-2 py-0.5 focus-visible:ring-2 focus-visible:ring-focus"
        >
          <Text class="text-(length:--text-label) text-ink-dim">保持下次检查</Text>
        </Button>
      </View>
    </View>
  </Window>
));
