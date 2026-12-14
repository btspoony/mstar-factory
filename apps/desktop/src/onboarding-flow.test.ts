import { expect, test } from "nsh/test";
import { buildDshGuidance } from "./dsh-check";
import { createExternalDshController } from "./dsh-check-controller";
import { buildEnvironmentGuidance, EXTERNAL_REFERENCE } from "./external-guidance";
import type { HostProofTransport } from "./host-proof";
import { createExternalNodeController } from "./node-check-controller";
import { SIGN_IN_HEADING, type SignInEnvironment } from "./dsh-sign-in";
import {
  createCycleBoundAccountController,
  createOnboardingFlow,
  CREATE_PROFILE_LABEL,
  PROFILE_CREATE_FAILED,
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
const HOME = "/Users/tester";
const DATA_DIR = `${HOME}/Library/Application Support/dev.42ch.mstar-factory`;
const SIGN_IN_ENV = { platform: "macos", dataDir: DATA_DIR } as const;
const SIGN_IN_COMMAND = `(cd "$HOME/Library/Application Support/dev.42ch.mstar-factory/foreman" && export HOME="$PWD" DSH_HOME="$PWD/dsh-home" && cd workspace && dsh web)`;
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
const DSH_INSTALL = `npm install -g @deepseek-ai/dsh@${LOCK.dsh}`;
const NODE_INSTALL = `open "https://nodejs.org/dist/v${LOCK.node}/"`;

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
  return { status: "idle", cycleId: "c1", attemptId: 0, profile: null, previouslyVerified: false, ...overrides };
}

function accountSnap(overrides: Partial<AccountControllerSnapshot> = {}): AccountControllerSnapshot {
  return { status: "idle", cycleId: "c1", attemptId: 0, completion: null, ...overrides };
}

const nodeMissingGuide = (nodeFound: boolean, dshFound: boolean) =>
  buildEnvironmentGuidance("missing", LOCK, { nodeFound, dshFound });

const nodeRangeGuide = () =>
  buildEnvironmentGuidance("incompatible", LOCK, { nodeFound: true, dshFound: false });

function harness(
  options: {
    readonly createForemanProfile?: () => Promise<"created" | "exists" | "failed">;
    readonly signInEnvironment?: () => SignInEnvironment;
  } = {},
) {
  let nodeState = nodeSnap();
  let dshState = dshSnap();
  let accountState = accountSnap();
  let nodeGate: Gate<NodeControllerSnapshot> | null = null;
  let dshGate: Gate<DshControllerSnapshot> | null = null;
  let accountGate: Gate<AccountControllerSnapshot> | null = null;
  let cycles = 0;
  const calls = { node: 0, dsh: 0, account: 0, stop: 0, reopen: 0 };
  const dshRuntimeIds: string[] = [];

  // Each gate publishes only while it is still the controller's newest attempt, as the real
  // controllers' attempt tokens do.
  const node: NodeCheckController = {
    state: () => nodeState,
    reopenSnapshot: () => (calls.reopen++, nodeState),
    check: () => {
      calls.node += 1;
      const gate = deferred<NodeControllerSnapshot>();
      nodeGate = gate;
      const cycleId = `cycle-${(cycles += 1)}`;
      nodeState = nodeSnap({ status: "checking", cycleId, attemptId: calls.node });
      return gate.promise.then((next) => {
        if (nodeGate === gate) nodeState = next;
        return next;
      });
    },
    stop: () => {
      calls.stop += 1;
      nodeGate = null;
      nodeState = nodeSnap({ status: "stopped", cycleId: nodeState.cycleId, attemptId: nodeState.attemptId });
    },
  };
  const dsh: DshCheckController = {
    state: () => dshState,
    reopenSnapshot: () => (calls.reopen++, dshState),
    check: (pass) => {
      calls.dsh += 1;
      dshRuntimeIds.push(pass.runtimeId);
      const gate = deferred<DshControllerSnapshot>();
      dshGate = gate;
      dshState = dshSnap({ status: "checking", cycleId: pass.cycleId, attemptId: calls.dsh });
      return gate.promise.then((next) => {
        if (dshGate === gate) dshState = next;
        return next;
      });
    },
    stop: () => {
      calls.stop += 1;
      dshGate = null;
      dshState = dshSnap({ status: "stopped", cycleId: dshState.cycleId, attemptId: dshState.attemptId });
    },
  };
  const account: AccountCheckController = {
    state: () => accountState,
    reopenSnapshot: () => (calls.reopen++, accountState),
    check: (pass) => {
      calls.account += 1;
      const gate = deferred<AccountControllerSnapshot>();
      accountGate = gate;
      accountState = accountSnap({ status: "checking", cycleId: pass.cycleId, attemptId: calls.account });
      return gate.promise.then((next) => {
        if (accountGate === gate) accountState = next;
        return next;
      });
    },
    stop: () => {
      calls.stop += 1;
      accountGate = null;
      accountState = accountSnap({ status: "stopped", cycleId: accountState.cycleId, attemptId: accountState.attemptId });
    },
  };

  const flow = createOnboardingFlow({
    node,
    dsh,
    account,
    signInEnvironment: options.signInEnvironment ?? (() => SIGN_IN_ENV),
    ...(options.createForemanProfile === undefined
      ? {}
      : { createForemanProfile: options.createForemanProfile }),
  });
  const stampNode = (next: NodeControllerSnapshot): NodeControllerSnapshot => {
    const cycleId = nodeState.cycleId;
    return {
      ...next,
      cycleId,
      ...(next.verifiedNode === undefined ? {} : { verifiedNode: { ...next.verifiedNode, cycleId } }),
    };
  };
  const stampAccount = (next: AccountControllerSnapshot): AccountControllerSnapshot => {
    const cycleId = accountState.cycleId;
    return {
      ...next,
      cycleId,
      ...(next.completion === undefined || next.completion === null
        ? {}
        : { completion: { ...next.completion, cycleId } }),
    };
  };
  return {
    flow,
    calls,
    dshRuntimeIds,
    setNode: (next: NodeControllerSnapshot) => {
      nodeState = next;
    },
    setDsh: (next: DshControllerSnapshot) => {
      dshState = next;
    },
    setAccount: (next: AccountControllerSnapshot) => {
      accountState = next;
    },
    resolveNode: (next: NodeControllerSnapshot) => nodeGate?.resolve(stampNode(next)),
    resolveDsh: (next: DshControllerSnapshot) => dshGate?.resolve({ ...next, cycleId: dshState.cycleId }),
    resolveAccount: (next: AccountControllerSnapshot) => accountGate?.resolve(stampAccount(next)),
    verifiedEnv: () => {
      const cycleId = nodeState.cycleId;
      nodeState = nodeSnap({
        status: "verified",
        cycleId,
        attemptId: 1,
        observedVersion: LOCK.node,
        verifiedNode: { ...NODE_PASS, cycleId },
      });
      dshState = dshSnap({
        status: "verified",
        cycleId,
        attemptId: 2,
        verifiedTarget: DSH_PASS.verifiedTarget,
      });
    },
  };
}

