import { expect, test } from "nsh/test";
import type { FactoryExecPort } from "./factory-exec";
import {
  buildMstarViewDeeplink,
  createMstarViewBridge,
  isValidExactBundle,
} from "./mstar-view-bridge";

function fakeExec(overrides: Partial<FactoryExecPort> = {}): FactoryExecPort {
  const failed = async () => ({ ok: false as const, code: "IO_FAILED" as const });
  return {
    attachRepo: failed, rehydrateRepos: failed, verifyRepo: failed, detachRepo: failed,
    createWorktree: failed, openWorktree: failed, worktreeStatus: failed, diffSummary: failed,
    worktreeHead: failed, removeWorktree: failed, probeHcVersion: failed, sendToWorker: failed,
    listWorkers: failed, readWorker: failed, killWorker: failed,
    ...overrides,
  };
}

function fakeServe(overrides: Partial<FactoryExecPort> = {}) {
  const startArgs: unknown[] = [];
  let stopCount = 0;
  const exec = fakeExec({
    mstarViewServeStart: async (req) => {
      startArgs.push(req);
      return { ok: true, value: { serverKey: "srv_1", origin: "http://127.0.0.1:45555", token: "tok_secret", reused: false } };
    },
    mstarViewServeStop: async () => {
      stopCount += 1;
      return { ok: true, value: { stopped: true, count: 1 } };
    },
    ...overrides,
  });
  return { exec, startArgs, stops: () => stopCount };
}

test("buildMstarViewDeeplink enforces loopback origin, safe path, and token encoding", () => {
  expect(
    buildMstarViewDeeplink("http://127.0.0.1:43210", "/bundles/b1", "tok+a/b", "notes/plan.md"),
  ).toBe("http://127.0.0.1:43210/bundles/b1?token=tok%2Ba%2Fb&file=notes%2Fplan.md");

  expect(() => buildMstarViewDeeplink("http://example.com:43210", "/a", "tok")).toThrow("INVALID_ORIGIN");
  expect(() => buildMstarViewDeeplink("http://127.0.0.1:43210", "/../secret", "tok")).toThrow(
    "INVALID_DEEPLINK_PATH",
  );
  expect(() => buildMstarViewDeeplink("http://127.0.0.1:43210", "/a?x=1", "tok")).toThrow(
    "INVALID_DEEPLINK_PATH",
  );
  expect(() => buildMstarViewDeeplink("http://127.0.0.1:43210", "/a", "")).toThrow("INVALID_TOKEN");
  expect(() => buildMstarViewDeeplink("http://127.0.0.1:43210", "/a", "tok bad")).toThrow("INVALID_TOKEN");
  expect(() => buildMstarViewDeeplink("http://127.0.0.1:43210", "/a", "tok", "../escape")).toThrow(
    "INVALID_FILE",
  );
});

test("isValidExactBundle rejects empty, whitespace, traversal, and wildcard patterns", () => {
  expect(isValidExactBundle("plan-70-r1")).toBe(true);
  expect(isValidExactBundle("")).toBe(false);
  expect(isValidExactBundle(" plan-70")).toBe(false);
  expect(isValidExactBundle("plan-*")).toBe(false);
  expect(isValidExactBundle("plan-?")).toBe(false);
  expect(isValidExactBundle("plan/../x")).toBe(false);
  expect(isValidExactBundle("plan\\x")).toBe(false);
});

