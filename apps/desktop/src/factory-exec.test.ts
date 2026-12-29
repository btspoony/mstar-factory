import { expect, test } from "nsh/test";
import { resolve } from "path";
import {
  createFactoryExec,
  type AttachedRepo,
  type CreateWorktreeRequest,
  type FactoryExecNativeModule,
  type WorktreeInfo,
} from "./factory-exec";

const BASE_HEAD = "a".repeat(40);

const ATTACHED: AttachedRepo = {
  repoHandle: "repo_0123456789abcdef",
  displayName: "fixture-repo",
  defaultBranch: "main",
  ignoresMstar: true,
  headCommit: BASE_HEAD,
};

const WORKTREE: WorktreeInfo = {
  worktreeHandle: "wt_0123456789abcdef",
  factoryId: "f1",
  cellId: "c1",
  branch: "factory/f1/c1",
  baseHead: BASE_HEAD,
  identity: { dev: 1, ino: 2, birthtimeMs: 3 },
};

const ok = (value: unknown) => JSON.stringify({ ok: true, value });

function fakeNative(overrides: Partial<FactoryExecNativeModule> = {}) {
  const calls: { readonly method: string; readonly args: readonly unknown[] }[] = [];
  const defaults: FactoryExecNativeModule = {
    attachRepo: async () => ok(ATTACHED),
    rehydrateRepos: async () => ok({ results: [] }),
    verifyRepo: async () => ok(ATTACHED),
    detachRepo: async () => ok({ detached: true }),
    createWorktree: async () => ok(WORKTREE),
    openWorktree: async () => ok(WORKTREE),
    worktreeStatus: async () => ok({ text: "" }),
    diffSummary: async () => ok({ statText: "" }),
    worktreeHead: async () => ok({ head: BASE_HEAD }),
    removeWorktree: async () => ok({ removed: true }),
    probeHcVersion: async () => ok({ version: "0.1.23", minVersion: "0.1.22", capabilities: [] }),
    sendToWorker: async () => ok({ sent: true }),
    listWorkers: async () => ok({ workers: [] }),
    readWorker: async () => ok({ text: "" }),
    killWorker: async () => ok({ killed: true, state: "finished" }),
    runSession: async () =>
      ok({
        address: "t9",
        name: "mf-orche",
        profile: "codex",
        mode: "interactive",
        state: "live",
        keep: true,
        readyWaitMs: 10000,
        isTemplateRun: false,
        firstMessageSent: null,
        labels: { session_role: "orche", owner_app: "mstar-factory" },
      }),
    getWorker: async () =>
      ok({
        address: "t9",
        name: "mf-orche",
        state: "live",
        status: "idle",
        turn: 1,
        argv: ["codex", "--no-daemon"],
        shellFallback: false,
        labels: {},
      }),
    rmWorker: async () => ok({ removed: true }),
    startHcEvents: async () => ok({ subscriptionId: "sub_1", maxBuffer: 64 }),
    drainHcEvents: async () => ok({ subscriptionId: "sub_1", events: [], dropped: 0, closed: false }),
    stopHcEvents: async () => ok({ stopped: true, count: 1 }),
    startOutboxWatch: async () => ok({ watchId: "w_1", kind: "outbox", factoryId: "f1" }),
    startMstarWatch: async () => ok({ watchId: "w_2", kind: "mstar", watchedSubdirs: ["notes"] }),
    drainWatchEvents: async () => ok({ watchId: "w_1", events: [], dropped: 0 }),
    stopWatch: async () => ok({ stopped: true, count: 1 }),
    scanOutbox: async () => ok({ files: [] }),
    ackOutbox: async () => ok({ acked: [] }),
    mstarStatusSnapshot: async () => ok({ supported: true, fallbackRequired: false, data: { ok: true } }),
    mstarViewList: async () => ok({ data: [] }),
    mstarViewDecisions: async () => ok({ data: [] }),
    mstarViewServeStart: async () =>
      ok({ serverKey: "srv_1", origin: "http://127.0.0.1:43123", token: "tok_abc", reused: false }),
    mstarViewServeStop: async () => ok({ stopped: true, count: 1 }),
    mstarViewDecide: async () => ok({ data: { decided: true } }),
    resolveMcpBinary: async (requestJson: string) => {
      const req = JSON.parse(requestJson || "{}") as { path?: string };
      if (req.path !== undefined) {
        return ok({ path: req.path.endsWith("mstar-factory-mind") ? req.path : null });
      }
      return ok({ path: "/opt/bundled/mstar-factory-mind" });
    },
    listAllHcTerminals: async () =>
      ok({
        machines: [{ name: "local-mini", state: "connected" }],
        terminals: [
          { address: "local-mini/t4c", agent: "codex", state: "live", status: "working", turn: 1, where: "local-mini" },
        ],
      }),
    getHcTerminalDetail: async (address: string) =>
      ok({
        address,
        created_ms: 1700000000000,
        finished_ms: null,
        status_ms: 1700000000001,
        foreground: { argv: ["codex"], cwd: "/w", name: "codex", pid: 42 },
        labels: { factory_id: "f1" },
        keep: true,
        title: "worker",
      }),
    herdrFocus: async (address: string) => ok({ focused: true, address }),
    listHerdrTemplates: async () => ok({ templates: [{ name: "default.md", content: "# Default" }] }),
    readHcTerminalTail: async (requestJson: string) => {
      const req = JSON.parse(requestJson) as { address: string };
      return ok({ address: req.address, text: "$ hc status\nidle" });
    },
    setHcTerminalLabels: async (requestJson: string) => {
      const req = JSON.parse(requestJson) as { address: string; labels: Record<string, string> };
      return ok({ address: req.address, labels: req.labels });
    },
    sendToAdoptedTerminal: async () => ok({ sent: true, status: "working" }),
  };
  const native = new Proxy({} as FactoryExecNativeModule, {
    get(_target, prop: string) {
      const overridesRecord = overrides as unknown as Record<string, unknown>;
      const defaultsRecord = defaults as unknown as Record<string, unknown>;
      const impl = overridesRecord[prop] ?? defaultsRecord[prop];
      return (...args: unknown[]) => {
        calls.push({ method: prop, args });
        return Promise.resolve((impl as (...a: unknown[]) => unknown)(...args));
      };
    },
  });
  return { native, calls };
}

