/**
 * Integration coverage for the hc worker control plane:
 * A) the real SingleProcessHub over a fake factory-exec port and in-memory store, and
 * B) the real factory-exec NSHM probe and repository mount when hc is installed.
 */
import { expect, test } from "nsh/test";
import { mkdir, writeFile } from "fs/promises";
import { resolve } from "path";
import type { LeaseDb } from "../../../packages/node/src/workspace/lease.ts";
import { factoryId } from "../../../packages/node/src/domain/ids.ts";
import { FACTORY_REGISTRY_SCHEMA, migrateFactoryRegistry } from "../../../packages/node/src/workspace/factory-registry.ts";
import { FOREMAN_ARCHIVE_SCHEMA, migrateForemanArchive } from "../../../packages/node/src/workspace/foreman-archive.ts";
import type {
  ExternalBrainPort,
  ExternalBrainResult,
  ExternalBrainSession,
} from "../../../packages/hub/src/external-brain-port.ts";
import type { ForemanAlarm } from "../../../packages/hub/src/foreman-alarms.ts";
import type { WorkerSnapshot } from "../../../packages/hub/src/bus.ts";
import { factoryRefusalText, petActivityFor, workerActivityFor } from "./console-state";
import {
  FACTORY_EXEC_CODES,
  MINDCORE_ENV_KEYS,
  createFactoryExec,
  type AttachedRepo,
  type CreateWorktreeRequest,
  type FactoryExecPort,
  type FactoryExecResult,
  type RunSessionRequest,
  type WorkerInfo,
  type WorktreeInfo,
} from "./factory-exec";
import { createSingleProcessHub, type SingleProcessHub } from "./single-process-hub";
import { openStore } from "./store-nsh";

const FACTORY = factoryId("factory-1");
const TARGET = { id: "fixture-brain", executable: "/opt/fixture-brain" } as const;
const BASE_HEAD = "a".repeat(40);
const MOVED_HEAD = "b".repeat(40);
const REPO_HANDLE = "repo_0123456789abcdef";
const WORKTREE_HANDLE = "wt_0123456789abcdef";
const WORKER_ADDRESS = "t7";
const IDENTITY = { dev: 1, ino: 2, birthtimeMs: 3 } as const;
const FORBIDDEN_COPY = ["Agents Hub", "大脑", "Foreman 脑"] as const;

const ATTACHED_REPO: AttachedRepo = {
  repoHandle: REPO_HANDLE,
  displayName: "fixture-repo",
  defaultBranch: "main",
  ignoresMstar: true,
  headCommit: BASE_HEAD,
};

function dispatchText(cell: string, task: string): string {
  return "```mstar-intent\n" + JSON.stringify({ v: 1, action: "dispatch", cell_id: cell, task }) + "\n```";
}

function worktreeFor(request: CreateWorktreeRequest): WorktreeInfo {
  return {
    worktreeHandle: WORKTREE_HANDLE,
    factoryId: request.factoryId,
    cellId: request.cellId,
    branch: `factory/${request.factoryId}/${request.cellId}`,
    baseHead: BASE_HEAD,
    identity: IDENTITY,
  };
}

function memoryDb(): LeaseDb {
  const raw = openStore(":memory:");
  const connection = {
    exec: (sql: string) => raw.exec(sql),
    prepare: (sql: string) => raw.prepare(sql),
    get isTransaction() {
      return raw.isTransaction;
    },
    close: () => raw.close(),
  };
  const db: LeaseDb = { path: ":memory:", connection, close: () => connection.close() };
  connection.exec(FACTORY_REGISTRY_SCHEMA);
  migrateFactoryRegistry(db);
  connection.exec(FOREMAN_ARCHIVE_SCHEMA);
  migrateForemanArchive(db);
  return db;
}

async function mounted(hub: SingleProcessHub): Promise<void> {
  for (let step = 0; step < 200 && hub.episodes === null; step += 1) await Promise.resolve();
  expect(hub.episodes).not.toBeNull();
}