test("bridge lazy-starts single view serve instance with lang=zh, falls back from snapshot, and cleans up", async () => {
  let watchStopped = "";
  const { exec, startArgs, stops } = fakeServe({
    startMstarWatch: async () => ({
      ok: true,
      value: { watchId: "w_mstar", kind: "mstar", watchedSubdirs: ["notes", "evidence"] },
    }),
    drainWatchEvents: async () => ({
      ok: true,
      value: {
        watchId: "w_mstar",
        events: [{ path: ".mstar/notes/a.md", fileName: "a.md", kind: "modify" }],
        dropped: 0,
      },
    }),
    stopWatch: async (req) => {
      watchStopped = req?.watchId ?? "";
      return { ok: true, value: { stopped: true, count: 1 } };
    },
    mstarStatusSnapshot: async () => ({
      ok: true,
      value: { supported: false, fallbackRequired: true, reason: "snapshot_unavailable" },
    }),
    mstarViewList: async () => ({ ok: true, value: { data: [{ id: "iter-1" }] } }),
    mstarViewDecisions: async () => ({ ok: true, value: { data: [{ key: "d-1" }] } }),
  });

  const bridge = createMstarViewBridge({
    factoryExec: exec,
    repoHandle: "repo_1",
    now: () => 5_000,
  });

  // Never starts on bridge creation.
  expect(startArgs).toHaveLength(0);

  const open1 = await bridge.openNode({ deeplinkPath: "/bundles/b1" });
  const open2 = await bridge.openNode({ deeplinkPath: "/bundles/b2", file: "spec.md" });
  expect(startArgs).toHaveLength(1);
  expect(startArgs[0]).toEqual({ repoHandle: "repo_1", lang: "zh" });
  expect(open1).toEqual({
    ok: true,
    serverKey: "srv_1",
    origin: "http://127.0.0.1:45555",
    url: "http://127.0.0.1:45555/bundles/b1?token=tok_secret",
    reused: false,
  });
  expect(open2).toMatchObject({
    ok: true,
    reused: true,
    url: "http://127.0.0.1:45555/bundles/b2?token=tok_secret&file=spec.md",
  });

  // Graceful fallback when snapshot is unavailable (until I-001580 lands).
  expect((await bridge.attachWatch()).ok).toBe(true);
  const drained = await bridge.drainWatch();
  expect(drained).toEqual({ changedPaths: [".mstar/notes/a.md"], refreshed: true });
  expect(bridge.lastSnapshot()).toEqual({
    source: "fallback",
    refreshedAt: 5_000,
    execution: { runs: [], bundles: [{ id: "iter-1" }] },
    review: { bundles: [{ id: "iter-1" }], pendingDecisions: [{ key: "d-1" }] },
    raw: { list: [{ id: "iter-1" }], decisions: [{ key: "d-1" }] },
  });

  await bridge.dispose();
  expect(watchStopped).toBe("w_mstar");
  expect(stops()).toBe(1);
});

test("bridge unwraps mstar 7.0.0-rc.2 status snapshot CLI envelope", async () => {
  const execution = { available: false, code: "store.not-initialized" };
  const review = { bundles: [], pendingDecisions: [] };
  const exec = fakeExec({
    mstarStatusSnapshot: async () => ({
      ok: true,
      value: {
        supported: true,
        fallbackRequired: false,
        data: {
          version: 1,
          command: "status.snapshot",
          status: "ok",
          code: "status.snapshot.ok",
          exitCode: 0,
          data: { execution, review },
        },
      },
    }),
  });
  const bridge = createMstarViewBridge({ factoryExec: exec, repoHandle: "repo_1", now: () => 6_000 });

  const refreshed = await bridge.refresh();
  expect(refreshed.ok).toBe(true);
  expect(bridge.lastSnapshot()).toMatchObject({
    source: "snapshot",
    refreshedAt: 6_000,
    execution,
    review,
  });
});

test("decide enforces HARD RED LINE: rejects AI/unconfirmed calls and wildcards before reaching native", async () => {
  let nativeCalls = 0;
  const exec = fakeExec({
    mstarViewDecide: async () => {
      nativeCalls += 1;
      return { ok: true, value: { data: { ok: true } } };
    },
  });
  const bridge = createMstarViewBridge({ factoryExec: exec, repoHandle: "repo_1" });

  expect(
    await bridge.decide({
      bundle: "b-1",
      key: "k-1",
      revision: 1,
      action: "approve",
      humanConfirmed: false,
      source: "owner_click",
    }),
  ).toMatchObject({ ok: false, code: "AI_DECIDE_FORBIDDEN" });

  expect(
    await bridge.decide({
      bundle: "b-1",
      key: "k-1",
      revision: 1,
      action: "approve",
      humanConfirmed: true,
      source: "ai_foreman",
    }),
  ).toMatchObject({ ok: false, code: "AI_DECIDE_FORBIDDEN" });

  expect(
    await bridge.decide({
      bundle: "b-*",
      key: "k-1",
      revision: 1,
      action: "approve",
      humanConfirmed: true,
      source: "owner_click",
    }),
  ).toMatchObject({ ok: false, code: "INVALID_BUNDLE" });

  // Reject missing / non-string-or-number / NaN revision before coercing to string.
  for (const badRevision of [undefined, null, {}, Number.NaN, "   "]) {
    expect(
      await bridge.decide({
        bundle: "b-1",
        key: "k-1",
        revision: badRevision as string | number,
        action: "approve",
        humanConfirmed: true,
        source: "owner_click",
      }),
    ).toMatchObject({ ok: false, code: "INVALID_INPUT" });
  }

  expect(nativeCalls).toBe(0);

  const ok = await bridge.decide({
    bundle: "b-1",
    key: "k-1",
    revision: 1,
    action: "approve",
    humanConfirmed: true,
    source: "owner_click",
  });
  expect(ok).toEqual({ ok: true, data: { ok: true } });
  expect(nativeCalls).toBe(1);
});

