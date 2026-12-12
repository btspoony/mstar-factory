import { expect, test } from "nsh/test";
import { createExternalDshController } from "./dsh-check-controller";
import { EXTERNAL_REFERENCE } from "./external-guidance";
import type { HostProofTransport } from "./host-proof";
import { createExternalNodeController } from "./node-check-controller";
import {
  createCycleBoundAccountController,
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
  h.setDsh(dshSnap({ status: "verified", verifiedTarget: DSH_PASS.verifiedTarget, attemptId: 5 }));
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
  const { flow } = harness();
  assertActionCardinality(flow);
  const state = flow.state();
  const serialized = JSON.stringify(state);
  expect(serialized).toContain('"scene"');
  expect(serialized.toLowerCase()).not.toMatch(/timer|preview|replay/);
  const keys: string[] = [];
  const collect = (value: unknown): void => {
    if (value === null || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      keys.push(key);
      collect(child);
    }
  };
  collect(state);
  expect(keys.length).toBeGreaterThan(0);
  for (const key of keys) expect(key.toLowerCase()).not.toMatch(/timer|preview|replay/);
  for (const action of [state.primaryAction, state.secondaryAction]) {
    if (action === null) continue;
    expect(action.label.toLowerCase()).not.toMatch(/timer|preview|replay/);
    expect(typeof action.run).toBe("function");
  }
});

const PROVEN_RUNTIME = "a".repeat(32);
const PROVEN_HOME = "0123456789abcdef";
const PROVEN_WORKSPACE = "fedcba9876543210";

type ScriptedAnswer = "hold" | null | { readonly [key: string]: unknown };

/** One transport over the real controllers; `hold` answers only the stop this app can send. */
function scriptedTransport(script: {
  readonly node: readonly ScriptedAnswer[];
  readonly dsh: readonly ScriptedAnswer[];
  readonly account: readonly ScriptedAnswer[];
}): HostProofTransport {
  const queues = { node: [...script.node], dsh: [...script.dsh], account: [...script.account] };
  return (request) => {
    const next = queues[request.check].shift();
    if (next === "hold") return new Promise<unknown>(() => {});
    return Promise.resolve(next ?? null);
  };
}

function nodeVerifiedAnswer() {
  return {
    outcome: "verified",
    summary: "external node is compatible",
    payload: { nodeVersion: EXTERNAL_REFERENCE.node, runtimeId: PROVEN_RUNTIME },
  };
}

function nodeMissingAnswer() {
  return { outcome: "missing", code: "MISSING_TOOL", summary: "no node candidate" };
}

function dshVerifiedAnswer() {
  return {
    outcome: "verified",
    summary: "the dedicated DSH target answers",
    payload: {
      runtimeId: PROVEN_RUNTIME,
      version: EXTERNAL_REFERENCE.dsh,
      profileId: "factory-brain",
      dshHome: PROVEN_HOME,
      workspaceDir: PROVEN_WORKSPACE,
    },
  };
}

function dshMissingAnswer() {
  return { outcome: "missing", code: "MISSING_TOOL", summary: "no dsh candidate" };
}

function dshIncompatibleAnswer() {
  return { outcome: "incompatible", code: "COMPOSITION_MISMATCH", summary: "the composition is not Foreman's" };
}

function accountEvidence(extra: Record<string, unknown>) {
  return {
    runtimeId: PROVEN_RUNTIME,
    profileId: "factory-brain",
    dshHome: PROVEN_HOME,
    workspaceDir: PROVEN_WORKSPACE,
    ...extra,
  };
}

const ACCOUNT_VERIFIED_ANSWER = {
  outcome: "verified",
  summary: "one fresh account query answered",
  payload: accountEvidence({ account: "verified" }),
};

/** A real-controller console: the account stage is the one App runs, not a fixture. */
function realControllers(script: {
  readonly node: readonly ScriptedAnswer[];
  readonly dsh: readonly ScriptedAnswer[];
  readonly account: readonly ScriptedAnswer[];
}) {
  const transport = scriptedTransport(script);
  let cycles = 0;
  const node = createExternalNodeController({
    transport,
    reference: EXTERNAL_REFERENCE,
    newCycleId: () => `c${(cycles += 1)}`,
  });
  const dsh = createExternalDshController({ transport, reference: EXTERNAL_REFERENCE });
  const account = createCycleBoundAccountController({ transport });
  const flow = createOnboardingFlow({ node, dsh, account, reference: () => EXTERNAL_REFERENCE });
  return { flow, node, dsh, account };
}

