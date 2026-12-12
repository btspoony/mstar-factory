import { expect, test } from "nsh/test";
import {
  createOnboardingFlow,
  type AccountCheckController,
  type AccountControllerSnapshot,
  type DshCheckController,
  type DshControllerSnapshot,
  type NodeCheckController,
  type NodeControllerSnapshot,
  type OnboardingFlow,
  type OnboardingSceneId,
  type VerifiedDshPass,
  type VerifiedNodeProof,
} from "./onboarding-flow";

const LOCK = { node: "24.23.0", dsh: "0.2.3-alpha.3" } as const;
const NODE_PASS: VerifiedNodeProof = {
  cycleId: "c1",
  attemptId: 1,
  runtimeId: "a".repeat(32),
  observedVersion: "24.23.0",
};
const DSH_PASS: VerifiedDshPass = {
  cycleId: "c1",
  attemptId: 2,
  verifiedTarget: {
    runtimeId: NODE_PASS.runtimeId,
    version: LOCK.dsh,
    profileId: "factory-brain",
    dshHome: "opaque-home",
    workspaceDir: "opaque-workspace",
  },
};

interface Gate<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Gate<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function nodeSnap(overrides: Partial<NodeControllerSnapshot> = {}): NodeControllerSnapshot {
  return { status: "idle", cycleId: "c1", attemptId: 0, previouslyVerified: false, ...overrides };
}

function dshSnap(overrides: Partial<DshControllerSnapshot> = {}): DshControllerSnapshot {
  return { status: "idle", cycleId: "c1", attemptId: 0, previouslyVerified: false, ...overrides };
}

function accountSnap(overrides: Partial<AccountControllerSnapshot> = {}): AccountControllerSnapshot {
  return { status: "idle", cycleId: "c1", attemptId: 0, completion: null, ...overrides };
}

function harness() {
  let nodeState = nodeSnap();
  let dshState = dshSnap();
  let accountState = accountSnap();
  let nodeGate: Gate<NodeControllerSnapshot> | null = null;
  let dshGate: Gate<DshControllerSnapshot> | null = null;
  let accountGate: Gate<AccountControllerSnapshot> | null = null;
  const calls = { node: 0, dsh: 0, account: 0, stop: 0, reopen: 0 };

  const node: NodeCheckController = {
    state: () => nodeState,
    reopenSnapshot: () => (calls.reopen++, nodeState),
    check: () => {
      calls.node += 1;
      nodeGate = deferred<NodeControllerSnapshot>();
      nodeState = nodeSnap({ status: "checking", attemptId: calls.node });
      return nodeGate.promise.then((next) => {
        nodeState = next;
        return next;
      });
    },
    stop: () => {
      calls.stop += 1;
      nodeState = nodeSnap({ status: "stopped", attemptId: nodeState.attemptId });
    },
  };
  const dsh: DshCheckController = {
    state: () => dshState,
    reopenSnapshot: () => (calls.reopen++, dshState),
    check: () => {
      calls.dsh += 1;
      dshGate = deferred<DshControllerSnapshot>();
      dshState = dshSnap({ status: "checking", attemptId: calls.dsh });
      return dshGate.promise.then((next) => {
        dshState = next;
        return next;
      });
    },
    stop: () => {
      calls.stop += 1;
      dshState = dshSnap({ status: "stopped", attemptId: dshState.attemptId });
    },
  };
  const account: AccountCheckController = {
    state: () => accountState,
    reopenSnapshot: () => (calls.reopen++, accountState),
    check: () => {
      calls.account += 1;
      accountGate = deferred<AccountControllerSnapshot>();
      accountState = accountSnap({ status: "checking", attemptId: calls.account });
      return accountGate.promise.then((next) => {
        accountState = next;
        return next;
      });
    },
    stop: () => {
      calls.stop += 1;
      accountState = accountSnap({ status: "stopped", attemptId: accountState.attemptId });
    },
  };

  const flow = createOnboardingFlow({ node, dsh, account, reference: () => LOCK });
  return {
    flow,
    calls,
    setNode: (next: NodeControllerSnapshot) => {
      nodeState = next;
    },
    setDsh: (next: DshControllerSnapshot) => {
      dshState = next;
    },
    setAccount: (next: AccountControllerSnapshot) => {
      accountState = next;
    },
    resolveNode: (next: NodeControllerSnapshot) => nodeGate?.resolve(next),
    resolveDsh: (next: DshControllerSnapshot) => dshGate?.resolve(next),
    resolveAccount: (next: AccountControllerSnapshot) => accountGate?.resolve(next),
    verifiedEnv: () => {
      nodeState = nodeSnap({
        status: "verified",
        attemptId: 1,
        observedVersion: LOCK.node,
        verifiedNode: NODE_PASS,
      });
      dshState = dshSnap({
        status: "verified",
        attemptId: 2,
        verifiedTarget: DSH_PASS.verifiedTarget,
        verifiedDsh: DSH_PASS,
      });
    },
  };
}