test("bridge decide is idempotent for an identical successful request and does not re-invoke a stateful CLI", async () => {
  let nativeCalls = 0;
  const decided = new Set<string>();
  const exec = fakeServe({
    mstarViewDecide: async (request) => {
      nativeCalls += 1;
      const dedupe = `${request.bundle}:${request.key}:${request.revision}`;
      if (decided.has(dedupe)) {
        return { ok: false, code: "IO_FAILED" };
      }
      decided.add(dedupe);
      return { ok: true, value: { data: { decided: true } } };
    },
  });
  const shared = new Map<string, unknown>();
  const bridge = createMstarViewBridge({ factoryExec: exec.exec, repoHandle: "repo_1", recordedDecisions: shared });
  const request = {
    bundle: "bundle-1",
    key: "approve",
    revision: 2,
    action: "approve",
    option: "approve",
    humanConfirmed: true,
    source: "owner_click" as const,
  };
  const first = await bridge.decide(request);
  const second = await bridge.decide({ ...request, revision: "2" });
  expect(first).toEqual({ ok: true, data: { decided: true } });
  expect(second).toEqual({ ok: true, data: { decided: true } });
  expect(nativeCalls).toBe(1);

  // A different option at the same revision is not deduped and reaches the CLI.
  const other = await bridge.decide({ ...request, action: "hold", option: "hold" });
  expect(other.ok).toBe(false);
  expect(nativeCalls).toBe(2);

  // A second bridge sharing the cache also stays idempotent.
  const sibling = createMstarViewBridge({ factoryExec: exec.exec, repoHandle: "repo_1", recordedDecisions: shared });
  const third = await sibling.decide(request);
  expect(third).toEqual({ ok: true, data: { decided: true } });
  expect(nativeCalls).toBe(2);
  await bridge.dispose();
  await sibling.dispose();
});

test("bridge forwards dynamic repoHandle from openNode and resolveRepoHandle to mstarViewServeStart", async () => {
  const dynamic = fakeServe();
  const dynamicBridge = createMstarViewBridge({
    factoryExec: dynamic.exec,
    resolveRepoHandle: () => "repo_dynamic",
  });
  expect((await dynamicBridge.openNode({ deeplinkPath: "/bundles/b1" })).ok).toBe(true);
  expect(dynamic.startArgs[0]).toEqual({ repoHandle: "repo_dynamic", lang: "zh" });
  await dynamicBridge.dispose();

  const target = fakeServe();
  const targetBridge = createMstarViewBridge({
    factoryExec: target.exec,
    repoHandle: "repo_option",
    resolveRepoHandle: () => "repo_dynamic",
  });
  expect(
    (
      await targetBridge.openNode({
        deeplinkPath: "/bundles/b2",
        repoHandle: "repo_target",
      })
    ).ok,
  ).toBe(true);
  expect(target.startArgs[0]).toEqual({ repoHandle: "repo_target", lang: "zh" });
  await targetBridge.dispose();
});