const COMPLETION = { complete: true, cycleId: "c1", conversationReady: false, dispatchReady: false } as const;

function assertViewModel(flow: OnboardingFlow) {
  const vm = flow.state();
  expect(vm.rows.map((row) => row.id)).toEqual(["node", "dsh"]);
  for (const row of vm.rows) {
    expect(row.label.length).toBeGreaterThan(0);
    expect(row.purpose.length).toBeGreaterThan(0);
    expect(["waiting", "checking", "verified", "attention", "stopped"].includes(row.state)).toBe(true);
    if (row.state === "verified") {
      expect(row.status).not.toContain("已通过");
    } else {
      expect(row.status.length).toBeGreaterThan(0);
    }
  }
  if (vm.busy) {
    expect(vm.primaryAction).toBeNull();
    expect(vm.secondaryAction?.label).toBe("停止检查");
  } else {
    expect(vm.secondaryAction).toBeNull();
    if (vm.scene === "start" || vm.finished) {
      expect(vm.primaryAction).toBeNull();
    } else {
      expect(vm.primaryAction).not.toBeNull();
    }
  }
  expect(vm.needsAttention).toBe(["missing", "mismatch", "expired", "pending", "unavailable"].includes(vm.scene));
  expect(vm.litFactory).toBe(vm.scene === "ok" || vm.scene === "finish");
  expect(vm.finished).toBe(vm.scene === "finish");
  expect(vm.conversationReady).toBe(false);
  expect(vm.dispatchReady).toBe(false);
}

const SCENES: readonly OnboardingSceneId[] = [
  "start",
  "check",
  "stopped",
  "missing",
  "mismatch",
  "login",
  "account",
  "expired",
  "pending",
  "unavailable",
  "ok",
  "finish",
];

async function settle(turns = 32): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

test("every guided scene derives from current controller snapshots with one primary action", async () => {
  const h = harness();
  const seen = new Set<OnboardingSceneId>();
  const record = () => {
    assertViewModel(h.flow);
    seen.add(h.flow.state().scene);
  };

  record(); // start
  h.flow.start();
  record(); // check
  expect(h.calls.account).toBe(0);
  h.flow.state().secondaryAction!.run();
  record(); // stopped

  h.flow.state().primaryAction!.run();
  h.resolveNode(
    nodeSnap({
      status: "missing",
      code: "MISSING_TOOL",
      nodeFound: false,
      dshFound: false,
      guidance: nodeMissingGuide(false, false),
    }),
  );
  await settle();
  record(); // missing
  expect(h.flow.state().rows[0]?.state).toBe("attention");
  expect(h.flow.state().rows[1]?.state).toBe("waiting");
  expect(h.flow.state().guide?.title).toBe("安装 Node.js");

  h.flow.state().primaryAction!.run();
  h.resolveNode(
    nodeSnap({
      status: "incompatible",
      code: "VERSION_MISMATCH",
      observedVersion: "22.0.0",
      guidance: nodeRangeGuide(),
    }),
  );
  await settle();
  record(); // mismatch

  h.verifiedEnv();
  record(); // login
  h.flow.state().primaryAction!.run();
  record(); // account
  h.resolveAccount(accountSnap({ status: "expired", code: "ACCOUNT_QUERY_FAILED" }));
  await settle();
  record(); // expired
  h.flow.state().primaryAction!.run();
  record(); // account retry
  h.resolveAccount(
    accountSnap({
      status: "verified",
      completion: { complete: true, cycleId: "c1", conversationReady: false, dispatchReady: false },
    }),
  );
  await settle();
  record(); // ok
  h.flow.state().primaryAction!.run();
  record(); // finish

  h.setNode(nodeSnap({ status: "unverified", code: "TIMEOUT", previouslyVerified: true }));
  record(); // pending
  h.setNode(nodeSnap({ status: "unverified", code: "HOST_PATH_UNAVAILABLE", previouslyVerified: false }));
  record(); // unavailable

  expect([...seen].sort()).toEqual([...SCENES].sort());
});

