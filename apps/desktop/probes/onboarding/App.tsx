import { effect, mount, signal, Text, View } from "nsh";
import { Application, Window, type WindowRef } from "nsh/desktop";
import { Button } from "nsh/base";
import { OnboardingView } from "../../src/components/OnboardingView";
import { ReadinessHull } from "../../src/components/ReadinessHull";
import { buildDshGuidance } from "../../src/dsh-check";
import { DSH_ENGINE_DESCRIPTOR } from "../../src/dsh-engine";
import { createEngineFlow, type FactoryEngine } from "../../src/engine-flow";
import { buildEnvironmentGuidance, EXTERNAL_REFERENCE } from "../../src/external-guidance";
import { closeDisposition } from "../../src/onboarding-window";
import type { LoginState } from "../../src/login";
import {
  createOnboardingFlow,
  type AccountCheckController,
  type AccountControllerSnapshot,
  type DshCheckController,
  type DshControllerSnapshot,
  type ForemanProfileOutcome,
  type NodeCheckController,
  type NodeControllerSnapshot,
  type OnboardingFlow,
} from "../../src/onboarding-flow";
import { appUpdater } from "../../src/updater";

// Deterministic local fixture probe for the guided journey and the post-setup Hub.
// Never imported by production App.tsx: it drives the real OnboardingView,
// ReadinessHull, engine selection and DSH journey with fixture controllers, no
// timers pretending to be production progress, no shell, no credentials and no
// real installation. The control strip below the framed 720 x 560 product view
// is probe-only and must never ship.

const RUNTIME_ID = "0123456789abcdef0123456789abcdef";
const reference = EXTERNAL_REFERENCE;

/** Deterministic local checks: short enough for a headless run, held on request for native capture. */
const fixturePause = () => new Promise<void>((resolve) => setTimeout(resolve, 30));

type ProbeScenario = "missing-node" | "missing-dsh" | "missing-profile" | "login" | "expired" | "verified";

const SCENARIOS: readonly { readonly id: ProbeScenario; readonly label: string }[] = [
  { id: "missing-dsh", label: "缺 DSH" },
  { id: "missing-node", label: "缺 Node" },
  { id: "missing-profile", label: "缺专用配置" },
  { id: "login", label: "需要登录" },
  { id: "expired", label: "登录过期" },
  { id: "verified", label: "全部通过" },
];

const verifiedTarget = {
  version: reference.dsh,
  profileId: "factory-brain",
  dshHome: "fixture-home",
  workspaceDir: "fixture-workspace",
} as const;

