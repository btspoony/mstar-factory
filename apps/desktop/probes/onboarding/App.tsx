import { effect, mount, signal, Text, View } from "nsh";
import { Application, Window, type WindowRef } from "nsh/desktop";
import { OnboardingView } from "../../src/components/OnboardingView";
import {
  createOnboardingFlow,
  type AccountCheckController,
  type AccountControllerSnapshot,
  type DshCheckController,
  type DshControllerSnapshot,
  type NodeCheckController,
  type NodeControllerSnapshot,
  type ReleaseReference,
  type VerifiedNodeProof,
} from "../../src/onboarding-flow";
import { appUpdater } from "../../src/updater";

// Deterministic local fixture probe for headless tests and Task 3 visual-e2e.
// Never imported by production App.tsx; it exercises the real OnboardingView
// and createOnboardingFlow with no timers, shell calls or credentials.
const RUNTIME_ID = "0123456789abcdef0123456789abcdef";
const reference = signal<ReleaseReference>({ node: "未知", dsh: "未知" });

/** A short fixture-only pause so headless tests and visual capture can observe the busy state. */
const fixturePause = () => new Promise<void>((resolve) => setTimeout(resolve, 50));

type FixtureOutcome = "happy" | "missing" | "incompatible" | "expired" | "unavailable" | "pending";

function fixtureGate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function createFixture(initialOutcome: FixtureOutcome = "happy", holdCheck = false, holdAccount = false) {
  let outcome = initialOutcome;
  let hold = holdCheck;
  let holdAccountCheck = holdAccount;
  let cycleSeq = 0;
  let cycleId = "fixture-1";
  let nodeSnap: NodeControllerSnapshot = { status: "idle", cycleId, attemptId: 0, previouslyVerified: false };
  let dshSnap: DshControllerSnapshot = { status: "idle", cycleId, attemptId: 0, previouslyVerified: false };
  let accountSnap: AccountControllerSnapshot = { status: "idle", cycleId, attemptId: 0, completion: null };
  let pending: ReturnType<typeof fixtureGate<unknown>> | null = null;

  const node: NodeCheckController = {
    state: () => nodeSnap,
    reopenSnapshot: () => nodeSnap,
    check: async () => {
      cycleSeq += 1;
      cycleId = `fixture-${cycleSeq}`;
      const attemptId = 1;
      const previouslyVerified = nodeSnap.status === "verified" || nodeSnap.previouslyVerified;
      nodeSnap = { status: "checking", cycleId, attemptId, previouslyVerified };
      dshSnap = { status: "idle", cycleId, attemptId: 0, previouslyVerified: false };
      accountSnap = { status: "idle", cycleId, attemptId: 0, completion: null };
      if (hold) {
        hold = false;
        pending = fixtureGate();
        await pending.promise;
      } else {
        await fixturePause();
      }
      if (outcome === "missing") {
        nodeSnap = { status: "missing", cycleId, attemptId, code: "MISSING_TOOL", previouslyVerified };
      } else if (outcome === "unavailable") {
        nodeSnap = { status: "unverified", cycleId, attemptId, code: "HOST_PATH_UNAVAILABLE", previouslyVerified };
      } else if (outcome === "pending") {
        nodeSnap = { status: "unverified", cycleId, attemptId, code: "TIMEOUT", previouslyVerified: true };
      } else {
        nodeSnap = {
          status: "verified",
          cycleId,
          attemptId,
          observedVersion: reference().node,
          verifiedNode: { cycleId, attemptId, runtimeId: RUNTIME_ID, observedVersion: reference().node },
          previouslyVerified: true,
        };
      }
      return nodeSnap;
    },
    stop: () => {
      pending?.resolve("stopped");
      pending = null;
      nodeSnap = { status: "stopped", cycleId, attemptId: nodeSnap.attemptId, code: "STOPPED_BY_USER", previouslyVerified: nodeSnap.previouslyVerified };
    },
  };

  const dsh: DshCheckController = {
    state: () => dshSnap,
    reopenSnapshot: () => dshSnap,
    check: async (nodePass: VerifiedNodeProof) => {
      dshSnap = { status: "checking", cycleId, attemptId: 2, previouslyVerified: false };
      if (outcome === "incompatible") {
        dshSnap = { status: "incompatible", cycleId, attemptId: 2, code: "COMPOSITION_MISMATCH", previouslyVerified: false };
      } else {
        const verifiedTarget = {
          runtimeId: nodePass.runtimeId,
          version: reference().dsh,
          profileId: "factory-brain",
          dshHome: "fixture-home",
          workspaceDir: "fixture-workspace",
        };
        dshSnap = {
          status: "verified",
          cycleId,
          attemptId: 2,
          verifiedTarget,
          verifiedDsh: { cycleId, attemptId: 2, verifiedTarget },
          previouslyVerified: true,
        };
      }
      return dshSnap;
    },
    stop: () => {
      dshSnap = { status: "stopped", cycleId, attemptId: 2, previouslyVerified: false };
    },
  };

  const account: AccountCheckController = {
    state: () => accountSnap,
    reopenSnapshot: () => accountSnap,
    check: async () => {
      accountSnap = { status: "checking", cycleId, attemptId: 3, completion: null };
      if (holdAccountCheck) {
        holdAccountCheck = false;
        pending = fixtureGate();
        await pending.promise;
      } else {
        await fixturePause();
      }
      if (outcome === "expired") {
        accountSnap = { status: "expired", cycleId, attemptId: 3, code: "ACCOUNT_QUERY_FAILED", completion: null };
      } else {
        accountSnap = {
          status: "verified",
          cycleId,
          attemptId: 3,
          completion: { complete: true, cycleId, conversationReady: false, dispatchReady: false },
        };
      }
      return accountSnap;
    },
    stop: () => {
      accountSnap = { status: "stopped", cycleId, attemptId: 3, completion: null };
    },
  };

  const flow = createOnboardingFlow({ node, dsh, account, reference });
  return {
    flow,
    select(next: FixtureOutcome) {
      outcome = next;
      hold = false;
      const previouslyVerified = next === "pending";
      nodeSnap = { status: "idle", cycleId, attemptId: 0, previouslyVerified };
      dshSnap = { status: "idle", cycleId, attemptId: 0, previouslyVerified };
      accountSnap = { status: "idle", cycleId, attemptId: 0, completion: null };
      flow.reset();
    },
    holdCheck() {
      outcome = "happy";
      hold = true;
      nodeSnap = { status: "idle", cycleId, attemptId: 0, previouslyVerified: false };
      dshSnap = { status: "idle", cycleId, attemptId: 0, previouslyVerified: false };
      accountSnap = { status: "idle", cycleId, attemptId: 0, completion: null };
      flow.reset();
    },
    holdAccount() {
      outcome = "happy";
      hold = false;
      holdAccountCheck = true;
      nodeSnap = { status: "idle", cycleId, attemptId: 0, previouslyVerified: false };
      dshSnap = { status: "idle", cycleId, attemptId: 0, previouslyVerified: false };
      accountSnap = { status: "idle", cycleId, attemptId: 0, completion: null };
      flow.reset();
    },
  };
}