test("start launches once and neither a second start nor a reopen spawns another probe", () => {
  const h = harness();

  h.flow.start();
  h.flow.start();
  h.flow.reopenSnapshot();

  expect(h.calls.node).toBe(1);
  expect(h.calls.dsh).toBe(0);
  expect(h.flow.state().scene).toBe("check");
  expect(h.flow.state().rows[0]?.state).toBe("checking");
  expect(h.flow.state().rows[1]?.state).toBe("waiting");
});

test("a lone compatible Node ticks immediately while only DSH gets the guide", async () => {
  const h = harness();
  h.flow.start();
  h.resolveNode(
    nodeSnap({
      status: "missing",
      code: "MISSING_TOOL",
      nodeFound: true,
      dshFound: false,
      observedVersion: LOCK.node,
      guidance: nodeMissingGuide(true, false),
    }),
  );
  await settle();

  const vm = h.flow.state();
  expect(vm.scene).toBe("missing");
  expect(h.calls.dsh).toBe(0);
  expect(h.calls.account).toBe(0);
  expect(vm.title).toBe("安装 DSH");
  expect(vm.rows[0]).toMatchObject({
    id: "node",
    label: "Node.js",
    purpose: "运行 DSH",
    state: "verified",
    status: LOCK.node,
  });
  expect(vm.rows[1]).toMatchObject({ id: "dsh", label: "DSH", purpose: "连接 Foreman", state: "attention" });
  expect(vm.guide?.title).toBe("安装 DSH");
  expect(vm.guide?.steps.some((step) => step.command === DSH_INSTALL)).toBe(true);

  // Installing DSH and rechecking now proves the pair; the account stays an explicit action.
  h.flow.state().primaryAction!.run();
  h.resolveNode(
    nodeSnap({ status: "verified", verifiedNode: NODE_PASS, observedVersion: LOCK.node, attemptId: 1 }),
  );
  await settle();
  expect(h.calls.dsh).toBe(1);
  h.resolveDsh(dshSnap({ status: "verified", verifiedTarget: DSH_PASS.verifiedTarget, attemptId: 2 }));
  await settle();

  const login = h.flow.state();
  expect(login.scene).toBe("login");
  expect(login.rows.map((row) => row.state)).toEqual(["verified", "verified"]);
  expect(login.guide).toBeNull();
  expect(login.primaryAction?.label).toBe("检查账号");
  expect(h.calls.account).toBe(0);
  expect(h.calls.node).toBe(2);
});

test("a too-old lone Node is a version blocker, not a DSH installation", async () => {
  const h = harness();
  h.flow.start();
  h.resolveNode(
    nodeSnap({
      status: "missing",
      code: "MISSING_TOOL",
      nodeFound: true,
      dshFound: false,
      observedVersion: "22.14.0",
      guidance: nodeRangeGuide(),
    }),
  );
  await settle();

  const vm = h.flow.state();
  expect(vm.scene).toBe("mismatch");
  expect(vm.title).toBe("更换 Node.js");
  expect(vm.rows[0]).toMatchObject({ state: "attention", status: "版本不兼容 · 22.14.0" });
  expect(vm.rows[1]).toMatchObject({ state: "waiting", status: "等待 Node" });
  expect(vm.guide?.title).toBe("更换 Node.js");
  expect(vm.guide?.steps.some((step) => step.command !== undefined)).toBe(false);
  expect(JSON.stringify(vm.guide)).not.toContain("npm install");
  expect(h.calls.dsh).toBe(0);
});

test("both missing names Node first and never offers a DSH install yet", async () => {
  const h = harness();
  h.flow.start();
  h.resolveNode(
    nodeSnap({
      status: "missing",
      code: "MISSING_TOOL",
      nodeFound: false,
      dshFound: false,
      guidance: nodeMissingGuide(false, false),
    }),
  );
  await settle();

  const vm = h.flow.state();
  expect(vm.scene).toBe("missing");
  expect(vm.rows[0]?.state).toBe("attention");
  expect(vm.rows[1]?.state).toBe("waiting");
  expect(vm.guide?.title).toBe("安装 Node.js");
  expect(vm.guide?.steps.some((step) => step.command === NODE_INSTALL)).toBe(true);
  expect(JSON.stringify(vm.guide)).not.toContain("npm install");
});

