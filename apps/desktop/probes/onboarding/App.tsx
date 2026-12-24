import { effect, mount, signal, Text, View } from "nsh";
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
// ReadinessHull, engine selection and Agents Hub journey with a fake client, no
// timers pretending to be production progress, no shell, no credentials and no
// real installation. The control strip below the framed 720 x 560 product view
// is probe-only and must never ship.

const CLAUDE: AgentsHubRuntimeView = { handle: `rt_${"1".repeat(32)}`, entry: "claude" };
const CODEX: AgentsHubRuntimeView = { handle: `rt_${"2".repeat(32)}`, entry: "codex" };

type ProbeScenario =
  | "ready"
  | "no-runtimes"
  | "untrusted"
  | "probe-failed"
  | "auth-unavailable"
  | "switch"
  | "command";

const SCENARIOS: readonly { readonly id: ProbeScenario; readonly label: string }[] = [
  { id: "ready", label: "已就绪" },
  { id: "no-runtimes", label: "无可用 Harness" },
  { id: "untrusted", label: "未通过信任" },
  { id: "probe-failed", label: "探测失败" },
  { id: "auth-unavailable", label: "认证不可用" },
  { id: "switch", label: "切换 Harness" },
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
  rows: [
    {
      id: "harness",
      label: "外部 Harness",
      purpose: "运行 Foreman 脑",
      state: "attention",
      status: "需处理",
    },
  ],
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
    label: "Probe Guide",
    optionLabel: "Probe Guide / 探针指引",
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

function createFixture(initial: ProbeScenario = "no-runtimes") {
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
      if (scenario === "ready") {
        return {
          runtimes: [CLAUDE],
          notInstalled: [],
          untrusted: [],
          probeFailed: [],
          adaptations: [adaptation("claude")],
        };
      }
      if (scenario === "switch") {
        return {
          runtimes: [CLAUDE, CODEX],
          notInstalled: [],
          untrusted: [],
          probeFailed: [],
          adaptations: [adaptation("claude"), adaptation("codex")],
        };
      }
      if (scenario === "untrusted") {
        return {
          runtimes: [],
          notInstalled: [],
          untrusted: ["claude"],
          probeFailed: [],
          adaptations: [],
        };
      }
      if (scenario === "probe-failed" || scenario === "auth-unavailable") {
        return {
          runtimes: [CLAUDE],
          notInstalled: [],
          untrusted: [],
          probeFailed: [],
          adaptations: [adaptation("claude")],
        };
      }
      return {
        runtimes: [],
        notInstalled: ["claude", "codex"],
        untrusted: [],
        probeFailed: [],
        adaptations: [],
      };
    },
    async probeFor() {
      if (scenario === "probe-failed") {
        throw { code: "PROBE_FAILED", message: "fixture probe failed" };
      }
      if (scenario === "auth-unavailable") {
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
const engines = createEngineFlow({
  engines: [createAgentsHubEngine({ client: fixture.client }), probeGuideEngine],
});
const journey = signal(engines.state());
const scenario = signal<ProbeScenario>("no-runtimes");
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
  const unsubscribe = engines.subscribe(() => journey.set(engines.state()));
  journey.set(engines.state());
  engines.start();
  return unsubscribe;
});

/** Probe-only scenario change: select the fixture answer, reset the journey to stopped,
 *  and let the product's own 重新检查 action start the next bounded check. */
function chooseScenario(next: ProbeScenario) {
  scenario.set(next);
  if (next === "command") {
    engines.select(PROBE_GUIDE);
    return;
  }
  fixture.select(next);
  if (engines.state().engine.id !== "agents-hub") engines.select("agents-hub");
  engines.reset();
  journey.set(engines.state());
}

mount(() => (
  <Window
    id="console"
    defaultSize={{ width: 720, height: 700 }}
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
      <View testID="probe-surface" class="h-[560px]">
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