async function settle(turns = 32): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

test("an account verdict from a superseded cycle never blocks the next cycle's login", async () => {
  const failures: readonly { readonly name: string; readonly answer: ScriptedAnswer }[] = [
    { name: "unverified", answer: null },
    {
      name: "profile-mismatch",
      answer: { outcome: "incompatible", code: "PROFILE_MISMATCH", summary: "the answer names another profile" },
    },
    {
      name: "version-mismatch",
      answer: { outcome: "incompatible", code: "VERSION_MISMATCH", summary: "the runtime version changed" },
    },
    {
      name: "composition-mismatch",
      answer: { outcome: "incompatible", code: "COMPOSITION_MISMATCH", summary: "the profile composition changed" },
    },
    {
      name: "expired",
      answer: { outcome: "verified", summary: "expired grant", payload: accountEvidence({ status: "expired" }) },
    },
    { name: "stopped", answer: "hold" },
    {
      name: "unauthenticated",
      answer: { outcome: "verified", summary: "no grant", payload: accountEvidence({ account: "unauthenticated" }) },
    },
  ];

  for (const failure of failures) {
    const { flow, node, dsh } = realControllers({
      node: [nodeVerifiedAnswer(), nodeVerifiedAnswer()],
      dsh: [dshVerifiedAnswer(), dshVerifiedAnswer()],
      account: [failure.answer, ACCOUNT_VERIFIED_ANSWER],
    });

    flow.state().primaryAction!.run(); // 检查已有环境
    await settle();
    expect(flow.state().scene).toBe("login");

    flow.state().primaryAction!.run(); // 检查账号
    await settle();
    if (failure.answer === "hold") {
      expect(flow.state().scene).toBe("account");
      flow.state().secondaryAction!.run(); // 停止检查
      await settle();
    }
    expect(flow.state().scene).not.toBe("ok");
    if (failure.name === "version-mismatch" || failure.name === "composition-mismatch") {
      expect(flow.state().scene).toBe("mismatch");
    }

    // The environment is checked again: a new cycle with its own node and DSH passes.
    const c2 = await node.check();
    await dsh.check(c2.verifiedNode!);
    const reopened = flow.state();
    expect(reopened.scene).toBe("login");
    expect(reopened.primaryAction?.label).toBe("检查账号");

    // 检查账号 now runs in the new cycle instead of refusing the old account snapshot.
    reopened.primaryAction!.run();
    await settle();
    expect(flow.state().scene).toBe("ok");
  }
});

test("a superseded DSH verdict never masks the current node failure", async () => {
  const cases: readonly {
    readonly name: string;
    readonly dsh: ScriptedAnswer;
    readonly node: ScriptedAnswer;
    readonly firstScene: string;
    readonly scene: string;
  }[] = [
    { name: "stopped", dsh: "hold", node: nodeMissingAnswer(), firstScene: "stopped", scene: "missing" },
    { name: "missing", dsh: dshMissingAnswer(), node: null, firstScene: "missing", scene: "pending" },
    { name: "incompatible", dsh: dshIncompatibleAnswer(), node: null, firstScene: "mismatch", scene: "pending" },
  ];

  for (const failure of cases) {
    const { flow, node } = realControllers({
      node: [nodeVerifiedAnswer(), failure.node],
      dsh: [failure.dsh],
      account: [],
    });

    flow.state().primaryAction!.run(); // 检查已有环境
    await settle();
    if (failure.dsh === "hold") {
      expect(flow.state().scene).toBe("check");
      flow.state().secondaryAction!.run(); // 停止检查
      await settle();
    }
    expect(flow.state().scene).toBe(failure.firstScene);

    // The next cycle fails at the node while the earlier cycle's DSH verdict is still present.
    const c2 = await node.check();
    expect(c2.status).not.toBe("verified");
    expect(flow.state().scene).toBe(failure.scene);
  }
});