const fixture = createFixture();
const updater = appUpdater();
effect(() => {
  void updater.onAppMount();
});

let consoleWindow: WindowRef | null = null;

effect(() => {
  Application.on("reopen", () => {
    fixture.flow.reopenSnapshot();
    consoleWindow?.show();
    consoleWindow?.focus();
  });
});

mount(() => (
  <Window
    id="console"
    defaultSize={{ width: 720, height: 620 }}
    activate={false}
    closeOnPress={false}
    ref={(node) => {
      consoleWindow = node;
    }}
    onClosePress={() => consoleWindow?.hide()}
  >
    <View class="flex-1 flex-col bg-[#0c131f]">
      <View class="h-[560px]">
        <OnboardingView flow={fixture.flow} />
      </View>
      <View class="flex-1 flex-row flex-wrap content-start gap-2 border-t border-edge px-3 py-2">
        <Text testID="probe-outcome-happy" onPress={() => fixture.select("happy")} class="text-(length:--text-label) text-ink-dim">
          探针:通过
        </Text>
        <Text testID="probe-outcome-missing" onPress={() => fixture.select("missing")} class="text-(length:--text-label) text-ink-dim">
          探针:缺失
        </Text>
        <Text testID="probe-outcome-incompatible" onPress={() => fixture.select("incompatible")} class="text-(length:--text-label) text-ink-dim">
          探针:不匹配
        </Text>
        <Text testID="probe-outcome-expired" onPress={() => fixture.select("expired")} class="text-(length:--text-label) text-ink-dim">
          探针:过期
        </Text>
        <Text testID="probe-outcome-unavailable" onPress={() => fixture.select("unavailable")} class="text-(length:--text-label) text-ink-dim">
          探针:不可达
        </Text>
        <Text testID="probe-outcome-pending" onPress={() => fixture.select("pending")} class="text-(length:--text-label) text-ink-dim">
          探针:待复检
        </Text>
        <Text testID="probe-hold-check" onPress={() => fixture.holdCheck()} class="text-(length:--text-label) text-ink-dim">
          探针:保持检查
        </Text>
        <Text testID="probe-hold-account" onPress={() => fixture.holdAccount()} class="text-(length:--text-label) text-ink-dim">
          探针:保持账号
        </Text>
      </View>
    </View>
  </Window>
));