test("DSH version, missing, unsafe, composition and transient failures stay distinct", async () => {
  const cases = [
    {
      code: "VERSION_MISMATCH",
      status: "incompatible" as const,
      profile: null,
      guide: buildDshGuidance("incompatible", LOCK, "VERSION_MISMATCH"),
      title: "更换 DSH 版本",
      statusText: "版本不兼容",
      hasCommand: true,
    },
    {
      code: "PROFILE_MISSING",
      status: "incompatible" as const,
      profile: "missing" as const,
      guide: buildDshGuidance("incompatible", LOCK, "PROFILE_MISSING"),
      title: "缺少 Foreman 配置",
      statusText: "缺少配置",
      hasCommand: false,
    },
    {
      code: "PROFILE_MISMATCH",
      status: "incompatible" as const,
      profile: null,
      guide: buildDshGuidance("incompatible", LOCK, "PROFILE_MISMATCH"),
      title: "检查专用配置",
      statusText: "配置不符",
      hasCommand: false,
    },
    {
      code: "PROFILE_UNSAFE",
      status: "incompatible" as const,
      profile: "unsafe" as const,
      guide: buildDshGuidance("incompatible", LOCK, "PROFILE_UNSAFE"),
      title: "修复专用配置目录",
      statusText: "目录异常",
      hasCommand: false,
    },
    {
      code: "COMPOSITION_MISMATCH",
      status: "incompatible" as const,
      profile: "composition" as const,
      guide: buildDshGuidance("incompatible", LOCK, "COMPOSITION_MISMATCH"),
      title: "检查专用配置",
      statusText: "配置不符",
      hasCommand: false,
    },
    {
      code: "TIMEOUT",
      status: "unverified" as const,
      profile: null,
      guide: buildDshGuidance("unverified", LOCK, "TIMEOUT"),
      title: "重新确认 DSH",
      statusText: "无法确认",
      hasCommand: false,
    },
  ];

  for (const candidate of cases) {
    const h = harness();
    h.flow.start();
    h.resolveNode(nodeSnap({ status: "verified", verifiedNode: NODE_PASS, observedVersion: LOCK.node }));
    await settle();
    h.resolveDsh(
      dshSnap({
        status: candidate.status,
        code: candidate.code,
        profile: candidate.profile,
        guidance: candidate.guide,
        attemptId: 1,
      }),
    );
    await settle();

    const vm = h.flow.state();
    expect(vm.scene).toBe(candidate.status === "unverified" ? "unavailable" : "mismatch");
    expect(vm.rows[0]?.state).toBe("verified");
    expect(vm.rows[1]?.state).toBe("attention");
    expect(vm.rows[1]?.status).toBe(candidate.statusText);
    expect(vm.guide?.title).toBe(candidate.title);
    expect(vm.guide?.steps.some((step) => step.command !== undefined)).toBe(candidate.hasCommand);
    // No adapter-owned action without an injected creator, and never on a version/unsafe gap.
    expect(vm.guide?.action).toBeUndefined();
    if (candidate.hasCommand) {
      expect(vm.guide?.steps.some((step) => step.command === DSH_INSTALL)).toBe(true);
    }
  }
});

test("a missing dedicated target offers one deliberate creation and rechecks once", async () => {
  const gate = deferred<"created" | "exists" | "failed">();
  let created = 0;
  const h = harness({
    createForemanProfile: () => {
      created += 1;
      return gate.promise;
    },
  });
  h.flow.start();
  h.resolveNode(nodeSnap({ status: "verified", verifiedNode: NODE_PASS, observedVersion: LOCK.node }));
  await settle();
  h.resolveDsh(
    dshSnap({
      status: "incompatible",
      code: "PROFILE_MISSING",
      profile: "missing",
      guidance: buildDshGuidance("incompatible", LOCK, "PROFILE_MISSING"),
      attemptId: 1,
    }),
  );
  await settle();

  const vm = h.flow.state();
  expect(vm.scene).toBe("mismatch");
  expect(vm.title).toBe("缺少 Foreman 配置");
  expect(vm.guide?.title).toBe("缺少 Foreman 配置");
  expect(vm.guide?.action?.label).toBe(CREATE_PROFILE_LABEL);
  expect(vm.guide?.action?.busy).toBe(false);
  expect(vm.guide?.action?.failure).toBeNull();
  expect(created).toBe(0); // no automatic write

  vm.guide!.action!.run();
  expect(created).toBe(1);
  expect(h.flow.state().guide?.action?.busy).toBe(true);
  h.flow.state().guide!.action!.run(); // duplicate press ignored
  expect(created).toBe(1);

  gate.resolve("created");
  await settle();
  expect(h.calls.dsh).toBe(2); // exactly one recheck
  h.resolveDsh(dshSnap({ status: "verified", verifiedTarget: DSH_PASS.verifiedTarget, attemptId: 2 }));
  await settle();
  expect(h.flow.state().scene).toBe("login");
  expect(h.flow.state().guide).toBeNull();
});