function fakeBrain(): ExternalBrainPort {
  return {
    discover: async () => ({ ok: true, value: [TARGET] }),
    probe: async () => ({ ok: true, value: undefined }),
    async openSession(): Promise<ExternalBrainResult<ExternalBrainSession>> {
      return {
        ok: true,
        value: {
          pgid: null,
          turn: async () => ({ ok: true, value: undefined }),
          cancel() {},
          close: async () => ({ pgid: null, treeState: "gone" }),
        },
      };
    },
  };
}

interface FakeExecState {
  readonly calls: { readonly method: string; readonly args: readonly unknown[] }[];
  readonly observed: { readonly step: string; readonly status: string | undefined; readonly baseHead?: string | undefined }[];
  readonly workers: WorkerSnapshot[];
  head: string;
  failNextRunSession: boolean;
}

function ok<T>(value: T): FactoryExecResult<T> {
  return { ok: true, value };
}

function fakeFactoryExec(db: LeaseDb): { readonly port: FactoryExecPort; readonly state: FakeExecState } {
  const state: FakeExecState = {
    calls: [],
    observed: [],
    workers: [],
    head: BASE_HEAD,
    failNextRunSession: false,
  };
  const record = (method: string, ...args: readonly unknown[]): void => {
    state.calls.push({ method, args });
  };
  const latestIntentStatus = (factory: string): string | undefined => {
    const row = db.connection
      .prepare("SELECT status FROM foreman_intents WHERE factory_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(factory) as unknown as { readonly status?: string } | undefined;
    return row?.status;
  };
  const latestBaseHead = (): string | undefined => {
    const row = db.connection
      .prepare("SELECT base_head FROM foreman_dispatch_base_head ORDER BY rowid DESC LIMIT 1")
      .get() as unknown as { readonly base_head?: string } | undefined;
    return row?.base_head;
  };
  const port: FactoryExecPort = {
    attachRepo: async (path) => {
      record("attachRepo", path);
      return ok(ATTACHED_REPO);
    },
    rehydrateRepos: async (entries) => {
      record("rehydrateRepos", entries);
      return ok({ results: [] });
    },
    verifyRepo: async (handle) => {
      record("verifyRepo", handle);
      return ok(ATTACHED_REPO);
    },
    detachRepo: async (handle) => {
      record("detachRepo", handle);
      return ok({ detached: true });
    },
    createWorktree: async (request) => {
      record("createWorktree", request);
      state.observed.push({ step: "createWorktree", status: latestIntentStatus(request.factoryId) });
      return ok(worktreeFor(request));
    },
    openWorktree: async (request) => {
      record("openWorktree", request);
      return ok(worktreeFor({ repoHandle: request.repoHandle, factoryId: request.factoryId, cellId: request.cellId }));
    },
    worktreeStatus: async (handle) => {
      record("worktreeStatus", handle);
      return ok({ text: "## factory/factory-1/c1\n M src/demo.ts" });
    },
    diffSummary: async (handle, baseRef) => {
      record("diffSummary", handle, baseRef);
      return ok({
        statText: ` src/demo.ts | 2 +- (${baseRef ?? "HEAD"})\n 1 file changed, 1 insertion(+), 1 deletion(-)`,
      });
    },
    worktreeHead: async (handle) => {
      record("worktreeHead", handle);
      return ok({ head: state.head });
    },
    removeWorktree: async (request) => {
      record("removeWorktree", request);
      if (
        request.worktreeHandle !== WORKTREE_HANDLE ||
        request.expectIdentity.dev !== IDENTITY.dev ||
        request.expectIdentity.ino !== IDENTITY.ino ||
        request.expectIdentity.birthtimeMs !== IDENTITY.birthtimeMs
      ) {
        return { ok: false, code: "WORKTREE_NOT_OWNED" };
      }
      return ok({ removed: true });
    },
    probeHcVersion: async () => {
      record("probeHcVersion");
      return ok({
        version: "0.1.23",
        minVersion: "0.1.22",
        capabilities: ["terminal.run", "terminal.list", "terminal.read", "terminal.send", "terminal.kill"],
      });
    },
    runWorker: async (request) => {
      record("runWorker", request);
      const info: WorkerInfo = {
        address: WORKER_ADDRESS,
        name: request.name ?? "mf-worker",
        profile: request.workerProfile,
        state: "live",
        labels: { ...request.labels, owner_app: "mstar-factory" },
      };
      state.workers.push({ address: info.address, name: info.name, state: info.state, labels: info.labels });
      return ok(info);
    },
    runSession: async (request: RunSessionRequest) => {
      record("runSession", request);
      state.observed.push({
        step: "runSession",
        status: latestIntentStatus(request.labels.factory_id),
        baseHead: latestBaseHead(),
      });
      if (state.failNextRunSession) {
        state.failNextRunSession = false;
        return { ok: false, code: "HC_UNAVAILABLE" };
      }
      const info: WorkerInfo = {
        address: WORKER_ADDRESS,
        name: request.name ?? "mf-orche",
        profile: request.workerProfile ?? "omp",
        state: "live",
        labels: { ...request.labels, owner_app: "mstar-factory" },
      };
      state.workers.push({ address: info.address, name: info.name, state: info.state, labels: info.labels });
      return ok({
        address: info.address,
        name: info.name,
        profile: info.profile,
        mode: request.templateName ? "template" : "interactive",
        state: info.state,
        keep: request.keep ?? true,
        readyWaitMs: 0,
        isTemplateRun: request.templateName !== undefined,
        firstMessageSent: null,
        labels: info.labels,
      });
    },
    sendToWorker: async (request) => {
      record("sendToWorker", request);
      return ok({ sent: true });
    },
    listWorkers: async (request) => {
      record("listWorkers", request);
      return ok({
        workers: state.workers.filter(
          (worker) => worker.labels.factory_id === request.factoryId && worker.labels.owner_app === "mstar-factory",
        ),
      });
    },
    readWorker: async (request) => {
      record("readWorker", request);
      if (request.address !== WORKER_ADDRESS) return { ok: false, code: "WORKER_NOT_FOUND" };
      return ok({ text: "worker t7 output: badge added" });
    },
    killWorker: async (request) => {
      record("killWorker", request);
      const index = state.workers.findIndex((worker) => worker.address === request.address);
      if (index < 0) return { ok: false, code: "WORKER_NOT_FOUND" };
      const worker = state.workers[index]!;
      if (
        worker.labels.factory_id !== request.expectedFactoryId ||
        worker.labels.cell_id !== request.expectedCellId ||
        worker.labels.dispatch_id !== request.expectedDispatchId
      ) {
        return { ok: false, code: "LABEL_MISMATCH" };
      }
      state.workers[index] = { ...worker, state: "finished" };
      return ok({ killed: true, state: "finished" });
    },
  };
  return { port, state };
}

test(
  "the hub runs mount, intent dispatch, worker observation, kill and reclaim over a fake factory port",
  async () => {
    const db = memoryDb();
    const fake = fakeFactoryExec(db);
    const hub = createSingleProcessHub({
      openDb: async () => db,
      brain: fakeBrain(),
      target: TARGET,
      factoryExec: fake.port,
      dataDir: "/fixture/data",
    });
    try {
      await mounted(hub);
      const workerEvents: { readonly factoryId: string; readonly worker: WorkerSnapshot }[] = [];
      const alarmEvents: ForemanAlarm[] = [];
      hub.bus.on("foreman.worker", (event) => workerEvents.push({ factoryId: event.factoryId, worker: event.worker }));
      hub.bus.on("foreman.alarm", (event) => alarmEvents.push(event.alarm));

      expect(await hub.attachRepo("/fixture/repo")).toEqual({ ok: true, value: ATTACHED_REPO });
      expect(hub.listMountedRepos()).toEqual([ATTACHED_REPO]);

      const context = {
        factoryId: FACTORY,
        orderId: "o1",
        cellId: "c1",
        attemptNo: 1,
        dispatchId: "o1/c1/1",
        workerProfile: "omp",
      } as const;
      const outcome = await hub.dispatchIntent(FACTORY, context, dispatchText("c1", "Add a badge"));
      expect(outcome).toEqual({
        ok: true,
        intentId: "o1/c1/1:dispatch",
        dispatched: true,
        workerAddress: WORKER_ADDRESS,
      });

      expect(fake.state.observed).toEqual([
        { step: "createWorktree", status: "pending" },
        { step: "runSession", status: "pending", baseHead: BASE_HEAD },
      ]);
      const sessionRequest = fake.state.calls.find((call) => call.method === "runSession")?.args[0] as RunSessionRequest;
      expect(sessionRequest.labels).toEqual({
        factory_id: FACTORY,
        order_id: "o1",
        cell_id: "c1",
        dispatch_id: "o1/c1/1",
        session_role: "orche",
        attempt_no: "1",
      });
      expect(sessionRequest.workerProfile).toBe("omp");
      expect(sessionRequest.keep).toBe(true);
      expect(sessionRequest.worktreeHandle).toBe(WORKTREE_HANDLE);
      expect(sessionRequest.task).toBe("Add a badge");
      expect(sessionRequest.mindcoreEnv).toBeDefined();
      expect(Object.keys(sessionRequest.mindcoreEnv ?? {})).toEqual([...MINDCORE_ENV_KEYS]);
      for (const key of MINDCORE_ENV_KEYS) {
        expect(typeof sessionRequest.mindcoreEnv?.[key]).toBe("string");
        expect((sessionRequest.mindcoreEnv?.[key] ?? "").length).toBeGreaterThan(0);
      }
      expect(hub.listIntents(FACTORY)[0]).toMatchObject({
        intentId: "o1/c1/1:dispatch",
        status: "applied",
        receipt: { ok: true, workerAddress: WORKER_ADDRESS },
      });
      const expectedWorker: WorkerSnapshot = {
        address: WORKER_ADDRESS,
        name: "mf-orche",
        state: "live",
        labels: { ...sessionRequest.labels, owner_app: "mstar-factory" },
      };
      expect(workerEvents).toEqual([{ factoryId: FACTORY, worker: expectedWorker }]);
      expect(alarmEvents).toEqual([]);

      const listed = await hub.listWorkers({ factoryId: FACTORY });
      expect(listed).toEqual({ ok: true, value: { workers: [expectedWorker] } });
      const activeWorkers = workerActivityFor(listed.ok ? listed.value.workers : []);
      expect(activeWorkers).toEqual({ active: 1 });
      expect(petActivityFor(0, false, activeWorkers.active)).toEqual({ mode: "working", label: "运行中", count: 0 });

      const read = await hub.readWorker({ address: WORKER_ADDRESS, expectedFactoryId: FACTORY });
      expect(read).toEqual({ ok: true, value: { text: "worker t7 output: badge added" } });
      const status = await hub.worktreeStatus(WORKTREE_HANDLE);
      expect(status.ok && status.value.text.includes("src/demo.ts")).toBe(true);
      const diff = await hub.diffSummary(WORKTREE_HANDLE, "main");
      expect(diff.ok && diff.value.statText.includes("1 file changed")).toBe(true);
      expect(fake.state.calls.find((call) => call.method === "diffSummary")?.args).toEqual([
        WORKTREE_HANDLE,
        "main",
      ]);

      expect(await hub.verifyWorkerHead(WORKTREE_HANDLE, "o1/c1/1")).toEqual({ ok: true });
      fake.state.head = MOVED_HEAD;
      expect(await hub.verifyWorkerHead(WORKTREE_HANDLE, "o1/c1/1")).toEqual({
        ok: false,
        code: "BASE_HEAD_CHANGED",
      });
      expect(alarmEvents).toHaveLength(1);
      expect(alarmEvents[0]).toMatchObject({ factoryId: FACTORY, reason: "BASE_HEAD_CHANGED" });
      expect(hub.listAlarms()).toEqual(alarmEvents);

      expect(
        await hub.killWorker({
          address: WORKER_ADDRESS,
          expectedFactoryId: FACTORY,
          expectedCellId: "c1",
          expectedDispatchId: "o1/c1/1",
        }),
      ).toEqual({ ok: true, value: { killed: true, state: "finished" } });
      const afterKill = await hub.listWorkers({ factoryId: FACTORY });
      expect(afterKill.ok && afterKill.value.workers[0]?.state).toBe("finished");
      // The departed worker triggers the exit-time A-13 check once.
      expect(alarmEvents).toHaveLength(2);
      expect(alarmEvents[1]).toMatchObject({ factoryId: FACTORY, reason: "BASE_HEAD_CHANGED" });
      const remaining = workerActivityFor(afterKill.ok ? afterKill.value.workers : []);
      expect(remaining).toEqual({ active: 0 });
      expect(petActivityFor(0, false, remaining.active)).toEqual({ mode: "idle", label: "待命", count: 0 });

      expect(
        await hub.removeWorktree({ worktreeHandle: WORKTREE_HANDLE, expectIdentity: IDENTITY }),
      ).toEqual({ ok: true, value: { removed: true } });

      fake.state.failNextRunSession = true;
      const failed = await hub.dispatchIntent(
        FACTORY,
        {
          factoryId: FACTORY,
          orderId: "o1",
          cellId: "c2",
          attemptNo: 1,
          dispatchId: "o1/c2/1",
          workerProfile: "omp",
        },
        dispatchText("c2", "Fail"),
      );
      expect(failed).toEqual({ ok: false, code: "HC_UNAVAILABLE", intentId: "o1/c2/1:dispatch" });
      expect(hub.listIntents(FACTORY).find((row) => row.intentId === "o1/c2/1:dispatch")).toMatchObject({
        status: "failed",
        receipt: { ok: false, code: "HC_UNAVAILABLE" },
      });
      expect(alarmEvents).toHaveLength(3);
      expect(alarmEvents[2]).toMatchObject({ factoryId: FACTORY, reason: "HC_UNAVAILABLE" });
      expect(hub.listAlarms()).toEqual([...alarmEvents].reverse());
      expect(workerEvents).toHaveLength(1);

      const observable = JSON.stringify({
        workerEvents,
        alarmEvents,
        intents: hub.listIntents(FACTORY),
        read,
        status,
        diff,
        refusalCopy: FACTORY_EXEC_CODES.map((code) => factoryRefusalText(code)),
      });
      for (const term of FORBIDDEN_COPY) expect(observable).not.toContain(term);
    } finally {
      await hub.dispose();
    }
  },
  30_000,
);

test(
  "the real factory-exec NSHM probes hc and mounts, verifies and detaches a Git repository",
  async () => {
    const port = createFactoryExec();
    const version = await port.probeHcVersion();
    if (!version.ok) {
      // CI runners have no hc binary; the Rust TempGit/Scratch-HC tests cover that path.
      expect(version.code).toBe("HC_NOT_INSTALLED");
      console.log("skipping real NSHM hc integration: hc is not installed");
      return;
    }
    expect(version.value.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(version.value.minVersion).toBe("0.1.22");
    const [major = 0, minor = 0, patch = 0] = version.value.version.split(".").map(Number);
    expect(major > 0 || minor > 1 || (minor === 1 && patch >= 22)).toBe(true);

    let tempDir: string | null = null;
    let repoPath = resolve("../..");
    if (typeof process.run === "function") {
      const dir = `/tmp/mf-hc-it-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
      try {
        await mkdir(dir, { recursive: true });
        await writeFile(`${dir}/.gitignore`, ".mstar/\n");
        const git = (args: string[]) => process.run("git", ["-C", dir, ...args]);
        await git(["init", "-q", "-b", "main"]);
        await git([
          "-c",
          "user.name=fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "init",
        ]);
        tempDir = dir;
        repoPath = dir;
      } catch {
        // Headless nsh test grants no fs write root or process execution; fall back to the checkout root.
        tempDir = null;
      }
    }
    try {
      const attached = await port.attachRepo(repoPath);
      expect(attached.ok).toBe(true);
      if (!attached.ok) return;
      expect(attached.value.repoHandle).toMatch(/^repo_[0-9a-f]{16}$/);
      expect(attached.value.ignoresMstar).toBe(true);
      expect(attached.value.headCommit).toMatch(/^[0-9a-f]{40}$/);
      try {
        expect(await port.verifyRepo(attached.value.repoHandle)).toEqual({ ok: true, value: attached.value });
      } finally {
        expect(await port.detachRepo(attached.value.repoHandle)).toEqual({ ok: true, value: { detached: true } });
      }
    } finally {
      if (tempDir !== null) {
        try {
          await process.run("rm", ["-rf", tempDir]);
        } catch {
          // Best effort: the temp directory lives under /tmp and is removed when permissions allow.
        }
      }
    }
  },
  30_000,
);