test("parses ok and error envelopes and forwards camelCase arguments to the native module", async () => {
  const fake = fakeNative();
  const port = createFactoryExec({ native: fake.native });

  expect(await port.attachRepo("/repo")).toEqual({ ok: true, value: ATTACHED });
  expect(fake.calls[0]).toEqual({ method: "attachRepo", args: ["/repo"] });

  const request: CreateWorktreeRequest = {
    repoHandle: ATTACHED.repoHandle,
    factoryId: "f1",
    cellId: "c1",
    baseRef: "main",
    charterText: "# charter",
  };
  expect(await port.createWorktree(request)).toEqual({ ok: true, value: WORKTREE });
  expect(fake.calls[1]?.method).toBe("createWorktree");
  expect(JSON.parse(String(fake.calls[1]?.args[0]))).toEqual(request);

  expect(await port.diffSummary("wt_0123456789abcdef")).toEqual({ ok: true, value: { statText: "" } });
  expect(fake.calls[2]).toEqual({ method: "diffSummary", args: ["wt_0123456789abcdef", null] });
  expect(await port.diffSummary("wt_0123456789abcdef", "main")).toEqual({
    ok: true,
    value: { statText: "" },
  });
  expect(fake.calls[3]).toEqual({ method: "diffSummary", args: ["wt_0123456789abcdef", "main"] });

  const failing = fakeNative({
    verifyRepo: async () => JSON.stringify({ ok: false, code: "REPO_NOT_ATTACHED" }),
  });
  expect(await createFactoryExec({ native: failing.native }).verifyRepo("repo_missing")).toEqual({
    ok: false,
    code: "REPO_NOT_ATTACHED",
  });
});

test("maps malformed output, unknown codes and rejected native calls to IO_FAILED", async () => {
  const malformed = fakeNative({
    attachRepo: async () => "not-json",
    rehydrateRepos: async () => JSON.stringify({ ok: false, code: "NOT_A_CODE" }),
    verifyRepo: async () => JSON.stringify({ ok: true }),
    detachRepo: async () => {
      throw new Error("host path /secret and pid 42 leaked");
    },
    createWorktree: async () => "null",
  });
  const port = createFactoryExec({ native: malformed.native });

  expect(await port.attachRepo("/repo")).toEqual({ ok: false, code: "IO_FAILED" });
  expect(await port.rehydrateRepos([])).toEqual({ ok: false, code: "IO_FAILED" });
  expect(await port.verifyRepo("repo_x")).toEqual({ ok: false, code: "IO_FAILED" });
  expect(await port.detachRepo("repo_x")).toEqual({ ok: false, code: "IO_FAILED" });
  expect(
    await port.createWorktree({ repoHandle: "repo_x", factoryId: "f1", cellId: "c1" }),
  ).toEqual({ ok: false, code: "IO_FAILED" });

  const disabled = createFactoryExec({ native: null });
  expect(await disabled.probeHcVersion()).toEqual({ ok: false, code: "IO_FAILED" });
});