test("an existing dedicated target counts as success and a failure stays actionable", async () => {
  const existsGate = deferred<"created" | "exists" | "failed">();
  const exists = harness({ createForemanProfile: () => existsGate.promise });
  exists.flow.start();
  exists.resolveNode(nodeSnap({ status: "verified", verifiedNode: NODE_PASS, observedVersion: LOCK.node }));
  await settle();
  exists.resolveDsh(
    dshSnap({
      status: "incompatible",
      code: "PROFILE_MISSING",
      profile: "missing",
      guidance: buildDshGuidance("incompatible", LOCK, "PROFILE_MISSING"),
      attemptId: 1,
    }),
  );
  await settle();
  exists.flow.state().guide!.action!.run();
  existsGate.resolve("exists");
  await settle();
  expect(exists.calls.dsh).toBe(2);

  const failedGate = deferred<"created" | "exists" | "failed">();
  const failed = harness({ createForemanProfile: () => failedGate.promise });
  failed.flow.start();
  failed.resolveNode(nodeSnap({ status: "verified", verifiedNode: NODE_PASS, observedVersion: LOCK.node }));
  await settle();
  failed.resolveDsh(
    dshSnap({
      status: "incompatible",
      code: "PROFILE_MISSING",
      profile: "missing",
      guidance: buildDshGuidance("incompatible", LOCK, "PROFILE_MISSING"),
      attemptId: 1,
    }),
  );
  await settle();
  failed.flow.state().guide!.action!.run();
  failedGate.resolve("failed");
  await settle();

  const after = failed.flow.state();
  expect(failed.calls.dsh).toBe(1); // no recheck after a failed write
  expect(after.guide?.action?.busy).toBe(false);
  expect(after.guide?.action?.failure).toBe(PROFILE_CREATE_FAILED);
  expect(after.scene).toBe("mismatch");
  expect(after.guide?.action?.label).toBe(CREATE_PROFILE_LABEL);
  expect(JSON.stringify(after.guide)).not.toMatch(/ENOENT|EACCES|Error:/);
});

test("profile creation never rechecks a superseded cycle or a disposed journey", async () => {
  const staleGate = deferred<"created" | "exists" | "failed">();
  let staleCalls = 0;
  const stale = harness({
    createForemanProfile: () => {
      staleCalls += 1;
      return staleGate.promise;
    },
  });
  stale.flow.start();
  stale.resolveNode(nodeSnap({ status: "verified", verifiedNode: NODE_PASS, observedVersion: LOCK.node }));
  await settle();
  stale.resolveDsh(
    dshSnap({
      status: "incompatible",
      code: "PROFILE_MISSING",
      profile: "missing",
      guidance: buildDshGuidance("incompatible", LOCK, "PROFILE_MISSING"),
      attemptId: 1,
    }),
  );
  await settle();
  const action = stale.flow.state().guide!.action!;
  action.run();
  stale.flow.state().primaryAction!.run(); // a new environment cycle starts
  staleGate.resolve("created");
  await settle();
  expect(staleCalls).toBe(1);
  expect(stale.calls.dsh).toBe(1); // the old cycle's success cannot recheck

  const disposedGate = deferred<"created" | "exists" | "failed">();
  let disposedCalls = 0;
  const disposed = harness({
    createForemanProfile: () => {
      disposedCalls += 1;
      return disposedGate.promise;
    },
  });
  disposed.flow.start();
  disposed.resolveNode(nodeSnap({ status: "verified", verifiedNode: NODE_PASS, observedVersion: LOCK.node }));
  await settle();
  disposed.resolveDsh(
    dshSnap({
      status: "incompatible",
      code: "PROFILE_MISSING",
      profile: "missing",
      guidance: buildDshGuidance("incompatible", LOCK, "PROFILE_MISSING"),
      attemptId: 1,
    }),
  );
  await settle();
  const staleAction = disposed.flow.state().guide!.action!;
  disposed.flow.dispose();
  staleAction.run();
  expect(disposedCalls).toBe(0); // a disposed journey's stale action starts nothing
  await settle();
  expect(disposed.calls.dsh).toBe(1);
});