test("refresh + attachWatch lifecycle dedupes watch start, records snapshot and disposes cleanly", async () => {
  let watchStarts = 0;
  let watchStops = 0;
  let stops = 0;
  const exec = fakeServe({
    mstarStatusSnapshot: async () => ({
      ok: true,
      value: {
        supported: true,
        fallbackRequired: false,
        data: { execution: { workflows: [{ id: "w1", status: "running" }] }, review: { bundles: [], pendingDecisions: [] } },
      },
    }),
    startMstarWatch: async () => {
      watchStarts += 1;
      return { ok: true, value: { watchId: "w_live", kind: "mstar", watchedSubdirs: ["notes", "evidence"] } };
    },
    stopWatch: async () => {
      watchStops += 1;
      return { ok: true, value: { stopped: true, count: 1 } };
    },
    mstarViewServeStop: async () => {
      stops += 1;
      return { ok: true, value: { stopped: true, count: 1 } };
    },
  });
  const bridge = createMstarViewBridge({ factoryExec: exec.exec, repoHandle: "repo_1", now: () => 7_000 });

  const refreshed = await bridge.refresh();
  expect(refreshed.ok).toBe(true);
  expect(bridge.lastSnapshot()).toMatchObject({ source: "snapshot", refreshedAt: 7_000 });
  const [first, second] = await Promise.all([bridge.attachWatch(), bridge.attachWatch()]);
  expect(first).toEqual({ ok: true, watchId: "w_live" });
  expect(second).toEqual(first);
  expect(watchStarts).toBe(1);

  await bridge.dispose();
  expect(watchStops).toBe(1);
  expect(stops).toBe(0);
});

test("bridge normalizes mstar 7.0.0 runs[] snapshot envelope (with and without execution)", async () => {
  const runs = [{ id: "run-1", status: "active", archived: null }];
  const review = { bundles: [{ bundleId: "notes:a", pendingCount: 1 }], pendingDecisions: [] };
  const exec1 = fakeExec({
    mstarStatusSnapshot: async () => ({
      ok: true,
      value: {
        supported: true,
        fallbackRequired: false,
        data: {
          version: 1,
          command: "status.snapshot",
          status: "ok",
          exitCode: 0,
          data: { runs, review },
        },
      },
    }),
  });
  const bridge1 = createMstarViewBridge({ factoryExec: exec1, repoHandle: "repo_1", now: () => 8_000 });
  expect((await bridge1.refresh()).ok).toBe(true);
  expect(bridge1.lastSnapshot()).toMatchObject({
    source: "snapshot",
    refreshedAt: 8_000,
    execution: { runs },
    review,
  });

  const exec2 = fakeExec({
    mstarStatusSnapshot: async () => ({
      ok: true,
      value: {
        supported: true,
        fallbackRequired: false,
        data: { execution: { available: true }, runs, review },
      },
    }),
  });
  const bridge2 = createMstarViewBridge({ factoryExec: exec2, repoHandle: "repo_1", now: () => 8_500 });
  expect((await bridge2.refresh()).ok).toBe(true);
  expect(bridge2.lastSnapshot()).toMatchObject({
    source: "snapshot",
    execution: { available: true, runs },
    review,
  });
});

test("bridge fallback unwraps CLI envelopes and normalizes decisions/pending/records", async () => {
  const bundles = [{ bundleId: "notes:demo", pendingCount: 1 }];
  const decisions = [{ id: "d1", bundleId: "notes:demo", decisionKey: "k1" }];
  const records = [{ decisionId: "dec-old" }];

  const execDecisions = fakeExec({
    mstarStatusSnapshot: async () => ({
      ok: true,
      value: { supported: false, fallbackRequired: true, reason: "snapshot_unavailable" },
    }),
    mstarViewList: async () => ({
      ok: true,
      value: { data: { version: 1, command: "view.list", data: { bundles } } },
    }),
    mstarViewDecisions: async () => ({
      ok: true,
      value: { data: { version: 1, command: "view.decisions", data: { decisions, records } } },
    }),
  });
  const b1 = createMstarViewBridge({ factoryExec: execDecisions, repoHandle: "repo_1", now: () => 9_000 });
  expect((await b1.refresh()).ok).toBe(true);
  expect(b1.lastSnapshot()).toMatchObject({
    source: "fallback",
    execution: { runs: [], bundles },
    review: { bundles, pendingDecisions: decisions, records },
  });

  const pending = [{ id: "p1", bundleId: "notes:demo", decisionKey: "k2" }];
  const execPending = fakeExec({
    mstarStatusSnapshot: async () => ({
      ok: true,
      value: { supported: false, fallbackRequired: true, reason: "snapshot_unavailable" },
    }),
    mstarViewList: async () => ({
      ok: true,
      value: { data: { version: 1, command: "view.list", data: { bundles } } },
    }),
    mstarViewDecisions: async () => ({
      ok: true,
      value: { data: { version: 1, command: "view.decisions", data: { pending } } },
    }),
  });
  const b2 = createMstarViewBridge({ factoryExec: execPending, repoHandle: "repo_1", now: () => 9_100 });
  expect((await b2.refresh()).ok).toBe(true);
  expect(b2.lastSnapshot()).toMatchObject({
    source: "fallback",
    execution: { runs: [], bundles },
    review: { bundles, pendingDecisions: pending },
  });
});