function createFixture(initial: ProbeScenario = "missing-dsh") {
  let scenario = initial;
  let cycleSeq = 0;
  let cycleId = "fixture-0";
  let previouslyVerified = false;
  let signedIn = false;
  let profileCreated = false;
  let hold = false;
  let gate: (() => void) | null = null;

  let nodeSnap: NodeControllerSnapshot = { status: "idle", cycleId, attemptId: 0, previouslyVerified: false };
  let dshSnap: DshControllerSnapshot = { status: "idle", cycleId, attemptId: 0, profile: null, previouslyVerified: false };
  let accountSnap: AccountControllerSnapshot = { status: "idle", cycleId, attemptId: 0, completion: null };

  const pause = async () => {
    if (!hold) return fixturePause();
    hold = false;
    await new Promise<void>((resolve) => {
      gate = resolve;
    });
    gate = null;
  };

  const node: NodeCheckController = {
    state: () => nodeSnap,
    reopenSnapshot: () => nodeSnap,
    check: async () => {
      cycleSeq += 1;
      cycleId = `fixture-${cycleSeq}`;
      const attemptId = 1;
      nodeSnap = { status: "checking", cycleId, attemptId, previouslyVerified };
      // The DSH and account controllers own their own attempts: until one runs, their snapshots
      // name no cycle, so an idle one never masks this cycle's environment answer.
      dshSnap = { status: "idle", cycleId: null, attemptId: null, profile: null, previouslyVerified: false };
      accountSnap = { status: "idle", cycleId: "", attemptId: 0, completion: null };
      await pause();
      if (scenario === "missing-node") {
        nodeSnap = {
          status: "missing",
          cycleId,
          attemptId,
          code: "MISSING_TOOL",
          nodeFound: false,
          dshFound: false,
          previouslyVerified,
          guidance: buildEnvironmentGuidance("missing", reference, { nodeFound: false, dshFound: false }),
        };
      } else if (scenario === "missing-dsh") {
        nodeSnap = {
          status: "missing",
          cycleId,
          attemptId,
          code: "MISSING_TOOL",
          nodeFound: true,
          dshFound: false,
          observedVersion: reference.node,
          previouslyVerified,
          guidance: buildEnvironmentGuidance("missing", reference, { nodeFound: true, dshFound: false }),
        };
      } else {
        nodeSnap = {
          status: "verified",
          cycleId,
          attemptId,
          observedVersion: reference.node,
          nodeFound: true,
          dshFound: true,
          verifiedNode: { cycleId, attemptId, runtimeId: RUNTIME_ID, observedVersion: reference.node },
          previouslyVerified: true,
        };
        previouslyVerified = true;
      }
      return nodeSnap;
    },
    stop: () => {
      gate?.();
      gate = null;
      nodeSnap = {
        status: "stopped",
        cycleId,
        attemptId: nodeSnap.attemptId,
        code: "STOPPED_BY_USER",
        previouslyVerified,
      };
    },
  };

  const dsh: DshCheckController = {
    state: () => dshSnap,
    reopenSnapshot: () => dshSnap,
    check: async (nodePass) => {
      const attemptId = 2;
      dshSnap = { status: "checking", cycleId: nodePass.cycleId, attemptId, profile: null, previouslyVerified: false };
      await pause();
      if (scenario === "missing-profile" && !profileCreated) {
        dshSnap = {
          status: "incompatible",
          cycleId: nodePass.cycleId,
          attemptId,
          code: "PROFILE_MISSING",
          profile: "missing",
          previouslyVerified: false,
          guidance: buildDshGuidance("incompatible", reference, "PROFILE_MISSING"),
        };
      } else {
        dshSnap = {
          status: "verified",
          cycleId: nodePass.cycleId,
          attemptId,
          profile: null,
          verifiedTarget: { ...verifiedTarget, runtimeId: nodePass.runtimeId },
          previouslyVerified: true,
        };
      }
      return dshSnap;
    },
    stop: () => {
      gate?.();
      gate = null;
      dshSnap = { status: "stopped", cycleId, attemptId: 2, profile: null, previouslyVerified: false };
    },
  };

  const account: AccountCheckController = {
    state: () => accountSnap,
    reopenSnapshot: () => accountSnap,
    check: async (pass) => {
      const attemptId = 3;
      accountSnap = { status: "checking", cycleId: pass.cycleId, attemptId, completion: null };
      await pause();
      if ((scenario === "login" || scenario === "expired") && !signedIn) {
        signedIn = true;
        accountSnap =
          scenario === "login"
            ? { status: "unauthenticated", cycleId: pass.cycleId, attemptId, completion: null }
            : { status: "expired", cycleId: pass.cycleId, attemptId, code: "ACCOUNT_QUERY_FAILED", completion: null };
      } else {
        accountSnap = {
          status: "verified",
          cycleId: pass.cycleId,
          attemptId,
          completion: { complete: true, cycleId: pass.cycleId, conversationReady: false, dispatchReady: false },
        };
      }
      return accountSnap;
    },
    stop: () => {
      gate?.();
      gate = null;
      accountSnap = { status: "stopped", cycleId, attemptId: 3, completion: null };
    },
  };

  const createForemanProfile = async (): Promise<ForemanProfileOutcome> => {
    await pause();
    profileCreated = true;
    return "created";
  };

  return {
    node,
    dsh,
    account,
    createForemanProfile,
    /** A fresh, truthful pre-check state: the journey shows 检查已停止 and its 重新检查 action. */
    select(next: ProbeScenario) {
      scenario = next;
      hold = false;
      gate?.();
      gate = null;
      signedIn = false;
      profileCreated = false;
      nodeSnap = {
        status: "stopped",
        cycleId,
        attemptId: 0,
        code: "STOPPED_BY_USER",
        previouslyVerified: false,
      };
      dshSnap = { status: "idle", cycleId: null, attemptId: null, profile: null, previouslyVerified: false };
      accountSnap = { status: "idle", cycleId: "", attemptId: 0, completion: null };
    },
    holdNext() {
      hold = true;
    },
    advance() {
      gate?.();
      gate = null;
    },
  };
}

const fixture = createFixture();

/** The fixture journey behind the shipped DSH descriptor: the real flow, fixture proof. */
let journeyFlow: OnboardingFlow | null = null;
const engine: FactoryEngine = {
  descriptor: DSH_ENGINE_DESCRIPTOR,
  create() {
    journeyFlow = createOnboardingFlow({
      node: fixture.node,
      dsh: fixture.dsh,
      account: fixture.account,
      createForemanProfile: fixture.createForemanProfile,
    });
    return journeyFlow;
  },
};

const engines = createEngineFlow({ engines: [engine] });
const journey = signal(engines.state());
const scenario = signal<ProbeScenario>("missing-dsh");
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

/** Probe-only scenario change: set the fixture, reset the journey, and let the product's own
 * 重新检查 action start the next bounded check. */
function chooseScenario(next: ProbeScenario) {
  scenario.set(next);
  fixture.select(next);
  journeyFlow?.reset();
  engines.reopenSnapshot();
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
        <Button
          testID="probe-advance"
          onPress={() => fixture.advance()}
          class="min-h-7 rounded-(--radius-sm) border border-edge px-2 py-0.5 focus-visible:ring-2 focus-visible:ring-focus"
        >
          <Text class="text-(length:--text-label) text-ink-dim">继续检查</Text>
        </Button>
      </View>
    </View>
  </Window>
));