test("the real factory-exec NSHM probes hc and mounts, verifies and detaches a Git repository", async () => {
  const port = createFactoryExec();

  const version = await port.probeHcVersion();
  if (version.ok) {
    expect(version.value.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(version.value.minVersion).toBe("0.1.22");
    const [major = 0, minor = 0, patch = 0] = version.value.version.split(".").map(Number);
    expect(major > 0 || minor > 1 || (minor === 1 && patch >= 22)).toBe(true);
    for (const capability of [
      "terminal.run",
      "terminal.list",
      "terminal.read",
      "terminal.send",
      "terminal.kill",
    ]) {
      expect(version.value.capabilities).toContain(capability);
    }
  } else {
    // CI may lack hc; the native refusal is still a closed code.
    expect(version.code).toBe("HC_NOT_INSTALLED");
  }

  const repoRoot = resolve("../..");
  const attached = await port.attachRepo(repoRoot);
  expect(attached.ok).toBe(true);
  if (!attached.ok) return;
  expect(attached.value.repoHandle).toMatch(/^repo_[0-9a-f]{16}$/);
  expect(attached.value.displayName.length).toBeGreaterThan(0);
  expect(attached.value.defaultBranch.length).toBeGreaterThan(0);
  expect(attached.value.ignoresMstar).toBe(true);
  expect(attached.value.headCommit).toMatch(/^[0-9a-f]{40}$/);

  const handle = attached.value.repoHandle;
  try {
    expect(await port.verifyRepo(handle)).toEqual({ ok: true, value: attached.value });
  } finally {
    expect(await port.detachRepo(handle)).toEqual({ ok: true, value: { detached: true } });
  }
  expect(await port.detachRepo(handle)).toEqual({ ok: false, code: "REPO_NOT_ATTACHED" });

  expect(await port.attachRepo(resolve("."))).toEqual({ ok: false, code: "REPO_INVALID" });
  expect(await port.attachRepo("")).toEqual({ ok: false, code: "INVALID_INPUT" });
});

test("the real factory-exec NSHM accepts canonical 4-segment dispatch labels and rejects mismatches", async () => {
  const port = createFactoryExec();
  const labels = {
    factory_id: "f1",
    order_id: "o1",
    cell_id: "c1",
    dispatch_id: "f1/o1/c1/1",
    session_role: "orche",
    attempt_no: "1",
  } as const;
  const request = {
    worktreeHandle: "wt_0000000000000000",
    workerProfile: "omp",
    task: "orchestrate",
    labels,
    keep: true,
  } as const;
  // Label validation runs before worktree lookup, so an unknown handle proves the labels passed.
  expect(await port.runSession(request)).toEqual({ ok: false, code: "WORKTREE_NOT_OWNED" });
  expect(
    await port.runSession({ ...request, labels: { ...labels, dispatch_id: "o1/c1/1" } }),
  ).toEqual({ ok: false, code: "WORKTREE_NOT_OWNED" });
  for (const bad of ["f2/o1/c1/1", "f1/o2/c1/1", "f1/o1/c2/1", "f1/o1/c1/2"]) {
    expect(
      await port.runSession({ ...request, labels: { ...labels, dispatch_id: bad } }),
    ).toEqual({ ok: false, code: "LABEL_INVALID" });
  }
});

test("forwards V2 envelope methods and maps malformed Herdr replies to IO_FAILED", async () => {
  const fake = fakeNative({
    probeHcVersion: async () =>
      JSON.stringify({
        ok: true,
        value: {
          version: "0.1.24",
          minVersion: "0.1.22",
          capabilities: ["terminal.run", "events.subscribe"],
          optionalCapabilities: ["events.subscribe", "terminal.get", "terminal.keep", "terminal.rm"],
        },
      }),
    sendToWorker: async () =>
      JSON.stringify({
        ok: true,
        value: { sent: true, started: true, status: "working", turn: 2, wait: { ok: true } },
      }),
  });
  const port = createFactoryExec({ native: fake.native });

  const timeout = await createFactoryExec({
    native: fakeNative({
      verifyRepo: async () => JSON.stringify({ ok: false, code: "TIMEOUT" }),
    }).native,
  }).verifyRepo("repo_x");
  expect(timeout).toEqual({ ok: false, code: "TIMEOUT" });

  const version = await port.probeHcVersion();
  expect(version.ok).toBe(true);
  if (version.ok) {
    expect(version.value.optionalCapabilities).toContain("events.subscribe");
  }

  const send = await port.sendToWorker({
    address: "t9",
    expectedFactoryId: "f1",
    expectedDispatchId: "d1",
    text: "hello",
  });
  expect(send).toEqual({
    ok: true,
    value: { sent: true, started: true, status: "working", turn: 2, wait: { ok: true } },
  });

  const session = await port.runSession({
    repoHandle: ATTACHED.repoHandle,
    workerProfile: "codex",
    task: "orchestrate",
    labels: {
      factory_id: "f1",
      order_id: "o1",
      cell_id: "c1",
      dispatch_id: "f1/o1/c1/1",
      session_role: "orche",
      attempt_no: "1",
    },
    keep: true,
  });
  expect(session.ok).toBe(true);
  if (session.ok) {
    expect(session.value.readyWaitMs).toBe(10000);
    expect(session.value.isTemplateRun).toBe(false);
    expect(session.value.firstMessageSent).toBeNull();
  }
  const runSessionCall = fake.calls.find((call) => call.method === "runSession");
  expect(JSON.parse(String(runSessionCall?.args[0])).labels.dispatch_id).toBe("f1/o1/c1/1");

  const sub = await port.startHcEvents({ factoryId: "f1", maxBuffer: 64 });
  expect(sub).toEqual({ ok: true, value: { subscriptionId: "sub_1", maxBuffer: 64 } });
  expect((await port.drainHcEvents({ subscriptionId: "sub_1" })).ok).toBe(true);
  expect((await port.stopHcEvents({ subscriptionId: "sub_1" })).ok).toBe(true);

  expect(await port.resolveMcpBinary?.()).toEqual({
    ok: true,
    value: { path: "/opt/bundled/mstar-factory-mind" },
  });
  expect(await port.resolveMcpBinary?.({ path: "/opt/override/mstar-factory-mind" })).toEqual({
    ok: true,
    value: { path: "/opt/override/mstar-factory-mind" },
  });
  expect(await port.resolveMcpBinary?.({ path: "/opt/override/not-it" })).toEqual({
    ok: true,
    value: { path: null },
  });
  const envelopes: readonly [string, () => Promise<{ ok: boolean }>][] = [
    ["getWorker", () => port.getWorker({ address: "t9", expectedFactoryId: "f1" })],
    [
      "rmWorker",
      () =>
        port.rmWorker({
          address: "t9",
          expectedFactoryId: "f1",
          expectedCellId: "c1",
          expectedDispatchId: "d1",
        }),
    ],
    ["startOutboxWatch", () => port.startOutboxWatch({ factoryId: "f1", outboxDir: "/tmp/outbox" })],
    ["startMstarWatch", () => port.startMstarWatch({ repoHandle: ATTACHED.repoHandle })],
    ["drainWatchEvents", () => port.drainWatchEvents({ watchId: "w_1" })],
    ["stopWatch", () => port.stopWatch({ watchId: "w_1" })],
    ["scanOutbox", () => port.scanOutbox({ outboxDir: "/tmp/outbox" })],
    ["ackOutbox", () => port.ackOutbox({ outboxDir: "/tmp/outbox", fileNames: ["a.json"] })],
    ["mstarStatusSnapshot", () => port.mstarStatusSnapshot({ repoHandle: ATTACHED.repoHandle })],
    ["mstarViewList", () => port.mstarViewList({ repoHandle: ATTACHED.repoHandle })],
    ["mstarViewDecisions", () => port.mstarViewDecisions({ repoHandle: ATTACHED.repoHandle })],
    ["mstarViewServeStart", () => port.mstarViewServeStart({ repoHandle: ATTACHED.repoHandle, lang: "zh" })],
    ["mstarViewServeStop", () => port.mstarViewServeStop()],
    [
      "mstarViewDecide",
      () =>
        port.mstarViewDecide({
          repoHandle: ATTACHED.repoHandle,
          bundle: "b-1",
          key: "k-1",
          revision: 1,
          action: "approve",
          humanConfirmed: true,
          source: "owner_click",
        }),
    ],
  ];
  for (const [method, invoke] of envelopes) {
    expect((await invoke()).ok).toBe(true);
    expect(fake.calls[fake.calls.length - 1]?.method).toBe(method);
  }
  for (const [method, payload] of [
    ["drainHcEvents", { subscriptionId: "sub_1" }],
    ["stopWatch", { watchId: "w_1" }],
    ["mstarViewServeStop", {}],
  ] as const) {
    expect(
      fake.calls.some((call) => call.method === method && call.args[0] === JSON.stringify(payload)),
    ).toBe(true);
  }

  const malformedHerdr = createFactoryExec({
    native: fakeNative({
      listAllHcTerminals: async () => "not-json",
      getHcTerminalDetail: async () => JSON.stringify({ ok: true }),
      herdrFocus: async () => {
        throw new Error("host path /secret and pid 42 leaked");
      },
      listHerdrTemplates: async () => JSON.stringify({ ok: false, code: "NOT_A_CODE" }),
    }).native,
  });
  expect(await malformedHerdr.listAllHcTerminals()).toEqual({ ok: false, code: "IO_FAILED" });
  expect(await malformedHerdr.getHcTerminalDetail("local-mini/t4c")).toEqual({
    ok: false,
    code: "IO_FAILED",
  });
  expect(await malformedHerdr.herdrFocus("local-mini/t4c")).toEqual({
    ok: false,
    code: "IO_FAILED",
  });
  expect(await malformedHerdr.listHerdrTemplates()).toEqual({ ok: false, code: "IO_FAILED" });

  const herdrMissing = await createFactoryExec({
    native: fakeNative({
      herdrFocus: async () => JSON.stringify({ ok: false, code: "HERDR_NOT_INSTALLED" }),
    }).native,
  }).herdrFocus("t7");
  expect(herdrMissing).toEqual({ ok: false, code: "HERDR_NOT_INSTALLED" });
});

test("forwards HC external terminal methods and unfiltered event subscriptions", async () => {
  const fake = fakeNative();
  const port = createFactoryExec({ native: fake.native });

  expect(await port.readHcTerminalTail({ address: "t9", lines: 120 })).toEqual({
    ok: true,
    value: { address: "t9", text: "$ hc status\nidle" },
  });
  expect(fake.calls.at(-1)).toEqual({
    method: "readHcTerminalTail",
    args: [JSON.stringify({ address: "t9", lines: 120 })],
  });

  expect(
    await port.setHcTerminalLabels({ address: "t9", labels: { "mstar.alias": "foreman-a" } }),
  ).toEqual({ ok: true, value: { address: "t9", labels: { "mstar.alias": "foreman-a" } } });
  expect(fake.calls.at(-1)).toEqual({
    method: "setHcTerminalLabels",
    args: [JSON.stringify({ address: "t9", labels: { "mstar.alias": "foreman-a" } })],
  });

  expect(
    await port.sendToAdoptedTerminal({
      address: "t9",
      text: "hi",
      onlyIfStatus: "working",
      expectedAlias: "foreman-a",
      expectedCwd: "/repo/a",
    }),
  ).toEqual({ ok: true, value: { sent: true, status: "working" } });
  expect(fake.calls.at(-1)).toEqual({
    method: "sendToAdoptedTerminal",
    args: [
      JSON.stringify({
        address: "t9",
        text: "hi",
        onlyIfStatus: "working",
        expectedAlias: "foreman-a",
        expectedCwd: "/repo/a",
      }),
    ],
  });

  await port.startHcEvents({ factoryId: "f1", unfiltered: true });
  expect(fake.calls.at(-1)).toEqual({
    method: "startHcEvents",
    args: [JSON.stringify({ factoryId: "f1", unfiltered: true })],
  });

  for (const [method, code] of [
    ["setHcTerminalLabels", "LABEL_INVALID"],
    ["sendToAdoptedTerminal", "LABEL_MISMATCH"],
    ["readHcTerminalTail", "OUTPUT_TRUNCATED"],
  ] as const) {
    const failing = createFactoryExec({
      native: fakeNative({
        [method]: async () => JSON.stringify({ ok: false, code }),
      }).native,
    });
    const result =
      method === "setHcTerminalLabels"
        ? await failing.setHcTerminalLabels({ address: "t9", labels: {} })
        : method === "sendToAdoptedTerminal"
          ? await failing.sendToAdoptedTerminal({ address: "t9", text: "hi" })
          : await failing.readHcTerminalTail({ address: "t9" });
    expect(result).toEqual({ ok: false, code });
  }
});