test("bridge isolates view serve instances per {repoHandle, harnessPath} scope and disposes all", async () => {
  const started: { readonly repoHandle?: string; readonly harnessPath?: string }[] = [];
  const stoppedKeys: string[] = [];
  let seq = 0;
  const exec = fakeExec({
    mstarViewServeStart: async (req) => {
      seq += 1;
      started.push({
        ...(req?.repoHandle !== undefined ? { repoHandle: req.repoHandle } : {}),
        ...(req?.harnessPath !== undefined ? { harnessPath: req.harnessPath } : {}),
      });
      return {
        ok: true,
        value: {
          serverKey: `srv_${seq}`,
          origin: `http://127.0.0.1:${45000 + seq}`,
          token: `tok_${seq}`,
          reused: false,
        },
      };
    },
    mstarViewServeStop: async (req) => {
      if (req?.serverKey !== undefined) stoppedKeys.push(req.serverKey);
      return { ok: true, value: { stopped: true, count: 1 } };
    },
  });
  const bridge = createMstarViewBridge({ factoryExec: exec });
  const a1 = await bridge.openNode({ deeplinkPath: "/p/notes/a", repoHandle: "repo_A" });
  const b1 = await bridge.openNode({ deeplinkPath: "/p/notes/b", repoHandle: "repo_B" });
  const a2 = await bridge.openNode({ deeplinkPath: "/p/notes/a2", repoHandle: "repo_A" });
  expect(started).toHaveLength(2);
  expect(a1).toMatchObject({ ok: true, serverKey: "srv_1", reused: false });
  expect(b1).toMatchObject({ ok: true, serverKey: "srv_2", reused: false });
  expect(a2).toMatchObject({ ok: true, serverKey: "srv_1", reused: true });
  expect(bridge.serverInfo({ repoHandle: "repo_A" })?.serverKey).toBe("srv_1");
  expect(bridge.serverInfo({ repoHandle: "repo_B" })?.serverKey).toBe("srv_2");
  expect(bridge.serverInfo()?.serverKey).toBe("srv_1");

  await bridge.dispose();
  expect(stoppedKeys.sort()).toEqual(["srv_1", "srv_2"]);
  expect(bridge.serverInfo()).toBeNull();
});

test("bridge decide dedupeKey differentiates supersedes and target scope", async () => {
  const calls: unknown[] = [];
  const exec = fakeServe({
    mstarViewDecide: async (request) => {
      calls.push(request);
      return { ok: true, value: { data: { call: calls.length } } };
    },
  });
  const shared = new Map<string, unknown>();
  const bridgeA = createMstarViewBridge({
    factoryExec: exec.exec,
    repoHandle: "repo_A",
    recordedDecisions: shared,
  });
  const bridgeB = createMstarViewBridge({
    factoryExec: exec.exec,
    repoHandle: "repo_B",
    recordedDecisions: shared,
  });
  const base = {
    bundle: "notes:demo",
    key: "k1",
    revision: "r1",
    action: "lock-direction",
    humanConfirmed: true,
    source: "owner_click" as const,
  };
  expect((await bridgeA.decide(base)).ok).toBe(true);
  expect(calls).toHaveLength(1);
  // Same request on same scope is deduped.
  expect((await bridgeA.decide(base)).ok).toBe(true);
  expect(calls).toHaveLength(1);
  // Adding supersedes must NOT be deduped.
  expect((await bridgeA.decide({ ...base, supersedes: "dec-prev" })).ok).toBe(true);
  expect(calls).toHaveLength(2);
  // Different repoHandle must NOT be deduped even with shared cache.
  expect((await bridgeB.decide(base)).ok).toBe(true);
  expect(calls).toHaveLength(3);
  await bridgeA.dispose();
  await bridgeB.dispose();
});
