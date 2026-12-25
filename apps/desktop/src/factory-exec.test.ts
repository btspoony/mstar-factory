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

function fakeNative(overrides: Partial<FactoryExecNativeModule> = {}) {
  const calls: { readonly method: string; readonly args: readonly unknown[] }[] = [];
  const defaults: FactoryExecNativeModule = {
    attachRepo: async () => JSON.stringify({ ok: true, value: ATTACHED }),
    rehydrateRepos: async () => JSON.stringify({ ok: true, value: { results: [] } }),
    verifyRepo: async () => JSON.stringify({ ok: true, value: ATTACHED }),
    detachRepo: async () => JSON.stringify({ ok: true, value: { detached: true } }),
    createWorktree: async () => JSON.stringify({ ok: true, value: WORKTREE }),
    openWorktree: async () => JSON.stringify({ ok: true, value: WORKTREE }),
    worktreeStatus: async () => JSON.stringify({ ok: true, value: { text: "" } }),
    diffSummary: async () => JSON.stringify({ ok: true, value: { statText: "" } }),
    worktreeHead: async () => JSON.stringify({ ok: true, value: { head: BASE_HEAD } }),
    removeWorktree: async () => JSON.stringify({ ok: true, value: { removed: true } }),
    probeHcVersion: async () =>
      JSON.stringify({ ok: true, value: { version: "0.1.23", minVersion: "0.1.22", capabilities: [] } }),
    runWorker: async () => JSON.stringify({ ok: true, value: { address: "t7", name: "mf-worker", profile: "omp", state: "live", labels: {} } }),
    sendToWorker: async () => JSON.stringify({ ok: true, value: { sent: true } }),
    listWorkers: async () => JSON.stringify({ ok: true, value: { workers: [] } }),
    readWorker: async () => JSON.stringify({ ok: true, value: { text: "" } }),
    killWorker: async () => JSON.stringify({ ok: true, value: { killed: true, state: "finished" } }),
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