test("a superseded profile creation failure never bleeds into the next cycle", async () => {
  const gate = deferred<"created" | "exists" | "failed">();
  const h = harness({ createForemanProfile: () => gate.promise });
  h.flow.start();
  h.resolveNode(nodeSnap({ status: "verified", verifiedNode: NODE_PASS, observedVersion: LOCK.node }));
  await settle();
  h.resolveDsh(
    dshSnap({
      status: "incompatible",
      code: "PROFILE_MISSING",
      profile: "missing",
      guidance: buildDshGuidance("incompatible", LOCK, "PROFILE_MISSING"),
      attemptId: 1,
    }),
  );
  await settle();
  h.flow.state().guide!.action!.run();

  // A new environment cycle starts while the creation is still in flight.
  h.flow.state().primaryAction!.run();
  h.resolveNode(nodeSnap({ status: "verified", verifiedNode: NODE_PASS, observedVersion: LOCK.node }));
  await settle();
  h.resolveDsh(
    dshSnap({
      status: "incompatible",
      code: "PROFILE_MISSING",
      profile: "missing",
      guidance: buildDshGuidance("incompatible", LOCK, "PROFILE_MISSING"),
      attemptId: 2,
    }),
  );
  await settle();

  gate.resolve("failed");
  await settle();
  const after = h.flow.state();
  expect(after.guide?.action?.failure).toBeNull();
  expect(after.guide?.action?.busy).toBe(false);
  expect(after.guide?.action?.label).toBe(CREATE_PROFILE_LABEL);
});

test("a version or non-missing profile gap never offers profile creation even when one is injected", async () => {
  const cases = [
    { code: "VERSION_MISMATCH", profile: null },
    { code: "PROFILE_UNSAFE", profile: "unsafe" },
    { code: "COMPOSITION_MISMATCH", profile: "composition" },
    { code: "PROFILE_MISMATCH", profile: null },
  ] as const;
  for (const candidate of cases) {
    const h = harness({ createForemanProfile: () => Promise.resolve("created") });
    h.flow.start();
    h.resolveNode(nodeSnap({ status: "verified", verifiedNode: NODE_PASS, observedVersion: LOCK.node }));
    await settle();
    h.resolveDsh(
      dshSnap({
        status: "incompatible",
        code: candidate.code,
        profile: candidate.profile,
        guidance: buildDshGuidance("incompatible", LOCK, candidate.code),
        attemptId: 1,
      }),
    );
    await settle();
    expect(h.flow.state().guide?.action).toBeUndefined();
  }
});

test("sign-in steps appear only after an answer asks for authorization", async () => {
  const h = harness();
  h.verifiedEnv();
  expect(h.flow.state().scene).toBe("login");
  expect(h.flow.state().guide).toBeNull(); // already authorized users see no re-login flash

  h.flow.state().primaryAction!.run();
  h.resolveAccount(accountSnap({ status: "unauthenticated", code: "ACCOUNT_ROUTE_UNAVAILABLE" }));
  await settle();
  const unauthorized = h.flow.state();
  expect(unauthorized.scene).toBe("login");
  expect(unauthorized.title).toBe(SIGN_IN_HEADING);
  expect(unauthorized.primaryAction?.label).toBe("重新检查账号");
  expect(unauthorized.guide?.title).toBe(SIGN_IN_HEADING);
  const command = unauthorized.guide?.steps.find((step) => step.command !== undefined)?.command;
  expect(command).toBe(SIGN_IN_COMMAND);
  expect(command).toContain("&&");
  expect(command).not.toBe("dsh web");
  expect(JSON.stringify(unauthorized.guide)).not.toContain("/Users/");
  expect(JSON.stringify(unauthorized.guide)).not.toContain("~/.dsh");
  expect(command).toContain("DSH_HOME=");

  h.flow.state().primaryAction!.run();
  h.resolveAccount(accountSnap({ status: "expired", code: "ACCOUNT_QUERY_FAILED" }));
  await settle();
  expect(h.flow.state().scene).toBe("expired");
  expect(h.flow.state().guide?.title).toBe(SIGN_IN_HEADING);

  h.flow.state().primaryAction!.run();
  h.resolveAccount(
    accountSnap({
      status: "verified",
      completion: { complete: true, cycleId: "c1", conversationReady: false, dispatchReady: false },
    }),
  );
  await settle();
  expect(h.flow.state().scene).toBe("ok");
  expect(h.flow.state().guide).toBeNull();
});

test("a non-standard data directory shows recovery copy instead of a sign-in command", async () => {
  const h = harness({
    signInEnvironment: () => ({ platform: "macos", dataDir: "/tmp/other-data" }),
  });
  h.verifiedEnv();
  h.flow.state().primaryAction!.run();
  h.resolveAccount(accountSnap({ status: "unauthenticated", code: "ACCOUNT_ROUTE_UNAVAILABLE" }));
  await settle();

  const vm = h.flow.state();
  expect(vm.guide?.title).toBe(SIGN_IN_HEADING);
  expect(vm.guide?.steps.some((step) => step.command !== undefined)).toBe(false);
  expect(JSON.stringify(vm.guide)).toContain("重新打开应用");
  expect(JSON.stringify(vm.guide)).not.toContain("/tmp/other-data");
  expect(JSON.stringify(vm.guide)).not.toContain("/Users/");
});

test("a Node timeout is recovery, never an install claim", async () => {
  const h = harness();
  h.flow.start();
  h.resolveNode(
    nodeSnap({
      status: "unverified",
      code: "TIMEOUT",
      guidance: buildEnvironmentGuidance("unverified", LOCK),
    }),
  );
  await settle();

  const vm = h.flow.state();
  expect(vm.scene).toBe("unavailable");
  expect(vm.rows[0]?.state).toBe("attention");
  expect(vm.rows[1]?.state).toBe("waiting");
  expect(vm.guide?.title).toBe("重新确认环境");
  expect(vm.guide?.steps.some((step) => step.command !== undefined)).toBe(false);
});