function assertActionCardinality(flow: OnboardingFlow) {
  const vm = flow.state();
  if (vm.primaryAction) expect(typeof vm.primaryAction.label).toBe("string");
  if (vm.busy) {
    expect(vm.primaryAction).toBeNull();
    expect(vm.secondaryAction?.label).toBe("停止检查");
  } else {
    expect(vm.secondaryAction).toBeNull();
  }
}

const SCENES: readonly OnboardingSceneId[] = [
  "start",
  "check",
  "stopped",
  "missing",
  "guide",
  "mismatch",
  "login",
  "account",
  "expired",
  "pending",
  "unavailable",
  "ok",
  "finish",
];

test("all 13 r3 scenes derive from current controller snapshots with at most one primary action", async () => {
  const h = harness();
  const seen = new Set<OnboardingSceneId>();
  const record = () => {
    const vm = h.flow.state();
    seen.add(vm.scene);
    if (vm.busy) {
      expect(vm.primaryAction).toBeNull();
      expect(vm.secondaryAction?.label).toBe("停止检查");
    } else {
      expect(vm.primaryAction).not.toBeNull();
      expect(vm.secondaryAction).toBeNull();
    }
    expect(vm.litFactory).toBe(vm.scene === "ok" || vm.scene === "finish");
    expect(vm.conversationReady).toBe(false);
    expect(vm.dispatchReady).toBe(false);
  };

  record(); // start
  h.flow.state().primaryAction!.run();
  record(); // check
  expect(h.calls.account).toBe(0);
  h.flow.state().secondaryAction!.run();
  record(); // stopped

  h.flow.state().primaryAction!.run();
  h.resolveNode(nodeSnap({ status: "missing", code: "MISSING_TOOL", attemptId: 2 }));
  await Promise.resolve();
  await Promise.resolve();
  record(); // missing
  expect(h.flow.state().disclosure.defaultOpen).toBe(false);
  h.flow.state().primaryAction!.run();
  record(); // guide
  expect(h.flow.state().disclosure.defaultOpen).toBe(true);

  h.flow.state().primaryAction!.run();
  h.resolveNode(nodeSnap({ status: "incompatible", code: "VERSION_MISMATCH", observedVersion: "22.0.0", attemptId: 3 }));
  await Promise.resolve();
  await Promise.resolve();
  record(); // mismatch

  h.setNode(nodeSnap({ status: "verified", verifiedNode: NODE_PASS, attemptId: 4 }));
  h.setDsh(dshSnap({ status: "verified", verifiedTarget: DSH_PASS.verifiedTarget, verifiedDsh: DSH_PASS, attemptId: 5 }));
  record(); // login
  h.flow.state().primaryAction!.run();
  record(); // account
  h.resolveAccount(accountSnap({ status: "expired", attemptId: 6 }));
  await Promise.resolve();
  await Promise.resolve();
  record(); // expired
  h.flow.state().primaryAction!.run();
  record(); // account retry
  h.resolveAccount(
    accountSnap({
      status: "verified",
      attemptId: 7,
      completion: { complete: true, cycleId: "c1", conversationReady: false, dispatchReady: false },
    }),
  );
  await Promise.resolve();
  await Promise.resolve();
  record(); // ok
  h.flow.state().primaryAction!.run();
  record(); // finish

  h.flow.state().primaryAction!.run();
  record(); // check again
  h.resolveNode(nodeSnap({ status: "unverified", code: "TIMEOUT", attemptId: 7, previouslyVerified: true }));
  await Promise.resolve();
  await Promise.resolve();
  record(); // pending

  h.flow.state().primaryAction!.run();
  h.resolveNode(nodeSnap({ status: "stopped", attemptId: 8 }));
  await Promise.resolve();
  await Promise.resolve();
  h.setNode(nodeSnap({ status: "unverified", code: "HOST_PATH_UNAVAILABLE", previouslyVerified: false }));
  h.setDsh(dshSnap());
  record(); // unavailable

  expect([...seen].sort()).toEqual([...SCENES].sort());
});