test("stopping drops the late reply and never grants a completion", async () => {
  const h = harness();
  h.flow.start();
  h.flow.state().secondaryAction!.run();
  expect(h.flow.state().scene).toBe("stopped");
  expect(h.flow.state().rows[0]?.state).toBe("stopped");
  expect(h.flow.state().rows[1]?.state).toBe("waiting");
  expect(h.flow.state().guide).toBeNull();

  h.resolveNode(nodeSnap({ status: "verified", verifiedNode: NODE_PASS }));
  await settle();

  expect(h.flow.state().scene).toBe("stopped");
  expect(h.calls.dsh).toBe(0);
  expect(h.flow.state().finished).toBe(false);
});

test("disposing the journey stops its waits and detaches its listeners", async () => {
  const h = harness();
  let notified = 0;
  h.flow.subscribe(() => {
    notified += 1;
  });
  h.flow.start();
  const before = notified;

  h.flow.dispose();
  expect(h.calls.stop).toBeGreaterThan(0);

  h.resolveNode(nodeSnap({ status: "verified", verifiedNode: NODE_PASS }));
  await settle();
  expect(h.calls.dsh).toBe(0);
  expect(notified).toBe(before);

  h.flow.start();
  expect(h.calls.node).toBe(1);
});

test("a real away and return retries an installation wait exactly once", async () => {
  const h = harness();
  h.flow.start();
  h.resolveNode(
    nodeSnap({
      status: "missing",
      code: "MISSING_TOOL",
      nodeFound: false,
      dshFound: false,
      guidance: nodeMissingGuide(false, false),
    }),
  );
  await settle();
  expect(h.calls.node).toBe(1);

  h.flow.setFocused(false);
  h.flow.setFocused(true);
  expect(h.calls.node).toBe(2);
  h.flow.setFocused(true);
  expect(h.calls.node).toBe(2);

  // The one retry settles back on the same blocker, so a fresh edge can retry again.
  h.resolveNode(
    nodeSnap({
      status: "missing",
      code: "MISSING_TOOL",
      nodeFound: false,
      dshFound: false,
      guidance: nodeMissingGuide(false, false),
    }),
  );
  await settle();
  // An in-app retry supersedes the edge; the return after it does not recheck again.
  h.flow.setFocused(false);
  h.flow.state().primaryAction!.run();
  expect(h.calls.node).toBe(3);
  h.flow.setFocused(true);
  expect(h.calls.node).toBe(3);
});

test("a timeout and an in-flight check never open a return recheck", async () => {
  const timedOut = harness();
  timedOut.flow.start();
  timedOut.resolveNode(
    nodeSnap({
      status: "unverified",
      code: "TIMEOUT",
      guidance: buildEnvironmentGuidance("unverified", LOCK),
    }),
  );
  await settle();
  timedOut.flow.setFocused(false);
  timedOut.flow.setFocused(true);
  expect(timedOut.calls.node).toBe(1);

  const inFlight = harness();
  inFlight.flow.start();
  inFlight.flow.setFocused(false);
  inFlight.resolveNode(
    nodeSnap({
      status: "missing",
      code: "MISSING_TOOL",
      nodeFound: false,
      dshFound: false,
      guidance: nodeMissingGuide(false, false),
    }),
  );
  await settle();
  inFlight.flow.setFocused(true);
  expect(inFlight.calls.node).toBe(1);
});

test("a DSH installation wait rediscovers the environment in a new cycle", async () => {
  const cases = [
    {
      scene: "missing" as const,
      title: "安装 DSH",
      snapshot: dshSnap({
        status: "missing",
        code: "MISSING_TOOL",
        guidance: buildDshGuidance("missing", LOCK),
        attemptId: 1,
      }),
    },
    {
      // The reported path: an installed but wrong release is replaced, not re-probed, so its
      // return edge has to rediscover the environment exactly like a missing tool.
      scene: "mismatch" as const,
      title: "更换 DSH 版本",
      snapshot: dshSnap({
        status: "incompatible",
        code: "VERSION_MISMATCH",
        profile: null,
        guidance: buildDshGuidance("incompatible", LOCK, "VERSION_MISMATCH"),
        attemptId: 1,
      }),
    },
  ];

  for (const candidate of cases) {
    const h = harness();
    h.flow.start();
    h.resolveNode(nodeSnap({ status: "verified", verifiedNode: NODE_PASS, observedVersion: LOCK.node }));
    await settle();
    h.resolveDsh(candidate.snapshot);
    await settle();
    const blocked = h.flow.state();
    expect(blocked.scene).toBe(candidate.scene);
    expect(blocked.rows[0]?.state).toBe("verified");
    expect(blocked.rows[1]?.state).toBe("attention");
    // The guide is actionable before leaving: it names this blocker and pins the install command.
    expect(blocked.guide?.title).toBe(candidate.title);
    expect(blocked.guide?.steps.some((step) => step.command === DSH_INSTALL)).toBe(true);
    expect(h.calls.dsh).toBe(1);

    h.flow.setFocused(false);
    h.flow.setFocused(true);

    // A replaced executable invalidates the native runtime identity, so the return discovers the
    // environment again and the DSH check waits for that new cycle's Node pass.
    expect(h.calls.node).toBe(2);
    expect(h.calls.dsh).toBe(1);
    expect(h.flow.state().rows[1]?.state).toBe("waiting");
    const replaced: VerifiedNodeProof = { ...NODE_PASS, runtimeId: "b".repeat(32) };
    h.resolveNode(nodeSnap({ status: "verified", verifiedNode: replaced, observedVersion: LOCK.node }));
    await settle();
    expect(h.calls.dsh).toBe(2);
    expect(h.dshRuntimeIds).toEqual([NODE_PASS.runtimeId, replaced.runtimeId]);
  }
});

test("waiting for the account never opens an environment recheck on focus", async () => {
  const h = harness();
  h.verifiedEnv();
  expect(h.flow.state().scene).toBe("login");
  h.flow.setFocused(false);
  h.flow.setFocused(true);
  expect(h.calls.node).toBe(0);
  expect(h.calls.dsh).toBe(0);
  expect(h.calls.account).toBe(0);
});

test("the Hub opens only from a valid completion, and reset leaves it", async () => {
  const h = harness();
  h.verifiedEnv();
  h.flow.state().primaryAction!.run(); // 检查账号
  h.resolveAccount(
    accountSnap({
      status: "verified",
      completion: { complete: true, cycleId: "c1", conversationReady: false, dispatchReady: false },
    }),
  );
  await settle();
  expect(h.flow.state().scene).toBe("ok");
  expect(h.flow.state().finished).toBe(false);

  h.flow.state().primaryAction!.run(); // 完成设置
  expect(h.flow.state().scene).toBe("finish");
  expect(h.flow.state().finished).toBe(true);
  expect(h.flow.state().primaryAction).toBeNull();

  h.flow.reset();
  expect(h.flow.state().finished).toBe(false);
  expect(h.flow.state().scene).toBe("ok");
});

test("a stale completion never opens the Hub", () => {
  const h = harness();
  h.setAccount(
    accountSnap({ status: "verified", cycleId: "other", completion: { ...COMPLETION, cycleId: "other" } }),
  );
  expect(h.flow.state().scene).toBe("start");
  expect(h.flow.state().finished).toBe(false);
});

test("secret-shaped diagnostic text never reaches the view model", () => {
  const h = harness();
  h.setNode({
    ...nodeSnap({ status: "unverified", code: "HOST_PATH_UNAVAILABLE" }),
    summary: "failed with sk-1234567890abcdef1234567890abcdef",
  } as NodeControllerSnapshot);
  const serialized = JSON.stringify(h.flow.state());
  expect(serialized).not.toContain("sk-1234567890abcdef");
});

test("the view model exposes no timer, preview, replay, hint or disclosure", () => {
  const h = harness();
  const state = h.flow.state();
  const serialized = JSON.stringify(state);
  expect(serialized).toContain('"rows"');
  expect(serialized).toContain('"guide"');
  expect(serialized).not.toContain("disclosure");
  expect(serialized).not.toContain("hint");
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

test("visible commands are built from the lock and never ask for a self-check", async () => {
  const cases = [
    { nodeFound: false, dshFound: true, command: NODE_INSTALL },
    { nodeFound: true, dshFound: false, command: DSH_INSTALL },
  ];
  for (const candidate of cases) {
    const h = harness();
    h.flow.start();
    h.resolveNode(
      nodeSnap({
        status: "missing",
        code: "MISSING_TOOL",
        nodeFound: candidate.nodeFound,
        dshFound: candidate.dshFound,
        guidance: nodeMissingGuide(candidate.nodeFound, candidate.dshFound),
      }),
    );
    await settle();
    const vm = h.flow.state();
    expect(vm.guide?.steps.some((step) => step.command === candidate.command)).toBe(true);
    const serialized = JSON.stringify(vm);
    expect(serialized).not.toMatch(/command -v|--version|sudo|不会/);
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
  const flow = createOnboardingFlow({
    node,
    dsh,
    account,
    signInEnvironment: () => SIGN_IN_ENV,
  });
  return { flow, node, dsh, account };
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

    flow.start();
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
    { name: "stopped", dsh: "hold", node: nodeMissingAnswer(), firstScene: "stopped", scene: "pending" },
    { name: "missing", dsh: dshMissingAnswer(), node: null, firstScene: "missing", scene: "pending" },
    { name: "incompatible", dsh: dshIncompatibleAnswer(), node: null, firstScene: "mismatch", scene: "pending" },
  ];

  for (const failure of cases) {
    const { flow, node } = realControllers({
      node: [nodeVerifiedAnswer(), failure.node],
      dsh: [failure.dsh],
      account: [],
    });

    flow.start();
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