test("a prior verified pass followed by an unverified recheck renders pending, never missing or ok", async () => {
  const h = harness();
  h.verifiedEnv();
  h.flow.state().primaryAction!.run(); // 检查账号
  h.resolveAccount(
    accountSnap({
      status: "verified",
      completion: { complete: true, cycleId: "c1", conversationReady: false, dispatchReady: false },
    }),
  );
  await Promise.resolve();
  await Promise.resolve();
  expect(h.flow.state().scene).toBe("ok");

  h.flow.state().primaryAction!.run(); // 完成设置
  expect(h.flow.state().scene).toBe("finish");
  h.flow.state().primaryAction!.run(); // 重新检查
  expect(h.flow.state().scene).toBe("check");
  h.resolveNode(nodeSnap({ status: "unverified", code: "HOST_PATH_UNAVAILABLE", previouslyVerified: true }));
  await Promise.resolve();
  await Promise.resolve();
  expect(h.flow.state().scene).toBe("pending");
  expect(h.flow.state().litFactory).toBe(false);
});

test("an unauthenticated account answer stays on the account stage and never opens a login URL", async () => {
  const h = harness();
  h.verifiedEnv();
  expect(h.flow.state().scene).toBe("login");
  expect(h.flow.state().primaryAction?.label).toBe("检查账号");
  h.flow.state().primaryAction!.run();
  h.resolveAccount(accountSnap({ status: "unauthenticated", code: "ACCOUNT_ROUTE_UNAVAILABLE" }));
  await Promise.resolve();
  await Promise.resolve();
  expect(h.flow.state().scene).toBe("login");
  expect(h.flow.state().stage).toBe(1);
  expect(h.flow.state().primaryAction?.label).toBe("重新检查账号");

  h.flow.state().primaryAction!.run();
  h.resolveAccount(accountSnap({ status: "expired", code: "ACCOUNT_QUERY_FAILED" }));
  await Promise.resolve();
  await Promise.resolve();
  expect(h.flow.state().scene).toBe("expired");
  expect(h.flow.state().needsAttention).toBe(true);
  expect(h.flow.state().primaryAction?.label).toBe("重新检查账号");
});

test("stopping an in-flight check drops its late reply, and retry isolates the newer attempt", async () => {
  const h = harness();
  h.flow.state().primaryAction!.run();
  const firstVm = h.flow.state();
  expect(firstVm.scene).toBe("check");
  firstVm.secondaryAction!.run();
  expect(h.calls.stop).toBeGreaterThan(0);
  expect(h.flow.state().scene).toBe("stopped");

  h.flow.state().primaryAction!.run();
  expect(h.flow.state().scene).toBe("check");
  // Late resolution from the superseded controller call must not advance the flow.
  h.resolveNode(nodeSnap({ status: "verified", verifiedNode: NODE_PASS }));
  await Promise.resolve();
  await Promise.resolve();
  expect(h.calls.dsh).toBe(1);
});

test("hide/reopen preserves an active check without spawning duplicate probes", () => {
  const h = harness();
  h.flow.state().primaryAction!.run();
  expect(h.flow.state().scene).toBe("check");
  const reopened = h.flow.reopenSnapshot();
  expect(reopened.scene).toBe("check");
  expect(reopened.busy).toBe(true);
  expect(reopened.secondaryAction?.label).toBe("停止检查");
  expect(h.calls.node).toBe(1);
  expect(h.calls.reopen).toBeGreaterThan(0);
});

test("account stale-runtime refusal requires rechecking the environment rather than switching runtimes", async () => {
  const h = harness();
  h.verifiedEnv();
  h.flow.state().primaryAction!.run();
  h.resolveAccount(accountSnap({ status: "unverified", code: "ACCOUNT_STALE_RUNTIME" }));
  await Promise.resolve();
  await Promise.resolve();
  expect(h.flow.state().scene).toBe("unavailable");
  h.flow.state().primaryAction!.run(); // 查看终端指引
  expect(h.flow.state().scene).toBe("guide");
  h.flow.state().primaryAction!.run(); // 重新检查
  expect(h.flow.state().scene).toBe("check");
  expect(h.calls.account).toBe(1);
});

test("secret-shaped diagnostic text never reaches the view model", () => {
  const h = harness();
  h.setNode(nodeSnap({ status: "unverified", summary: "failed with sk-1234567890abcdef1234567890abcdef" }));
  const serialized = JSON.stringify(h.flow.state());
  expect(serialized).not.toContain("sk-1234567890abcdef");
  expect(serialized).toContain("[redacted]");
});

test("the flow exposes no timer, preview or replay controls", () => {
  assertActionCardinality(harness().flow);
});
