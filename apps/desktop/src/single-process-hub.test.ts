import { exists, readdir, rmdir, unlink } from "fs/promises";
import { expect, test } from "nsh/test";
import { AgentsHub } from "agents-hub";
import type { LeaseDb } from "../../../packages/node/src/workspace/lease.ts";
import { cellId, factoryId, type FactoryId } from "../../../packages/node/src/domain/ids.ts";
import { FACTORY_REGISTRY_SCHEMA, migrateFactoryRegistry } from "../../../packages/node/src/workspace/factory-registry.ts";
import { FOREMAN_ARCHIVE_SCHEMA, migrateForemanArchive } from "../../../packages/node/src/workspace/foreman-archive.ts";
import type {
  ExternalBrainFrame,
  ExternalBrainModel,
  ExternalBrainModelCatalog,
  ExternalBrainModelPreference,
  ExternalBrainOpenRequest,
  ExternalBrainPort,
  ExternalBrainRefusalCode,
  ExternalBrainResult,
  ExternalBrainSession,
} from "../../../packages/hub/src/external-brain-port.ts";
import type { ConversationSnapshot } from "../../../packages/hub/src/foreman-conversation.ts";
import {
  ensureForemanAlarmSchema,
  recordForemanAlarm,
  type ForemanAlarm,
} from "../../../packages/hub/src/foreman-alarms.ts";
import type { WorkerSnapshot } from "../../../packages/hub/src/bus.ts";
import { HANDOFF_MAX_BYTES, type HandoffCompactionRequest } from "../../../packages/hub/src/handoff-header.ts";
import {
  buildRepairPrompt,
  INTENT_PROTOCOL_INSTRUCTION,
  WORKER_OUTPUT_CLOSE,
  WORKER_OUTPUT_OPEN,
} from "../../../packages/hub/src/foreman-intent.ts";
import { OUTCOME_SEALED } from "../../../packages/hub/src/foreman-episode.ts";
import {
  acknowledgeOutboxCard,
  appendOutboxCard,
  claimNextInboxEvent,
  createAttentionGate,
  enqueueInboxEvent,
  ensureHubEventSchema,
  L2_MAX_CHARS,
  listInboxEvents,
  listTrackedDispatches,
  readOutboxFromCursor,
  upsertTrackedDispatch,
  type HubInboxEvent,
} from "../../../packages/hub/src/hub-events.ts";
import type { SceneEventIR } from "../../../packages/hub/src/scene-ir.ts";
import { listActorIdentityRows, recordActorExchange } from "../../../packages/hub/src/actor-collab.ts";
import type { PreferencesIo } from "./preferences";
import type { HcTerminal, ReadHcTerminalTailRequest, SendToAdoptedTerminalRequest, SetHcTerminalLabelsRequest } from "./factory-exec";
import { ensureRepoMountSchema, upsertRepoMount } from "../../../packages/hub/src/repo-mounts.ts";
import type {
  MindcoreCandidate,
  MindcoreClientPort,
  MindcoreHandlePort,
  MindcoreListCandidatesRequest,
  MindcoreMindInfo,
  MindcoreResult,
  MindcoreRunContributions,
} from "../../../packages/hub/src/mindcore-port.ts";
import { factoryPaths } from "./app-data";
import { createDefaultV3Ports } from "./console-state-ports";
import { appendArchiveEntry, readFactories } from "./nsh-node-domain";
import {
  createSingleProcessHub as createHub,
  currentSingleProcessHub,
  holdSingleProcessHub as holdHub,
  hubActivity,
  wakeCellIdFor,
  type MindcoreReasoner,
  type SingleProcessHub,
} from "./single-process-hub";
import { OPENUI_SYSTEM_PREFIX } from "./openui/prompt";
import { openStore } from "./store-nsh";
import { MINDCORE_ENV_KEYS } from "./factory-exec";
import type {
  AttachedRepo,
  CreateWorktreeRequest,
  FactoryExecPort,
  FactoryExecResult,
  HcTerminalDetail,
  RehydrateReposValue,
  RunSessionRequest,
  RunSessionResult,
  WorkerProfile,
  WorktreeInfo,
} from "./factory-exec";

const FACTORY = factoryId("factory-1");
const OTHER_FACTORY = factoryId("factory-2");
const TARGET = { id: "fixture-brain", executable: "/opt/fixture-brain" } as const;
const BASE_HEAD = "a".repeat(40);
const MOVED_HEAD = "b".repeat(40);
const REPO_HANDLE = "repo_0123456789abcdef";
const WORKTREE_HANDLE = "wt_0123456789abcdef";
const DATA_DIR = "/data/mstar";

// Existing cases do not exercise the event core; new event-core cases call createHub directly.
const fixtureMindcore = {
  openHub: async (): Promise<MindcoreResult<MindcoreClientPort>> => ({
    ok: true,
    value: fakeMindcoreClient(),
  }),
  openFactory: async (): Promise<MindcoreResult<MindcoreClientPort>> => ({
    ok: true,
    value: fakeMindcoreClient(),
  }),
};
const createSingleProcessHub: typeof createHub = (options = {}) =>
  createHub({
    eventCore: false,
    mindcore: fixtureMindcore,
    readinessWait: async () => {},
    ...options,
  });
const holdSingleProcessHub: typeof holdHub = (options = {}) =>
  holdHub({
    eventCore: false,
    mindcore: fixtureMindcore,
    readinessWait: async () => {},
    ...options,
  });

const ATTACHED_REPO: AttachedRepo = {
  repoHandle: REPO_HANDLE,
  displayName: "fixture-repo",
  defaultBranch: "main",
  ignoresMstar: true,
  headCommit: BASE_HEAD,
};

function worktreeFor(request: CreateWorktreeRequest): WorktreeInfo {
  return {
    worktreeHandle: WORKTREE_HANDLE,
    factoryId: request.factoryId,
    cellId: request.cellId,
    branch: `factory/${request.factoryId}/${request.cellId}`,
    baseHead: BASE_HEAD,
    identity: { dev: 1, ino: 2, birthtimeMs: 3 },
  };
}

function runSessionOk(request: RunSessionRequest, fallbackName = "mf-worker"): RunSessionResult {
  return {
    address: "t7",
    name: request.name ?? fallbackName,
    profile: request.workerProfile ?? "omp",
    mode: "interactive",
    state: "live",
    keep: true,
    readyWaitMs: 1000,
    isTemplateRun: false,
    firstMessageSent: null,
    labels: { ...request.labels, owner_app: "mstar-factory" },
  };
}

function intentText(action: "dispatch" | "reply" | "stop" | "none", cell: string, task: string): string {
  return `\`\`\`mstar-intent\n${JSON.stringify({ v: 1, action, cell_id: cell, task })}\n\`\`\``;
}

function dispatchText(cell: string, task: string): string {
  return intentText("dispatch", cell, task);
}

type FactoryExecOverrides = {
  [K in keyof FactoryExecPort]?: FactoryExecPort[K];
};

function fakeFactoryExec(overrides: FactoryExecOverrides = {}) {
  const calls: { readonly method: string; readonly args: readonly unknown[] }[] = [];
  const defaults: FactoryExecPort = {
    attachRepo: async () => ({ ok: true, value: ATTACHED_REPO }),
    rehydrateRepos: async () => ({ ok: true, value: { results: [] } }),
    verifyRepo: async () => ({ ok: true, value: ATTACHED_REPO }),
    detachRepo: async () => ({ ok: true, value: { detached: true } }),
    createWorktree: async (request) => ({ ok: true, value: worktreeFor(request) }),
    openWorktree: async (request) => ({
      ok: true,
      value: worktreeFor({
        repoHandle: request.repoHandle,
        factoryId: request.factoryId,
        cellId: request.cellId,
      }),
    }),
    worktreeStatus: async () => ({ ok: true, value: { text: "## main" } }),
    diffSummary: async () => ({ ok: true, value: { statText: " 1 file changed" } }),
    worktreeHead: async () => ({ ok: true, value: { head: BASE_HEAD } }),
    removeWorktree: async () => ({ ok: true, value: { removed: true } }),
    probeHcVersion: async () => ({
      ok: true,
      value: {
        version: "0.1.23",
        minVersion: "0.1.22",
        capabilities: ["terminal.run", "terminal.list", "terminal.read", "terminal.send", "terminal.kill"],
      },
    }),
    runSession: async (request) => ({
      ok: true,
      value: runSessionOk(request, "mf-orche"),
    }),
    listHerdrTemplates: async () => ({ ok: true, value: { templates: [] } }),
    listAllHcTerminals: async () => ({ ok: true, value: { machines: [], terminals: [] } }),
    getHcTerminalDetail: async () => ({ ok: false, code: "WORKER_NOT_FOUND" }),
    herdrFocus: async () => ({ ok: false, code: "HERDR_UNAVAILABLE" }),
    readHcTerminalTail: async (request: ReadHcTerminalTailRequest) => ({
      ok: true,
      value: { address: request.address, text: "" },
    }),
    setHcTerminalLabels: async (request: SetHcTerminalLabelsRequest) => ({
      ok: true,
      value: { address: request.address, labels: { ...request.labels } },
    }),
    sendToAdoptedTerminal: async (_request: SendToAdoptedTerminalRequest) => ({
      ok: true,
      value: { sent: true },
    }),
    sendToWorker: async () => ({ ok: true, value: { sent: true } }),
    listWorkers: async () => ({
      ok: true,
      value: {
        workers: [
          {
            address: "t7",
            name: "mf-worker",
            state: "live",
            labels: { factory_id: FACTORY, owner_app: "mstar-factory" },
          },
        ],
      },
    }),
    readWorker: async () => ({ ok: true, value: { text: "worker output" } }),
    killWorker: async () => ({ ok: true, value: { killed: true, state: "finished" } }),
    startHcEvents: async () => ({ ok: false, code: "IO_FAILED" }),
    drainHcEvents: async () => ({ ok: false, code: "IO_FAILED" }),
    stopHcEvents: async () => ({ ok: false, code: "IO_FAILED" }),
    startOutboxWatch: async () => ({ ok: false, code: "IO_FAILED" }),
    drainWatchEvents: async () => ({ ok: false, code: "IO_FAILED" }),
    stopWatch: async () => ({ ok: false, code: "IO_FAILED" }),
    scanOutbox: async () => ({ ok: false, code: "IO_FAILED" }),
    ackOutbox: async () => ({ ok: false, code: "IO_FAILED" }),
    resolveMcpBinary: async (request) => ({
      ok: true,
      value: {
        path:
          request?.path === undefined
            ? null
            : request.path.endsWith("mstar-factory-mind")
              ? request.path
              : null,
      },
    }),
  };
  const port = new Proxy({} as FactoryExecPort, {
    get(_target, prop: string) {
      const overridesRecord = overrides as unknown as Record<string, unknown>;
      const defaultsRecord = defaults as unknown as Record<string, unknown>;
      const impl = Object.hasOwn(overridesRecord, prop)
        ? overridesRecord[prop]
        : defaultsRecord[prop];
      if (typeof impl !== "function") return undefined;
      return (...args: unknown[]) => {
        // Internal capability probe; call-sequence assertions track dispatch effects only.
        if (prop !== "resolveMcpBinary") calls.push({ method: prop, args });
        return Promise.resolve((impl as (...a: unknown[]) => unknown)(...args));
      };
    },
  });
  return { port, calls };
}

async function settle(): Promise<void> {
  for (let step = 0; step < 100; step += 1) await Promise.resolve();
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let step = 0; step < 500 && !predicate(); step += 1) await Promise.resolve();
  expect(predicate()).toBe(true);
}

// The hub event-core loops run on platform setInterval; nsh/test has no fake timers, so poll briefly.
async function waitUntil(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    const delay = deferred<void>();
    setTimeout(delay.resolve, 5);
    await delay.promise;
  }
  expect(predicate()).toBe(true);
}

async function conversationWith(
  hub: SingleProcessHub,
  factoryIdValue: FactoryId,
  count: number,
): Promise<ConversationSnapshot | null> {
  let snapshot: ConversationSnapshot | null = null;
  for (let step = 0; step < 500; step += 1) {
    snapshot = await hub.readConversation(factoryIdValue);
    if (snapshot !== null && snapshot.entries.length >= count) return snapshot;
    await Promise.resolve();
  }
  return snapshot;
}

async function chiefConversationWith(
  hub: SingleProcessHub,
  count: number,
): Promise<ConversationSnapshot | null> {
  let snapshot: ConversationSnapshot | null = null;
  for (let step = 0; step < 500; step += 1) {
    snapshot = (await hub.readChiefConversation?.()) ?? null;
    if (snapshot !== null && snapshot.entries.length >= count && !snapshot.turn.inFlight) return snapshot;
    await Promise.resolve();
  }
  return snapshot;
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settlePromise) => {
    resolve = settlePromise;
  });
  return { promise, resolve };
}

async function mounted(hub: SingleProcessHub): Promise<void> {
  for (let step = 0; step < 200 && hub.episodes === null; step += 1) await Promise.resolve();
  expect(hub.episodes).not.toBeNull();
}

async function removeTree(target: string): Promise<void> {
  if (!(await exists(target))) return;
  const entries = await readdir(target, { withFileTypes: true });
  for (const entry of entries) {
    const child = `${target}/${entry.name}`;
    if (entry.isDirectory()) {
      await removeTree(child);
    } else {
      await unlink(child);
    }
  }
  await rmdir(target);
}

function memoryDb(): { readonly db: LeaseDb; readonly closes: () => number } {
  const raw = openStore(":memory:");
  let closeCount = 0;
  const connection = {
    exec: (sql: string) => raw.exec(sql),
    prepare: (sql: string) => raw.prepare(sql),
    get isTransaction() {
      return raw.isTransaction;
    },
    close: () => {
      closeCount += 1;
      raw.close();
    },
  };
  const db: LeaseDb = { path: ":memory:", connection, close: () => connection.close() };
  connection.exec(FACTORY_REGISTRY_SCHEMA);
  migrateFactoryRegistry(db);
  connection.exec(FOREMAN_ARCHIVE_SCHEMA);
  migrateForemanArchive(db);
  return { db, closes: () => closeCount };
}

interface FakeBrain {
  readonly port: ExternalBrainPort;
  readonly opened: () => number;
  readonly closed: () => number;
  readonly cancelled: () => number;
  readonly turnStarted: () => number;
  readonly openCalls: () => readonly ExternalBrainOpenRequest[];
  readonly prompts: () => readonly string[];
  readonly steerPrompts: () => readonly string[];
  readonly finishTurn: () => void;
}

function fakeBrain(options: {
  readonly failFirstOpen?: boolean;
  readonly pendingTurn?: boolean;
  readonly cancellable?: boolean;
  readonly reply?: string;
  readonly compactReply?: string;
  readonly replies?: readonly string[];
  readonly frames?: readonly ExternalBrainFrame[];
  readonly openFailure?: { readonly code: ExternalBrainRefusalCode; readonly message: string };
  readonly catalog?: ExternalBrainModelCatalog;
  readonly advertised?: readonly ExternalBrainModel[];
  readonly current?: ExternalBrainModel | null;
  readonly pendingChiefTurn?: boolean;
  readonly steer?: ExternalBrainResult<{ readonly sent: boolean }>;
  readonly omitSteer?: boolean;
  readonly resumeToken?: string | null;
  readonly throwResumeToken?: boolean;
  readonly holdOpen?: () => Promise<void>;
  readonly refusalTurns?: readonly {
    readonly turn: number;
    readonly code: ExternalBrainRefusalCode;
    readonly message: string;
    readonly retryable?: boolean;
    readonly promptDispatched?: boolean;
  }[];
} = {}): FakeBrain & { readonly finishTurn: () => void } {
  let opened = 0;
  let closed = 0;
  let cancelled = 0;
  let attempts = 0;
  let started = 0;
  let turnIndex = 0;
  let finish: () => void = () => {};
  const openCalls: ExternalBrainOpenRequest[] = [];
  const prompts: string[] = [];
  const steerPrompts: string[] = [];
  const catalog = options.catalog;
  const advertised = options.advertised;
  const current = options.current;
  const port: ExternalBrainPort = {
    discover: async () => ({ ok: true, value: [TARGET] }),
    probe: async () => ({ ok: true, value: undefined }),
    ...(catalog === undefined ? {} : { listModels: async () => ({ ok: true, value: catalog }) }),
    async openSession(request: ExternalBrainOpenRequest): Promise<ExternalBrainResult<ExternalBrainSession>> {
      attempts += 1;
      openCalls.push(request);
      if (options.failFirstOpen === true && attempts === 1) {
        throw new Error("fixture open failure");
      }
      if (options.openFailure !== undefined) {
        return { ok: false, code: options.openFailure.code, message: options.openFailure.message };
      }
      opened += 1;
      if (options.holdOpen !== undefined) await options.holdOpen();
      const chiefSession = request.cwd === "/fixture/chief";
      const session: ExternalBrainSession = {
        pgid: null,
        async turn(prompt, onFrame, signal): Promise<ExternalBrainResult<void>> {
          started += 1;
          prompts.push(prompt);
          const replyIndex = turnIndex;
          turnIndex += 1;
          const refusal = options.refusalTurns?.find((item) => item.turn === replyIndex + 1);
          if (refusal !== undefined) {
            return {
              ok: false,
              code: refusal.code,
              message: refusal.message,
              ...(refusal.retryable !== undefined ? { retryable: refusal.retryable } : {}),
              ...(refusal.promptDispatched !== undefined
                ? { promptDispatched: refusal.promptDispatched }
                : {}),
            };
          }
          const compaction = prompt.includes("Summarize the previous handoff header");
          const reply =
            compaction && options.compactReply !== undefined
              ? options.compactReply
              : options.replies === undefined
                ? options.reply
                : options.replies[replyIndex];
          if (reply !== undefined) onFrame({ kind: "text", text: reply });
          for (const frame of options.frames ?? []) onFrame(frame);
          const blocksTurn =
            options.pendingTurn === true || (options.pendingChiefTurn === true && chiefSession);
          if (blocksTurn) {
            const gate = deferred<void>();
            finish = () => gate.resolve();
            if (options.cancellable === true) {
              const aborted = new Promise<void>((resolve) => {
                if (signal?.aborted === true) resolve();
                else signal?.addEventListener("abort", () => resolve(), { once: true });
              });
              await Promise.race([gate.promise, aborted]);
              if (signal?.aborted === true) return { ok: false, code: "CANCELLED", message: "turn aborted" };
              await gate.promise;
            } else {
              await gate.promise;
            }
          }
          return { ok: true, value: undefined };
        },
        cancel() {
          cancelled += 1;
        },
        async close() {
          closed += 1;
          return { pgid: null, treeState: "gone" };
        },
        ...(advertised === undefined ? {} : { advertisedModels: async () => ({ ok: true, value: advertised }) }),
        ...(current === undefined ? {} : { currentModel: async () => ({ ok: true, value: current }) }),
        ...(options.omitSteer === true
          ? {}
          : {
              async steer(steerPrompt: string): Promise<ExternalBrainResult<{ readonly sent: boolean }>> {
                steerPrompts.push(steerPrompt);
                return options.steer ?? { ok: true, value: { sent: true } };
              },
            }),
        ...(options.throwResumeToken === true
          ? {
              resumeToken: (): string | null => {
                throw new Error("fixture resumeToken failure");
              },
            }
          : options.resumeToken === undefined
            ? {}
            : { resumeToken: () => options.resumeToken ?? null }),
      };
      return { ok: true, value: session };
    },
  };
  return {
    port,
    opened: () => opened,
    closed: () => closed,
    cancelled: () => cancelled,
    turnStarted: () => started,
    openCalls: () => openCalls,
    prompts: () => prompts,
    steerPrompts: () => steerPrompts,
    finishTurn: () => finish(),
  };
}

type HubOptions = NonNullable<Parameters<typeof createHub>[0]>;

function hubOn(db: LeaseDb, options: HubOptions = {}) {
  return createSingleProcessHub({
    openDb: async () => db,
    brain: fakeBrain().port,
    target: TARGET,
    ...options,
  });
}

async function mountedHubOn(db: LeaseDb, options: HubOptions = {}) {
  const hub = hubOn(db, options);
  await mounted(hub);
  return hub;
}

async function repoHub(db: LeaseDb, options: HubOptions = {}) {
  const hub = await mountedHubOn(db, options);
  await hub.attachRepo("/fixture/repo");
  return hub;
}

function holdOn(db: LeaseDb, options: HubOptions = {}): () => void {
  return holdSingleProcessHub({ openDb: async () => db, brain: fakeBrain().port, target: TARGET, ...options });
}

function eventCoreHub(db: LeaseDb, options: HubOptions = {}) {
  return createHub({
    openDb: async () => db,
    brain: fakeBrain().port,
    target: TARGET,
    chiefCwd: "/fixture/chief",
    hcEvents: null,
    outboxIngest: null,
    inboxPollMs: 10,
    outboxPollMs: 10,
    readinessWait: async () => {},
    ...options,
  });
}

function gateOn(
  db: LeaseDb,
  now: () => number,
  options: { readonly cooldownMs?: number; readonly batchWindowMs?: number } = {},
) {
  return createAttentionGate({
    getDb: () => db,
    cooldownMs: options.cooldownMs ?? 0,
    batchWindowMs: options.batchWindowMs ?? 0,
    now,
  });
}

async function mindHub(
  db: LeaseDb,
  handle: MindcoreHandlePort,
  options: HubOptions = {},
) {
  const hub = createSingleProcessHub({
    openDb: async () => db,
    brain: fakeBrain({ reply: "好的。" }).port,
    target: TARGET,
    dataDir: DATA_DIR,
    mindcore: { openHub: async () => ({ ok: true, value: fakeMindcoreClient({ handle }) }) },
    ...options,
  });
  await hub.whenReady();
  return hub;
}

function singleOrcheTerminal(
  labels: () => Record<string, string>,
  options: { readonly address?: string; readonly name?: string } = {},
): FactoryExecOverrides {
  const address = options.address ?? "local/t1";
  const name = options.name ?? "orche-1";
  return {
    listAllHcTerminals: async () => ({
      ok: true,
      value: {
        machines: [{ name: "local", state: "connected" }],
        terminals: [{ address, name, state: "live", status: "working" }],
      },
    }),
    getHcTerminalDetail: async (addr) => ({
      ok: true,
      value: {
        address: addr,
        created_ms: 1,
        finished_ms: null,
        status_ms: null,
        foreground: null,
        labels: labels(),
        keep: true,
        title: name,
      },
    }),
  };
}

test("wakeCellIdFor appends a deterministic short hash and avoids long-prefix collisions", () => {
  const base = `evt-${"a".repeat(120)}`;
  const first = wakeCellIdFor({
    eventId: `${base}-one`,
    dedupeKey: `${base}-one`,
  } as unknown as HubInboxEvent);
  const second = wakeCellIdFor({
    eventId: `${base}-two`,
    dedupeKey: `${base}-two`,
  } as unknown as HubInboxEvent);
  expect(first).not.toBe(second);
  expect(first.length).toBeLessThanOrEqual(80);
  expect(second.length).toBeLessThanOrEqual(80);
  expect(first).toMatch(/^event-[A-Za-z0-9._-]+-[0-9a-f]{8}$/);
  expect(
    wakeCellIdFor({ eventId: `${base}-one`, dedupeKey: "ignored" } as unknown as HubInboxEvent),
  ).toBe(first);

  const sharedPrefix = "e".repeat(90);
  const a = wakeCellIdFor({
    eventId: `${sharedPrefix}1`,
    dedupeKey: "a",
  } as unknown as HubInboxEvent);
  const b = wakeCellIdFor({
    eventId: `${sharedPrefix}2`,
    dedupeKey: "b",
  } as unknown as HubInboxEvent);
  expect(a).not.toBe(b);
});

test("steerActor resolves tracked dispatches by id or address and maps failures to closed codes", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const fake = fakeFactoryExec();
    const hub = await repoHub(shared, {
      factoryExec: fake.port,
      dataDir: DATA_DIR,
      readWorkTemplates: async () => [],
    });
    const outcome = await hub.dispatchIntent(
      FACTORY,
      { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
      dispatchText("c1", "Ship the fix"),
    );
    expect(outcome).toMatchObject({ ok: true, dispatched: true });

    expect(await hub.steerActor("o1/c1/1", "   ")).toEqual({ ok: false, code: "INVALID_INPUT" });
    expect(await hub.steerActor("missing", "focus")).toEqual({ ok: false, code: "WORKER_NOT_FOUND" });
    expect(await hub.steerActor("o1/c1/1", "focus on tests")).toEqual({
      ok: true,
      value: { sent: true },
    });
    expect(
      fake.calls
        .filter((call) => call.method === "sendToWorker")
        .find((call) => (call.args[0] as { readonly text?: string }).text === "focus on tests")?.args[0],
    ).toEqual({
      address: "t7",
      expectedFactoryId: FACTORY,
      expectedDispatchId: "o1/c1/1",
      text: "focus on tests",
      onlyIfStatus: "working",
    });
    expect(await hub.steerActor("t7", "by address")).toEqual({ ok: true, value: { sent: true } });
    await hub.dispose();

    const failing = fakeFactoryExec({
      sendToWorker: async (request) =>
        request.text === "nudge"
          ? { ok: false, code: "WORKER_NOT_FOUND" }
          : { ok: true, value: { sent: true, started: true } },
    });
    const failingHub = await repoHub(shared, {
      factoryExec: failing.port,
      dataDir: DATA_DIR,
      readWorkTemplates: async () => [],
    });
    expect(
      await failingHub.dispatchIntent(
        FACTORY,
        { factoryId: FACTORY, orderId: "o2", cellId: "c2", attemptNo: 1, dispatchId: "o2/c2/1", workerProfile: "omp" },
        dispatchText("c2", "Another task"),
      ),
    ).toMatchObject({ ok: true, dispatched: true });
    expect(await failingHub.steerActor("o2/c2/1", "nudge")).toEqual({
      ok: false,
      code: "WORKER_NOT_FOUND",
    });
    await failingHub.dispose();
  } finally {
    db.close();
  }
});

test("steerChief sends prompts, records refusals, and maps no-session or missing steer to IO_FAILED", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const brain = fakeBrain();
    const hub = hubOn(shared, { brain: brain.port, chiefCwd: "/fixture/chief" });
    await hub.whenReady();
    expect(await hub.steerChief("   ")).toEqual({ ok: false, code: "INVALID_INPUT" });
    expect(await hub.steerChief("focus on tests")).toEqual({ ok: true, value: { sent: true } });
    expect(brain.steerPrompts()).toEqual(["focus on tests"]);
    expect(hub.getLatestRefusal()).toBeNull();
    await hub.dispose();

    const refusingBrain = fakeBrain({
      steer: { ok: false, code: "RATE_LIMITED", message: "slow down", retryable: true, promptDispatched: true },
    });
    const refusingHub = hubOn(shared, { brain: refusingBrain.port, chiefCwd: "/fixture/chief" });
    await refusingHub.whenReady();
    expect(await refusingHub.steerChief("more")).toEqual({ ok: false, code: "IO_FAILED" });
    expect(refusingHub.getLatestRefusal()).toEqual({
      code: "RATE_LIMITED",
      retryable: true,
      promptDispatched: true,
      message: "slow down",
    });
    refusingHub.clearLatestRefusal?.();
    expect(refusingHub.getLatestRefusal()).toBeNull();
    await refusingHub.dispose();

    const noSteerBrain = fakeBrain({ omitSteer: true });
    const noSteerHub = hubOn(shared, { brain: noSteerBrain.port, chiefCwd: "/fixture/chief" });
    await noSteerHub.whenReady();
    expect(await noSteerHub.steerChief("hello")).toEqual({ ok: false, code: "IO_FAILED" });
    await noSteerHub.dispose();

    const failingOpenBrain = fakeBrain({
      openFailure: { code: "HOST_AUTH_UNAVAILABLE", message: "fixture auth" },
    });
    const failingOpenHub = hubOn(shared, { brain: failingOpenBrain.port, chiefCwd: "/fixture/chief" });
    await failingOpenHub.whenReady();
    expect(await failingOpenHub.steerChief("hello")).toEqual({ ok: false, code: "IO_FAILED" });
    await failingOpenHub.dispose();
  } finally {
    db.close();
  }
});

test("concurrent ensureChiefSession callers share one native session open", async () => {
  const { db } = memoryDb();
  const gate = deferred<void>();
  const brain = fakeBrain({ holdOpen: () => gate.promise });
  const hub = hubOn(db, { brain: brain.port, chiefCwd: "/fixture/chief" });
  await hub.whenReady();
  const first = hub.steerChief("first");
  const second = hub.steerChief("second");
  await settle();
  expect(brain.openCalls()).toHaveLength(1);
  gate.resolve();
  expect(await first).toEqual({ ok: true, value: { sent: true } });
  expect(await second).toEqual({ ok: true, value: { sent: true } });
  expect(brain.openCalls()).toHaveLength(1);
  expect(brain.opened()).toBe(1);
  expect([...brain.steerPrompts()].sort()).toEqual(["first", "second"]);
  await hub.dispose();
});

test("a throwing resumeToken or telemetry frame does not fail chief or managed turns", async () => {
  const { db } = memoryDb();
  const original = console.error;
  console.error = () => {};
  try {
    const hostileFrame = {
      kind: "status",
      get detail(): string {
        throw new Error("fixture telemetry frame failure");
      },
    } as unknown as ExternalBrainFrame;
    const chiefBrain = fakeBrain({ reply: "好的", throwResumeToken: true, frames: [hostileFrame] });
    const chiefHub = hubOn(db, { brain: chiefBrain.port, chiefCwd: "/fixture/chief" });
    await chiefHub.whenReady();
    expect((await chiefHub.sendChiefMessage("继续")).status).toBe("admitted");
    const chiefSnapshot = await chiefConversationWith(chiefHub, 2);
    expect(chiefSnapshot).not.toBeNull();
    expect(chiefSnapshot!.entries.map((entry) => entry.role)).toEqual(["human", "foreman"]);
    expect(chiefSnapshot!.entries[1]!.text).toBe("好的");
    expect(chiefSnapshot!.turn.inFlight).toBe(false);
    expect(chiefHub.getLatestRefusal()).toBeNull();
    await chiefHub.dispose();

    let managedFactoryId: FactoryId = FACTORY;
    const { db: managedDb } = memoryDb();
    const fake = fakeFactoryExec(singleOrcheTerminal(() => ({ factory_id: managedFactoryId, session_role: "orche" })));
    const brain = fakeBrain({
      frames: [{ kind: "status", status: "working", detail: "thinking" }],
      reply: "done",
      throwResumeToken: true,
    });
    const hub = await mountedHubOn(managedDb, { brain: brain.port, factoryExec: fake.port });
    const created = await hub.createFactory("Resume token failure");
    expect(created).not.toBeNull();
    managedFactoryId = created!.id;
    expect((await hub.sendMessage(managedFactoryId, "go")).status).toBe("admitted");
    const snapshot = await conversationWith(hub, managedFactoryId, 2);
    expect(snapshot).not.toBeNull();
    expect(snapshot!.entries.map((entry) => entry.role)).toEqual(["human", "foreman"]);
    expect(snapshot!.entries[1]!.text).toBe("done");
    await hub.dispose();
  } finally {
    console.error = original;
  }
});

test("chief turn refusals populate the latest refusal notice and successful turns do not clear it", async () => {
  const { db } = memoryDb();
  const original = console.error;
  console.error = () => {};
  try {
    const brain = fakeBrain({
      reply: "好的",
      refusalTurns: [
        { turn: 1, code: "RATE_LIMITED", message: "rate limited", retryable: true, promptDispatched: false },
      ],
    });
    const hub = hubOn(db, { brain: brain.port, chiefCwd: "/fixture/chief" });
    await hub.whenReady();
    expect(hub.getLatestRefusal()).toBeNull();
    expect((await hub.sendChiefMessage("第一句")).status).toBe("admitted");
    const failed = await chiefConversationWith(hub, 2);
    expect(failed?.entries.map((entry) => entry.role)).toEqual(["human", "turn-failed"]);
    expect(hub.getLatestRefusal()).toEqual({
      code: "RATE_LIMITED",
      retryable: true,
      promptDispatched: false,
      message: "rate limited",
    });

    expect((await hub.sendChiefMessage("第二句")).status).toBe("admitted");
    const succeeded = await chiefConversationWith(hub, 4);
    expect(succeeded?.entries.map((entry) => entry.role)).toEqual([
      "human",
      "turn-failed",
      "human",
      "foreman",
    ]);
    expect(hub.getLatestRefusal()).toEqual({
      code: "RATE_LIMITED",
      retryable: true,
      promptDispatched: false,
      message: "rate limited",
    });
    hub.clearLatestRefusal();
    expect(hub.getLatestRefusal()).toBeNull();
    await hub.dispose();
  } finally {
    console.error = original;
  }
});

test("scene snapshot projects real actor wire telemetry with honest nulls and omits absent values", async () => {
  const { db } = memoryDb();
  const frames: readonly ExternalBrainFrame[] = [
    { kind: "status", status: "running", detail: "reading files" },
    { kind: "tool_call", callId: "call-1", name: "read" },
    { kind: "tool_call_update", callId: "call-1", status: "completed", exitCode: 0 },
    {
      kind: "status",
      status: "completed",
      usage: {
        inputTokens: 12,
        outputTokens: 4,
        cacheReadTokens: null,
        cacheWriteTokens: 1,
        reasoningTokens: null,
        costUsd: null,
        contextWindowUsed: 100,
        contextWindowSize: null,
      },
    },
  ];
  let managedFactoryId: FactoryId = FACTORY;
  const fake = fakeFactoryExec({
    listAllHcTerminals: async () => ({
      ok: true,
      value: {
        machines: [{ name: "local", state: "connected" }],
        terminals: [
          { address: "local/t1", name: "orche-1", state: "live", status: "working" },
          { address: "local/t2", name: "other", state: "live", status: "idle" },
        ],
      },
    }),
    getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
      ok: true,
      value: {
        address,
        created_ms: 1,
        finished_ms: null,
        status_ms: null,
        foreground: null,
        labels: address === "local/t1" ? { factory_id: managedFactoryId, session_role: "orche" } : {},
        keep: true,
        title: address === "local/t1" ? "orche-1" : "other",
      },
    }),
  });
  const brain = fakeBrain({ frames, resumeToken: "resume-1", reply: "done" });
  const hub = await mountedHubOn(db, { brain: brain.port, factoryExec: fake.port });
  const created = await hub.createFactory("Telemetry");
  expect(created).not.toBeNull();
  managedFactoryId = created!.id;
  expect((await hub.sendMessage(managedFactoryId, "go")).status).toBe("admitted");
  await conversationWith(hub, managedFactoryId, 2);
  const scene = await hub.getSceneSnapshot?.();
  const managed = scene!.actors.find((actor) => actor.id === "local/t1");
  expect(managed).toMatchObject({
    currentStep: "completed",
    resumeToken: "resume-1",
    usage: {
      inputTokens: 12,
      outputTokens: 4,
      cacheReadTokens: null,
      cacheWriteTokens: 1,
      reasoningTokens: null,
      costUsd: null,
      contextWindowUsed: 100,
      contextWindowSize: null,
    },
    recentToolCalls: [{ id: "call-1", name: "read", status: "completed", exitCode: 0 }],
  });
  const other = scene!.actors.find((actor) => actor.id === "local/t2");
  expect(other).toBeDefined();
  expect("currentStep" in other!).toBe(false);
  expect("recentToolCalls" in other!).toBe(false);
  expect("usage" in other!).toBe(false);
  expect("resumeToken" in other!).toBe(false);
  await hub.dispose();
});

test("scene telemetry bounds recentToolCalls to the last 20 calls", async () => {
  const { db } = memoryDb();
  const frames: ExternalBrainFrame[] = [];
  for (let index = 0; index < 25; index += 1) {
    frames.push({ kind: "tool_call", callId: `call-${index}`, name: `tool-${index}` });
  }
  let managedFactoryId: FactoryId = FACTORY;
  const fake = fakeFactoryExec(singleOrcheTerminal(() => ({ factory_id: managedFactoryId, session_role: "orche" })));
  const brain = fakeBrain({ frames, reply: "done" });
  const hub = await mountedHubOn(db, { brain: brain.port, factoryExec: fake.port });
  const created = await hub.createFactory("Bounded");
  managedFactoryId = created!.id;
  expect((await hub.sendMessage(managedFactoryId, "go")).status).toBe("admitted");
  await conversationWith(hub, managedFactoryId, 2);
  const scene = await hub.getSceneSnapshot?.();
  const calls = scene!.actors.find((actor) => actor.id === "local/t1")?.recentToolCalls ?? [];
  expect(calls).toHaveLength(20);
  expect(calls[0]?.id).toBe("call-5");
  expect(calls[19]?.id).toBe("call-24");
  await hub.dispose();
});

test("mounting without an explicit target is refused", () => {
  expect(() => createSingleProcessHub({ openDb: async () => null })).toThrow("SINGLE_PROCESS_HUB_TARGET_REQUIRED");
  expect(() => holdSingleProcessHub({ openDb: async () => null })).toThrow("SINGLE_PROCESS_HUB_TARGET_REQUIRED");
});

test("a null database leaves the hub inert and keeps the injected reasoner", async () => {
  const reasoner: MindcoreReasoner = {
    async reason(request) {
      return { ok: true, value: request.kind };
    },
  };
  const hub = createSingleProcessHub({ openDb: async () => null, reasoner, target: TARGET });
  await hub.resume();
  await hub.drain();
  await hub.resume();
  await hub.dispose();
  await hub.dispose();

  await hub.whenReady();
  expect(hub.episodes).toBeNull();
  expect(hub.activeWork()).toBe(0);
  expect(hub.turnActive()).toBe(false);
  expect(await hub.createFactory("Fixture")).toBeNull();
  expect(hub.store.listFactories()).toEqual([]);
  expect(hub.listFactories()).toEqual([]);
  expect(hub.reasoner).toBe(reasoner);
  expect(hub.listAlarms()).toEqual([]);
  expect(hub.acknowledgeAlarm("alarm-missing")).toBe(false);
  expect(await hub.readConversation(FACTORY)).toBeNull();
  expect(await hub.sendMessage(FACTORY, "hello")).toEqual({ status: "refused", reason: "unavailable" });
  await hub.cancelTurn(FACTORY);
  await hub.prepareFactory(FACTORY);
  expect(await hub.listModels()).toMatchObject({ ok: false, code: "UNSUPPORTED" });
  expect(await hub.advertisedModels(FACTORY)).toMatchObject({ ok: false, code: "UNSUPPORTED" });
  expect(await hub.currentModel(FACTORY)).toMatchObject({ ok: false, code: "UNSUPPORTED" });
  expect(await reasoner.reason({ kind: "pure_reasoning", input: { prompt: "x" } })).toEqual({
    ok: true,
    value: "pure_reasoning",
  });
  expect(await reasoner.reason({ kind: "structured_shot", input: 1 })).toEqual({
    ok: true,
    value: "structured_shot",
  });
  expect(createSingleProcessHub({ openDb: async () => null, target: TARGET }).reasoner).toBeNull();
});

test("whenReady settles for both mounts and createFactory refuses an unmounted hub", async () => {
  const inert = createSingleProcessHub({ openDb: async () => null, target: TARGET });
  await inert.whenReady();
  expect(await inert.createFactory("Fixture")).toBeNull();
  expect(inert.listFactories()).toEqual([]);
  await inert.dispose();

  const original = console.error;
  console.error = () => {};
  try {
    const rejected = createSingleProcessHub({
      openDb: () => Promise.reject(new Error("open refused")),
      target: TARGET,
    });
    await rejected.whenReady();
    expect(await rejected.createFactory("Fixture")).toBeNull();
    expect(rejected.listFactories()).toEqual([]);
    await rejected.dispose();
  } finally {
    console.error = original;
  }

  const { db } = memoryDb();
  const mountedHub = hubOn(db);
  await mountedHub.whenReady();
  expect(await mountedHub.createFactory("Fixture")).not.toBeNull();
  expect(mountedHub.listFactories()).toHaveLength(1);
  await mountedHub.dispose();
});

test("a completed human turn emits foreman.turn and clears turnActive", async () => {
  const { db } = memoryDb();
  const brain = fakeBrain({ pendingTurn: true });
  const hub = await mountedHubOn(db, { brain: brain.port });
  const created = await hub.createFactory("Fixture");
  expect(created).not.toBeNull();
  const id = created!.id;
  const settled: { readonly factoryId: string; readonly status: string }[] = [];
  hub.bus.on("foreman.turn", (event) => settled.push({ factoryId: event.factoryId, status: event.status }));
  expect(hub.turnActive()).toBe(false);

  expect((await hub.sendMessage(id, "hello")).status).toBe("admitted");
  await waitFor(() => brain.turnStarted() === 1);
  expect(hub.turnActive()).toBe(true);
  brain.finishTurn();
  await waitFor(() => settled.length === 1);

  expect(settled).toEqual([{ factoryId: id, status: "completed" }]);
  expect(hub.turnActive()).toBe(false);
  await hub.dispose();
});

test("a database mounts store, bus and episode service over the injected brain", async () => {
  const { db } = memoryDb();
  const brain = fakeBrain();
  const hub = await mountedHubOn(db, { brain: brain.port });

  hub.store.putFactory({ id: FACTORY, name: "Fixture", charterPath: null, runState: "running" });
  expect(hub.store.listFactories().map((factory) => factory.id)).toEqual([FACTORY]);
  const seen: string[] = [];
  hub.bus.onAny((event) => seen.push(event.type));
  expect(await hub.episodes!.wake({ factoryId: FACTORY, cellId: cellId("cell-1"), event: "cell.ready" })).toEqual({
    status: "sealed",
  });
  expect(seen).toEqual(["foreman.episode"]);
  expect(brain.opened()).toBe(1);
  await hub.dispose();
});

test("activeWork counts an in-flight wake and drain stops new work", async () => {
  const { db } = memoryDb();
  const brain = fakeBrain({ pendingTurn: true });
  const hub = await mountedHubOn(db, { brain: brain.port });
  expect(hub.activeWork()).toBe(0);

  const wake = hub.episodes!.wake({ factoryId: FACTORY, cellId: cellId("cell-1"), event: "cell.ready" });
  for (let step = 0; step < 200 && brain.turnStarted() === 0; step += 1) await Promise.resolve();
  expect(brain.turnStarted()).toBe(1);
  expect(hub.activeWork()).toBeGreaterThan(0);

  brain.finishTurn();
  expect(await wake).toEqual({ status: "sealed" });
  expect(hub.activeWork()).toBe(0);

  const beforeDrain = hub.episodes;
  await hub.resume();
  expect(hub.episodes).toBe(beforeDrain);

  await hub.drain();
  expect(
    await hub.episodes!.wake({ factoryId: FACTORY, cellId: cellId("cell-2"), event: "cell.ready" }),
  ).toEqual({ status: "unsuccessful", reason: "hub-stopping" });
  expect(await hub.episodes!.turn!({ factoryId: FACTORY, turnId: "turn-1", text: "hello" })).toEqual({
    status: "refused",
    reason: "hub-stopping",
  });

  await hub.resume();
  expect(hub.episodes).not.toBe(beforeDrain);
  const wakeAfterResume = hub.episodes!.wake({ factoryId: FACTORY, cellId: cellId("cell-3"), event: "cell.ready" });
  for (let step = 0; step < 200 && brain.turnStarted() === 1; step += 1) await Promise.resolve();
  expect(brain.turnStarted()).toBe(2);
  brain.finishTurn();
  expect(await wakeAfterResume).toEqual({ status: "sealed" });
  await hub.dispose();
});

test("a failing factory task and a throwing bus subscriber stay isolated", async () => {
  const { db } = memoryDb();
  const brain = fakeBrain({ failFirstOpen: true });
  const hub = await mountedHubOn(db, { brain: brain.port });

  const original = console.error;
  const errors: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    errors.push(args);
  };
  try {
    hub.bus.onAny(() => {
      throw new Error("fixture subscriber failure");
    });
    const delivered: string[] = [];
    hub.bus.onAny((event) => delivered.push(event.type));
    const [bad, good] = await Promise.all([
      hub.episodes!.wake({ factoryId: FACTORY, cellId: cellId("cell-1"), event: "cell.ready" }),
      hub.episodes!.wake({ factoryId: OTHER_FACTORY, cellId: cellId("cell-2"), event: "cell.ready" }),
    ]);
    expect(bad).toEqual({ status: "refused", reason: "unavailable" });
    expect(good).toEqual({ status: "sealed" });
    expect(delivered.filter((type) => type === "foreman.episode")).toEqual(["foreman.episode", "foreman.episode"]);
    expect(delivered).toContain("foreman.alarm");
    expect(errors.length).toBeGreaterThan(0);
  } finally {
    console.error = original;
  }
  await hub.dispose();
});

test("dispose is idempotent and closes the brain and store exactly once", async () => {
  const { db, closes } = memoryDb();
  let brainCloses = 0;
  const brain = fakeBrain();
  const hub = await mountedHubOn(db, {
    brain: brain.port,
    closeBrain: async () => {
      brainCloses += 1;
    },
  });

  await Promise.all([hub.dispose(), hub.dispose()]);
  await hub.dispose();
  const disposedEpisodes = hub.episodes;
  await hub.resume();
  expect(hub.episodes).toBe(disposedEpisodes);
  expect(brainCloses).toBe(1);
  expect(closes()).toBe(1);
});

test("currentSingleProcessHub exposes the held runtime until teardown", async () => {
  expect(currentSingleProcessHub()).toBeNull();
  const { db } = memoryDb();
  const release = holdOn(db);
  await settle();
  const runtime = currentSingleProcessHub();
  expect(runtime).not.toBeNull();
  expect(runtime?.episodes).not.toBeNull();
  await hubActivity().drain();
  expect(
    await currentSingleProcessHub()!.episodes!.wake({
      factoryId: FACTORY,
      cellId: cellId("cell-1"),
      event: "cell.ready",
    }),
  ).toEqual({ status: "unsuccessful", reason: "hub-stopping" });
  await hubActivity().resume();
  expect(currentSingleProcessHub()).toBe(runtime);
  const wake = await currentSingleProcessHub()!.episodes!.wake({
    factoryId: FACTORY,
    cellId: cellId("cell-2"),
    event: "cell.ready",
  });
  expect(wake).toEqual({ status: "sealed" });
  release();
  await settle();
  expect(currentSingleProcessHub()).toBeNull();
  await hubActivity().resume();
});

test("overlapping holders aggregate activity and the latest live holder is current", async () => {
  expect(currentSingleProcessHub()).toBeNull();
  const first = memoryDb();
  const brainA = fakeBrain({ pendingTurn: true, cancellable: true });
  const releaseA = holdOn(first.db, { brain: brainA.port });
  await settle();
  const hubA = currentSingleProcessHub();
  expect(hubA).not.toBeNull();
  expect((await hubA!.sendMessage(FACTORY, "first")).status).toBe("admitted");
  await waitFor(() => brainA.turnStarted() === 1);
  expect(hubActivity().activeWork()).toBe(1);

  const second = memoryDb();
  const brainB = fakeBrain({ pendingTurn: true, cancellable: true });
  const releaseB = holdOn(second.db, { brain: brainB.port });
  await settle();
  const hubB = currentSingleProcessHub();
  expect(hubB).not.toBeNull();
  expect(hubB).not.toBe(hubA);
  expect((await hubB!.sendMessage(FACTORY, "second")).status).toBe("admitted");
  await waitFor(() => brainB.turnStarted() === 1);
  expect(hubActivity().activeWork()).toBe(2);

  releaseB();
  await settle();
  expect(currentSingleProcessHub()).toBe(hubA);
  expect(hubActivity().activeWork()).toBe(1);

  await hubActivity().drain();
  expect(await hubA!.sendMessage(FACTORY, "after drain")).toEqual({ status: "refused", reason: "hub-stopping" });
  releaseA();
  await settle();
  expect(currentSingleProcessHub()).toBeNull();
  expect(hubActivity().activeWork()).toBe(0);
});

test("the holder disposes a mounted runtime on teardown and closes a late handle at once", async () => {
  const first = memoryDb();
  const firstBrain = fakeBrain();
  let firstBrainCloses = 0;
  const releaseMounted = holdOn(first.db, {
    brain: firstBrain.port,
    closeBrain: async () => {
      firstBrainCloses += 1;
    },
  });
  await settle();
  expect(first.closes()).toBe(0);
  releaseMounted();
  await settle();
  expect(first.closes()).toBe(1);
  expect(firstBrainCloses).toBe(1);

  const late = memoryDb();
  const gate = deferred<LeaseDb | null>();
  const releaseLate = holdSingleProcessHub({
    openDb: () => gate.promise,
    brain: fakeBrain().port,
    target: TARGET,
  });
  releaseLate();
  gate.resolve(late.db);
  await settle();
  expect(late.closes()).toBe(1);
});

test("a rejected open is reported redacted and hubActivity stays inert", async () => {
  const secret = `sk-${"R".repeat(24)}`;
  const cause = new Error(`store open refused ${secret}`);
  const original = console.error;
  const errors: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    errors.push(args);
  };
  try {
    const release = holdSingleProcessHub({ openDb: () => Promise.reject(cause), target: TARGET });
    await settle();
    release();
    await settle();
    const output = errors.map((args) => args.map((arg) => String(arg)).join(" ")).join("\n");
    expect(output).toContain("store open refused");
    expect(output).toContain("[redacted]");
    expect(output).not.toContain(secret);
  } finally {
    console.error = original;
  }
  expect(hubActivity().activeWork()).toBe(0);
  await hubActivity().drain();
  await hubActivity().resume();
});

test("failed store, brain and mount logs redact secret-shaped causes", async () => {
  const secret = `sk-${"L".repeat(24)}`;
  const original = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    const releaseOpen = holdSingleProcessHub({
      openDb: () => Promise.reject(new Error(`store open refused ${secret}`)),
      target: TARGET,
    });
    await settle();
    releaseOpen();
    await settle();

    const brainDb = memoryDb();
    const originalOpen = AgentsHub.open;
    AgentsHub.open = async () => {
      throw new Error(`brain open refused ${secret}`);
    };
    try {
      const releaseBrain = holdSingleProcessHub({ openDb: async () => brainDb.db, target: TARGET });
      await settle();
      releaseBrain();
      await settle();
    } finally {
      AgentsHub.open = originalOpen;
    }

    const mountDb: LeaseDb = {
      path: ":memory:",
      connection: {
        exec: () => {},
        prepare: () => {
          throw new Error(`mount refused ${secret}`);
        },
        get isTransaction() {
          return false;
        },
        close: () => {},
      },
      close: () => {},
    };
    const releaseMount = holdOn(mountDb);
    await settle();
    releaseMount();
    await settle();
  } finally {
    console.error = original;
  }
  const output = logged.join("\n");
  expect(output).toContain("SINGLE_PROCESS_HUB_OPEN_FAILED");
  expect(output).toContain("SINGLE_PROCESS_HUB_BRAIN_FAILED");
  expect(output).toContain("SINGLE_PROCESS_HUB_MOUNT_FAILED");
  expect(output).toContain("[redacted]");
  expect(output).not.toContain(secret);
});

test("streamed episode frames reach the bus and a failed status stays info-only", async () => {
  const { db } = memoryDb();
  const frames: readonly ExternalBrainFrame[] = [
    { kind: "text", text: "answer" },
    { kind: "thought", text: "thinking" },
    { kind: "tool_call", callId: "call-1", name: "read" },
    { kind: "tool_call_update", callId: "call-1", status: "completed" },
    { kind: "status", status: "failed" },
  ];
  const brain = fakeBrain({ frames });
  const hub = await mountedHubOn(db, { brain: brain.port });
  const created = await hub.createFactory("Fixture");
  expect(created).not.toBeNull();
  const factoryIdValue = created!.id;
  const seen: { readonly factoryId: string; readonly frame: ExternalBrainFrame }[] = [];
  hub.bus.on("foreman.frame", (event) => seen.push({ factoryId: event.factoryId, frame: event.frame }));
  const alarmIds: string[] = [];
  hub.bus.on("foreman.alarm", (event) => alarmIds.push(event.alarm.alarmId));

  expect((await hub.sendMessage(factoryIdValue, "hi")).status).toBe("admitted");
  await waitFor(() => seen.length === frames.length);
  expect(seen).toEqual(frames.map((frame) => ({ factoryId: factoryIdValue, frame })));
  expect(alarmIds).toEqual([]);
  expect(hub.listAlarms()).toEqual([]);
  const snapshot = await conversationWith(hub, factoryIdValue, 2);
  expect(snapshot?.entries.map((entry) => entry.role)).toEqual(["human", "foreman"]);
  expect(snapshot?.entries[1]?.text).toBe("answer");
  expect(snapshot?.turn.inFlight).toBe(false);
  await hub.dispose();
});

test("episode alarms persist, reach the bus and acknowledge once with redacted reasons", async () => {
  const { db } = memoryDb();
  const secret = `sk-${"S".repeat(24)}`;
  const brain = fakeBrain({
    openFailure: { code: "HOST_AUTH_UNAVAILABLE", message: `credential refused ${secret}` },
  });
  const hub = await mountedHubOn(db, { brain: brain.port });
  const alarms: ForemanAlarm[] = [];
  hub.bus.on("foreman.alarm", (event) => alarms.push(event.alarm));
  const original = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    expect((await hub.sendMessage(FACTORY, "hello")).status).toBe("admitted");
    await waitFor(() => hub.listAlarms().length > 0);
  } finally {
    console.error = original;
  }

  const listed = hub.listAlarms();
  expect(listed).toHaveLength(1);
  const alarm = listed[0]!;
  expect(alarm.factoryId).toBe(FACTORY);
  expect(alarm.reason).toContain("resident open failed");
  expect(alarm.reason).toContain("[redacted]");
  expect(alarm.reason).not.toContain(secret);
  expect(alarm.acknowledgedAt).toBeNull();
  expect(alarms).toEqual([alarm]);
  const rows = db.connection
    .prepare("SELECT reason FROM foreman_alarms")
    .all() as unknown as { readonly reason: string }[];
  expect(rows).toEqual([{ reason: alarm.reason }]);
  expect(logged.some((line) => line.includes("foreman alarm"))).toBe(true);
  expect(logged.some((line) => line.includes("[redacted]"))).toBe(true);
  expect(logged.some((line) => line.includes(secret))).toBe(false);

  expect(hub.acknowledgeAlarm(alarm.alarmId)).toBe(true);
  expect(hub.acknowledgeAlarm(alarm.alarmId)).toBe(false);
  const after = hub.listAlarms();
  expect(after[0]?.acknowledgedAt).not.toBeNull();
  expect(after.filter((item) => item.acknowledgedAt === null)).toEqual([]);
  await hub.dispose();
});

test("sessionRequest cwd and model reach the brain openSession call", async () => {
  const { db } = memoryDb();
  const brain = fakeBrain();
  const request = {
    cwd: "/data/factories/factory-1/workspace",
    model: { provider: "anthropic", modelId: "claude-x" },
  };
  const requested: FactoryId[] = [];
  const hub = await mountedHubOn(db, {
    brain: brain.port,
    sessionRequest: (id) => {
      requested.push(id);
      return request;
    },
  });
  expect((await hub.sendMessage(FACTORY, "hi")).status).toBe("admitted");
  await waitFor(() => brain.openCalls().length === 1);
  expect(requested).toEqual([FACTORY]);
  expect(brain.openCalls()[0]).toEqual({ target: TARGET, ...request });
  await hub.dispose();
});

test("listModels delegates to the port and reports UNSUPPORTED without it", async () => {
  const { db } = memoryDb();
  const catalog: ExternalBrainModelCatalog = {
    providers: [
      {
        id: "anthropic",
        kind: "real",
        isDefault: true,
        models: [{ modelId: "claude-x", isDefault: true, capabilities: ["text"], reasoningEfforts: ["high"] }],
      },
    ],
    defaultProvider: "anthropic",
    defaultModel: "claude-x",
    customizable: true,
    source: "fixture",
  };
  const brain = fakeBrain({ catalog });
  const hub = await mountedHubOn(db, { brain: brain.port });
  expect(await hub.listModels()).toEqual({ ok: true, value: catalog });
  await hub.dispose();

  const plain = await mountedHubOn(memoryDb().db);
  expect(await plain.listModels()).toMatchObject({ ok: false, code: "UNSUPPORTED" });
  await plain.dispose();
});

test("advertisedModels and currentModel delegate through the open session and refuse without one", async () => {
  const model: ExternalBrainModel = {
    modelId: "claude-x",
    isDefault: true,
    capabilities: ["text"],
    reasoningEfforts: ["high"],
  };
  const { db } = memoryDb();
  const brain = fakeBrain({ reply: "ok", advertised: [model], current: model });
  const hub = await mountedHubOn(db, { brain: brain.port });

  expect(await hub.advertisedModels(FACTORY)).toMatchObject({ ok: false, code: "UNSUPPORTED" });
  expect(await hub.currentModel(FACTORY)).toMatchObject({ ok: false, code: "UNSUPPORTED" });

  expect((await hub.sendMessage(FACTORY, "hi")).status).toBe("admitted");
  await conversationWith(hub, FACTORY, 2);
  expect(await hub.advertisedModels(FACTORY)).toEqual({ ok: true, value: [model] });
  expect(await hub.currentModel(FACTORY)).toEqual({ ok: true, value: model });
  await hub.dispose();

  const { db: plainDb } = memoryDb();
  const plain = await mountedHubOn(plainDb, { brain: fakeBrain({ reply: "ok" }).port });
  expect((await plain.sendMessage(FACTORY, "hi")).status).toBe("admitted");
  await conversationWith(plain, FACTORY, 2);
  expect(await plain.advertisedModels(FACTORY)).toMatchObject({ ok: false, code: "UNSUPPORTED" });
  expect(await plain.currentModel(FACTORY)).toMatchObject({ ok: false, code: "UNSUPPORTED" });
  await plain.dispose();
});

test("factory operations create directories, persist and project the conversation", async () => {
  const { db } = memoryDb();
  const brain = fakeBrain({ reply: "hello back" });
  const made: { readonly path: string; readonly options: { readonly recursive: boolean } }[] = [];
  const hub = await mountedHubOn(db, {
    brain: brain.port,
    pathsFor: (id) => (id === "null-path" ? null : factoryPaths("/data", id)),
    mkdir: async (path, options) => {
      made.push({ path, options });
    },
  });

  expect(await hub.createFactory("   ")).toBeNull();
  expect(await hub.createFactory("a".repeat(81))).toBeNull();
  expect(made).toEqual([]);
  expect(hub.listFactories()).toEqual([]);

  const created = await hub.createFactory("  Fixture  ");
  expect(created).not.toBeNull();
  expect(created?.name).toBe("Fixture");
  expect(created?.runState).toBe("running");
  const id = created!.id;
  expect(made).toEqual([
    { path: `/data/factories/${id}`, options: { recursive: true } },
    { path: `/data/factories/${id}/workspace`, options: { recursive: true } },
    { path: `/data/factories/${id}/mind`, options: { recursive: true } },
  ]);
  expect(hub.listFactories()).toEqual([created]);
  expect(readFactories(db)).toEqual([created]);
  expect(await hub.readConversation(id)).toEqual({
    factoryName: "Fixture",
    entries: [],
    turn: { inFlight: false, humanSequence: null },
  });

  made.length = 0;
  await hub.prepareFactory(factoryId("factory-2"));
  expect(made.map((item) => item.path)).toEqual([
    "/data/factories/factory-2",
    "/data/factories/factory-2/workspace",
    "/data/factories/factory-2/mind",
  ]);
  expect(made.every((item) => item.options.recursive)).toBe(true);
  made.length = 0;
  await hub.prepareFactory(factoryId("null-path"));
  expect(made).toEqual([]);

  expect(await hub.sendMessage(id, "   ")).toEqual({ status: "refused", reason: "unmeasurable" });
  const admitted = await hub.sendMessage(id, "  hi there  ");
  expect(admitted.status).toBe("admitted");
  const snapshot = await conversationWith(hub, id, 2);
  expect(snapshot?.factoryName).toBe("Fixture");
  expect(snapshot?.entries.map((entry) => ({ role: entry.role, text: entry.text }))).toEqual([
    { role: "human", text: "hi there" },
    { role: "foreman", text: "hello back" },
  ]);
  expect(snapshot?.turn.inFlight).toBe(false);
  expect(typeof snapshot?.turn.humanSequence).toBe("number");
  expect(await hub.readConversation(factoryId("missing"))).toBeNull();

  const secretNamed = await hub.createFactory(`sk-${"N".repeat(24)}`);
  expect(secretNamed).not.toBeNull();
  expect((await hub.readConversation(secretNamed!.id))?.factoryName).toBe("[redacted]");

  appendArchiveEntry(db, {
    factoryId: id,
    wakeId: "wake-malformed",
    attempt: 1,
    kind: "reply",
    occurredAt: "not-an-instant",
    text: "x",
  });
  expect(await hub.readConversation(id)).toBeNull();
  await hub.dispose();
});

test("sendMessage refuses busy and duplicate turns and cancelTurn records an aborted outcome", async () => {
  const { db } = memoryDb();
  const brain = fakeBrain({ pendingTurn: true, cancellable: true });
  const hub = await mountedHubOn(db, { brain: brain.port });
  const created = await hub.createFactory("Fixture");
  expect(created).not.toBeNull();
  const id = created!.id;

  const admitted = await hub.sendMessage(id, "first");
  expect(admitted.status).toBe("admitted");
  if (admitted.status !== "admitted") throw new Error("expected admission");
  await waitFor(() => brain.turnStarted() === 1);
  expect(await hub.sendMessage(id, "second")).toEqual({ status: "busy" });
  expect(await hub.episodes!.turn!({ factoryId: id, turnId: admitted.turnId, text: "first" })).toEqual({
    status: "duplicate",
    turnId: admitted.turnId,
    humanSequence: admitted.humanSequence,
  });

  const settled: { readonly factoryId: string; readonly status: string }[] = [];
  hub.bus.on("foreman.turn", (event) => settled.push({ factoryId: event.factoryId, status: event.status }));
  await hub.cancelTurn(id);
  const snapshot = await conversationWith(hub, id, 2);
  expect(snapshot?.entries.map((entry) => entry.role)).toEqual(["human", "turn-failed"]);
  expect(snapshot?.entries[0]?.text).toBe("first");
  expect(snapshot?.turn.inFlight).toBe(false);
  expect(settled).toEqual([{ factoryId: id, status: "cancelled" }]);
  expect(hub.turnActive()).toBe(false);
  await hub.dispose();
});

test("mount, worktree and worker operations pass through the injected factory port", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec();
  const hub = await mountedHubOn(db, { factoryExec: fake.port });
  expect(hub.factoryExec).toBe(fake.port);
  const tables = db.connection
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('foreman_intents', 'foreman_dispatch_base_head') ORDER BY name",
    )
    .all() as unknown as { readonly name: string }[];
  expect(tables.map((row) => row.name)).toEqual(["foreman_dispatch_base_head", "foreman_intents"]);

  expect(await hub.attachRepo("/fixture/repo")).toEqual({ ok: true, value: ATTACHED_REPO });
  expect(hub.listMountedRepos()).toEqual([ATTACHED_REPO]);
  expect(await hub.verifyRepo(REPO_HANDLE)).toEqual({ ok: true, value: ATTACHED_REPO });
  expect(await hub.rehydrateRepos([{ repoHandle: REPO_HANDLE, path: "/fixture/repo" }])).toEqual({
    ok: true,
    value: { results: [] },
  });
  const request: CreateWorktreeRequest = { repoHandle: REPO_HANDLE, factoryId: "f1", cellId: "c1" };
  expect(await hub.createWorktree(request)).toEqual({ ok: true, value: worktreeFor(request) });
  expect(await hub.openWorktree(request)).toEqual({ ok: true, value: worktreeFor(request) });
  expect(await hub.worktreeStatus(WORKTREE_HANDLE)).toEqual({ ok: true, value: { text: "## main" } });
  expect(await hub.diffSummary(WORKTREE_HANDLE, "main")).toEqual({
    ok: true,
    value: { statText: " 1 file changed" },
  });
  expect(await hub.worktreeHead(WORKTREE_HANDLE)).toEqual({ ok: true, value: { head: BASE_HEAD } });
  expect(
    await hub.removeWorktree({
      worktreeHandle: WORKTREE_HANDLE,
      expectIdentity: { dev: 1, ino: 2, birthtimeMs: 3 },
    }),
  ).toEqual({ ok: true, value: { removed: true } });
  expect((await hub.probeHcVersion()).ok).toBe(true);
  expect(await hub.listWorkers({ factoryId: FACTORY })).toMatchObject({ ok: true });
  expect(await hub.readWorker({ address: "t7", expectedFactoryId: FACTORY })).toEqual({
    ok: true,
    value: { text: "worker output" },
  });
  expect(
    await hub.sendToWorker({
      address: "t7",
      expectedFactoryId: FACTORY,
      expectedDispatchId: "o1/c1/1",
      text: "go",
    }),
  ).toEqual({ ok: true, value: { sent: true } });
  expect(
    await hub.killWorker({
      address: "t7",
      expectedFactoryId: FACTORY,
      expectedCellId: "c1",
      expectedDispatchId: "o1/c1/1",
    }),
  ).toEqual({ ok: true, value: { killed: true, state: "finished" } });
  expect(fake.calls.find((call) => call.method === "diffSummary")?.args).toEqual([
    WORKTREE_HANDLE,
    "main",
  ]);

  expect(await hub.detachRepo(REPO_HANDLE)).toEqual({ ok: true, value: { detached: true } });
  expect(hub.listMountedRepos()).toEqual([]);
  await hub.dispose();
});

test("a null factory port refuses operations with IO_FAILED", async () => {
  const hub = createSingleProcessHub({ openDb: async () => null, factoryExec: null, target: TARGET });
  await hub.whenReady();
  expect(await hub.attachRepo("/fixture/repo")).toEqual({ ok: false, code: "IO_FAILED" });
  expect(await hub.probeHcVersion()).toEqual({ ok: false, code: "IO_FAILED" });
  expect(hub.listMountedRepos()).toEqual([]);
  await hub.dispose();
});

test("dispatchIntent records the intent pending before worktree and orchestrator effects and emits foreman.worker", async () => {
  const { db } = memoryDb();
  const intentId = "o1/c1/1:dispatch";
  const observed: {
    readonly step: string;
    readonly status: string | undefined;
    readonly baseHead?: string | undefined;
  }[] = [];
  const statusOf = (): string | undefined => {
    const row = db.connection
      .prepare("SELECT status FROM foreman_intents WHERE intent_id = ?")
      .get(intentId) as unknown as { readonly status?: string } | undefined;
    return row?.status;
  };
  const baseHeadOf = (): string | undefined => {
    const row = db.connection
      .prepare("SELECT base_head FROM foreman_dispatch_base_head WHERE dispatch_id = ?")
      .get("o1/c1/1") as unknown as { readonly base_head?: string } | undefined;
    return row?.base_head;
  };
  const fake = fakeFactoryExec({
    createWorktree: async (request) => {
      observed.push({ step: "createWorktree", status: statusOf() });
      return { ok: true, value: worktreeFor(request) };
    },
    runSession: async (request) => {
      observed.push({ step: "runSession", status: statusOf(), baseHead: baseHeadOf() });
      return { ok: true, value: runSessionOk(request) };
    },
  });
  const hub = await repoHub(db, {
    factoryExec: fake.port,
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });
  const workers: { readonly factoryId: string; readonly worker: WorkerSnapshot }[] = [];
  hub.bus.on("foreman.worker", (event) => workers.push({ factoryId: event.factoryId, worker: event.worker }));
  const alarms: ForemanAlarm[] = [];
  hub.bus.on("foreman.alarm", (event) => alarms.push(event.alarm));

  const outcome = await hub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
    dispatchText("c1", "Add a badge"),
  );

  expect(outcome).toEqual({ ok: true, intentId, dispatched: true, workerAddress: "t7" });
  expect(observed).toEqual([
    { step: "createWorktree", status: "pending" },
    { step: "runSession", status: "pending", baseHead: BASE_HEAD },
  ]);
  expect(fake.calls.map((call) => call.method)).toEqual([
    "attachRepo",
    "createWorktree",
    "worktreeHead",
    "runSession",
    "sendToWorker",
  ]);
  expect(fake.calls.find((call) => call.method === "createWorktree")?.args[0]).toEqual({
    repoHandle: REPO_HANDLE,
    factoryId: FACTORY,
    cellId: "c1",
  });
  const sessionRequest = fake.calls.find((call) => call.method === "runSession")?.args[0] as RunSessionRequest;
  expect(sessionRequest).toEqual({
    repoHandle: REPO_HANDLE,
    worktreeHandle: WORKTREE_HANDLE,
    workerProfile: "omp",
    task: "Add a badge",
    labels: {
      factory_id: FACTORY,
      order_id: "o1",
      cell_id: "c1",
      dispatch_id: "o1/c1/1",
      session_role: "orche",
      attempt_no: "1",
    },
    keep: true,
    mindcoreEnv: {
      MINDCORE_AUTHORITY_ROOT: `${DATA_DIR}/factories/${FACTORY}/mind`,
      MINDCORE_JOURNAL_DIR: `${DATA_DIR}/factories/${FACTORY}/mind/journal`,
      MINDCORE_TENANT: "mstar-factory",
      MINDCORE_MIND_ID: `factory:${FACTORY}`,
      MINDCORE_PRINCIPAL_ID: `factory:${FACTORY}:o1/c1/1`,
    },
  });
  expect(workers).toEqual([
    {
      factoryId: FACTORY,
      worker: {
        address: "t7",
        name: "mf-worker",
        state: "live",
        labels: {
          factory_id: FACTORY,
          order_id: "o1",
          cell_id: "c1",
          dispatch_id: "o1/c1/1",
          session_role: "orche",
          attempt_no: "1",
          owner_app: "mstar-factory",
        },
      },
    },
  ]);
  expect(alarms).toEqual([]);
  expect(hub.listAlarms()).toEqual([]);
  const intents = hub.listIntents(FACTORY);
  expect(intents).toHaveLength(1);
  expect(intents[0]).toMatchObject({
    intentId,
    status: "applied",
    receipt: { ok: true, workerAddress: "t7" },
  });
  await hub.dispose();
});

test("interactive dispatch sends the composed task after the readiness wait and injects mind, team and MCP guidance", async () => {
  const { db } = memoryDb();
  const waitCalls: number[] = [];
  const recallCalls: { readonly query: string; readonly maxBytes?: number }[] = [];
  const factoryMind = fakeMindcoreHandle(`factory:${FACTORY}`, {
    recallContext: async (request) => {
      recallCalls.push(request);
      return {
        ok: true,
        value: {
          records: [
            { recordId: "r1", content: "始终使用 pnpm token=supersecretvalue123 跑测试" },
          ],
          knowledge: [{ entryId: "k1", title: "提交规矩", content: "提交前先跑定向测试" }],
        },
      };
    },
  });
  const fake = fakeFactoryExec();
  const template = {
    id: "team",
    name: "项目团队",
    defaultEngine: "claude",
    roleEngines: { foreman: "codex", pm: "claude", mgr: "opencode", drt: "dsh" },
    leafRoleMode: "inherit-plugin",
  } as const;
  const hub = await repoHub(db, {
    factoryExec: fake.port,
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [template],
    factoryMindFor: () => factoryMind,
    readinessWait: async (ms) => {
      waitCalls.push(ms);
    },
    mcpBinaryPath: "/opt/mind/mstar-factory-mind",
  });

  const outcome = await hub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
    dispatchText("c1", "Add a badge"),
  );

  expect(outcome).toMatchObject({ ok: true, dispatched: true, workerAddress: "t7" });
  // Foreman engine is codex from the template; Codex readiness floor is 10s.
  expect(waitCalls).toEqual([10_000]);
  expect(recallCalls).toHaveLength(1);
  expect(recallCalls[0]?.maxBytes).toBeLessThanOrEqual(2_048);
  const sendCall = fake.calls.find((call) => call.method === "sendToWorker");
  expect(sendCall?.args[0]).toMatchObject({
    address: "t7",
    expectedFactoryId: FACTORY,
    expectedDispatchId: "o1/c1/1",
  });
  const sent = (sendCall?.args[0] as { readonly text: string }).text;
  expect(sent).toContain("Add a badge");
  expect(sent).toContain("## Factory Mindcore 规矩/决策摘要");
  expect(sent).toContain("始终使用 pnpm");
  expect(sent).toContain("[redacted]");
  expect(sent).not.toContain("supersecretvalue123");
  expect(sent).toContain("提交规矩: 提交前先跑定向测试");
  expect(sent).toContain("pm（研发 / session_role=pm）: claude");
  expect(sent).toContain("mgr（管理 / session_role=mgr）: opencode");
  expect(sent).toContain("未设置模型偏好");
  expect(sent).toContain("/opt/mind/mstar-factory-mind mcp");
  expect(sent).toContain("factory_mind_ask");
  expect(sent).toContain("MINDCORE_MIND_ID=factory:factory-1");
  expect(hub.listAlarms()).toEqual([]);
  await hub.dispose();
});

test("interactive dispatch fails, alarms and cleans up when the task send is unconfirmed", async () => {
  const { db } = memoryDb();
  const original = console.error;
  console.error = () => {};
  try {
    const fake = fakeFactoryExec({
      sendToWorker: async () => ({ ok: true, value: { sent: false } }),
    });
    const hub = await repoHub(db, {
      factoryExec: fake.port,
      dataDir: DATA_DIR,
      readWorkTemplates: async () => [],
    });
    const alarms: ForemanAlarm[] = [];
    hub.bus.on("foreman.alarm", (event) => alarms.push(event.alarm));

    const outcome = await hub.dispatchIntent(
      FACTORY,
      { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
      dispatchText("c1", "Unconfirmed delivery"),
    );

    expect(outcome).toEqual({ ok: false, code: "IO_FAILED", intentId: "o1/c1/1:dispatch" });
    expect(fake.calls.map((call) => call.method)).toEqual([
      "attachRepo",
      "createWorktree",
      "worktreeHead",
      "runSession",
      "sendToWorker",
      "killWorker",
      "removeWorktree",
    ]);
    expect(hub.listIntents(FACTORY)).toMatchObject([
      { status: "failed", receipt: { ok: false, code: "IO_FAILED" } },
    ]);
    expect(hub.listAlarms()).toMatchObject([{ factoryId: FACTORY, reason: "IO_FAILED" }]);
    expect(alarms).toEqual(hub.listAlarms());
  } finally {
    console.error = original;
    await db.close();
  }
});

test("template dispatch verifies first_message.sent and skips interactive delivery", async () => {
  const { db } = memoryDb();
  const original = console.error;
  console.error = () => {};
  try {
    const failedFake = fakeFactoryExec({
      runSession: async (request) => ({
        ok: true,
        value: {
          ...runSessionOk(request),
          mode: "template",
          isTemplateRun: true,
          firstMessageSent: false,
        },
      }),
    });
    const failedHub = await repoHub(db, {
      factoryExec: failedFake.port,
      dataDir: DATA_DIR,
      readWorkTemplates: async () => [],
    });
    const failed = await failedHub.dispatchIntent(
      FACTORY,
      { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
      dispatchText("c1", "Template task"),
    );
    expect(failed).toEqual({ ok: false, code: "IO_FAILED", intentId: "o1/c1/1:dispatch" });
    const failedMethods = failedFake.calls.map((call) => call.method);
    expect(failedMethods).not.toContain("sendToWorker");
    expect(failedMethods).toContain("killWorker");
    expect(failedMethods).toContain("removeWorktree");
    expect(failedMethods.indexOf("killWorker")).toBeLessThan(failedMethods.indexOf("removeWorktree"));
    const killCall = failedFake.calls.find((call) => call.method === "killWorker");
    expect(killCall?.args[0]).toMatchObject({
      address: "t7",
      expectedFactoryId: FACTORY,
      expectedCellId: "c1",
      expectedDispatchId: "o1/c1/1",
    });
  } finally {
    console.error = original;
    await db.close();
  }

  const second = memoryDb();
  const okFake = fakeFactoryExec({
    runSession: async (request) => ({
      ok: true,
      value: {
        ...runSessionOk(request),
        mode: "template",
        isTemplateRun: true,
        firstMessageSent: true,
      },
    }),
  });
  const okHub = await repoHub(second.db, {
    factoryExec: okFake.port,
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });
  const okOutcome = await okHub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
    dispatchText("c1", "Template task"),
  );
  expect(okOutcome).toMatchObject({ ok: true, dispatched: true });
  const templateRequest = okFake.calls.find((call) => call.method === "runSession")?.args[0] as RunSessionRequest;
  expect(templateRequest.task).toContain("Template task");
  expect(okFake.calls.some((call) => call.method === "sendToWorker")).toBe(false);
  expect(okFake.calls.some((call) => call.method === "removeWorktree")).toBe(false);
  await okHub.dispose();
});

test("chief reports an honest dispatch failure instead of claiming the work is arranged", async () => {
  const { db } = memoryDb();
  const original = console.error;
  console.error = () => {};
  try {
    const fake = fakeFactoryExec({
      sendToWorker: async () => ({ ok: false, code: "WORKER_NOT_FOUND" }),
    });
    const brain = fakeBrain({ reply: dispatchText("Fixture", "Add a badge") });
    const hub = await repoHub(db, {
      brain: brain.port,
      factoryExec: fake.port,
      intentContext: (_factoryId, ids) => ({ ...ids, workerProfile: "omp" }),
      dataDir: DATA_DIR,
      readWorkTemplates: async () => [],
    });
    const created = await hub.createFactory("Fixture");
    expect(created).not.toBeNull();
    const id = created!.id;

    expect((await hub.sendChiefMessage("给 Fixture 派个活")).status).toBe("admitted");
    await waitFor(() => hub.listAlarms().length === 1);
    const snapshot = await chiefConversationWith(hub, 2);
    expect(snapshot!.entries.map((entry) => entry.role)).toEqual(["human", "foreman"]);
    expect(snapshot!.entries[1]!.text).toBe("派活失败（WORKER_NOT_FOUND），任务未送达。");
    expect(snapshot!.entries[1]!.text).not.toContain("已收到，正在安排");
    expect(hub.listAlarms()).toMatchObject([{ factoryId: id, reason: "WORKER_NOT_FOUND" }]);
  } finally {
    console.error = original;
    await db.close();
  }
});

test("dispatchIntent uses a context worktree request and worker name when provided", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec();
  const hub = await repoHub(db, {
    factoryExec: fake.port,
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });

  const outcome = await hub.dispatchIntent(
    FACTORY,
    {
      factoryId: FACTORY,
      orderId: "o1",
      cellId: "c1",
      attemptNo: "2",
      dispatchId: "o1/c1/2",
      worktreeRequest: { repoHandle: "repo_ctx", baseRef: "main", charterText: "# charter" },
      workerProfile: "codex",
      workerName: "worker-one",
    },
    dispatchText("c1", "Do the task"),
  );

  expect(outcome).toEqual({ ok: true, intentId: "o1/c1/2:dispatch", dispatched: true, workerAddress: "t7" });
  expect(fake.calls.find((call) => call.method === "createWorktree")?.args[0]).toEqual({
    repoHandle: "repo_ctx",
    factoryId: FACTORY,
    cellId: "c1",
    baseRef: "main",
    charterText: "# charter",
  });
  const sessionRequest = fake.calls.find((call) => call.method === "runSession")?.args[0] as RunSessionRequest;
  expect(sessionRequest.repoHandle).toBe("repo_ctx");
  expect(sessionRequest.workerProfile).toBe("codex");
  expect(sessionRequest.name).toBe("worker-one");
  expect(sessionRequest.labels.attempt_no).toBe("2");
  await hub.dispose();
});

test("a refused dispatch records a failed intent, one alarm row and one foreman.alarm event", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec({
    runSession: async () => ({ ok: false, code: "HC_UNAVAILABLE" }),
  });
  const hub = await repoHub(db, {
    factoryExec: fake.port,
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });
  const alarms: ForemanAlarm[] = [];
  const workers: WorkerSnapshot[] = [];
  hub.bus.on("foreman.alarm", (event) => alarms.push(event.alarm));
  hub.bus.on("foreman.worker", (event) => workers.push(event.worker));

  const outcome = await hub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
    dispatchText("c1", "Fail"),
  );

  expect(outcome).toEqual({ ok: false, code: "HC_UNAVAILABLE", intentId: "o1/c1/1:dispatch" });
  const intents = hub.listIntents(FACTORY);
  expect(intents).toHaveLength(1);
  expect(intents[0]).toMatchObject({
    status: "failed",
    receipt: { ok: false, code: "HC_UNAVAILABLE" },
  });
  expect(hub.listAlarms()).toHaveLength(1);
  expect(hub.listAlarms()[0]).toMatchObject({ factoryId: FACTORY, reason: "HC_UNAVAILABLE" });
  expect(alarms).toEqual(hub.listAlarms());
  expect(workers).toEqual([]);
  expect(fake.calls.map((call) => call.method)).toEqual([
    "attachRepo",
    "createWorktree",
    "worktreeHead",
    "runSession",
    "removeWorktree",
  ]);
  const baseRow = db.connection
    .prepare("SELECT base_head FROM foreman_dispatch_base_head WHERE dispatch_id = ?")
    .get("o1/c1/1") as unknown as { readonly base_head?: string } | undefined;
  expect(baseRow?.base_head).toBe(BASE_HEAD);
  await hub.dispose();
});

test("a createWorktree refusal records failed and skips session launch", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec({
    createWorktree: async () => ({ ok: false, code: "GITIGNORE_MISSING_MSTAR" }),
  });
  const hub = await repoHub(db, { factoryExec: fake.port });

  const outcome = await hub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
    dispatchText("c1", "Refuse"),
  );

  expect(outcome).toEqual({
    ok: false,
    code: "GITIGNORE_MISSING_MSTAR",
    intentId: "o1/c1/1:dispatch",
  });
  expect(fake.calls.map((call) => call.method)).toEqual(["attachRepo", "createWorktree"]);
  expect(hub.listIntents(FACTORY)[0]?.status).toBe("failed");
  expect(hub.listAlarms().map((alarm) => alarm.reason)).toEqual(["GITIGNORE_MISSING_MSTAR"]);
  await hub.dispose();
});

test("INTENT_CELL_MISMATCH refuses before any worktree, worker, intent row or alarm", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec();
  const hub = await repoHub(db, { factoryExec: fake.port });
  const events: string[] = [];
  hub.bus.onAny((event) => events.push(event.type));

  const outcome = await hub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
    dispatchText("c2", "Wrong cell"),
  );

  expect(outcome).toEqual({ ok: false, code: "INTENT_CELL_MISMATCH" });
  expect(fake.calls.map((call) => call.method)).toEqual(["attachRepo"]);
  expect(hub.listIntents()).toEqual([]);
  expect(hub.listAlarms()).toEqual([]);
  expect(events).toEqual([]);
  const row = db.connection
    .prepare("SELECT COUNT(*) AS n FROM foreman_intents")
    .get() as unknown as { readonly n?: number } | undefined;
  expect(row?.n).toBe(0);
  await hub.dispose();
});

test("an unparseable intent returns its parse code without rows, alarms or effects", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec();
  const hub = await repoHub(db, { factoryExec: fake.port });

  const outcome = await hub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
    "no intent block here",
  );

  expect(outcome).toEqual({ ok: false, code: "INTENT_MISSING" });
  expect(fake.calls.map((call) => call.method)).toEqual(["attachRepo"]);
  expect(hub.listIntents()).toEqual([]);
  expect(hub.listAlarms()).toEqual([]);
  await hub.dispose();
});

test("verifyWorkerHead accepts a moved worktree HEAD without alarming", async () => {
  const { db } = memoryDb();
  let head = BASE_HEAD;
  const fake = fakeFactoryExec({
    worktreeHead: async () => ({ ok: true, value: { head } }),
  });
  const hub = await repoHub(db, {
    factoryExec: fake.port,
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });
  const alarms: ForemanAlarm[] = [];
  hub.bus.on("foreman.alarm", (event) => alarms.push(event.alarm));

  const outcome = await hub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
    dispatchText("c1", "Stay on base"),
  );
  expect(outcome).toMatchObject({ ok: true, dispatched: true });
  expect(await hub.verifyWorkerHead(WORKTREE_HANDLE, "o1/c1/1")).toEqual({ ok: true });
  expect(hub.listAlarms()).toEqual([]);

  head = MOVED_HEAD;
  expect(await hub.verifyWorkerHead(WORKTREE_HANDLE, "o1/c1/1")).toEqual({ ok: true });
  expect(hub.listAlarms()).toEqual([]);
  expect(alarms).toEqual([]);
  await hub.dispose();
});

test("listWorkers verifies a finished worker's base HEAD once without alarming on a moved HEAD", async () => {
  const { db } = memoryDb();
  let head = BASE_HEAD;
  let workers: WorkerSnapshot[] = [];
  const fake = fakeFactoryExec({
    worktreeHead: async () => ({ ok: true, value: { head } }),
    listWorkers: async () => ({ ok: true, value: { workers } }),
  });
  const hub = await repoHub(db, {
    factoryExec: fake.port,
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });
  const alarms: ForemanAlarm[] = [];
  hub.bus.on("foreman.alarm", (event) => alarms.push(event.alarm));
  const headCalls = (): number => fake.calls.filter((call) => call.method === "worktreeHead").length;

  const outcome = await hub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
    dispatchText("c1", "Ship the fix"),
  );
  expect(outcome).toMatchObject({ ok: true, dispatched: true });
  const worker: WorkerSnapshot = {
    address: "t7",
    name: "mf-worker",
    state: "live",
    labels: { factory_id: FACTORY, dispatch_id: "o1/c1/1", owner_app: "mstar-factory" },
  };

  workers = [worker];
  expect(await hub.listWorkers({ factoryId: FACTORY })).toMatchObject({ ok: true });
  expect(headCalls()).toBe(1);
  expect(hub.listAlarms()).toEqual([]);

  workers = [{ ...worker, state: "finished" }];
  head = MOVED_HEAD;
  const listed = await hub.listWorkers({ factoryId: FACTORY });
  expect(listed).toMatchObject({ ok: true, value: { workers: [{ state: "finished" }] } });
  expect(headCalls()).toBe(2);
  expect(hub.listAlarms()).toEqual([]);
  expect(alarms).toEqual([]);

  await hub.listWorkers({ factoryId: FACTORY });
  expect(headCalls()).toBe(2);
  expect(hub.listAlarms()).toEqual([]);
  expect(alarms).toEqual([]);
  await hub.dispose();
});

test("listWorkers verifies an absent worker's base HEAD without alarming when it is unchanged", async () => {
  const { db } = memoryDb();
  let workers: WorkerSnapshot[] = [];
  const fake = fakeFactoryExec({
    listWorkers: async () => ({ ok: true, value: { workers } }),
  });
  const hub = await repoHub(db, {
    factoryExec: fake.port,
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });
  const alarms: ForemanAlarm[] = [];
  hub.bus.on("foreman.alarm", (event) => alarms.push(event.alarm));
  const headCalls = (): number => fake.calls.filter((call) => call.method === "worktreeHead").length;

  const outcome = await hub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
    dispatchText("c1", "Stay on base"),
  );
  expect(outcome).toMatchObject({ ok: true, dispatched: true });

  workers = [];
  expect(await hub.listWorkers({ factoryId: FACTORY })).toEqual({ ok: true, value: { workers: [] } });
  expect(headCalls()).toBe(2);
  expect(hub.listAlarms()).toEqual([]);
  expect(alarms).toEqual([]);

  await hub.listWorkers({ factoryId: FACTORY });
  expect(headCalls()).toBe(2);
  await hub.dispose();
});

test("a settled Foreman reply with one mstar-intent dispatch block creates the worktree, worker and foreman.worker event", async () => {
  const { db } = memoryDb();
  let head = BASE_HEAD;
  const fake = fakeFactoryExec({
    worktreeHead: async () => ({ ok: true, value: { head } }),
  });
  const brain = fakeBrain({ reply: `Sure.\n${dispatchText("main", "Add a badge")}` });
  const hub = await repoHub(db, {
    brain: brain.port,
    factoryExec: fake.port,
    intentContext: (_factoryId, ids) => ({ ...ids, workerProfile: "omp" }),
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });
  const created = await hub.createFactory("Fixture");
  expect(created).not.toBeNull();
  const id = created!.id;
  const workers: WorkerSnapshot[] = [];
  hub.bus.on("foreman.worker", (event) => workers.push(event.worker));
  let turns = 0;
  hub.bus.on("foreman.turn", () => {
    turns += 1;
  });

  expect((await hub.sendMessage(id, "please dispatch")).status).toBe("admitted");
  await waitFor(() => turns === 1 && workers.length === 1);

  expect(brain.prompts()[0]).toContain("mstar-intent");
  const intents = hub.listIntents(id);
  expect(intents).toHaveLength(1);
  expect(intents[0]).toMatchObject({
    intentId: `${id}/${id}/main/1:dispatch`,
    action: "dispatch",
    cellId: "main",
    status: "applied",
    receipt: { ok: true, workerAddress: "t7" },
  });
  expect(fake.calls.map((call) => call.method)).toEqual([
    "attachRepo",
    "createWorktree",
    "worktreeHead",
    "runSession",
    "sendToWorker",
  ]);
  expect(workers[0]).toMatchObject({ address: "t7", state: "live" });
  expect(hub.listAlarms()).toEqual([]);

  // The A-13 check reads the base head recorded for the turn-driven dispatch id.
  head = MOVED_HEAD;
  expect(await hub.verifyWorkerHead(WORKTREE_HANDLE, `${id}/${id}/main/1`)).toEqual({ ok: true });
  expect(hub.listAlarms()).toEqual([]);
  await hub.dispose();
});

test("a settled Foreman reply without an intent block creates no worktree, worker or alarm", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec();
  const brain = fakeBrain({ reply: "just chatting, no block here" });
  const hub = await repoHub(db, {
    brain: brain.port,
    factoryExec: fake.port,
    intentContext: (_factoryId, ids) => ({ ...ids, workerProfile: "omp" }),
  });
  const created = await hub.createFactory("Fixture");
  expect(created).not.toBeNull();
  const id = created!.id;
  const workers: WorkerSnapshot[] = [];
  let turns = 0;
  hub.bus.on("foreman.turn", () => {
    turns += 1;
  });
  hub.bus.on("foreman.worker", (event) => workers.push(event.worker));

  expect((await hub.sendMessage(id, "hello")).status).toBe("admitted");
  await waitFor(() => turns === 1);
  await settle();
  expect(brain.prompts()[0]).toContain("mstar-intent");
  expect(fake.calls.map((call) => call.method)).toEqual(["attachRepo"]);
  expect(workers).toEqual([]);
  expect(hub.listIntents(id)).toEqual([]);
  expect(hub.listAlarms()).toEqual([]);
  await hub.dispose();
});

test("a settled Foreman reply with a reply action records the intent without a worker", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec();
  const brain = fakeBrain({ reply: intentText("reply", "main", "All done") });
  const hub = await repoHub(db, {
    brain: brain.port,
    factoryExec: fake.port,
    intentContext: (_factoryId, ids) => ({ ...ids, workerProfile: "omp" }),
  });
  const created = await hub.createFactory("Fixture");
  expect(created).not.toBeNull();
  const id = created!.id;
  let turns = 0;
  hub.bus.on("foreman.turn", () => {
    turns += 1;
  });

  expect((await hub.sendMessage(id, "status?")).status).toBe("admitted");
  await waitFor(() => turns === 1);
  await settle();
  expect(fake.calls.map((call) => call.method)).toEqual(["attachRepo"]);
  expect(hub.listIntents(id)).toMatchObject([
    { intentId: `${id}/${id}/main/1:reply`, action: "reply", status: "applied", receipt: { ok: true } },
  ]);
  expect(hub.listAlarms()).toEqual([]);
  await hub.dispose();
});

test("dispatchIntent records reply, stop and none as applied intents without worktree or worker effects", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec();
  const hub = await repoHub(db, { factoryExec: fake.port });
  const events: string[] = [];
  hub.bus.onAny((event) => events.push(event.type));
  const actions = ["reply", "stop", "none"] as const;
  for (const [index, action] of actions.entries()) {
    const attemptNo = index + 1;
    const outcome = await hub.dispatchIntent(
      FACTORY,
      {
        factoryId: FACTORY,
        orderId: "o1",
        cellId: "c1",
        attemptNo,
        dispatchId: `o1/c1/${attemptNo}`,
        workerProfile: "omp",
      },
      intentText(action, "c1", "no worker"),
    );
    expect(outcome).toEqual({
      ok: true,
      intentId: `o1/c1/${attemptNo}:${action}`,
      dispatched: false,
      action,
    });
  }
  expect(fake.calls.map((call) => call.method)).toEqual(["attachRepo"]);
  expect(events).toEqual([]);
  expect(hub.listIntents(FACTORY).map((row) => [row.action, row.status, row.receipt])).toEqual([
    ["none", "applied", { ok: true }],
    ["stop", "applied", { ok: true }],
    ["reply", "applied", { ok: true }],
  ]);
  expect(hub.listAlarms()).toEqual([]);
  await hub.dispose();
});

test("an unsupported worker profile refuses WORKER_PROFILE_UNSUPPORTED before any worktree", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec();
  const hub = await repoHub(db, { factoryExec: fake.port });

  const outcome = await hub.dispatchIntent(
    FACTORY,
    {
      factoryId: FACTORY,
      orderId: "o1",
      cellId: "c1",
      attemptNo: 1,
      dispatchId: "o1/c1/1",
      workerProfile: "bogus" as WorkerProfile,
    },
    dispatchText("c1", "Wrong driver"),
  );

  expect(outcome).toMatchObject({
    ok: false,
    code: "WORKER_PROFILE_UNSUPPORTED",
    intentId: "o1/c1/1:dispatch",
  });
  expect(outcome.ok ? "" : outcome.message).toContain("codex");
  expect(outcome.ok ? "" : outcome.message).toContain("omp");
  expect(fake.calls.map((call) => call.method)).toEqual(["attachRepo"]);
  expect(hub.listAlarms().map((alarm) => alarm.reason)).toEqual(["WORKER_PROFILE_UNSUPPORTED"]);
  await hub.dispose();
});

test("a turn-driven dispatch with an unknown engine alarms WORKER_PROFILE_UNSUPPORTED and creates nothing", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec();
  const brain = fakeBrain({ reply: dispatchText("main", "Add a badge") });
  const hub = await repoHub(db, {
    brain: brain.port,
    factoryExec: fake.port,
    intentContext: () => null,
  });
  const created = await hub.createFactory("Fixture");
  expect(created).not.toBeNull();
  const id = created!.id;
  let turns = 0;
  hub.bus.on("foreman.turn", () => {
    turns += 1;
  });

  expect((await hub.sendMessage(id, "dispatch please")).status).toBe("admitted");
  await waitFor(() => turns === 1);
  await settle();
  expect(fake.calls.map((call) => call.method)).toEqual(["attachRepo"]);
  expect(hub.listIntents(id)).toEqual([]);
  expect(hub.listAlarms().map((alarm) => alarm.reason)).toEqual(["WORKER_PROFILE_UNSUPPORTED"]);
  await hub.dispose();
});

test("a turn-driven dispatch whose task starts with - is refused INVALID_INPUT and alarms", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec({
    runSession: async (request) =>
      request.task.trim().startsWith("-")
        ? { ok: false, code: "INVALID_INPUT" }
        : { ok: true, value: runSessionOk(request) },
  });
  const brain = fakeBrain({ reply: dispatchText("main", "-rf / --danger") });
  const hub = await repoHub(db, {
    brain: brain.port,
    factoryExec: fake.port,
    intentContext: (_factoryId, ids) => ({ ...ids, workerProfile: "omp" }),
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });
  const created = await hub.createFactory("Fixture");
  expect(created).not.toBeNull();
  const id = created!.id;
  const workers: WorkerSnapshot[] = [];
  const alarms: ForemanAlarm[] = [];
  hub.bus.on("foreman.worker", (event) => workers.push(event.worker));
  hub.bus.on("foreman.alarm", (event) => alarms.push(event.alarm));

  expect((await hub.sendMessage(id, "run this")).status).toBe("admitted");
  await waitFor(() => hub.listAlarms().length === 1);

  expect(fake.calls.map((call) => call.method)).toEqual([
    "attachRepo",
    "createWorktree",
    "worktreeHead",
    "runSession",
    "removeWorktree",
  ]);
  const sessionRequest = fake.calls.find((call) => call.method === "runSession")?.args[0] as RunSessionRequest;
  expect(sessionRequest.task).toBe("-rf / --danger");
  expect(workers).toEqual([]);
  expect(hub.listIntents(id)).toMatchObject([
    {
      intentId: `${id}/${id}/main/1:dispatch`,
      action: "dispatch",
      status: "failed",
      receipt: { ok: false, code: "INVALID_INPUT" },
    },
  ]);
  expect(hub.listAlarms()).toMatchObject([{ factoryId: id, reason: "INVALID_INPUT" }]);
  expect(alarms).toEqual(hub.listAlarms());
  await hub.dispose();
});

test("a turn-driven intent for another cell alarms INTENT_CELL_MISMATCH without worktree, worker or row", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec();
  const brain = fakeBrain({ reply: dispatchText("other-cell", "Wrong cell") });
  const hub = await repoHub(db, {
    brain: brain.port,
    factoryExec: fake.port,
    intentContext: (_factoryId, ids) => ({ ...ids, workerProfile: "omp" }),
  });
  const created = await hub.createFactory("Fixture");
  expect(created).not.toBeNull();
  const id = created!.id;
  const workers: WorkerSnapshot[] = [];
  const alarms: ForemanAlarm[] = [];
  hub.bus.on("foreman.worker", (event) => workers.push(event.worker));
  hub.bus.on("foreman.alarm", (event) => alarms.push(event.alarm));

  expect((await hub.sendMessage(id, "dispatch elsewhere")).status).toBe("admitted");
  await waitFor(() => hub.listAlarms().length === 1);

  expect(fake.calls.map((call) => call.method)).toEqual(["attachRepo"]);
  expect(workers).toEqual([]);
  expect(hub.listIntents(id)).toEqual([]);
  const row = db.connection
    .prepare("SELECT COUNT(*) AS n FROM foreman_intents")
    .get() as unknown as { readonly n?: number } | undefined;
  expect(row?.n).toBe(0);
  expect(hub.listAlarms()).toMatchObject([{ factoryId: id, reason: "INTENT_CELL_MISMATCH" }]);
  expect(alarms).toEqual(hub.listAlarms());
  await hub.dispose();
});

test("two turn-driven dispatches increment attempt_no and dispatch id per factory", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec();
  const brain = fakeBrain({ reply: dispatchText("main", "Do the work") });
  const hub = await repoHub(db, {
    brain: brain.port,
    factoryExec: fake.port,
    intentContext: (_factoryId, ids) => ({ ...ids, workerProfile: "omp" }),
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });
  const created = await hub.createFactory("Fixture");
  expect(created).not.toBeNull();
  const id = created!.id;
  const workers: WorkerSnapshot[] = [];
  let turns = 0;
  hub.bus.on("foreman.turn", () => {
    turns += 1;
  });
  hub.bus.on("foreman.worker", (event) => workers.push(event.worker));

  expect((await hub.sendMessage(id, "first")).status).toBe("admitted");
  await waitFor(
    () => turns === 1 && workers.length === 1 && hub.listIntents(id)[0]?.status === "applied",
  );
  expect((await hub.sendMessage(id, "second")).status).toBe("admitted");
  await waitFor(
    () =>
      turns === 2 &&
      workers.length === 2 &&
      hub.listIntents(id).filter((row) => row.status === "applied").length === 2,
  );

  const runRequests = fake.calls
    .filter((call) => call.method === "runSession")
    .map((call) => call.args[0] as RunSessionRequest);
  expect(runRequests.map((request) => request.labels.attempt_no)).toEqual(["1", "2"]);
  expect(runRequests.map((request) => request.labels.dispatch_id)).toEqual([
    `${id}/${id}/main/1`,
    `${id}/${id}/main/2`,
  ]);
  const intents = [...hub.listIntents(id)].sort((a, b) => a.dispatchId.localeCompare(b.dispatchId));
  expect(intents.map((row) => [row.intentId, row.status])).toEqual([
    [`${id}/${id}/main/1:dispatch`, "applied"],
    [`${id}/${id}/main/2:dispatch`, "applied"],
  ]);
  expect(hub.listAlarms()).toEqual([]);
  await hub.dispose();
});

test("a failed runSession removes the fresh worktree so the cell is retryable", async () => {
  const { db } = memoryDb();
  let failRun = true;
  const fake = fakeFactoryExec({
    runSession: async (request) =>
      failRun ? { ok: false, code: "HC_UNAVAILABLE" } : { ok: true, value: runSessionOk(request) },
  });
  const hub = await repoHub(db, {
    factoryExec: fake.port,
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });

  const first = await hub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
    dispatchText("c1", "Fail once"),
  );
  expect(first).toEqual({ ok: false, code: "HC_UNAVAILABLE", intentId: "o1/c1/1:dispatch" });
  expect(fake.calls.map((call) => call.method)).toEqual([
    "attachRepo",
    "createWorktree",
    "worktreeHead",
    "runSession",
    "removeWorktree",
  ]);
  expect(fake.calls.find((call) => call.method === "removeWorktree")?.args[0]).toEqual({
    worktreeHandle: WORKTREE_HANDLE,
    expectIdentity: { dev: 1, ino: 2, birthtimeMs: 3 },
  });

  failRun = false;
  const second = await hub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 2, dispatchId: "o1/c1/2", workerProfile: "omp" },
    dispatchText("c1", "Retry"),
  );
  expect(second).toEqual({
    ok: true,
    intentId: "o1/c1/2:dispatch",
    dispatched: true,
    workerAddress: "t7",
  });
  await hub.dispose();
});

test("a worktreeHead refusal after createWorktree also removes the fresh worktree", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec({
    worktreeHead: async () => ({ ok: false, code: "IO_FAILED" }),
  });
  const hub = await repoHub(db, { factoryExec: fake.port });

  const outcome = await hub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
    dispatchText("c1", "No head"),
  );
  expect(outcome).toEqual({ ok: false, code: "IO_FAILED", intentId: "o1/c1/1:dispatch" });
  expect(fake.calls.map((call) => call.method)).toEqual([
    "attachRepo",
    "createWorktree",
    "worktreeHead",
    "removeWorktree",
  ]);
  await hub.dispose();
});

test("dispatch without repoHandle refuses INVALID_INPUT when several repositories are mounted", async () => {
  const { db } = memoryDb();
  const repoB: AttachedRepo = {
    ...ATTACHED_REPO,
    repoHandle: "repo_fedcba9876543210",
    displayName: "other-repo",
  };
  const fake = fakeFactoryExec({
    attachRepo: async (path) => ({ ok: true, value: path === "/fixture/b" ? repoB : ATTACHED_REPO }),
  });
  const hub = await mountedHubOn(db, { factoryExec: fake.port });
  await hub.attachRepo("/fixture/a");
  await hub.attachRepo("/fixture/b");

  const outcome = await hub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
    dispatchText("c1", "Ambiguous repo"),
  );
  expect(outcome).toMatchObject({ ok: false, code: "INVALID_INPUT", intentId: "o1/c1/1:dispatch" });
  expect(outcome.ok ? "" : outcome.message).toContain("fixture-repo");
  expect(outcome.ok ? "" : outcome.message).toContain("other-repo");
  expect(fake.calls.map((call) => call.method)).toEqual(["attachRepo", "attachRepo"]);
  await hub.dispose();
});

test("attachRepo binds repositories to factories and listMountedRepos filters with legacy unbound rows", async () => {
  const { db } = memoryDb();
  const repoB: AttachedRepo = {
    ...ATTACHED_REPO,
    repoHandle: "repo_fedcba9876543210",
    displayName: "repo-b",
  };
  const repoC: AttachedRepo = {
    ...ATTACHED_REPO,
    repoHandle: "repo_aaaaaaaaaaaaaaaa",
    displayName: "repo-c",
  };
  const fake = fakeFactoryExec({
    attachRepo: async (path) => ({
      ok: true,
      value: path === "/fixture/b" ? repoB : path === "/fixture/c" ? repoC : ATTACHED_REPO,
    }),
  });
  const hub = await mountedHubOn(db, { factoryExec: fake.port });
  expect((await hub.attachRepo("/fixture/a", FACTORY)).ok).toBe(true);
  expect((await hub.attachRepo("/fixture/b", OTHER_FACTORY)).ok).toBe(true);
  expect((await hub.attachRepo("/fixture/c")).ok).toBe(true);

  expect(hub.listMountedRepos().map((repo) => repo.repoHandle)).toEqual([
    REPO_HANDLE,
    repoB.repoHandle,
    repoC.repoHandle,
  ]);
  expect(hub.listMountedRepos(FACTORY).map((repo) => repo.repoHandle)).toEqual([
    REPO_HANDLE,
    repoC.repoHandle,
  ]);
  expect(hub.listMountedRepos(OTHER_FACTORY).map((repo) => repo.repoHandle)).toEqual([
    repoB.repoHandle,
    repoC.repoHandle,
  ]);
  const rows = db.connection
    .prepare("SELECT repo_handle, factory_id FROM repo_mounts ORDER BY repo_handle ASC")
    .all() as unknown as { readonly repo_handle: string; readonly factory_id: string | null }[];
  expect(rows).toEqual([
    { repo_handle: REPO_HANDLE, factory_id: FACTORY },
    { repo_handle: repoC.repoHandle, factory_id: null },
    { repo_handle: repoB.repoHandle, factory_id: OTHER_FACTORY },
  ]);

  expect(await hub.detachRepo(REPO_HANDLE)).toEqual({ ok: true, value: { detached: true } });
  expect(hub.listMountedRepos(FACTORY).map((repo) => repo.repoHandle)).toEqual([repoC.repoHandle]);
  await hub.dispose();
});

test("dispatchIntent resolves bound repos per factory and launches orchestrator sessions", async () => {
  const { db } = memoryDb();
  const repoB: AttachedRepo = {
    ...ATTACHED_REPO,
    repoHandle: "repo_fedcba9876543210",
    displayName: "repo-b",
  };
  const fake = fakeFactoryExec({
    attachRepo: async (path) => ({ ok: true, value: path === "/fixture/b" ? repoB : ATTACHED_REPO }),
  });
  const hub = await mountedHubOn(db, {
    factoryExec: fake.port,
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });
  await hub.attachRepo("/fixture/a", FACTORY);
  await hub.attachRepo("/fixture/b", OTHER_FACTORY);

  const first = await hub.dispatchIntent(
    FACTORY,
    {
      factoryId: FACTORY,
      orderId: "o1",
      cellId: "c1",
      attemptNo: 1,
      dispatchId: `${FACTORY}/o1/c1/1`,
      workerProfile: "omp",
    },
    dispatchText("c1", "Track one"),
  );
  const second = await hub.dispatchIntent(
    OTHER_FACTORY,
    {
      factoryId: OTHER_FACTORY,
      orderId: "o1",
      cellId: "c2",
      attemptNo: 1,
      dispatchId: `${OTHER_FACTORY}/o1/c2/1`,
      workerProfile: "omp",
    },
    dispatchText("c2", "Track two"),
  );
  expect(first).toEqual({
    ok: true,
    intentId: `${FACTORY}/o1/c1/1:dispatch`,
    dispatched: true,
    workerAddress: "t7",
  });
  expect(second).toEqual({
    ok: true,
    intentId: `${OTHER_FACTORY}/o1/c2/1:dispatch`,
    dispatched: true,
    workerAddress: "t7",
  });

  const worktrees = fake.calls
    .filter((call) => call.method === "createWorktree")
    .map((call) => call.args[0]);
  expect(worktrees).toEqual([
    { repoHandle: REPO_HANDLE, factoryId: FACTORY, cellId: "c1" },
    { repoHandle: repoB.repoHandle, factoryId: OTHER_FACTORY, cellId: "c2" },
  ]);
  const sessions = fake.calls
    .filter((call) => call.method === "runSession")
    .map((call) => call.args[0] as RunSessionRequest);
  expect(sessions).toHaveLength(2);
  for (const [index, session] of sessions.entries()) {
    const factory = index === 0 ? FACTORY : OTHER_FACTORY;
    const repoHandle = index === 0 ? REPO_HANDLE : repoB.repoHandle;
    expect(session.keep).toBe(true);
    expect(session.worktreeHandle).toBe(WORKTREE_HANDLE);
    expect(session.repoHandle).toBe(repoHandle);
    expect(session.labels.factory_id).toBe(factory);
    expect(session.labels.session_role).toBe("orche");
    expect(Object.keys(session.mindcoreEnv ?? {}).sort()).toEqual([...MINDCORE_ENV_KEYS].sort());
  }
  expect(sessions[0]?.mindcoreEnv).toEqual({
    MINDCORE_AUTHORITY_ROOT: `${DATA_DIR}/factories/${FACTORY}/mind`,
    MINDCORE_JOURNAL_DIR: `${DATA_DIR}/factories/${FACTORY}/mind/journal`,
    MINDCORE_TENANT: "mstar-factory",
    MINDCORE_MIND_ID: `factory:${FACTORY}`,
    MINDCORE_PRINCIPAL_ID: `factory:${FACTORY}:${FACTORY}/o1/c1/1`,
  });
  expect(fake.calls.filter((call) => call.method === "runSession")).toHaveLength(2);
  await hub.dispose();
});

test("dispatchIntent uses stored templates without a per-dispatch listHerdrTemplates call", async () => {
  const storedTemplate = {
    id: "stored",
    name: "Stored",
    defaultEngine: "claude",
    roleEngines: { foreman: "claude" },
    leafRoleMode: "inherit-plugin",
  } as const;
  const herdrTemplates = [
    {
      name: "mstar-foreman.md",
      content: ["---", "name: mstar-foreman", "profile: codex", "---", "# Foreman"].join("\n"),
    },
  ];

  const { db: mergedDb } = memoryDb();
  const mergedFake = fakeFactoryExec({
    listHerdrTemplates: async () => ({ ok: true, value: { templates: herdrTemplates } }),
  });
  const mergedHub = await repoHub(mergedDb, {
    factoryExec: mergedFake.port,
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [storedTemplate],
  });
  const mergedOutcome = await mergedHub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
    dispatchText("c1", "Merged templates"),
  );
  expect(mergedOutcome).toMatchObject({ ok: true, dispatched: true });
  expect(mergedFake.calls.some((call) => call.method === "listHerdrTemplates")).toBe(false);
  const mergedRequest = mergedFake.calls.find((call) => call.method === "runSession")?.args[0] as RunSessionRequest;
  expect(mergedRequest.workerProfile).toBe("claude");
  await mergedHub.dispose();

  const { db: failedDb } = memoryDb();
  const failedFake = fakeFactoryExec({
    listHerdrTemplates: async () => ({ ok: false, code: "IO_FAILED" }),
  });
  const failedHub = await repoHub(failedDb, {
    factoryExec: failedFake.port,
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [storedTemplate],
  });
  const failedOutcome = await failedHub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
    dispatchText("c1", "Herdr failure fallback"),
  );
  expect(failedOutcome).toMatchObject({ ok: true, dispatched: true });
  const failedRequest = failedFake.calls.find((call) => call.method === "runSession")?.args[0] as RunSessionRequest;
  expect(failedRequest.workerProfile).toBe("claude");
  await failedHub.dispose();
});

test("dispatchIntent falls back to DEFAULT_WORK_TEMPLATE when no templates are available", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec();
  const hub = await repoHub(db, {
    factoryExec: fake.port,
    dataDir: DATA_DIR,
    readWorkTemplates: async () => null,
  });

  const outcome = await hub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
    dispatchText("c1", "Default template"),
  );
  expect(outcome).toMatchObject({ ok: true, dispatched: true });
  const request = fake.calls.find((call) => call.method === "runSession")?.args[0] as RunSessionRequest;
  expect(request.workerProfile).toBe("omp");
  expect(request.keep).toBe(true);
  expect(request.labels.session_role).toBe("orche");
  expect(Object.keys(request.mindcoreEnv ?? {}).sort()).toEqual([...MINDCORE_ENV_KEYS].sort());
  await hub.dispose();
});

test("dispatchIntent uses mindcoreBindingFor when injected", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec();
  const hub = await repoHub(db, {
    factoryExec: fake.port,
    readWorkTemplates: async () => [],
    mindcoreBindingFor: (factoryIdValue, dispatchId) => ({
      authorityRoot: "/custom/authority",
      journalDir: "/custom/journal",
      tenant: "custom-tenant",
      mindId: `mind-${factoryIdValue}`,
      principalId: `principal-${dispatchId}`,
    }),
  });

  const outcome = await hub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
    dispatchText("c1", "Custom binding"),
  );
  expect(outcome).toMatchObject({ ok: true, dispatched: true });
  const request = fake.calls.find((call) => call.method === "runSession")?.args[0] as RunSessionRequest;
  expect(request.mindcoreEnv).toEqual({
    MINDCORE_AUTHORITY_ROOT: "/custom/authority",
    MINDCORE_JOURNAL_DIR: "/custom/journal",
    MINDCORE_TENANT: "custom-tenant",
    MINDCORE_MIND_ID: `mind-${FACTORY}`,
    MINDCORE_PRINCIPAL_ID: "principal-o1/c1/1",
  });
  await hub.dispose();
});

test("attachRepo persists factory binding to repo_mounts and a restarted hub rehydrates mounted repos on startup", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const firstFake = fakeFactoryExec();
    const firstHub = hubOn(shared, { factoryExec: firstFake.port, now: () => 1_000 });
    await firstHub.whenReady();
    const attached = await firstHub.attachRepo("/fixture/repo", FACTORY);
    expect(attached.ok).toBe(true);
    expect(firstHub.listMountedRepos()).toEqual([ATTACHED_REPO]);
    expect(firstHub.listMountedRepos(FACTORY)).toEqual([ATTACHED_REPO]);
    expect(firstHub.listMountedRepos(OTHER_FACTORY)).toEqual([]);

    const rows = shared.connection
      .prepare("SELECT repo_handle, path, factory_id, updated_at FROM repo_mounts")
      .all() as unknown as {
      readonly repo_handle: string;
      readonly path: string;
      readonly factory_id: string | null;
      readonly updated_at: string;
    }[];
    expect(rows).toEqual([
      {
        repo_handle: REPO_HANDLE,
        path: "/fixture/repo",
        factory_id: FACTORY,
        updated_at: new Date(1_000).toISOString(),
      },
    ]);

    const verified = await firstHub.verifyRepo(REPO_HANDLE);
    expect(verified.ok).toBe(true);
    await firstHub.dispose();

    const secondFake = fakeFactoryExec({
      rehydrateRepos: async () => ({
        ok: true,
        value: { results: [{ ...ATTACHED_REPO, status: "active" }] },
      }),
    });
    const secondHub = hubOn(shared, { factoryExec: secondFake.port });
    await secondHub.whenReady();

    expect(secondFake.calls).toEqual([
      {
        method: "rehydrateRepos",
        args: [[{ repoHandle: REPO_HANDLE, path: "/fixture/repo" }]],
      },
    ]);
    expect(secondHub.listMountedRepos()).toEqual([{ ...ATTACHED_REPO, status: "active" }]);
    expect(secondHub.listMountedRepos(FACTORY)).toEqual([{ ...ATTACHED_REPO, status: "active" }]);
    expect(secondHub.listMountedRepos(OTHER_FACTORY)).toEqual([]);
    await secondHub.dispose();
  } finally {
    db.close();
  }
});

test("detachRepo removes the mount from repo_mounts so restart does not rehydrate it", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const firstFake = fakeFactoryExec();
    const firstHub = hubOn(shared, { factoryExec: firstFake.port });
    await firstHub.whenReady();
    expect((await firstHub.attachRepo("/fixture/repo")).ok).toBe(true);
    expect((await firstHub.detachRepo(REPO_HANDLE)).ok).toBe(true);
    expect(firstHub.listMountedRepos()).toEqual([]);

    const rows = shared.connection
      .prepare("SELECT repo_handle FROM repo_mounts")
      .all() as unknown as { readonly repo_handle: string }[];
    expect(rows).toEqual([]);
    await firstHub.dispose();

    const secondFake = fakeFactoryExec();
    const secondHub = hubOn(shared, { factoryExec: secondFake.port });
    await secondHub.whenReady();

    expect(secondFake.calls).toEqual([]);
    expect(secondHub.listMountedRepos()).toEqual([]);
    await secondHub.dispose();
  } finally {
    db.close();
  }
});

test("a rehydrateRepos failure on startup is logged redacted without failing whenReady", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  const secret = `sk-${"M".repeat(24)}`;
  const original = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    const firstFake = fakeFactoryExec();
    const firstHub = hubOn(shared, { factoryExec: firstFake.port });
    await firstHub.whenReady();
    expect((await firstHub.attachRepo("/fixture/repo")).ok).toBe(true);
    await firstHub.dispose();

    const failingFake = fakeFactoryExec({
      rehydrateRepos: async () => {
        throw new Error(`rehydrate refused ${secret}`);
      },
    });
    const secondHub = hubOn(shared, { factoryExec: failingFake.port });
    await secondHub.whenReady();

    expect(secondHub.episodes).not.toBeNull();
    expect(secondHub.listMountedRepos()).toEqual([]);
    const output = logged.join("\n");
    expect(output).toContain("repo mount rehydrate failed");
    expect(output).toContain("[redacted]");
    expect(output).not.toContain(secret);
    await secondHub.dispose();
  } finally {
    console.error = original;
    db.close();
  }
});

interface FakeMindcoreCall {
  readonly method: string;
  readonly args: readonly unknown[];
}

function fakeMindcoreHandle(
  mindId: string,
  options: {
    readonly calls?: FakeMindcoreCall[];
    readonly principalId?: string;
    readonly recallContext?: MindcoreHandlePort["recallContext"];
    readonly listProfileRecords?: MindcoreHandlePort["listProfileRecords"];
    readonly profile?: MindcoreHandlePort["profile"];
    readonly capture?: MindcoreHandlePort["capture"];
    readonly listCandidates?: MindcoreHandlePort["listCandidates"];
    readonly review?: MindcoreHandlePort["review"];
    readonly absorb?: MindcoreHandlePort["absorb"];
    readonly adopt?: MindcoreHandlePort["adopt"];
    readonly ingestStep?: MindcoreHandlePort["ingestStep"];
    readonly ingestStatus?: MindcoreHandlePort["ingestStatus"];
    readonly runContributions?: MindcoreHandlePort["runContributions"];
    readonly ingestAnswer?: MindcoreHandlePort["ingestAnswer"];
    readonly issueGrant?: MindcoreHandlePort["issueGrant"];
    readonly listGrants?: MindcoreHandlePort["listGrants"];
    readonly revokeGrant?: MindcoreHandlePort["revokeGrant"];
    readonly startIngest?: MindcoreHandlePort["startIngest"];
    readonly close?: MindcoreHandlePort["close"];
  } = {},
): MindcoreHandlePort {
  const calls = options.calls ?? [];
  const unsupported = async () => ({
    ok: false as const,
    code: "UNAVAILABLE" as const,
    message: "unused",
  });
  const okVoid = async () => ({ ok: true as const, value: undefined });
  return {
    mindId,
    principalId: options.principalId ?? "hub-chief",
    async recallContext(request) {
      calls.push({ method: "recallContext", args: [request] });
      return options.recallContext
        ? options.recallContext(request)
        : { ok: true, value: { records: [], knowledge: [] } };
    },
    async listProfileRecords(...args) {
      calls.push({ method: "listProfileRecords", args });
      return options.listProfileRecords
        ? options.listProfileRecords(...args)
        : { ok: true, value: [] };
    },
    ...(options.profile === undefined
      ? {}
      : {
          async profile() {
            calls.push({ method: "profile", args: [] });
            return options.profile!();
          },
        }),
    async capture(request) {
      calls.push({ method: "capture", args: [request] });
      if (options.capture) return options.capture(request);
      const anchor = request.sourceAnchor;
      if (
        anchor === undefined ||
        anchor.sourceId.trim().length === 0 ||
        !Number.isInteger(anchor.start) ||
        anchor.start < 0 ||
        !Number.isInteger(anchor.end) ||
        anchor.end < anchor.start
      ) {
        return { ok: false, code: "INVALID_INPUT", message: "sourceAnchor required" };
      }
      return { ok: true, value: undefined };
    },
    ...(options.listCandidates === undefined
      ? {}
      : {
          async listCandidates(request?: MindcoreListCandidatesRequest) {
            calls.push({ method: "listCandidates", args: request === undefined ? [] : [request] });
            return options.listCandidates!(request);
          },
        }),
    async review(request) {
      calls.push({ method: "review", args: [request] });
      return options.review ? options.review(request) : { ok: true, value: undefined };
    },
    async absorb(request) {
      calls.push({ method: "absorb", args: request === undefined ? [] : [request] });
      return options.absorb ? options.absorb(request) : { ok: true, value: undefined };
    },
    async adopt(request) {
      calls.push({ method: "adopt", args: [request] });
      return options.adopt ? options.adopt(request) : { ok: true, value: undefined };
    },
    async issueGrant(request) {
      calls.push({ method: "issueGrant", args: [request] });
      return options.issueGrant ? options.issueGrant(request) : unsupported();
    },
    async listGrants() {
      calls.push({ method: "listGrants", args: [] });
      return options.listGrants ? options.listGrants() : { ok: true, value: [] };
    },
    async revokeGrant(grantId) {
      calls.push({ method: "revokeGrant", args: [grantId] });
      return options.revokeGrant ? options.revokeGrant(grantId) : { ok: true, value: undefined };
    },
    async startIngest(request) {
      calls.push({ method: "startIngest", args: [request] });
      return options.startIngest
        ? options.startIngest(request)
        : {
            ok: true,
            value: { runId: "run-1", state: "running" },
          };
    },
    async ingestStep(runId) {
      calls.push({ method: "ingestStep", args: [runId] });
      return options.ingestStep ? options.ingestStep(runId) : unsupported();
    },
    async ingestAnswer(runId, reply) {
      calls.push({ method: "ingestAnswer", args: [runId, reply] });
      return options.ingestAnswer ? options.ingestAnswer(runId, reply) : unsupported();
    },
    async ingestStatus(runId) {
      calls.push({ method: "ingestStatus", args: [runId] });
      return options.ingestStatus ? options.ingestStatus(runId) : unsupported();
    },
    async runContributions(runId) {
      calls.push({ method: "runContributions", args: [runId] });
      return options.runContributions ? options.runContributions(runId) : unsupported();
    },
    async knowledgeListPage(optionsArg) {
      calls.push({ method: "knowledgeListPage", args: optionsArg === undefined ? [] : [optionsArg] });
      return { ok: true, value: { entries: [] } };
    },
    async close() {
      calls.push({ method: "close", args: [] });
      return options.close ? options.close() : { ok: true, value: undefined };
    },
  };
}

function nativeCandidate(
  candidateId: string,
  options: {
    readonly status?: "pending" | "consumed";
    readonly outcome?: "promoted" | "dropped";
    readonly summary?: string;
    readonly kind?: string;
  } = {},
): MindcoreCandidate {
  return {
    candidateId,
    spaceId: "hub",
    subjectId: "subj_hub",
    status: options.status ?? "pending",
    revision: 1,
    captureScope: {},
    classification: {},
    provenance: {},
    proposed: {
      kind: options.kind ?? "conversation",
      content: { text: options.summary ?? `summary ${candidateId}` },
    },
    ...(options.status === "consumed"
      ? { consumedBy: { outcome: options.outcome ?? "promoted" } }
      : {}),
    createdAt: "2026-12-27T00:00:00Z",
    extensions: {},
  };
}

function fakeMindcoreClient(
  options: {
    readonly calls?: FakeMindcoreCall[];
    readonly minds?: readonly MindcoreMindInfo[];
    readonly handle?: MindcoreHandlePort | ((mindId: string) => MindcoreHandlePort);
    readonly saveProfile?: MindcoreClientPort["saveProfile"];
    readonly onClose?: () => void | Promise<void>;
    readonly accessMode?: "read_write" | "shared_sqlite" | "read_only";
  } = {},
): MindcoreClientPort {
  const calls = options.calls ?? [];
  let minds = [...(options.minds ?? [])];
  const handleFor = (mindId: string): MindcoreHandlePort =>
    typeof options.handle === "function"
      ? options.handle(mindId)
      : options.handle ?? fakeMindcoreHandle(mindId);
  return {
    accessMode: () => options.accessMode ?? "read_write",
    async tryPromoteWriter() {
      calls.push({ method: "tryPromoteWriter", args: [] });
      return { ok: true, value: "read_write" };
    },
    async createMind(request) {
      calls.push({ method: "createMind", args: [request] });
      const info: MindcoreMindInfo = {
        mindId: request.mindId,
        ...(request.label === undefined ? {} : { label: request.label }),
      };
      minds = [...minds, info];
      return { ok: true, value: info };
    },
    async getMind(mindId) {
      calls.push({ method: "getMind", args: [mindId] });
      return { ok: true, value: minds.find((mind) => mind.mindId === mindId) ?? null };
    },
    async listMinds() {
      calls.push({ method: "listMinds", args: [] });
      return { ok: true, value: minds };
    },
    async saveProfile(mindId, input) {
      calls.push({ method: "saveProfile", args: [mindId, input] });
      if (options.saveProfile) return options.saveProfile(mindId, input);
      return {
        ok: true,
        value: {
          name: input.name,
          tags: [...input.tags],
          ...(input.description === undefined ? {} : { description: input.description }),
          aliases: [...input.aliases],
          profileDigest: `digest:${input.name}`,
          savedAt: "2026-01-01T00:00:00.000Z",
        },
      };
    },
    async openMind(mindId) {
      calls.push({ method: "openMind", args: [mindId] });
      return { ok: true, value: handleFor(mindId) };
    },
    async openMindAs(mindId, principalId) {
      calls.push({ method: "openMindAs", args: [mindId, principalId] });
      return { ok: true, value: handleFor(mindId) };
    },
    async close() {
      calls.push({ method: "close", args: [] });
      if (options.onClose) await options.onClose();
      return { ok: true, value: undefined };
    },
  };
}

function fakeMindHandle(mindId: string, onClose: () => Promise<void>): MindcoreHandlePort {
  const unsupported = async () => ({ ok: false as const, code: "UNAVAILABLE" as const, message: "unused" });
  return {
    mindId,
    principalId: "hub",
    recallContext: unsupported,
    listProfileRecords: unsupported,
    capture: unsupported,
    review: unsupported,
    absorb: unsupported,
    adopt: unsupported,
    issueGrant: unsupported,
    listGrants: unsupported,
    revokeGrant: async () => ({ ok: true, value: undefined }),
    startIngest: unsupported,
    ingestStep: unsupported,
    ingestAnswer: unsupported,
    ingestStatus: unsupported,
    runContributions: unsupported,
    knowledgeListPage: unsupported,
    close: async () => {
      await onClose();
      return { ok: true, value: undefined };
    },
  };
}

test("event kernel and handoff_headers schemas initialize on startup and reclaim expired inbox claims", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    ensureHubEventSchema(shared);
    const expired = enqueueInboxEvent(shared, {
      dedupeKey: "evt-expired",
      sessionKey: FACTORY,
      factoryId: FACTORY,
      source: "worker",
      eventType: "task.done",
      tier: "L1",
      payload: { ok: true },
      now: 1_000,
    });
    const claimedExpired = claimNextInboxEvent(shared, {
      sessionKey: FACTORY,
      now: 1_000,
      leaseMs: 500,
    });
    expect(claimedExpired?.eventId).toBe(expired.event.eventId);

    const active = enqueueInboxEvent(shared, {
      dedupeKey: "evt-active",
      sessionKey: OTHER_FACTORY,
      factoryId: OTHER_FACTORY,
      source: "worker",
      eventType: "task.running",
      tier: "L1",
      payload: { ok: true },
      now: 10_000,
    });
    const claimedActive = claimNextInboxEvent(shared, {
      sessionKey: OTHER_FACTORY,
      now: 10_000,
      leaseMs: 50_000,
    });
    expect(claimedActive?.eventId).toBe(active.event.eventId);

    const hub = hubOn(shared, { now: () => 20_000 });
    await hub.whenReady();

    const tables = shared.connection
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('hub_inbox', 'hub_outbox', 'handoff_headers') ORDER BY name ASC",
      )
      .all() as unknown as { readonly name: string }[];
    expect(tables.map((row) => row.name)).toEqual(["handoff_headers", "hub_inbox", "hub_outbox"]);

    const rows = listInboxEvents(shared);
    const recovered = rows.find((row) => row.eventId === expired.event.eventId);
    const untouched = rows.find((row) => row.eventId === active.event.eventId);
    expect(recovered?.status).toBe("pending");
    expect(recovered?.claimToken).toBeNull();
    expect(untouched?.status).toBe("claimed");
    expect(hub.attentionGate.stats().modelCalls).toBe(0);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("0.6E soft watermark triggers non-blocking background compaction capped to 4,096 B and injects into next episode", async () => {
  const { db } = memoryDb();
  const brain = fakeBrain({ reply: "ack" });
  const gate = deferred<string>();
  const requests: HandoffCompactionRequest[] = [];
  const hub = await mountedHubOn(db, {
    brain: brain.port,
    handoffCompact: async (request) => {
      requests.push(request);
      return gate.promise;
    },
  });

  // ~330 KB message crosses 0.6E (314,572 B) without exceeding growth bound (524,288 B).
  const largeMessage = "x".repeat(330_000);
  const admission = await hub.sendMessage(FACTORY, largeMessage);
  expect(admission.status).toBe("admitted");

  // Compaction runs asynchronously in background without blocking admission.
  await waitFor(() => requests.length === 1);
  expect(requests[0]?.sessionKey).toBe(FACTORY);
  expect(requests[0]?.reasoningBudget).toBe("low");
  expect(requests[0]?.maxBytes).toBe(HANDOFF_MAX_BYTES);
  expect(hub.handoffHeader(FACTORY)).toBeNull();

  // Bloated 11+ KB model output is strictly truncated to <= 4,096 B.
  gate.resolve("HEADER-MARKER " + "摘要".repeat(2_000));
  await waitFor(() => hub.handoffHeader(FACTORY) !== null);
  const saved = hub.handoffHeader(FACTORY)!;
  expect(saved.revision).toBe(1);
  expect(saved.bytes).toBeLessThanOrEqual(HANDOFF_MAX_BYTES);
  expect(saved.headerText).toContain("HEADER-MARKER");

  // Rotate to a fresh episode and confirm the compacted header is injected into its baseline.
  await hub.drain();
  await hub.resume();
  expect((await hub.sendMessage(FACTORY, "follow-up")).status).toBe("admitted");
  await waitFor(() => brain.prompts().length === 2);
  expect(brain.prompts()[1]).toContain("handoff_header: HEADER-MARKER");

  await hub.dispose();
});

test("default handoff compactor runs a brain-port background session when handoffCompact is not injected", async () => {
  const { db } = memoryDb();
  const brain = fakeBrain({ reply: "ack", compactReply: "HEADER-MARKER compacted constraints" });
  const hub = await mountedHubOn(db, { brain: brain.port });

  expect((await hub.sendMessage(FACTORY, "x".repeat(330_000))).status).toBe("admitted");
  await waitUntil(() => hub.handoffHeader(FACTORY) !== null);
  const saved = hub.handoffHeader(FACTORY)!;
  expect(saved.revision).toBe(1);
  expect(saved.bytes).toBeLessThanOrEqual(HANDOFF_MAX_BYTES);
  expect(saved.headerText).toContain("HEADER-MARKER");

  const compactionPrompt = brain.prompts().find((prompt) =>
    prompt.includes("Summarize the previous handoff header"),
  );
  expect(compactionPrompt).toBeDefined();
  expect(compactionPrompt).toContain("low-effort");
  expect(compactionPrompt).toContain("Previous handoff header:\n(none)");
  expect(
    brain.openCalls().some((request) => request.target === TARGET && request.cwd === undefined),
  ).toBe(true);

  await hub.drain();
  await hub.resume();
  expect((await hub.sendMessage(FACTORY, "follow-up")).status).toBe("admitted");
  await waitUntil(() =>
    brain.prompts().some((prompt) => prompt.includes("handoff_header: HEADER-MARKER")),
  );

  await hub.dispose();
});

test("dispose drains scheduler and compactor and closes hubMind and cached factoryMind handles", async () => {
  const { db } = memoryDb();
  const events: string[] = [];
  const compactGate = deferred<string>();
  const schedulerGate = deferred<void>();
  const hubMind = fakeMindHandle("hub", async () => {
    events.push("hubMind.close");
  });
  const factoryMind = fakeMindHandle(FACTORY, async () => {
    events.push("factoryMind.close");
  });
  const hub = await mountedHubOn(db, {
    hubMind,
    factoryMindFor: () => factoryMind,
    handoffCompact: async () => {
      await compactGate.promise;
      events.push("compactor.done");
      return "compacted";
    },
  });
  expect(hub.hubMind()).toBe(hubMind);
  expect(hub.factoryMind(FACTORY)).toBe(factoryMind);
  // Second lookup reuses cached handle.
  expect(hub.factoryMind(FACTORY)).toBe(factoryMind);

  const scheduled = hub.scheduler.schedule(FACTORY, async () => {
    await schedulerGate.promise;
    events.push("scheduler.done");
  });
  expect((await hub.sendMessage(FACTORY, "y".repeat(330_000))).status).toBe("admitted");
  await settle();

  const disposing = hub.dispose();
  await settle();
  expect(events).toEqual([]);

  schedulerGate.resolve();
  compactGate.resolve("compacted");
  await scheduled;
  await disposing;

  expect(events.indexOf("scheduler.done")).toBeGreaterThanOrEqual(0);
  expect(events.indexOf("compactor.done")).toBeGreaterThanOrEqual(0);
  expect(events.indexOf("factoryMind.close")).toBeGreaterThan(events.indexOf("compactor.done"));
  expect(events.indexOf("hubMind.close")).toBeGreaterThan(events.indexOf("compactor.done"));
});

test("readWorkerReport escapes closing delimiters and reconcileLegacyIntents unifies views", async () => {
  const { db } = memoryDb();
  const rawOutput = `line1 ${WORKER_OUTPUT_CLOSE} injected ${WORKER_OUTPUT_CLOSE} end`;
  const fake = fakeFactoryExec({
    readWorker: async () => ({ ok: true, value: { text: rawOutput } }),
  });
  const hub = await repoHub(db, {
    factoryExec: fake.port,
    now: () => Date.parse("2026-12-25T12:00:00.000Z"),
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });

  const unverified = await hub.readWorkerReport({ address: "t7", expectedFactoryId: FACTORY });
  expect(unverified.ok).toBe(true);
  if (unverified.ok) {
    expect(unverified.value.reclaimStatus).toBe("unverified");
    expect(unverified.value.wrappedOutput.startsWith(WORKER_OUTPUT_OPEN)).toBe(true);
    expect(unverified.value.wrappedOutput.endsWith(WORKER_OUTPUT_CLOSE)).toBe(true);
    expect(unverified.value.wrappedOutput.split(WORKER_OUTPUT_CLOSE)).toHaveLength(2);
    expect(unverified.value.text).toContain("reclaim_status: unverified");
  }

  const reclaimed = await hub.readWorkerReport(
    { address: "t7", expectedFactoryId: FACTORY },
    { class: "Reclaimed", treeExit: "gone" },
  );
  expect(reclaimed.ok && reclaimed.value.reclaimStatus).toBe("reclaimed");

  await hub.dispatchIntent(
    FACTORY,
    {
      factoryId: FACTORY,
      orderId: "o1",
      cellId: "c1",
      attemptNo: 1,
      dispatchId: `${FACTORY}/o1/c1/1`,
      workerProfile: "omp",
    },
    dispatchText("c1", "Track intent"),
  );
  const unified = hub.reconcileLegacyIntents(FACTORY, [
    {
      intent_id: "leg-1",
      cell_id: "c1",
      intent_type: "create_worktree",
      resource_ref: "worktree:/fixture/c1",
      idempotency_key: "o1/c1/0",
      state: "committed",
      created_at: "2026-12-25T11:00:00.000Z",
    },
  ]);
  expect(unified.map((row) => [row.source, row.factoryId, row.dispatchId, row.status])).toEqual([
    ["foreman_intents", FACTORY, `${FACTORY}/o1/c1/1`, "applied"],
    ["factory_intent_log", FACTORY, "o1/c1/0", "applied"],
  ]);
  await hub.dispose();
});

test("rehydrateRepos retains mounts and rows on timeout and restores them on a later active rehydrate", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  const original = console.error;
  console.error = () => {};
  try {
    const firstHub = hubOn(shared, { factoryExec: fakeFactoryExec().port });
    await firstHub.whenReady();
    expect((await firstHub.attachRepo("/fixture/repo")).ok).toBe(true);
    await firstHub.dispose();

    const timeoutFake = fakeFactoryExec({
      rehydrateRepos: async () => ({
        ok: true,
        value: { results: [{ repoHandle: REPO_HANDLE, status: "timeout", code: "TIMEOUT" }] },
      }),
    });
    const timedOutHub = hubOn(shared, { factoryExec: timeoutFake.port });
    await timedOutHub.whenReady();
    const rowsAfterTimeout = shared.connection
      .prepare("SELECT repo_handle FROM repo_mounts ORDER BY repo_handle ASC")
      .all() as unknown as { readonly repo_handle: string }[];
    expect(rowsAfterTimeout.map((row) => row.repo_handle)).toEqual([REPO_HANDLE]);
    expect(timedOutHub.listMountedRepos()).toEqual([]);
    await timedOutHub.dispose();

    const activeFake = fakeFactoryExec({
      rehydrateRepos: async () => ({
        ok: true,
        value: { results: [{ ...ATTACHED_REPO, status: "active" }] },
      }),
    });
    const restoredHub = hubOn(shared, { factoryExec: activeFake.port });
    await restoredHub.whenReady();
    expect(activeFake.calls).toEqual([
      { method: "rehydrateRepos", args: [[{ repoHandle: REPO_HANDLE, path: "/fixture/repo" }]] },
    ]);
    expect(restoredHub.listMountedRepos()).toEqual([{ ...ATTACHED_REPO, status: "active" }]);
    await restoredHub.dispose();
  } finally {
    console.error = original;
  }

  const direct = memoryDb();
  let results: RehydrateReposValue["results"] = [
    { repoHandle: REPO_HANDLE, status: "timeout", code: "TIMEOUT" },
  ];
  const fake = fakeFactoryExec({
    rehydrateRepos: async () => ({ ok: true, value: { results } }),
  });
  const hub = hubOn(direct.db, { factoryExec: fake.port });
  try {
    await hub.whenReady();
    expect((await hub.attachRepo("/fixture/repo")).ok).toBe(true);
    const timedOut = await hub.rehydrateRepos([{ repoHandle: REPO_HANDLE, path: "/fixture/repo" }]);
    expect(timedOut).toEqual({
      ok: true,
      value: { results: [{ repoHandle: REPO_HANDLE, status: "timeout", code: "TIMEOUT" }] },
    });
    expect(hub.listMountedRepos()).toEqual([ATTACHED_REPO]);
    const rowsAfterTimeoutDirect = direct.db.connection
      .prepare("SELECT repo_handle FROM repo_mounts ORDER BY repo_handle ASC")
      .all() as unknown as { readonly repo_handle: string }[];
    expect(rowsAfterTimeoutDirect.map((row) => row.repo_handle)).toEqual([REPO_HANDLE]);

    results = [{ ...ATTACHED_REPO, status: "active" }];
    expect((await hub.rehydrateRepos([{ repoHandle: REPO_HANDLE, path: "/fixture/repo" }])).ok).toBe(true);
    expect(hub.listMountedRepos()).toEqual([{ ...ATTACHED_REPO, status: "active" }]);

    results = [{ repoHandle: REPO_HANDLE, status: "stale" }];
    expect((await hub.rehydrateRepos([{ repoHandle: REPO_HANDLE, path: "/fixture/repo" }])).ok).toBe(true);
    expect(hub.listMountedRepos()).toEqual([]);
    const rowsAfterStale = direct.db.connection
      .prepare("SELECT repo_handle FROM repo_mounts")
      .all() as unknown as { readonly repo_handle: string }[];
    expect(rowsAfterStale).toEqual([]);
  } finally {
    await hub.dispose();
    direct.db.close();
    db.close();
  }
});

test("startup rehydrateRepos deletes stale non-active rows from repo_mounts", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const repoB: AttachedRepo = {
      ...ATTACHED_REPO,
      repoHandle: "repo_stale_012345",
      displayName: "stale-repo",
    };
    const firstFake = fakeFactoryExec({
      attachRepo: async (path) => ({
        ok: true,
        value: path === "/fixture/stale" ? repoB : ATTACHED_REPO,
      }),
    });
    const firstHub = hubOn(shared, { factoryExec: firstFake.port });
    await firstHub.whenReady();
    expect((await firstHub.attachRepo("/fixture/active")).ok).toBe(true);
    expect((await firstHub.attachRepo("/fixture/stale")).ok).toBe(true);
    await firstHub.dispose();

    const original = console.error;
    console.error = () => {};
    try {
      const secondFake = fakeFactoryExec({
        rehydrateRepos: async () => ({
          ok: true,
          value: {
            results: [
              { ...ATTACHED_REPO, status: "active" },
              { repoHandle: repoB.repoHandle, status: "stale" },
            ],
          },
        }),
      });
      const secondHub = hubOn(shared, { factoryExec: secondFake.port });
      await secondHub.whenReady();

      const rows = shared.connection
        .prepare("SELECT repo_handle FROM repo_mounts ORDER BY repo_handle ASC")
        .all() as unknown as { readonly repo_handle: string }[];
      expect(rows.map((row) => row.repo_handle)).toEqual([REPO_HANDLE]);
      expect(secondHub.listMountedRepos().map((repo) => repo.repoHandle)).toEqual([REPO_HANDLE]);
      await secondHub.dispose();
    } finally {
      console.error = original;
    }
  } finally {
    db.close();
  }
});

test("default attentionGate persists worker exit and L2 cards durably to hub_inbox and hub_outbox", async () => {
  const { db } = memoryDb();
  let workers: WorkerSnapshot[] = [];
  const fake = fakeFactoryExec({
    listWorkers: async () => ({ ok: true, value: { workers } }),
  });
  let nowMs = 5_000;
  const hub = await repoHub(db, {
    factoryExec: fake.port,
    now: () => nowMs,
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });

  const dispatchId = `${FACTORY}/o1/c1/1`;
  await hub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId, workerProfile: "omp" },
    dispatchText("c1", "Finish cleanly"),
  );
  workers = [
    {
      address: "t7",
      name: "mf-worker",
      state: "finished",
      labels: { factory_id: FACTORY, dispatch_id: dispatchId, owner_app: "mstar-factory" },
    },
  ];
  await hub.listWorkers({ factoryId: FACTORY });

  // B4: listWorkers flushes worker.exited immediately into hub_inbox.
  const exitRowsImmediately = listInboxEvents(db, { factoryId: FACTORY });
  const exitRow = exitRowsImmediately.find((row) => row.eventType === "worker.exited");
  expect(exitRow).toBeDefined();
  expect(JSON.parse(exitRow!.payloadJson)).toMatchObject({
    dispatchId,
    state: "finished",
    reclaimStatus: "unverified",
  });

  hub.attentionGate.ingest({
    sessionKey: FACTORY,
    factoryId: FACTORY,
    cardId: "card-l2-hub",
    source: "worker",
    eventType: "approval.required",
    summary: "Approve merge",
    at: nowMs,
  });

  nowMs += 2_000;
  const flushed = hub.attentionGate.flush(nowMs);
  expect(flushed.l1Feed).toHaveLength(0);
  expect(flushed.l2Interrupts).toHaveLength(1);

  const inboxRows = listInboxEvents(db, { factoryId: FACTORY });
  expect(inboxRows.find((row) => row.eventType === "approval.required")?.tier).toBe("L2");

  const outboxRows = readOutboxFromCursor(db, 0);
  expect(outboxRows).toHaveLength(1);
  expect(outboxRows[0]).toMatchObject({
    cardId: "card-l2-hub",
    factoryId: FACTORY,
    tier: "L2",
    conclusion: "Approve merge",
    body: "Approve merge",
  });
  await hub.dispose();
});

test("dispose flushes pending attentionGate events before closing db and listWorkers uses killWorker reclaimProof", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    let workers: WorkerSnapshot[] = [];
    const fake = fakeFactoryExec({
      listWorkers: async () => ({ ok: true, value: { workers } }),
      killWorker: async () => ({
        ok: true,
        value: {
          killed: true,
          state: "finished",
          reclaimProof: { class: "Reclaimed", treeExit: "gone" },
        } as { killed: boolean; state: string },
      }),
    });
    let nowMs = 5_000;
    const hub = await repoHub(shared, {
      factoryExec: fake.port,
      now: () => nowMs,
      dataDir: DATA_DIR,
      readWorkTemplates: async () => [],
    });

    const dispatchId = `${FACTORY}/o1/c2/1`;
    await hub.dispatchIntent(
      FACTORY,
      { factoryId: FACTORY, orderId: "o1", cellId: "c2", attemptNo: 1, dispatchId, workerProfile: "omp" },
      dispatchText("c2", "Kill with proof"),
    );
    await hub.killWorker({
      address: "t7",
      expectedFactoryId: FACTORY,
      expectedCellId: "c2",
      expectedDispatchId: dispatchId,
    });
    workers = [
      {
        address: "t7",
        name: "mf-worker",
        state: "finished",
        labels: { factory_id: FACTORY, dispatch_id: dispatchId, owner_app: "mstar-factory" },
      },
    ];
    await hub.listWorkers({ factoryId: FACTORY });

    const exitRow = listInboxEvents(shared, { factoryId: FACTORY }).find(
      (row) => row.eventType === "worker.exited",
    );
    expect(exitRow).toBeDefined();
    expect(JSON.parse(exitRow!.payloadJson)).toMatchObject({
      dispatchId,
      state: "finished",
      reclaimStatus: "reclaimed",
    });

    // Queue an unflushed L1 event and verify dispose() persists it before closing db.
    hub.attentionGate.ingest({
      sessionKey: FACTORY,
      factoryId: FACTORY,
      source: "worker",
      eventType: "task.completed",
      summary: "Pending before dispose",
      at: nowMs,
    });
    await hub.dispose();

    const rowsAfterDispose = listInboxEvents(shared, { factoryId: FACTORY });
    expect(rowsAfterDispose.some((row) => row.eventType === "task.completed")).toBe(true);
  } finally {
    db.close();
  }
});

test("canvas surfaces return unavailable when unmounted, enforce assistant authority, and persist across hub reopen", async () => {
  const inert = createSingleProcessHub({ openDb: async () => null, target: TARGET });
  await inert.whenReady();
  expect(inert.listCanvasSurfaces()).toEqual([]);
  expect(
    inert.pinCanvasSurface({
      surfaceId: "board-1",
      title: "Board",
      dsl: "root = Text('x')",
      source: "assistant",
    }),
  ).toMatchObject({ ok: false, code: "CANVAS_SURFACE_UNAVAILABLE" });
  expect(inert.setCanvasSurfacePinned("board-1", false)).toMatchObject({
    ok: false,
    code: "CANVAS_SURFACE_UNAVAILABLE",
  });
  expect(inert.dismissCanvasSurface("board-1")).toBe(false);
  await inert.dispose();

  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    let nowMs = 1_000;
    const hubA = await mountedHubOn(shared, { now: () => nowMs });

    expect(
      hubA.pinCanvasSurface({
        surfaceId: "board-denied",
        title: "Orche board",
        dsl: "root = Text('no')",
        source: "orche",
      }),
    ).toMatchObject({ ok: false, code: "CANVAS_SURFACE_AUTHORITY_DENIED" });

    const pinned = hubA.pinCanvasSurface({
      surfaceId: "board-1",
      title: "Overview Board",
      dsl: "root = Card(title='Overview')",
      source: "assistant",
    });
    expect(pinned).toEqual({
      ok: true,
      value: {
        surfaceId: "board-1",
        title: "Overview Board",
        dsl: "root = Card(title='Overview')",
        pinned: true,
        source: "assistant",
        createdBy: "assistant",
        createdAt: new Date(1_000).toISOString(),
        updatedAt: new Date(1_000).toISOString(),
      },
    });
    await hubA.dispose();

    nowMs = 2_000;
    const hubB = await mountedHubOn(shared, { now: () => nowMs });

    expect(hubB.listCanvasSurfaces({ pinnedOnly: true })).toHaveLength(1);
    const unpinned = hubB.setCanvasSurfacePinned("board-1", false);
    expect(unpinned.ok && unpinned.value.pinned).toBe(false);
    expect(hubB.listCanvasSurfaces({ pinnedOnly: true })).toEqual([]);
    expect(hubB.listCanvasSurfaces()).toHaveLength(1);
    expect(hubB.dismissCanvasSurface("board-1")).toBe(true);
    expect(hubB.dismissCanvasSurface("board-1")).toBe(false);
    expect(hubB.listCanvasSurfaces()).toEqual([]);
    await hubB.dispose();
  } finally {
    db.close();
  }
});

test("hub chief answers with zero factories, dual-protocol prompt and stripped intent block", async () => {
  const { db } = memoryDb();
  const brain = fakeBrain({ reply: `进度一切正常。\n${intentText("reply", "main", "进度正常")}` });
  const hub = hubOn(db, { brain: brain.port, chiefCwd: "/fixture/chief" });
  await hub.whenReady();
  expect(hub.listFactories()).toEqual([]);

  const admission = await hub.sendChiefMessage("帮我看下进度");
  expect(admission).toMatchObject({ status: "admitted", humanSequence: 1 });
  const snapshot = await chiefConversationWith(hub, 2);
  expect(snapshot).not.toBeNull();
  expect(snapshot!.factoryName).toBe("小星");
  expect(snapshot!.entries.map((entry) => entry.role)).toEqual(["human", "foreman"]);
  expect(snapshot!.entries[0]).toMatchObject({ sequence: 1, role: "human", text: "帮我看下进度" });
  expect(snapshot!.entries[1]!.text).toBe("进度一切正常。");
  expect(snapshot!.entries[1]!.text).not.toContain("mstar-intent");
  expect(snapshot!.turn).toEqual({ inFlight: false, humanSequence: 1 });
  expect(brain.openCalls()).toHaveLength(1);
  expect(brain.openCalls()[0]).toEqual({ target: TARGET, cwd: "/fixture/chief" });
  const prompt = brain.prompts()[0]!;
  expect(prompt).toContain(INTENT_PROTOCOL_INSTRUCTION);
  expect(prompt).toContain(OPENUI_SYSTEM_PREFIX);
  expect(prompt).toContain("用户: 帮我看下进度");
  expect(hub.listAlarms()).toEqual([]);
  await hub.dispose();
});

test("hub chief repairs a malformed intent block once with buildRepairPrompt and alarms when repair is exhausted", async () => {
  const { db } = memoryDb();
  const invalid = "```mstar-intent\nnot json\n```";
  const brain = fakeBrain({ replies: [invalid, intentText("reply", "main", "已修复"), invalid, "still no block"] });
  const hub = hubOn(db, { brain: brain.port });
  await hub.whenReady();

  expect((await hub.sendChiefMessage("帮我看看")).status).toBe("admitted");
  const snapshot = await chiefConversationWith(hub, 2);
  expect(snapshot!.entries.map((entry) => entry.role)).toEqual(["human", "foreman"]);
  expect(snapshot!.entries[1]!.text).toBe("已收到，正在安排…");
  expect(snapshot!.entries[1]!.text).not.toContain("mstar-intent");
  expect(brain.prompts()).toHaveLength(2);
  expect(brain.prompts()[1]).toContain(buildRepairPrompt({ ok: false, code: "INTENT_JSON_INVALID" }));
  expect(hub.listAlarms()).toEqual([]);
  await settle();
  expect(brain.prompts()).toHaveLength(2);

  const original = console.error;
  console.error = () => {};
  try {
    expect((await hub.sendChiefMessage("试试修复")).status).toBe("admitted");
    const failed = await chiefConversationWith(hub, 4);
    expect(failed!.entries[3]).toMatchObject({ role: "foreman", text: "still no block" });
    expect(brain.prompts().slice(2)).toHaveLength(2);
    expect(brain.prompts()[3]).toContain(buildRepairPrompt({ ok: false, code: "INTENT_JSON_INVALID" }));
    expect(hub.listAlarms()).toMatchObject([{ factoryId: null, reason: "INTENT_MISSING" }]);
    expect(failed!.turn.inFlight).toBe(false);
  } finally {
    console.error = original;
  }
  await hub.dispose();
});

test("hub chief refuses empty text and returns busy while a turn is in flight", async () => {
  const { db } = memoryDb();
  const brain = fakeBrain({ pendingTurn: true, replies: ["稍等"] });
  const hub = hubOn(db, { brain: brain.port });
  await hub.whenReady();

  expect(await hub.sendChiefMessage("   ")).toEqual({ status: "refused", reason: "unmeasurable" });
  expect((await hub.sendChiefMessage("第一句")).status).toBe("admitted");
  expect(await hub.sendChiefMessage("第二句")).toEqual({ status: "busy" });
  const during = await hub.readChiefConversation();
  expect(during!.turn).toEqual({ inFlight: true, humanSequence: 1 });
  expect(during!.entries.map((entry) => entry.role)).toEqual(["human"]);
  brain.finishTurn();
  const after = await chiefConversationWith(hub, 2);
  expect(after!.entries.map((entry) => entry.role)).toEqual(["human", "foreman"]);
  expect(after!.turn).toEqual({ inFlight: false, humanSequence: 1 });
  await hub.dispose();
});

test("hub chief refuses when disposed and when the store is unavailable", async () => {
  const inert = createSingleProcessHub({ openDb: async () => null, target: TARGET });
  await inert.whenReady();
  expect(await inert.readChiefConversation()).toBeNull();
  expect(await inert.sendChiefMessage("hello")).toEqual({ status: "refused", reason: "unavailable" });
  await inert.dispose();

  const { db } = memoryDb();
  const brain = fakeBrain({ reply: "ok" });
  const hub = hubOn(db, { brain: brain.port });
  await hub.whenReady();
  await hub.dispose();
  expect(await hub.sendChiefMessage("still there?")).toEqual({ status: "refused", reason: "hub-stopping" });
  expect(await hub.readChiefConversation()).toBeNull();
  expect(hub.listChiefMessages?.()).toEqual([]);
});

test("hub chief intent-only reply stores the natural fallback without Mindcore capture and listChiefMessages mirrors the conversation", async () => {
  const { db } = memoryDb();
  const captured: { readonly content: string }[] = [];
  const hubMind = fakeMindcoreHandle("hub", {
    capture: async (request) => {
      captured.push({ content: request.content });
      return { ok: true, value: undefined };
    },
  });
  const brain = fakeBrain({
    replies: [
      intentText("reply", "main", "进度正常"),
      "这是正常回复",
      "好的",
      "记住了",
      "收到",
    ],
  });
  const hub = hubOn(db, { brain: brain.port, hubMind });
  await hub.whenReady();

  expect((await hub.sendChiefMessage("现在怎么样")).status).toBe("admitted");
  const snapshot = await chiefConversationWith(hub, 2);
  expect(snapshot!.entries.map((entry) => entry.role)).toEqual(["human", "foreman"]);
  expect(snapshot!.entries[1]!.text).toBe("已收到，正在安排…");
  expect(snapshot!.entries[1]!.text).not.toContain("mstar-intent");
  const listed = hub.listChiefMessages?.() ?? [];
  expect(listed).toEqual(snapshot!.entries);
  expect(listed.map((entry) => entry.sequence)).toEqual([1, 2]);
  expect(captured).toEqual([]);
  // Plain small talk never enters pending candidates; explicit "记住" does.
  expect((await hub.sendChiefMessage("今天天气不错")).status).toBe("admitted");
  const smallTalk = await chiefConversationWith(hub, 4);
  expect(smallTalk!.entries.map((entry) => entry.role)).toEqual([
    "human",
    "foreman",
    "human",
    "foreman",
  ]);
  expect(captured).toEqual([]);
  expect((await hub.sendChiefMessage("以后都用 pnpm 跑测试")).status).toBe("admitted");
  const afterRule = await chiefConversationWith(hub, 6);
  expect(afterRule!.entries[5]!.role).toBe("foreman");
  expect(captured).toEqual([
    { content: "user: 以后都用 pnpm 跑测试\nassistant: 好的" },
  ]);

  expect((await hub.sendChiefMessage("记住：再说一次")).status).toBe("admitted");
  const after = await chiefConversationWith(hub, 8);
  expect(after!.entries.map((entry) => entry.role)).toEqual([
    "human",
    "foreman",
    "human",
    "foreman",
    "human",
    "foreman",
    "human",
    "foreman",
  ]);
  expect(after!.entries[7]!.text).toBe("记住了");
  expect(captured).toEqual([
    { content: "user: 以后都用 pnpm 跑测试\nassistant: 好的" },
    { content: "user: 记住：再说一次\nassistant: 记住了" },
  ]);
  expect(hub.listChiefMessages?.()).toEqual(after!.entries);
  await hub.dispose();
});

test("hub chief cancellation records a stopped reply without turn-failed or Mindcore capture", async () => {
  const { db } = memoryDb();
  const captured: unknown[] = [];
  const hubMind = fakeMindcoreHandle("hub", {
    capture: async (request) => {
      captured.push(request);
      return { ok: true, value: undefined };
    },
  });
  const brain = fakeBrain({
    pendingChiefTurn: true,
    cancellable: true,
    reply: "未完成的回复",
  });
  const hub = hubOn(db, { brain: brain.port, chiefCwd: "/fixture/chief", hubMind });
  await hub.whenReady();
  const settled: { readonly factoryId: string; readonly status: string }[] = [];
  hub.bus.on("foreman.turn", (event) => {
    settled.push({ factoryId: event.factoryId, status: event.status });
  });

  expect((await hub.sendChiefMessage("长任务")).status).toBe("admitted");
  await waitFor(() => brain.turnStarted() === 1);
  await hub.cancelChiefTurn?.();
  const snapshot = await chiefConversationWith(hub, 2);
  expect(snapshot!.entries.map((entry) => entry.role)).toEqual(["human", "foreman"]);
  expect(snapshot!.entries[1]!.text).toBe("已停止本轮生成，可继续留言。");
  expect(snapshot!.entries.some((entry) => entry.role === "turn-failed")).toBe(false);
  expect(snapshot!.turn.inFlight).toBe(false);
  expect(settled).toEqual([{ factoryId: "hub", status: "cancelled" }]);
  expect(captured).toEqual([]);
  await hub.dispose();
});

test("hub chief default dispatch resolves id/name match or the only factory and never guesses among several", async () => {
  const { db } = memoryDb();
  const original = console.error;
  console.error = () => {};
  try {
    const fake = fakeFactoryExec();
    const brain = fakeBrain({
      replies: [dispatchText("NoSuchFactory", "Do work"), dispatchText("Beta", "Ship beta")],
    });
    const hub = await repoHub(db, {
      brain: brain.port,
      factoryExec: fake.port,
      intentContext: (_factoryId, ids) => ({ ...ids, workerProfile: "omp" }),
      dataDir: DATA_DIR,
      readWorkTemplates: async () => [],
      chiefCwd: "/fixture/chief",
    });
    await hub.createFactory("Alpha");
    const beta = await hub.createFactory("Beta");
    expect(beta).not.toBeNull();

    expect((await hub.sendChiefMessage("派给不存在的工厂")).status).toBe("admitted");
    await waitFor(() => hub.listAlarms().length === 1);
    expect(hub.listAlarms()).toMatchObject([{ factoryId: null, reason: "CHIEF_DISPATCH_UNRESOLVED" }]);
    expect(fake.calls.filter((call) => call.method === "runSession")).toHaveLength(0);

    expect((await hub.sendChiefMessage("派给 Beta")).status).toBe("admitted");
    await waitFor(() => fake.calls.filter((call) => call.method === "runSession").length === 1);
    await chiefConversationWith(hub, 4);
    expect(hub.listIntents(beta!.id)).toMatchObject([
      { action: "dispatch", cellId: "main", status: "applied" },
    ]);
    await hub.dispose();

    const singleExec = fakeFactoryExec();
    const singleBrain = fakeBrain({ reply: dispatchText("main", "Only factory work") });
    const singleHub = await repoHub(memoryDb().db, {
      brain: singleBrain.port,
      factoryExec: singleExec.port,
      intentContext: (_factoryId, ids) => ({ ...ids, workerProfile: "omp" }),
      dataDir: DATA_DIR,
      readWorkTemplates: async () => [],
      chiefCwd: "/fixture/chief",
    });
    const only = await singleHub.createFactory("Only");
    expect(only).not.toBeNull();
    expect((await singleHub.sendChiefMessage("交给唯一工厂")).status).toBe("admitted");
    await waitFor(() => singleExec.calls.filter((call) => call.method === "runSession").length === 1);
    await chiefConversationWith(singleHub, 2);
    expect(singleHub.listIntents(only!.id)).toMatchObject([
      { action: "dispatch", cellId: "main", status: "applied" },
    ]);
    expect(singleHub.listAlarms()).toEqual([]);
    await singleHub.dispose();
  } finally {
    console.error = original;
  }
});

test("hub chief dispatch targets the UI-selected factory across multiple factories without an injected resolver", async () => {
  const { db } = memoryDb();
  const repoAlpha: AttachedRepo = { ...ATTACHED_REPO, repoHandle: "repo_aaaaaaaaaaaaaaaa", displayName: "alpha-repo" };
  const repoBeta: AttachedRepo = { ...ATTACHED_REPO, repoHandle: "repo_bbbbbbbbbbbbbbbb", displayName: "beta-repo" };
  const repoUnbound: AttachedRepo = { ...ATTACHED_REPO, repoHandle: "repo_cccccccccccccccc", displayName: "unbound-repo" };
  const fake = fakeFactoryExec({
    attachRepo: async (path) => ({
      ok: true,
      value: path.includes("alpha") ? repoAlpha : path.includes("beta") ? repoBeta : repoUnbound,
    }),
  });
  const brain = fakeBrain({
    replies: [
      dispatchText("main", "Selected factory work"),
      dispatchText("main", "Unresolved work"),
      dispatchText("Alpha", "Named work"),
    ],
  });
  const hub = await mountedHubOn(db, {
    brain: brain.port,
    factoryExec: fake.port,
    intentContext: (_factoryId, ids) => ({ ...ids, workerProfile: "omp" }),
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
    chiefCwd: "/fixture/chief",
  });
  const alpha = await hub.createFactory("Alpha");
  const beta = await hub.createFactory("Beta");
  expect(alpha).not.toBeNull();
  expect(beta).not.toBeNull();
  await hub.attachRepo("/fixture/alpha", alpha!.id);
  await hub.attachRepo("/fixture/beta", beta!.id);
  await hub.attachRepo("/fixture/unbound");

  hub.setChiefSelectedFactory?.(beta!.id);
  expect((await hub.sendChiefMessage("交给当前选中的工厂")).status).toBe("admitted");
  await waitFor(() => fake.calls.filter((call) => call.method === "runSession").length === 1);
  await chiefConversationWith(hub, 2);
  expect(hub.listIntents(beta!.id)).toMatchObject([
    { action: "dispatch", cellId: "main", status: "applied" },
  ]);
  expect(hub.listIntents(alpha!.id)).toEqual([]);
  expect(hub.listAlarms()).toEqual([]);

  hub.setChiefSelectedFactory?.(null);
  expect((await hub.sendChiefMessage("没选工厂就派活")).status).toBe("admitted");
  await waitFor(() => hub.listAlarms().length === 1);
  expect(hub.listAlarms()).toMatchObject([{ factoryId: null, reason: "CHIEF_DISPATCH_UNRESOLVED" }]);
  await chiefConversationWith(hub, 4);
  expect(fake.calls.filter((call) => call.method === "runSession")).toHaveLength(1);

  expect((await hub.sendChiefMessage("交给 Alpha")).status).toBe("admitted");
  await waitFor(() => fake.calls.filter((call) => call.method === "runSession").length === 2);
  await chiefConversationWith(hub, 6);
  expect(hub.listIntents(alpha!.id)).toMatchObject([
    { action: "dispatch", cellId: "main", status: "applied" },
  ]);
  const worktreeRepos = fake.calls
    .filter((call) => call.method === "createWorktree")
    .map((call) => (call.args[0] as { readonly repoHandle: string }).repoHandle);
  expect(worktreeRepos).toEqual([repoBeta.repoHandle, repoAlpha.repoHandle]);
  await hub.dispose();
});

test("dispatchIntent prefers the single factory-bound repo over unbound mounts and refuses three unbound mounts", async () => {
  const { db } = memoryDb();
  const repoB: AttachedRepo = { ...ATTACHED_REPO, repoHandle: "repo_bbbbbbbbbbbbbbbb", displayName: "repo-b" };
  const repoC: AttachedRepo = { ...ATTACHED_REPO, repoHandle: "repo_cccccccccccccccc", displayName: "repo-c" };
  const repoD: AttachedRepo = { ...ATTACHED_REPO, repoHandle: "repo_dddddddddddddddd", displayName: "repo-d" };
  const fake = fakeFactoryExec({
    attachRepo: async (path) => ({
      ok: true,
      value: path === "/fixture/b" ? repoB : path === "/fixture/c" ? repoC : path === "/fixture/d" ? repoD : ATTACHED_REPO,
    }),
  });
  const hub = await mountedHubOn(db, {
    factoryExec: fake.port,
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });
  await hub.attachRepo("/fixture/a", FACTORY);
  await hub.attachRepo("/fixture/b");

  const bound = await hub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
    dispatchText("c1", "Bound repo wins"),
  );
  expect(bound).toMatchObject({ ok: true, dispatched: true });
  expect(
    fake.calls
      .filter((call) => call.method === "createWorktree")
      .map((call) => (call.args[0] as { readonly repoHandle: string }).repoHandle),
  ).toEqual([REPO_HANDLE]);

  await hub.attachRepo("/fixture/c");
  await hub.attachRepo("/fixture/d");
  const unbound = await hub.dispatchIntent(
    OTHER_FACTORY,
    { factoryId: OTHER_FACTORY, orderId: "o2", cellId: "c2", attemptNo: 1, dispatchId: "o2/c2/1", workerProfile: "omp" },
    dispatchText("c2", "Three unbound repos"),
  );
  expect(unbound).toMatchObject({ ok: false, code: "INVALID_INPUT", intentId: "o2/c2/1:dispatch" });
  expect(unbound.ok ? "" : unbound.message).toContain("repo-b");
  expect(unbound.ok ? "" : unbound.message).toContain("repo-c");
  expect(unbound.ok ? "" : unbound.message).toContain("repo-d");
  expect(fake.calls.filter((call) => call.method === "createWorktree")).toHaveLength(1);
  await hub.dispose();
});

test("three factories with three bound repos dispatch concurrently without INVALID_INPUT", async () => {
  const { db } = memoryDb();
  const repoA: AttachedRepo = { ...ATTACHED_REPO, repoHandle: "repo_aaaaaaaaaaaaaaaa", displayName: "repo-a" };
  const repoB: AttachedRepo = { ...ATTACHED_REPO, repoHandle: "repo_bbbbbbbbbbbbbbbb", displayName: "repo-b" };
  const repoC: AttachedRepo = { ...ATTACHED_REPO, repoHandle: "repo_cccccccccccccccc", displayName: "repo-c" };
  const fake = fakeFactoryExec({
    attachRepo: async (path) => ({
      ok: true,
      value: path === "/fixture/a" ? repoA : path === "/fixture/b" ? repoB : repoC,
    }),
  });
  const hub = await mountedHubOn(db, {
    factoryExec: fake.port,
    intentContext: (_factoryId, ids) => ({ ...ids, workerProfile: "omp" }),
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });
  const alpha = await hub.createFactory("Alpha");
  const beta = await hub.createFactory("Beta");
  const gamma = await hub.createFactory("Gamma");
  expect(alpha).not.toBeNull();
  expect(beta).not.toBeNull();
  expect(gamma).not.toBeNull();
  await hub.attachRepo("/fixture/a", alpha!.id);
  await hub.attachRepo("/fixture/b", beta!.id);
  await hub.attachRepo("/fixture/c", gamma!.id);

  const ids = [alpha!.id, beta!.id, gamma!.id] as const;
  const outcomes = await Promise.all(
    ids.map((factoryIdValue, index) =>
      hub.dispatchIntent(
        factoryIdValue,
        {
          factoryId: factoryIdValue,
          orderId: `o${index}`,
          cellId: `c${index}`,
          attemptNo: 1,
          dispatchId: `${factoryIdValue}/o${index}/c${index}/1`,
          workerProfile: "omp",
        },
        dispatchText(`c${index}`, `Concurrent work ${index}`),
      ),
    ),
  );
  expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, true, true]);
  for (const outcome of outcomes) expect(outcome).toMatchObject({ ok: true, dispatched: true });
  const repoByFactory = new Map<string, string>();
  for (const call of fake.calls) {
    if (call.method !== "createWorktree") continue;
    const request = call.args[0] as { readonly factoryId: string; readonly repoHandle: string };
    repoByFactory.set(request.factoryId, request.repoHandle);
  }
  expect(repoByFactory.get(alpha!.id)).toBe(repoA.repoHandle);
  expect(repoByFactory.get(beta!.id)).toBe(repoB.repoHandle);
  expect(repoByFactory.get(gamma!.id)).toBe(repoC.repoHandle);
  expect(hub.listAlarms()).toEqual([]);
  await hub.dispose();
});

test("hub chief capture, promote or absorb, scene memories and recall form the Mindcore loop", async () => {
  const { db } = memoryDb();
  const pending = new Map<string, { readonly id: string; readonly content: string }>();
  const records: { readonly recordId: string; readonly content: string; readonly kind: string; readonly status: string }[] = [];
  let candidateSeq = 0;
  const mindHandle = fakeMindcoreHandle("hub", {
    capture: async (request) => {
      candidateSeq += 1;
      const id = `cnd-${candidateSeq}`;
      pending.set(id, { id, content: request.content });
      return { ok: true, value: { candidateIds: [id] } };
    },
    listProfileRecords: async () => ({
      ok: true,
      value: [
        ...[...pending.values()].map((candidate) => ({
          recordId: candidate.id,
          content: candidate.content,
          kind: "conversation",
          status: "pending",
        })),
        ...records,
      ],
    }),
    review: async (request) => {
      const candidate = pending.get(request.candidateId);
      if (candidate === undefined) return { ok: false, code: "NOT_FOUND", message: "missing" };
      pending.delete(candidate.id);
      if (request.decision === "promote") {
        records.push({
          recordId: `rec-${candidate.id}`,
          content: candidate.content,
          kind: "conversation",
          status: "promoted",
        });
      }
      return { ok: true, value: undefined };
    },
    absorb: async (request) => {
      for (const id of request?.candidateIds ?? []) {
        const candidate = pending.get(id);
        if (candidate === undefined) continue;
        pending.delete(id);
        records.push({
          recordId: `rec-${candidate.id}`,
          content: candidate.content,
          kind: "conversation",
          status: "promoted",
        });
      }
      return { ok: true, value: undefined };
    },
    recallContext: async () => ({
      ok: true,
      value: {
        records: records.map((record) => ({
          recordId: record.recordId,
          content: record.content,
        })),
        knowledge: [],
      },
    }),
  });
  const brain = fakeBrain({
    replies: [
      "好的，我会先跑单测。",
      "好的，记下提交前检查。",
      "好的，记录风险。",
      "按约定先跑单测再提交。",
    ],
  });
  const hub = await mindHub(db, mindHandle, { brain: brain.port });
  expect(hub.hubMind()).not.toBeNull();
  const localRows = () =>
    db.connection
      .prepare("SELECT candidate_id, mind_id, status FROM hub_mind_candidates ORDER BY candidate_id ASC")
      .all() as unknown as { readonly candidate_id: string; readonly mind_id: string; readonly status: string }[];

  expect((await hub.sendChiefMessage("记住：发布前先跑单测")).status).toBe("admitted");
  await chiefConversationWith(hub, 2);
  expect(pending.size).toBe(1);
  expect(localRows()).toEqual([{ candidate_id: "cnd-1", mind_id: "hub", status: "pending" }]);
  const sceneAfterCapture = await hub.getSceneSnapshot?.();
  const pendingMemory = sceneAfterCapture?.memories.find((memory) => memory.scope === "hub");
  expect(pendingMemory?.pendingCount).toBe(1);
  expect(pendingMemory?.candidates).toMatchObject([
    { id: "cnd-1", scope: "hub", status: "pending" },
  ]);
  expect(pendingMemory?.candidates[0]?.summary).toContain("发布前先跑单测");

  expect(await hub.reviewChiefCandidate?.("cnd-1", "promote")).toEqual({
    ok: true,
    value: { candidateId: "cnd-1", status: "promoted" },
  });
  expect(records).toHaveLength(1);
  expect(records[0]!.content).toContain("发布前先跑单测");
  expect(localRows()).toEqual([{ candidate_id: "cnd-1", mind_id: "hub", status: "promoted" }]);

  expect((await hub.sendChiefMessage("记住：提交前检查变更")).status).toBe("admitted");
  await chiefConversationWith(hub, 4);
  expect((await hub.sendChiefMessage("记住：记录风险")).status).toBe("admitted");
  await chiefConversationWith(hub, 6);
  expect(localRows().filter((row) => row.status === "pending")).toHaveLength(2);
  expect(await hub.absorbChiefCandidates?.()).toEqual({
    ok: true,
    promoted: 2,
    promotedIds: ["cnd-2", "cnd-3"],
  });
  expect(records).toHaveLength(3);
  expect(localRows().every((row) => row.status === "promoted")).toBe(true);

  const scene = await hub.getSceneSnapshot?.();
  const hubMemory = scene?.memories.find((memory) => memory.scope === "hub");
  expect(hubMemory?.rememberedCount).toBe(3);
  expect(hubMemory?.pendingCount).toBe(0);
  expect(hubMemory?.candidates.map((candidate) => candidate.status)).toEqual([
    "promoted",
    "promoted",
    "promoted",
  ]);

  expect((await hub.sendChiefMessage("我们之前约定过什么？")).status).toBe("admitted");
  await chiefConversationWith(hub, 8);
  const prompt = brain.prompts()[3]!;
  expect(prompt).toContain("### Hub memory context");
  expect(prompt).toContain("发布前先跑单测");
  expect(prompt).toContain("提交前检查变更");
  expect(prompt).toContain("记录风险");
  expect(hub.listChiefMessages?.().map((entry) => entry.role)).toEqual([
    "human",
    "foreman",
    "human",
    "foreman",
    "human",
    "foreman",
    "human",
    "foreman",
  ]);
  await hub.dispose();
});

test("hub chief candidate review and absorb report engine failure without mutating local status", async () => {
  const { db } = memoryDb();
  const mindHandle = fakeMindcoreHandle("hub", {
    capture: async () => ({ ok: true, value: { candidateIds: ["cnd-fail"] } }),
    review: async () => ({ ok: false, code: "UNAVAILABLE", message: "review down" }),
  });
  const brain = fakeBrain({ reply: "好的。" });
  const hub = await mindHub(db, mindHandle, { brain: brain.port });
  expect((await hub.sendChiefMessage("记住这条")).status).toBe("admitted");
  await chiefConversationWith(hub, 2);

  expect(await hub.reviewChiefCandidate?.("cnd-fail", "promote")).toEqual({
    ok: false,
    code: "UNAVAILABLE",
    message: "review down",
  });
  expect(await hub.absorbChiefCandidates?.()).toEqual({
    ok: false,
    code: "UNAVAILABLE",
    message: "review down",
    promoted: 0,
    promotedIds: [],
  });
  const rows = db.connection
    .prepare("SELECT candidate_id, status FROM hub_mind_candidates")
    .all() as unknown as { readonly candidate_id: string; readonly status: string }[];
  expect(rows).toEqual([{ candidate_id: "cnd-fail", status: "pending" }]);
  const scene = await hub.getSceneSnapshot?.();
  expect(scene?.memories.find((memory) => memory.scope === "hub")?.pendingCount).toBe(1);
  await hub.dispose();
});

test("hub chief dispatch resolves factory mentions from user text, cell_id exact match, selected fallback, and ambiguity", async () => {
  const { db } = memoryDb();
  const repoAlpha: AttachedRepo = { ...ATTACHED_REPO, repoHandle: "repo_aaaaaaaaaaaaaaaa", displayName: "alpha-repo" };
  const repoBeta: AttachedRepo = { ...ATTACHED_REPO, repoHandle: "repo_bbbbbbbbbbbbbbbb", displayName: "beta-repo" };
  const repoGamma: AttachedRepo = { ...ATTACHED_REPO, repoHandle: "repo_cccccccccccccccc", displayName: "gamma-repo" };
  const fake = fakeFactoryExec({
    attachRepo: async (path) => ({
      ok: true,
      value: path.includes("alpha") ? repoAlpha : path.includes("beta") ? repoBeta : repoGamma,
    }),
  });
  const brain = fakeBrain({
    replies: [
      dispatchText("main", "Beta work"),
      dispatchText("main", "Alpha work"),
      dispatchText("main", "Gamma work"),
      dispatchText("Alpha", "Cell match wins"),
      dispatchText("main", "Selected work"),
      dispatchText("main", "Ambiguous work"),
      dispatchText("main", "Unknown work"),
    ],
  });
  const hub = await mountedHubOn(db, {
    brain: brain.port,
    factoryExec: fake.port,
    intentContext: (_factoryId, ids) => ({ ...ids, workerProfile: "omp" }),
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
    chiefCwd: "/fixture/chief",
  });
  const alpha = await hub.createFactory("Alpha");
  const beta = await hub.createFactory("Beta");
  const gamma = await hub.createFactory("Gamma");
  expect(alpha).not.toBeNull();
  expect(beta).not.toBeNull();
  expect(gamma).not.toBeNull();
  await hub.attachRepo("/fixture/alpha", alpha!.id);
  await hub.attachRepo("/fixture/beta", beta!.id);
  await hub.attachRepo("/fixture/gamma", gamma!.id);
  hub.setChiefSelectedFactory?.(gamma!.id);

  expect((await hub.sendChiefMessage("交给 Beta 处理一下")).status).toBe("admitted");
  await waitFor(() => fake.calls.filter((call) => call.method === "runSession").length === 1);
  await chiefConversationWith(hub, 2);
  expect((await hub.sendChiefMessage("交给 Alpha 处理一下")).status).toBe("admitted");
  await waitFor(() => fake.calls.filter((call) => call.method === "runSession").length === 2);
  await chiefConversationWith(hub, 4);
  expect((await hub.sendChiefMessage("交给 Gamma 处理一下")).status).toBe("admitted");
  await waitFor(() => fake.calls.filter((call) => call.method === "runSession").length === 3);
  await chiefConversationWith(hub, 6);
  expect((await hub.sendChiefMessage("Alpha 和 Beta 都看看")).status).toBe("admitted");
  await waitFor(() => fake.calls.filter((call) => call.method === "runSession").length === 4);
  await chiefConversationWith(hub, 8);
  expect((await hub.sendChiefMessage("继续推进")).status).toBe("admitted");
  await waitFor(() => fake.calls.filter((call) => call.method === "runSession").length === 5);
  await chiefConversationWith(hub, 10);
  expect((await hub.sendChiefMessage("同时交给 Alpha 和 Gamma")).status).toBe("admitted");
  await waitFor(() => hub.listAlarms().length === 1);
  await chiefConversationWith(hub, 12);
  hub.setChiefSelectedFactory?.(null);
  expect((await hub.sendChiefMessage("交给不存在的工厂")).status).toBe("admitted");
  await waitFor(() => hub.listAlarms().length === 2);
  await chiefConversationWith(hub, 14);

  const worktreeFactories = fake.calls
    .filter((call) => call.method === "createWorktree")
    .map((call) => (call.args[0] as { readonly factoryId: string }).factoryId);
  expect(worktreeFactories).toEqual([beta!.id, alpha!.id, gamma!.id, alpha!.id, gamma!.id]);
  const worktreeRepos = fake.calls
    .filter((call) => call.method === "createWorktree")
    .map((call) => (call.args[0] as { readonly repoHandle: string }).repoHandle);
  expect(worktreeRepos).toEqual([
    repoBeta.repoHandle,
    repoAlpha.repoHandle,
    repoGamma.repoHandle,
    repoAlpha.repoHandle,
    repoGamma.repoHandle,
  ]);
  expect(hub.listIntents(beta!.id)).toMatchObject([{ action: "dispatch", status: "applied" }]);
  expect(hub.listIntents(alpha!.id)).toHaveLength(2);
  expect(hub.listIntents(gamma!.id)).toHaveLength(2);
  expect(hub.listAlarms()).toMatchObject([
    { factoryId: null, reason: "CHIEF_DISPATCH_UNRESOLVED" },
    { factoryId: null, reason: "CHIEF_DISPATCH_UNRESOLVED" },
  ]);
  await hub.dispose();
});

test("hub mstarViewBridge falls back to a sole mounted repo only when exactly one exists", async () => {
  const { db } = memoryDb();
  const repoAlpha: AttachedRepo = { ...ATTACHED_REPO, repoHandle: "repo_aaaaaaaaaaaaaaaa", displayName: "alpha-repo" };
  const repoBeta: AttachedRepo = { ...ATTACHED_REPO, repoHandle: "repo_bbbbbbbbbbbbbbbb", displayName: "beta-repo" };
  const fake = fakeFactoryExec({
    attachRepo: async (path) => ({ ok: true, value: path.includes("alpha") ? repoAlpha : repoBeta }),
  });
  const hub = await mountedHubOn(db, {
    factoryExec: fake.port,
    mstarView: {},
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });
  await hub.attachRepo("/fixture/alpha");
  expect(hub.mstarViewBridge).not.toBeNull();
  await hub.dispose();

  const { db: db2 } = memoryDb();
  const fake2 = fakeFactoryExec({
    attachRepo: async (path) => ({ ok: true, value: path.includes("alpha") ? repoAlpha : repoBeta }),
  });
  const multiHub = await mountedHubOn(db2, {
    factoryExec: fake2.port,
    mstarView: {},
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });
  await multiHub.attachRepo("/fixture/alpha", "factory-a" as FactoryId);
  await multiHub.attachRepo("/fixture/beta", "factory-b" as FactoryId);
  expect(multiHub.mstarViewBridge).toBeNull();
  multiHub.setChiefSelectedFactory?.("factory-b" as FactoryId);
  expect(multiHub.mstarViewBridge).not.toBeNull();
  await multiHub.dispose();
});

test("hub mstarViewBridge lazily resolves the selected factory's bound repo and disposes cleanly", async () => {
  const { db } = memoryDb();
  const repoAlpha: AttachedRepo = { ...ATTACHED_REPO, repoHandle: "repo_aaaaaaaaaaaaaaaa", displayName: "alpha-repo" };
  const repoBeta: AttachedRepo = { ...ATTACHED_REPO, repoHandle: "repo_bbbbbbbbbbbbbbbb", displayName: "beta-repo" };
  const starts: unknown[] = [];
  const fake = fakeFactoryExec({
    attachRepo: async (path) => ({ ok: true, value: path.includes("alpha") ? repoAlpha : repoBeta }),
    mstarViewServeStart: async (request) => {
      starts.push(request);
      return {
        ok: true,
        value: {
          serverKey: "srv_1",
          origin: "http://127.0.0.1:45555",
          token: "tok_secret",
          reused: false,
        },
      };
    },
    mstarViewServeStop: async () => ({ ok: true, value: { stopped: true, count: 1 } }),
  });
  const hub = await mountedHubOn(db, {
    factoryExec: fake.port,
    mstarView: {},
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });
  expect(hub.mstarViewBridge).toBeNull();
  await hub.attachRepo("/fixture/alpha", "factory-a" as FactoryId);
  await hub.attachRepo("/fixture/beta", "factory-b" as FactoryId);
  hub.setChiefSelectedFactory?.("factory-b" as FactoryId);
  const bridge = hub.mstarViewBridge;
  expect(bridge).not.toBeNull();
  const opened = await bridge!.openNode({ deeplinkPath: "/decisions" });
  expect(opened.ok).toBe(true);
  expect(starts).toHaveLength(1);
  expect((starts[0] as { readonly repoHandle?: string }).repoHandle).toBe(repoBeta.repoHandle);
  await hub.dispose();
});

test("hub chief absorbChiefCandidates reports partial failure truthfully", async () => {
  const { db } = memoryDb();
  const reviewed: string[] = [];
  const mindHandle = fakeMindcoreHandle("hub", {
    capture: async () => ({ ok: true, value: { candidateIds: ["p-1", "p-2"] } }),
    review: async (request) => {
      reviewed.push(request.candidateId);
      return request.candidateId === "p-2"
        ? { ok: false, code: "UNAVAILABLE", message: "second failed" }
        : { ok: true, value: undefined };
    },
  });
  const hub = await mindHub(db, mindHandle);
  expect((await hub.sendChiefMessage("记住两条")).status).toBe("admitted");
  await chiefConversationWith(hub, 2);
  expect(await hub.absorbChiefCandidates?.()).toEqual({
    ok: false,
    code: "UNAVAILABLE",
    message: "second failed",
    promoted: 1,
    promotedIds: ["p-1"],
  });
  expect(reviewed).toEqual(["p-1", "p-2"]);
  const rows = db.connection
    .prepare("SELECT candidate_id, status FROM hub_mind_candidates ORDER BY candidate_id ASC")
    .all() as unknown as { readonly candidate_id: string; readonly status: string }[];
  expect(rows).toEqual([
    { candidate_id: "p-1", status: "promoted" },
    { candidate_id: "p-2", status: "pending" },
  ]);
  const scene = await hub.getSceneSnapshot?.();
  const memory = scene?.memories.find((item) => item.scope === "hub");
  expect(memory?.pendingCount).toBe(1);
  expect(memory?.candidates.find((item) => item.id === "p-1")?.status).toBe("promoted");
  expect(memory?.candidates.find((item) => item.id === "p-2")?.status).toBe("pending");
  await hub.dispose();
});

test("hub chief absorbChiefCandidates fails when listProfileRecords is not ok", async () => {
  const { db } = memoryDb();
  const reviewed: string[] = [];
  const mindHandle = fakeMindcoreHandle("hub", {
    capture: async () => ({ ok: true, value: { candidateIds: ["local-1"] } }),
    listProfileRecords: async () => ({
      ok: false,
      code: "UNAVAILABLE",
      message: "list down",
    }),
    review: async (request) => {
      reviewed.push(request.candidateId);
      return { ok: true, value: undefined };
    },
  });
  const hub = await mindHub(db, mindHandle);
  expect((await hub.sendChiefMessage("记住一条")).status).toBe("admitted");
  await chiefConversationWith(hub, 2);
  expect(await hub.absorbChiefCandidates?.()).toEqual({
    ok: false,
    code: "UNAVAILABLE",
    message: "list down",
    promoted: 0,
    promotedIds: [],
  });
  expect(reviewed).toEqual([]);
  const rows = db.connection
    .prepare("SELECT candidate_id, status FROM hub_mind_candidates")
    .all() as unknown as { readonly candidate_id: string; readonly status: string }[];
  expect(rows).toEqual([{ candidate_id: "local-1", status: "pending" }]);
  await hub.dispose();
});

test("hub chief dispatch uses boundary-aware factory mention matching", async () => {
  const { db } = memoryDb();
  const brain = fakeBrain({
    replies: [
      dispatchText("main", "No boundary match"),
      dispatchText("main", "No substring match"),
      dispatchText("main", "Longest boundary match"),
      dispatchText("main", "Exact id match"),
      dispatchText("main", "Single char ignored"),
    ],
  });
  const fake = fakeFactoryExec();
  const hub = await mountedHubOn(db, {
    brain: brain.port,
    factoryExec: fake.port,
    intentContext: (_factoryId, ids) => ({ ...ids, workerProfile: "omp" }),
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
    chiefCwd: "/fixture/chief",
  });
  const alpha = await hub.createFactory("Alpha");
  const ai = await hub.createFactory("AI");
  await hub.createFactory("Beta");
  const alphaLine = await hub.createFactory("Alpha 产线");
  await hub.createFactory("X");
  expect(alpha).not.toBeNull();
  expect(ai).not.toBeNull();
  expect(alphaLine).not.toBeNull();
  await hub.attachRepo("/fixture/repo");

  expect((await hub.sendChiefMessage("alphanumeric token only")).status).toBe("admitted");
  await waitFor(() => hub.listAlarms().length === 1);
  await chiefConversationWith(hub, 2);
  expect((await hub.sendChiefMessage("main")).status).toBe("admitted");
  await waitFor(() => hub.listAlarms().length === 2);
  await chiefConversationWith(hub, 4);
  expect((await hub.sendChiefMessage("交给 Alpha 产线 处理")).status).toBe("admitted");
  await waitFor(() => fake.calls.filter((call) => call.method === "runSession").length === 1);
  await chiefConversationWith(hub, 6);
  expect((await hub.sendChiefMessage(`交给 ${alpha!.id} 处理`)).status).toBe("admitted");
  await waitFor(() => fake.calls.filter((call) => call.method === "runSession").length === 2);
  await chiefConversationWith(hub, 8);
  expect((await hub.sendChiefMessage("X")).status).toBe("admitted");
  await waitFor(() => hub.listAlarms().length === 3);
  await chiefConversationWith(hub, 10);

  expect(hub.listIntents(alphaLine!.id)).toMatchObject([{ action: "dispatch", status: "applied" }]);
  expect(hub.listIntents(alpha!.id)).toMatchObject([{ action: "dispatch", status: "applied" }]);
  expect(hub.listIntents(ai!.id)).toEqual([]);
  expect(hub.listAlarms()).toMatchObject([
    { factoryId: null, reason: "CHIEF_DISPATCH_UNRESOLVED" },
    { factoryId: null, reason: "CHIEF_DISPATCH_UNRESOLVED" },
    { factoryId: null, reason: "CHIEF_DISPATCH_UNRESOLVED" },
  ]);
  await hub.dispose();
});

test("hub chief absorbChiefCandidates includes engine-only pending ids", async () => {
  const { db } = memoryDb();
  const reviewed: string[] = [];
  const mindHandle = fakeMindcoreHandle("hub", {
    capture: async () => ({ ok: true, value: { candidateIds: ["local-1"] } }),
    listProfileRecords: async () => ({
      ok: true,
      value: [{ recordId: "engine-1", content: "引擎候选", kind: "conversation", status: "pending" }],
    }),
    review: async (request) => {
      reviewed.push(request.candidateId);
      return { ok: true, value: undefined };
    },
  });
  const hub = await mindHub(db, mindHandle);
  expect((await hub.sendChiefMessage("记住一条")).status).toBe("admitted");
  await chiefConversationWith(hub, 2);
  expect(await hub.absorbChiefCandidates?.()).toEqual({
    ok: true,
    promoted: 2,
    promotedIds: ["local-1", "engine-1"],
  });
  expect(reviewed).toEqual(["local-1", "engine-1"]);
  await hub.dispose();
});

test("hub scene snapshot keeps pendingCount from all candidates and lists pending rows first", async () => {
  const { db } = memoryDb();
  const manyIds = Array.from({ length: 21 }, (_, index) => `cnd-${String(index + 1).padStart(2, "0")}`);
  const mindHandle = fakeMindcoreHandle("hub", {
    capture: async () => ({ ok: true, value: { candidateIds: manyIds } }),
  });
  const hub = await mindHub(db, mindHandle);
  expect((await hub.sendChiefMessage("记住很多条")).status).toBe("admitted");
  await chiefConversationWith(hub, 2);
  const scene = await hub.getSceneSnapshot?.();
  const memory = scene?.memories.find((item) => item.scope === "hub");
  expect(memory?.pendingCount).toBe(21);
  expect(memory?.candidates).toHaveLength(20);
  expect(memory?.candidates.every((item) => item.status === "pending")).toBe(true);
  await hub.dispose();
});

test("hub chief native listCandidates drives capture, review, absorb and scene memories without shadow rows", async () => {
  const { db } = memoryDb();
  const candidates = new Map<
    string,
    { status: "pending" | "consumed"; outcome?: "promoted" | "dropped"; text: string; kind: string }
  >([["external-1", { status: "pending", text: "外部 MCP 候选", kind: "fact" }]]);
  const listRequests: unknown[] = [];
  const mindHandle = fakeMindcoreHandle("hub", {
    capture: async (request) => {
      candidates.set("cap-1", {
        status: "pending",
        text: request.content,
        kind: "conversation",
      });
      return { ok: true, value: { candidateIds: ["cap-1"] } };
    },
    listCandidates: async (request) => {
      listRequests.push(request);
      const all: MindcoreCandidate[] = [...candidates.entries()].map(([candidateId, item]) => ({
        candidateId,
        spaceId: "hub",
        subjectId: "subj_hub",
        status: item.status,
        revision: 1,
        captureScope: {},
        classification: {},
        provenance: {},
        proposed: { kind: item.kind, content: { text: item.text } },
        ...(item.status === "consumed"
          ? { consumedBy: { outcome: item.outcome ?? "promoted" } }
          : {}),
        createdAt: "2026-12-27T00:00:00Z",
        extensions: {},
      }));
      return {
        ok: true,
        value: {
          candidates: request?.status
            ? all.filter((item) => item.status === request.status)
            : all,
        },
      };
    },
    review: async (request) => {
      const item = candidates.get(request.candidateId);
      if (item === undefined) return { ok: false, code: "NOT_FOUND", message: "missing" };
      item.status = "consumed";
      item.outcome = request.decision === "promote" ? "promoted" : "dropped";
      return { ok: true, value: undefined };
    },
  });
  const hub = await mindHub(db, mindHandle, { brain: fakeBrain({ reply: "好的，记下发布前先跑单测。" }).port });
  const shadowRows = () =>
    db.connection
      .prepare("SELECT candidate_id, status FROM hub_mind_candidates ORDER BY candidate_id ASC")
      .all() as unknown as {
      readonly candidate_id: string;
      readonly status: string;
    }[];

  expect((await hub.sendChiefMessage("记住：发布前先跑单测")).status).toBe("admitted");
  await chiefConversationWith(hub, 2);
  expect(shadowRows()).toEqual([]);

  const capturedScene = await hub.getSceneSnapshot?.();
  const capturedMemory = capturedScene?.memories.find((memory) => memory.scope === "hub");
  expect(capturedMemory?.pendingCount).toBe(2);
  expect(capturedMemory?.candidates).toMatchObject([
    {
      id: "external-1",
      summary: "外部 MCP 候选",
      kind: "fact",
      source: "mindcore",
      status: "pending",
    },
    { id: "cap-1", kind: "conversation", source: "mindcore", status: "pending" },
  ]);
  expect(capturedMemory?.candidates[1]?.summary).toContain("发布前先跑单测");
  expect(listRequests).toContainEqual({ limit: 100 });

  expect(await hub.reviewChiefCandidate?.("external-1", "promote")).toEqual({
    ok: true,
    value: { candidateId: "external-1", status: "promoted" },
  });
  expect(shadowRows()).toEqual([]);

  expect(await hub.absorbChiefCandidates?.()).toEqual({
    ok: true,
    promoted: 1,
    promotedIds: ["cap-1"],
  });
  expect(listRequests).toContainEqual({ status: "pending", limit: 100 });
  const absorbedScene = await hub.getSceneSnapshot?.();
  const absorbedMemory = absorbedScene?.memories.find((memory) => memory.scope === "hub");
  expect(absorbedMemory?.pendingCount).toBe(0);
  expect(absorbedMemory?.candidates).toMatchObject([
    { id: "external-1", status: "promoted" },
    { id: "cap-1", status: "promoted" },
  ]);

  candidates.set("external-drop", { status: "pending", text: "稍后再看", kind: "fact" });
  expect(await hub.reviewChiefCandidate?.("external-drop", "drop")).toEqual({
    ok: true,
    value: { candidateId: "external-drop", status: "dropped" },
  });
  const droppedScene = await hub.getSceneSnapshot?.();
  const droppedMemory = droppedScene?.memories.find((memory) => memory.scope === "hub");
  expect(droppedMemory?.pendingCount).toBe(0);
  expect(droppedMemory?.candidates.find((item) => item.id === "external-drop")?.status).toBe(
    "dropped",
  );
  await hub.dispose();
});

test("hub chief native listCandidates follows pages and reports partial promote failure", async () => {
  const { db } = memoryDb();
  const reviewed: string[] = [];
  const listRequests: unknown[] = [];
  const pages: Record<string, readonly MindcoreCandidate[]> = {
    "": [nativeCandidate("p-1", { summary: "第一条" }), nativeCandidate("p-2", { summary: "第二条" })],
    "cur-1": [nativeCandidate("p-3", { summary: "第三条" })],
  };
  const mindHandle = fakeMindcoreHandle("hub", {
    listCandidates: async (request) => {
      listRequests.push(request);
      const key = request?.cursor ?? "";
      return {
        ok: true,
        value: {
          candidates: pages[key] ?? [],
          ...(key === "" ? { nextCursor: "cur-1" } : {}),
        },
      };
    },
    review: async (request) => {
      reviewed.push(request.candidateId);
      return request.candidateId === "p-2"
        ? { ok: false, code: "UNAVAILABLE", message: "second failed" }
        : { ok: true, value: undefined };
    },
  });
  const hub = await mindHub(db, mindHandle);
  expect(await hub.absorbChiefCandidates?.()).toEqual({
    ok: false,
    code: "UNAVAILABLE",
    message: "second failed",
    promoted: 1,
    promotedIds: ["p-1"],
  });
  expect(reviewed).toEqual(["p-1", "p-2"]);
  expect(listRequests).toEqual([
    { status: "pending", limit: 100 },
    { status: "pending", limit: 100, cursor: "cur-1" },
  ]);
  await hub.dispose();
});

test("hub chief native listCandidates reports truncation after five pages", async () => {
  const { db } = memoryDb();
  const listRequests: unknown[] = [];
  const reviewed: string[] = [];
  const mindHandle = fakeMindcoreHandle("hub", {
    listCandidates: async (request) => {
      listRequests.push(request);
      const page = listRequests.length;
      return {
        ok: true,
        value: {
          candidates: [nativeCandidate(`p-${page}`)],
          nextCursor: `cur-${page}`,
        },
      };
    },
    review: async (request) => {
      reviewed.push(request.candidateId);
      return { ok: true, value: undefined };
    },
  });
  const hub = await mindHub(db, mindHandle);
  expect(await hub.absorbChiefCandidates?.()).toEqual({
    ok: false,
    code: "UNAVAILABLE",
    message: "待审候选分页超过单次归并上限（5 页），本次仅归并前 5 条，请稍后重试以继续。",
    promoted: 5,
    promotedIds: ["p-1", "p-2", "p-3", "p-4", "p-5"],
  });
  expect(reviewed).toEqual(["p-1", "p-2", "p-3", "p-4", "p-5"]);
  expect(listRequests).toEqual([
    { status: "pending", limit: 100 },
    { status: "pending", limit: 100, cursor: "cur-1" },
    { status: "pending", limit: 100, cursor: "cur-2" },
    { status: "pending", limit: 100, cursor: "cur-3" },
    { status: "pending", limit: 100, cursor: "cur-4" },
  ]);
  await hub.dispose();
});

test("hub scene snapshot paginates beyond five pages and counts all pending candidates", async () => {
  const { db } = memoryDb();
  const totalPages = 6;
  let calls = 0;
  const mindHandle = fakeMindcoreHandle("hub", {
    listCandidates: async () => {
      calls += 1;
      return {
        ok: true,
        value: {
          candidates: [nativeCandidate(`cnd-page-${calls}`)],
          ...(calls < totalPages ? { nextCursor: `cur-${calls}` } : {}),
        },
      };
    },
  });
  const hub = await mindHub(db, mindHandle);
  const scene = await hub.getSceneSnapshot?.();
  const memory = scene?.memories.find((item) => item.scope === "hub");
  expect(calls).toBe(6);
  expect(memory?.pendingCount).toBe(6);
  expect(memory?.candidates.map((candidate) => candidate.id)).toEqual([
    "cnd-page-1",
    "cnd-page-2",
    "cnd-page-3",
    "cnd-page-4",
    "cnd-page-5",
    "cnd-page-6",
  ]);
  await hub.dispose();
});

test("getSceneSnapshot discovers factory external candidates through native listCandidates", async () => {
  const { db } = memoryDb();
  const hub = hubOn(db, {
    dataDir: DATA_DIR,
    mindcore: {
      openHub: async () => ({ ok: true, value: fakeMindcoreClient() }),
      openFactory: async (_dataDir, factoryIdValue) => ({
        ok: true,
        value: fakeMindcoreClient({
          handle: fakeMindcoreHandle(`factory:${factoryIdValue}`, {
            listProfileRecords: async () => ({
              ok: true,
              value: [
                {
                  recordId: "rec-remembered",
                  content: "已记住记录",
                  kind: "fact",
                  status: "promoted",
                },
              ],
            }),
            listCandidates: async () => ({
              ok: true,
              value: {
                candidates: [
                  nativeCandidate("factory-ext-1", {
                    summary: "外部工厂候选",
                    kind: "preference",
                  }),
                ],
              },
            }),
          }),
        }),
      }),
    },
  });
  await hub.whenReady();
  const created = await hub.createFactory("Alpha");
  expect(created).not.toBeNull();
  await waitUntil(() => hub.factoryMind(created!.id) !== null);
  const scene = await hub.getSceneSnapshot?.();
  const memory = scene?.memories.find(
    (item) => item.scope === "factory" && item.factoryId === created!.id,
  );
  expect(memory?.pendingCount).toBe(1);
  expect(memory?.rememberedCount).toBe(1);
  expect(memory?.notes).toEqual(["已记住记录"]);
  expect(memory?.candidates).toMatchObject([
    {
      id: "factory-ext-1",
      scope: "factory",
      factoryId: created!.id,
      summary: "外部工厂候选",
      kind: "preference",
      source: "mindcore",
      status: "pending",
    },
  ]);
  await hub.dispose();
});

test("live mindcore-nshm 0.3.0 e2e: capture -> listCandidates -> review/absorbAll -> recallContext (skipped when process.dataDir is null)", async () => {
  if (process.dataDir === null) {
    console.log("SKIP live mindcore-nshm hub e2e: process.dataDir is null");
    return;
  }
  const testRoot = `${process.dataDir}/hub/mind/.hub-e2e-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  const { db } = memoryDb();
  let hub: SingleProcessHub | null = null;
  try {
    const brain = fakeBrain({
      replies: ["好的，记下 E2E-HUB-MARKER-1。", "好的，记下 E2E-HUB-MARKER-2。"],
    });
    const liveHub = createHub({
      eventCore: false,
      openDb: async () => db,
      brain: brain.port,
      target: TARGET,
      dataDir: testRoot,
      chiefCwd: testRoot,
      pathsFor: () => null,
      readWorkTemplates: async () => [],
    });
    hub = liveHub;
    await liveHub.whenReady();
    const handle = liveHub.hubMind?.() ?? null;
    expect(handle).not.toBeNull();
    if (handle === null) return;
    const listCandidates = handle.listCandidates?.bind(handle);
    expect(listCandidates).not.toBeUndefined();
    if (listCandidates === undefined) return;
    const ports = createDefaultV3Ports({ hub: liveHub });
    const shadowRows = () =>
      db.connection
        .prepare("SELECT candidate_id FROM hub_mind_candidates")
        .all() as unknown as { readonly candidate_id: string }[];

    expect((await liveHub.sendChiefMessage("记住：发布前先跑单测 E2E-HUB-MARKER-1")).status).toBe(
      "admitted",
    );
    await chiefConversationWith(liveHub, 2);
    expect((await liveHub.sendChiefMessage("记住：提交前检查变更 E2E-HUB-MARKER-2")).status).toBe(
      "admitted",
    );
    await chiefConversationWith(liveHub, 4);
    expect(shadowRows()).toEqual([]);

    const pending = await listCandidates({ status: "pending", limit: 100 });
    expect(pending.ok).toBe(true);
    if (!pending.ok) return;
    const pendingIds = pending.value.candidates.map((candidate) => candidate.candidateId);
    expect(pendingIds.length).toBeGreaterThanOrEqual(2);

    const reviewed = await liveHub.reviewChiefCandidate?.(pendingIds[0]!, "promote");
    expect(reviewed?.ok).toBe(true);
    const absorbed = await ports.mindcore.absorbAll("hub");
    expect(absorbed.ok).toBe(true);
    expect(absorbed.persisted).toBe(true);
    const remaining = await listCandidates({ status: "pending", limit: 100 });
    expect(remaining.ok).toBe(true);
    if (remaining.ok) expect(remaining.value.candidates).toEqual([]);

    const recalled = await handle.recallContext({ query: "E2E-HUB-MARKER" });
    expect(recalled.ok).toBe(true);
    if (recalled.ok) {
      const text = recalled.value.records.map((record) => record.content).join("\n");
      expect(text).toContain("E2E-HUB-MARKER-1");
      expect(text).toContain("E2E-HUB-MARKER-2");
    }
    const scene = await liveHub.getSceneSnapshot?.();
    const memory = scene?.memories.find((item) => item.scope === "hub");
    expect(memory?.pendingCount).toBe(0);
    expect(memory?.candidates.every((item) => item.status === "promoted")).toBe(true);
    expect(memory?.rememberedCount).toBeGreaterThanOrEqual(2);
  } finally {
    if (hub !== null) await hub.dispose();
    await removeTree(testRoot);
  }
});

test("hub chief dispatch resolves a factory by name and runs the orchestrator session", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec();
  const brain = fakeBrain({ reply: dispatchText("Fixture", "Add a badge") });
  const hub = await repoHub(db, {
    brain: brain.port,
    factoryExec: fake.port,
    intentContext: (_factoryId, ids) => ({ ...ids, workerProfile: "omp" }),
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });
  const created = await hub.createFactory("Fixture");
  expect(created).not.toBeNull();
  const id = created!.id;

  expect((await hub.sendChiefMessage("给 Fixture 派个活")).status).toBe("admitted");
  await waitFor(() => fake.calls.some((call) => call.method === "runSession"));
  const snapshot = await chiefConversationWith(hub, 2);
  expect(snapshot!.entries.map((entry) => entry.role)).toEqual(["human", "foreman"]);
  expect(snapshot!.entries[1]!.text).toBe("已收到，正在安排…");
  expect(fake.calls.map((call) => call.method)).toEqual([
    "attachRepo",
    "listAllHcTerminals",
    "createWorktree",
    "worktreeHead",
    "runSession",
    "sendToWorker",
  ]);
  expect(hub.listIntents(id)).toMatchObject([
    {
      intentId: `${id}/${id}/main/1:dispatch`,
      action: "dispatch",
      cellId: "main",
      status: "applied",
      receipt: { ok: true, workerAddress: "t7" },
    },
  ]);
  expect(hub.listAlarms()).toEqual([]);
  await hub.dispose();
});

test("hub chief dispatch with an unmatched target records an alarm without crashing", async () => {
  const { db } = memoryDb();
  const original = console.error;
  console.error = () => {};
  try {
    const fake = fakeFactoryExec();
    const brain = fakeBrain({ reply: dispatchText("NoSuchFactory", "Do work") });
    const hub = await mountedHubOn(db, {
      brain: brain.port,
      factoryExec: fake.port,
      intentContext: (_factoryId, ids) => ({ ...ids, workerProfile: "omp" }),
    });

    expect((await hub.sendChiefMessage("派活给不存在的工厂")).status).toBe("admitted");
    await waitFor(() => hub.listAlarms().length === 1);
    expect(hub.listAlarms()).toMatchObject([{ factoryId: null, reason: "CHIEF_DISPATCH_UNRESOLVED" }]);
    const snapshot = await chiefConversationWith(hub, 2);
    expect(snapshot!.entries.map((entry) => entry.role)).toEqual(["human", "foreman"]);
    expect(snapshot!.turn.inFlight).toBe(false);
    expect(fake.calls.map((call) => call.method)).toEqual(["listAllHcTerminals"]);
    await hub.dispose();
  } finally {
    console.error = original;
  }
});

test("disposing the hub closes the chief session", async () => {
  const { db } = memoryDb();
  const brain = fakeBrain({ reply: "收到" });
  const hub = hubOn(db, { brain: brain.port });
  await hub.whenReady();
  expect((await hub.sendChiefMessage("你好")).status).toBe("admitted");
  await chiefConversationWith(hub, 2);
  expect(brain.opened()).toBe(1);
  expect(brain.closed()).toBe(0);
  await hub.dispose();
  expect(brain.cancelled()).toBe(1);
  expect(brain.closed()).toBe(1);
  expect(await hub.readChiefConversation()).toBeNull();
});

test("event core starts hcEvents on mount and dispose stops the subscription", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const fake = fakeFactoryExec({
      startHcEvents: async () => ({ ok: true, value: { subscriptionId: "sub-1", maxBuffer: 256 } }),
      drainHcEvents: async () => ({
        ok: true,
        value: { subscriptionId: "sub-1", events: [], dropped: 0, closed: false },
      }),
      stopHcEvents: async () => ({ ok: true, value: { stopped: true, count: 1 } }),
    });
    const hub = eventCoreHub(shared, { factoryExec: fake.port, hcEvents: { pollIntervalMs: 1_000 } });
    await hub.whenReady();
    expect(hub.hcEvents?.isRunning()).toBe(true);
    const startCall = fake.calls.find((call) => call.method === "startHcEvents");
    expect(startCall?.args[0]).toEqual({});

    await hub.dispose();
    expect(hub.hcEvents?.isRunning()).toBe(false);
    const stopCall = fake.calls.find((call) => call.method === "stopHcEvents");
    expect(stopCall?.args[0]).toEqual({ subscriptionId: "sub-1" });
  } finally {
    db.close();
  }
});

test("event core starts a per-factory outbox ingestor with the factory outbox directory and stops it on dispose", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const fake = fakeFactoryExec({
      startOutboxWatch: async (request) => ({
        ok: true,
        value: { watchId: `watch-${request.factoryId}`, kind: "outbox", factoryId: request.factoryId },
      }),
      drainWatchEvents: async (request) => ({
        ok: true,
        value: { watchId: request.watchId, events: [], dropped: 0 },
      }),
      scanOutbox: async () => ({ ok: true, value: { files: [] } }),
      ackOutbox: async () => ({ ok: true, value: { acked: [] } }),
      stopWatch: async () => ({ ok: true, value: { stopped: true, count: 1 } }),
    });
    const outboxDirFor = (id: FactoryId): string => `/data/mstar/factories/${id}/outbox`;
    const hub = eventCoreHub(shared, {
      factoryExec: fake.port,
      outboxIngest: { pollIntervalMs: 10 },
      mkdir: async () => {},
      pathsFor: (id) => ({
        root: `/data/mstar/factories/${id}`,
        workspace: `/data/mstar/factories/${id}/workspace`,
        mind: `/data/mstar/factories/${id}/mind`,
        outbox: outboxDirFor(id),
      }),
    });
    await hub.whenReady();
    const created = await hub.createFactory("Alpha");
    expect(created).not.toBeNull();
    const id = created!.id;

    await waitUntil(() =>
      fake.calls.some((call) => {
        if (call.method !== "scanOutbox") return false;
        const arg = call.args[0];
        return (
          typeof arg === "object" &&
          arg !== null &&
          "outboxDir" in arg &&
          arg.outboxDir === outboxDirFor(id)
        );
      }),
    );
    const startWatch = fake.calls.find((call) => call.method === "startOutboxWatch");
    expect(startWatch?.args[0]).toEqual({ factoryId: id, outboxDir: outboxDirFor(id) });
    expect(hub.outboxIngestor).not.toBeNull();

    await hub.dispose();
    const stopWatch = fake.calls.find((call) => call.method === "stopWatch");
    expect(stopWatch?.args[0]).toEqual({ watchId: `watch-${id}` });
  } finally {
    db.close();
  }
});

test("event core consumes L0 and L1 inbox events with zero model calls and marks them done", async () => {
  const cases: Array<{
    readonly nowMs: number;
    readonly tier: "L0" | "L1";
    readonly eventType: string;
    readonly source: string;
    readonly summary: string;
    readonly nodeKey?: string;
  }> = [
    { nowMs: 10_000, tier: "L0", eventType: "terminal.title", source: "pty", summary: "⠋ building", nodeKey: "t1" },
    { nowMs: 15_000, tier: "L1", eventType: "task.completed", source: "worker", summary: "Tests green" },
  ];
  for (const item of cases) {
    const { db } = memoryDb();
    const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
    try {
      const brain = fakeBrain({ reply: "must not run" });
      const gate = gateOn(shared, () => item.nowMs);
      const hub = eventCoreHub(shared, { brain: brain.port, attentionGate: gate, now: () => item.nowMs });
      await hub.whenReady();
      gate.ingest({
        sessionKey: FACTORY,
        factoryId: FACTORY,
        ...(item.nodeKey === undefined ? {} : { nodeKey: item.nodeKey }),
        source: item.source,
        eventType: item.eventType,
        ...(item.tier === "L0" ? { explicitTier: "L0" as const } : {}),
        summary: item.summary,
        at: item.nowMs,
      });
      const l0 =
        item.tier === "L0"
          ? enqueueInboxEvent(shared, {
              dedupeKey: "l0-title-1",
              sessionKey: FACTORY,
              factoryId: FACTORY,
              source: "pty",
              eventType: "terminal.title",
              tier: "L0",
              payload: { summary: "⠋ building" },
              now: item.nowMs,
            })
          : null;
      await waitUntil(() =>
        l0 === null
          ? listInboxEvents(shared, { factoryId: FACTORY }).some(
              (row) => row.eventType === "task.completed" && row.status === "done",
            )
          : listInboxEvents(shared, { factoryId: FACTORY }).find(
              (row) => row.eventId === l0.event.eventId,
            )?.status === "done",
      );
      expect(brain.turnStarted()).toBe(0);
      expect(gate.stats().modelCalls).toBe(0);
      if (item.tier === "L0") expect(gate.pendingCount()).toBe(0);
      await hub.dispose();
    } finally {
      db.close();
    }
  }
});

test("event core delivers L2 cards, wakes the factory episode and reports to hub_chief without blocking the pump", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const nowMs = 20_000;
    const brain = fakeBrain({ reply: "收到", pendingChiefTurn: true });
    const gate = gateOn(shared, () => nowMs);
    const hub = eventCoreHub(shared, { brain: brain.port, attentionGate: gate, now: () => nowMs });
    await hub.whenReady();
    const summary = "🚀".repeat(L2_MAX_CHARS + 10);
    gate.ingest({
      sessionKey: "main",
      factoryId: FACTORY,
      cardId: "card-l2-1",
      source: "worker",
      eventType: "decision.required",
      summary,
      deliverableRef: "org/repo#42",
      options: [
        { id: "a", label: "Approve" },
        { id: "b", label: "Hold" },
      ],
      payload: { summary, bundleId: "bundle-1", prRef: "org/repo#42" },
      at: nowMs,
    });

    await waitUntil(() => {
      const card = readOutboxFromCursor(shared, 0).find((item) => item.cardId === "card-l2-1");
      const inbox = listInboxEvents(shared, { factoryId: FACTORY }).find(
        (row) => row.eventType === "decision.required",
      );
      return card?.status === "delivered" && inbox?.status === "done";
    });
    const card = readOutboxFromCursor(shared, 0).find((item) => item.cardId === "card-l2-1");
    expect(card).toBeDefined();
    expect(Array.from(card!.body)).toHaveLength(L2_MAX_CHARS);
    expect(card!.deliverableRef).toBe("org/repo#42");
    expect(card!.options).toEqual([
      { id: "a", label: "Approve" },
      { id: "b", label: "Hold" },
    ]);
    const inbox = listInboxEvents(shared, { factoryId: FACTORY }).find(
      (row) => row.eventType === "decision.required",
    );
    expect(JSON.parse(inbox!.payloadJson)).toMatchObject({
      bundleId: "bundle-1",
      prRef: "org/repo#42",
    });

    await waitUntil(() => brain.prompts().some((prompt) => prompt.includes(summary)));
    await waitUntil(() => brain.openCalls().some((call) => call.cwd === undefined));
    const chiefSnapshot = await hub.readChiefConversation();
    expect(
      chiefSnapshot?.entries.some(
        (entry) => entry.role === "foreman" && entry.text.includes(summary),
      ),
    ).toBe(true);
    expect(chiefSnapshot?.entries.some((entry) => entry.role === "human")).toBe(false);
    expect(chiefSnapshot?.turn.inFlight).toBe(true);
    brain.finishTurn();
    await chiefConversationWith(hub, 2);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("event core outbox cursor survives restart and does not re-deliver delivered cards", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const nowMs = 30_000;
    const gate = gateOn(shared, () => nowMs);
    const brainA = fakeBrain({ reply: "收到" });
    const hubA = eventCoreHub(shared, { brain: brainA.port, attentionGate: gate, now: () => nowMs });
    const deliveredA: string[] = [];
    hubA.bus.on("hub.outbox", (event) => {
      if (event.status === "delivered") deliveredA.push(event.cardId);
    });
    await hubA.whenReady();
    gate.ingest({
      sessionKey: "main",
      factoryId: FACTORY,
      cardId: "card-restart",
      source: "worker",
      eventType: "decision.required",
      summary: "Restart-safe decision",
      options: [
        { id: "a", label: "A" },
        { id: "b", label: "B" },
      ],
      at: nowMs,
    });
    await waitUntil(() => deliveredA.includes("card-restart"));
    expect(deliveredA).toEqual(["card-restart"]);
    await hubA.dispose();

    const brainB = fakeBrain({ reply: "收到" });
    const hubB = eventCoreHub(shared, { brain: brainB.port, now: () => nowMs });
    const deliveredB: string[] = [];
    hubB.bus.on("hub.outbox", (event) => {
      if (event.status === "delivered") deliveredB.push(event.cardId);
    });
    await hubB.whenReady();
    appendOutboxCard(shared, {
      cardId: "card-after-restart",
      tier: "L2",
      conclusion: "After restart",
      body: "After restart",
      now: nowMs,
    });
    await waitUntil(() => deliveredB.includes("card-after-restart"));
    expect(deliveredB).toEqual(["card-after-restart"]);
    expect(brainB.turnStarted()).toBe(0);
    const cards = readOutboxFromCursor(shared, 0);
    expect(cards.find((item) => item.cardId === "card-restart")?.status).toBe("delivered");
    await hubB.dispose();
  } finally {
    db.close();
  }
});

test("event core outbox cursor retries pending cards after markOutboxDelivered fails", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const nowMs = 40_000;
    let failMark = true;
    let markAttempts = 0;
    const connection = {
      exec: (sql: string) => shared.connection.exec(sql),
      prepare: (sql: string) => {
        if (sql.includes("UPDATE hub_outbox") && sql.includes("status = 'delivered'")) {
          markAttempts += 1;
          if (failMark) throw new Error("simulated mark failure");
        }
        return shared.connection.prepare(sql);
      },
      get isTransaction() {
        return shared.connection.isTransaction;
      },
      close: () => shared.connection.close(),
    };
    const flaky: LeaseDb = { path: shared.path, connection, close: () => {} };
    const hub = eventCoreHub(flaky, { brain: fakeBrain({ reply: "收到" }).port, now: () => nowMs });
    const delivered: string[] = [];
    hub.bus.on("hub.outbox", (event) => {
      if (event.status === "delivered") delivered.push(event.cardId);
    });
    const sceneEvents: SceneEventIR[] = [];
    hub.subscribeSceneEvents?.((event) => sceneEvents.push(event));
    await hub.whenReady();
    appendOutboxCard(shared, {
      cardId: "card-retry-1",
      tier: "L2",
      conclusion: "Retry after failed mark",
      body: "Retry after failed mark",
      now: nowMs,
    });
    appendOutboxCard(shared, {
      cardId: "card-retry-2",
      tier: "L2",
      conclusion: "Second retry card",
      body: "Second retry card",
      now: nowMs,
    });

    await waitUntil(() => markAttempts > 0);
    expect(delivered).toEqual([]);
    expect(readOutboxFromCursor(shared, 0).map((card) => card.status)).toEqual([
      "pending",
      "pending",
    ]);
    expect(sceneEvents.filter((event) => event.kind === "decision_requested")).toEqual([]);

    failMark = false;
    await waitUntil(() => delivered.length === 2);
    expect(delivered).toEqual(["card-retry-1", "card-retry-2"]);
    expect(readOutboxFromCursor(shared, 0).map((card) => card.status)).toEqual([
      "delivered",
      "delivered",
    ]);
    appendOutboxCard(shared, {
      cardId: "card-retry-3",
      tier: "L2",
      conclusion: "Third card after retries",
      body: "Third card after retries",
      now: nowMs,
    });
    await waitUntil(() => delivered.length === 3);
    expect(delivered).toEqual(["card-retry-1", "card-retry-2", "card-retry-3"]);
    expect(
      sceneEvents
        .filter((event) => event.kind === "decision_requested")
        .map((event) => event.label),
    ).toEqual(["Retry after failed mark", "Second retry card", "Third card after retries"]);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("default Mindcore wiring creates exact Hub Mind and Factory Mind ids without reusing unrelated minds", async () => {
  const { db } = memoryDb();
  const hubCalls: FakeMindcoreCall[] = [];
  const factoryCalls: FakeMindcoreCall[] = [];
  const hubHandle = fakeMindcoreHandle("hub", { calls: hubCalls });
  const factoryHandle = fakeMindcoreHandle("factory-opened", { calls: factoryCalls });
  const openHubArgs: string[] = [];
  const openFactoryArgs: Array<readonly [string, FactoryId]> = [];
  const hub = hubOn(db, {
    dataDir: DATA_DIR,
    mindcore: {
      openHub: async (dataDir) => {
        openHubArgs.push(dataDir);
        return {
          ok: true,
          value: fakeMindcoreClient({
            calls: hubCalls,
            minds: [{ mindId: "unrelated-hub-mind" }],
            handle: hubHandle,
          }),
        };
      },
      openFactory: async (dataDir, factoryIdValue) => {
        openFactoryArgs.push([dataDir, factoryIdValue]);
        return {
          ok: true,
          value: fakeMindcoreClient({
            calls: factoryCalls,
            minds: [{ mindId: "unrelated-factory-mind" }],
            handle: factoryHandle,
          }),
        };
      },
    },
  });
  await hub.whenReady();

  expect(openHubArgs).toEqual([DATA_DIR]);
  expect(hubCalls[1]!.args[0]).toEqual({ mindId: "hub", label: "Hub Mind" });
  expect(hubCalls[2]!.args).toEqual(["hub", { name: "Hub Mind", tags: [], aliases: [] }]);
  expect(hubCalls[3]!.args).toEqual(["hub"]);
  const hubMind = hub.hubMind();
  expect(hubMind).toBe(hubHandle);
  for (const method of [
    "recallContext",
    "capture",
    "review",
    "absorb",
    "adopt",
    "ingestStep",
    "ingestAnswer",
    "close",
  ] as const) {
    expect(typeof hubMind![method]).toBe("function");
  }

  const created = await hub.createFactory("Mind Factory");
  expect(created).not.toBeNull();
  const id = created!.id;
  await waitUntil(() => hub.factoryMind(id) !== null);
  expect(openFactoryArgs).toEqual([[DATA_DIR, id]]);
  expect(factoryCalls[1]!.args[0]).toEqual({ mindId: `factory:${id}`, label: `Factory Mind ${id}` });
  expect(factoryCalls[2]!.args).toEqual([
    `factory:${id}`,
    { name: `Factory Mind ${id}`, tags: [], aliases: [] },
  ]);
  expect(factoryCalls[3]!.args).toEqual([`factory:${id}`]);
  expect(hub.factoryMind(id)).toBe(factoryHandle);
  await hub.dispose();
});

test("default Mindcore wiring opens Factory Mind for factories registered before ready", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const hubA = hubOn(shared);
    await hubA.whenReady();
    const created = await hubA.createFactory("Registered");
    expect(created).not.toBeNull();
    await hubA.dispose();

    const openedFactoryIds: FactoryId[] = [];
    const hubB = hubOn(shared, {
      dataDir: DATA_DIR,
      mindcore: {
        openHub: async () => ({ ok: true, value: fakeMindcoreClient() }),
        openFactory: async (_dataDir, factoryIdValue) => {
          openedFactoryIds.push(factoryIdValue);
          return { ok: true, value: fakeMindcoreClient() };
        },
      },
    });
    await hubB.whenReady();
    await waitUntil(() => hubB.factoryMind(created!.id) !== null);
    expect(openedFactoryIds).toEqual([created!.id]);
    expect(hubB.factoryMind(created!.id)?.mindId).toBe(`factory:${created!.id}`);
    await hubB.dispose();
  } finally {
    db.close();
  }
});

test("hubMind and factoryMind expose full MindcoreHandlePort passthrough including cross-factory adopt", async () => {
  const { db } = memoryDb();
  const hubCalls: FakeMindcoreCall[] = [];
  const factoryCalls = new Map<string, FakeMindcoreCall[]>();
  const handles = new Map<string, MindcoreHandlePort>();
  const hubHandle = fakeMindcoreHandle("hub", {
    calls: hubCalls,
    recallContext: async () => ({ ok: true, value: { records: [], knowledge: [] } }),
    review: async () => ({ ok: true, value: { reviewed: true } }),
    absorb: async () => ({ ok: true, value: { absorbed: 2 } }),
    ingestStep: async (runId) => ({
      ok: true,
      value: { kind: "completed", status: { runId, state: "completed" } },
    }),
    ingestAnswer: async (runId, reply) => ({
      ok: true,
      value: { runId, state: "running", detail: reply.callId },
    }),
  });
  const handleFor = (mindId: string): MindcoreHandlePort => {
    const existing = handles.get(mindId);
    if (existing !== undefined) return existing;
    const calls = factoryCalls.get(mindId) ?? [];
    factoryCalls.set(mindId, calls);
    const handle = fakeMindcoreHandle(mindId, {
      calls,
      adopt: async (request) => ({
        ok: true,
        value: { adoptedFrom: request.sourceMindId, entryId: request.entryId },
      }),
    });
    handles.set(mindId, handle);
    return handle;
  };
  const hub = hubOn(db, {
    dataDir: DATA_DIR,
    mindcore: {
      openHub: async () => ({ ok: true, value: fakeMindcoreClient({ handle: hubHandle }) }),
      openFactory: async (_dataDir, factoryIdValue) => ({
        ok: true,
        value: fakeMindcoreClient({ handle: handleFor(`factory:${factoryIdValue}`) }),
      }),
    },
  });
  await hub.whenReady();
  const hubMind = hub.hubMind()!;
  expect(await hubMind.recallContext({ query: "q" })).toEqual({
    ok: true,
    value: { records: [], knowledge: [] },
  });
  expect(await hubMind.review({ candidateId: "c1", decision: "promote" })).toEqual({
    ok: true,
    value: { reviewed: true },
  });
  expect(await hubMind.absorb({ runId: "r1" })).toEqual({ ok: true, value: { absorbed: 2 } });
  expect(await hubMind.ingestStep("run-1")).toEqual({
    ok: true,
    value: { kind: "completed", status: { runId: "run-1", state: "completed" } },
  });
  expect(
    await hubMind.ingestAnswer("run-1", { callId: "call-1", role: "reviewer", output: { ok: true } }),
  ).toEqual({ ok: true, value: { runId: "run-1", state: "running", detail: "call-1" } });
  const a = await hub.createFactory("Alpha");
  const b = await hub.createFactory("Beta");
  expect(a).not.toBeNull();
  expect(b).not.toBeNull();
  await waitUntil(() => hub.factoryMind(a!.id) !== null && hub.factoryMind(b!.id) !== null);
  const aMind = hub.factoryMind(a!.id)!;
  const bMind = hub.factoryMind(b!.id)!;
  expect(await aMind.adopt({ sourceMindId: bMind.mindId, entryId: "e1" })).toEqual({
    ok: true,
    value: { adoptedFrom: `factory:${b!.id}`, entryId: "e1" },
  });
  const aCalls = factoryCalls.get(`factory:${a!.id}`)!;
  expect(aCalls.find((call) => call.method === "adopt")?.args[0]).toEqual({
    sourceMindId: `factory:${b!.id}`,
    entryId: "e1",
  });
  await hub.dispose();
});

test("hub chief injects recalled Hub Mind context and captures the conversation after reply", async () => {
  const { db } = memoryDb();
  const handleCalls: FakeMindcoreCall[] = [];
  const original = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    const hubHandle = fakeMindcoreHandle("hub", {
      calls: handleCalls,
      recallContext: async () => ({
        ok: true,
        value: {
          records: [{ recordId: "r1", content: "RECALL-MEMORY-MARKER previous decision" }],
          knowledge: [{ entryId: "k1", title: "Knowledge", content: "RECALL-KNOWLEDGE-MARKER" }],
        },
      }),
    });
    const brain = fakeBrain({ reply: "答复已收到" });
    const hub = hubOn(db, {
      brain: brain.port,
      dataDir: DATA_DIR,
      mindcore: {
        openHub: async () => ({ ok: true, value: fakeMindcoreClient({ handle: hubHandle }) }),
      },
    });
    await hub.whenReady();
    const admission = await hub.sendChiefMessage("记住：帮我回忆一下");
    expect(admission.status).toBe("admitted");
    if (admission.status !== "admitted") throw new Error("expected admitted chief turn");
    const snapshot = await chiefConversationWith(hub, 2);
    expect(snapshot!.entries[1]!.text).toBe("答复已收到");
    const prompt = brain.prompts()[0]!;
    expect(prompt).toContain("RECALL-MEMORY-MARKER");
    expect(prompt).toContain("RECALL-KNOWLEDGE-MARKER");
    expect(handleCalls.find((call) => call.method === "recallContext")?.args[0]).toEqual({
      query: "记住：帮我回忆一下",
    });
    const content = "user: 记住：帮我回忆一下\nassistant: 答复已收到";
    expect(handleCalls.find((call) => call.method === "capture")?.args[0]).toEqual({
      content,
      kind: "conversation",
      sourceAnchor: { sourceId: `hub-chief:${admission.turnId}`, start: 0, end: content.length },
    });
    expect(logged.join("\n")).not.toContain("hub chief capture failed");
    await hub.dispose();
  } finally {
    console.error = original;
  }
});

test("hub chief still answers when Hub Mind recall and capture fail", async () => {
  const { db } = memoryDb();
  const original = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    const hubHandle = fakeMindcoreHandle("hub", {
      recallContext: async () => ({ ok: false, code: "UNAVAILABLE", message: "recall down" }),
      capture: async () => ({ ok: false, code: "UNAVAILABLE", message: "capture down" }),
    });
    const brain = fakeBrain({ reply: "仍然可以回答" });
    const hub = hubOn(db, {
      brain: brain.port,
      dataDir: DATA_DIR,
      mindcore: {
        openHub: async () => ({ ok: true, value: fakeMindcoreClient({ handle: hubHandle }) }),
      },
    });
    await hub.whenReady();
    expect((await hub.sendChiefMessage("记住：试一下")).status).toBe("admitted");
    const snapshot = await chiefConversationWith(hub, 2);
    expect(snapshot!.entries[1]!.text).toBe("仍然可以回答");
    const output = logged.join("\n");
    expect(output).toContain("hub chief recall failed");
    expect(output).toContain("hub chief capture failed");
    await hub.dispose();
  } finally {
    console.error = original;
  }
});

test("dispose closes default-opened Hub and Factory Mind handles and clients", async () => {
  const { db } = memoryDb();
  const events: string[] = [];
  const hubHandle = fakeMindcoreHandle("hub", {
    close: async () => {
      events.push("hub.handle.close");
      return { ok: true, value: undefined };
    },
  });
  const hubClient = fakeMindcoreClient({
    handle: hubHandle,
    onClose: () => {
      events.push("hub.client.close");
    },
  });
  const hub = hubOn(db, {
    dataDir: DATA_DIR,
    mindcore: {
      openHub: async () => ({ ok: true, value: hubClient }),
      openFactory: async (_dataDir, factoryIdValue) => {
        const handle = fakeMindcoreHandle(`factory:${factoryIdValue}`, {
          close: async () => {
            events.push(`factory.handle.close:${factoryIdValue}`);
            return { ok: true, value: undefined };
          },
        });
        return {
          ok: true,
          value: fakeMindcoreClient({
            handle,
            onClose: () => {
              events.push(`factory.client.close:${factoryIdValue}`);
            },
          }),
        };
      },
    },
  });
  await hub.whenReady();
  const created = await hub.createFactory("Closable");
  expect(created).not.toBeNull();
  const id = created!.id;
  await waitUntil(() => hub.factoryMind(id) !== null);
  await hub.dispose();
  expect(events.filter((event) => event === "hub.handle.close")).toHaveLength(1);
  expect(events.filter((event) => event === "hub.client.close")).toHaveLength(1);
  expect(events.filter((event) => event === `factory.handle.close:${id}`)).toHaveLength(1);
  expect(events.filter((event) => event === `factory.client.close:${id}`)).toHaveLength(1);
});

test("Mindcore open failures degrade to null without blocking hub mount", async () => {
  const { db } = memoryDb();
  const original = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    const hub = hubOn(db, {
      dataDir: DATA_DIR,
      mindcore: {
        openHub: async () => ({ ok: false, code: "UNAVAILABLE", message: "hub down" }),
        openFactory: async () => ({ ok: false, code: "UNAVAILABLE", message: "factory down" }),
      },
    });
    await hub.whenReady();
    expect(hub.episodes).not.toBeNull();
    expect(hub.hubMind()).toBeNull();
    const created = await hub.createFactory("Still Works");
    expect(created).not.toBeNull();
    await settle();
    expect(hub.factoryMind(created!.id)).toBeNull();
    const output = logged.join("\n");
    expect(output).toContain("hub mind open failed");
    expect(output).toContain("factory mind open failed");
    await hub.dispose();
  } finally {
    console.error = original;
  }
});

test("default Mindcore wiring saves existing profiles and closes the client when ensure fails", async () => {
  const { db } = memoryDb();
  const existingCalls: FakeMindcoreCall[] = [];
  const hub = hubOn(db, {
    dataDir: DATA_DIR,
    mindcore: {
      openHub: async () => ({
        ok: true,
        value: fakeMindcoreClient({
          calls: existingCalls,
          minds: [{ mindId: "hub", label: "Hub Mind" }],
          handle: fakeMindcoreHandle("hub", {
            profile: async () => ({
              ok: true,
              value: {
                name: "Hub Mind",
                tags: [],
                aliases: [],
                profileDigest: "digest:hub",
                savedAt: "2026-01-01T00:00:00.000Z",
              },
            }),
          }),
        }),
      }),
    },
  });
  await hub.whenReady();
  // A saved profile is not rewritten on open; no `saveProfile` on an existing Mind.
  expect(existingCalls.map((call) => call.method)).toEqual(["listMinds", "openMind"]);
  expect(hub.hubMind()).not.toBeNull();
  await hub.dispose();

  const original = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    for (const failure of ["saveProfile", "listMinds"] as const) {
      logged.length = 0;
      const { db: failingDb } = memoryDb();
      let closed = 0;
      const failingClient: MindcoreClientPort = {
        ...fakeMindcoreClient({
          onClose: () => {
            closed += 1;
          },
          ...(failure === "saveProfile"
            ? {
                handle: fakeMindcoreHandle("hub", {
                  profile: async () => ({ ok: true, value: null }),
                }),
              }
            : {}),
        }),
        ...(failure === "saveProfile"
          ? {
              listMinds: async () => ({
                ok: true,
                value: [{ mindId: "hub", label: "Hub Mind" }],
              }),
              saveProfile: async () => ({ ok: false, code: "UNAVAILABLE" as const, message: "profile down" }),
            }
          : { listMinds: async () => ({ ok: false, code: "UNAVAILABLE" as const, message: "list down" }) }),
      };
      const failingHub = hubOn(failingDb, {
        dataDir: DATA_DIR,
        mindcore: { openHub: async () => ({ ok: true, value: failingClient }) },
      });
      await failingHub.whenReady();
      expect(failingHub.episodes).not.toBeNull();
      expect(failingHub.hubMind()).toBeNull();
      expect(closed).toBe(1);
      expect(logged.join("\n")).toContain("hub mind handle open failed");
      await failingHub.dispose();
    }
  } finally {
    console.error = original;
  }
});

test("management writes borrow a short-lived read_write client and close it after each write", async () => {
  const { db } = memoryDb();
  const writeEvents: string[] = [];
  const writeHandle = fakeMindcoreHandle("hub", {
    review: async () => {
      writeEvents.push("review");
      return { ok: true, value: undefined };
    },
    close: async () => {
      writeEvents.push("handle.close");
      return { ok: true, value: undefined };
    },
  });
  const writeClient = fakeMindcoreClient({
    handle: writeHandle,
    minds: [{ mindId: "hub", label: "Hub Mind" }],
    onClose: () => {
      writeEvents.push("client.close");
    },
  });
  const readHandle = fakeMindcoreHandle("hub", {
    profile: async () => ({
      ok: true,
      value: {
        name: "Hub Mind",
        tags: [],
        aliases: [],
        profileDigest: "digest:hub",
        savedAt: "2026-01-01T00:00:00.000Z",
      },
    }),
  });
  const hub = hubOn(db, {
    dataDir: DATA_DIR,
    mindcore: {
      openHub: async () => ({ ok: true, value: fakeMindcoreClient({ handle: readHandle }) }),
      writeHub: async () => ({ ok: true, value: writeClient }),
    },
  });
  await hub.whenReady();
  expect(await hub.reviewChiefCandidate?.("cnd-1", "promote")).toEqual({
    ok: true,
    value: { candidateId: "cnd-1", status: "promoted" },
  });
  expect(writeEvents.at(-3)).toBe("review");
  expect(writeEvents.at(-2)).toBe("handle.close");
  expect(writeEvents.at(-1)).toBe("client.close");
  expect(writeEvents.filter((event) => event === "client.close")).toHaveLength(1);
  expect(await hub.reviewChiefCandidate?.("cnd-2", "drop")).toEqual({
    ok: true,
    value: { candidateId: "cnd-2", status: "dropped" },
  });
  expect(writeEvents.at(-3)).toBe("review");
  expect(writeEvents.at(-2)).toBe("handle.close");
  expect(writeEvents.at(-1)).toBe("client.close");
  expect(writeEvents.filter((event) => event === "client.close")).toHaveLength(2);
  await hub.dispose();
});

test("hub default read handle reaches read_only and management write borrow reaches read_write then closes", async () => {
  const { db } = memoryDb();
  const readClient = fakeMindcoreClient({
    accessMode: "read_only",
    handle: fakeMindcoreHandle("hub", {
      recallContext: async () => ({ ok: true, value: { records: [], knowledge: [] } }),
    }),
  });
  expect(readClient.accessMode()).toBe("read_only");
  let observedWriteMode: string | null = null;
  let writeCloses = 0;
  const writeClient = fakeMindcoreClient({
    accessMode: "read_write",
    minds: [{ mindId: "hub", label: "Hub Mind" }],
    onClose: () => {
      writeCloses += 1;
    },
    handle: fakeMindcoreHandle("hub", {
      review: async () => {
        observedWriteMode = writeClient.accessMode();
        return { ok: true, value: undefined };
      },
    }),
  });
  let writeOpens = 0;
  const hub = hubOn(db, {
    dataDir: DATA_DIR,
    mindcore: {
      openHub: async () => ({ ok: true, value: readClient }),
      writeHub: async () => {
        writeOpens += 1;
        return { ok: true, value: writeClient };
      },
    },
  });
  await hub.whenReady();
  const readHandle = hub.hubMind();
  expect(readHandle).not.toBeNull();
  if (readHandle === null) return;
  expect((await readHandle.recallContext({ query: "rules" })).ok).toBe(true);
  expect(writeOpens).toBe(0);

  expect(await hub.reviewChiefCandidate?.("cnd-mode-1", "promote")).toEqual({
    ok: true,
    value: { candidateId: "cnd-mode-1", status: "promoted" },
  });
  expect(writeOpens).toBe(1);
  expect(observedWriteMode).toBe("read_write");
  expect(writeCloses).toBe(1);

  expect(await hub.reviewChiefCandidate?.("cnd-mode-2", "drop")).toEqual({
    ok: true,
    value: { candidateId: "cnd-mode-2", status: "dropped" },
  });
  expect(writeOpens).toBe(2);
  expect(observedWriteMode).toBe("read_write");
  expect(writeCloses).toBe(2);
  await hub.dispose();
});

test("v0.4 optional hub methods exist on the live hub object", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec();
  const hub = hubOn(db, { factoryExec: fake.port });
  await hub.whenReady();
  expect(await hub.listAllHcTerminals?.()).toEqual({
    ok: true,
    value: { machines: [], terminals: [] },
  });
  expect(await hub.getHcTerminalDetail?.("local/t1")).toEqual({
    ok: false,
    code: "WORKER_NOT_FOUND",
  });
  expect(await hub.listHerdrTemplates?.()).toEqual({ ok: true, value: { templates: [] } });
  await hub.dispose();
});

test("dispatchIntent persists tracked dispatches, dispose retains them and listWorkers removes them after exit", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const fakeA = fakeFactoryExec();
    const hubA = await repoHub(shared, {
      factoryExec: fakeA.port,
      dataDir: DATA_DIR,
      readWorkTemplates: async () => [],
    });
    const outcome = await hubA.dispatchIntent(
      FACTORY,
      { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
      dispatchText("c1", "Ship the fix"),
    );
    expect(outcome).toMatchObject({ ok: true, dispatched: true });
    expect(listTrackedDispatches(shared)).toMatchObject([
      {
        dispatchId: "o1/c1/1",
        factoryId: FACTORY,
        worktreeHandle: WORKTREE_HANDLE,
        workerAddress: "t7",
      },
    ]);
    await hubA.dispose();
    expect(listTrackedDispatches(shared)).toHaveLength(1);

    let workers: WorkerSnapshot[] = [];
    const fakeB = fakeFactoryExec({
      listWorkers: async () => ({ ok: true, value: { workers } }),
    });
    const hubB = hubOn(shared, {
      factoryExec: fakeB.port,
      dataDir: DATA_DIR,
      readWorkTemplates: async () => [],
    });
    await hubB.whenReady();
    expect(fakeB.calls.find((call) => call.method === "openWorktree")?.args[0]).toEqual({
      repoHandle: REPO_HANDLE,
      factoryId: FACTORY,
      cellId: "c1",
    });
    workers = [
      {
        address: "t7",
        name: "mf-worker",
        state: "finished",
        labels: { factory_id: FACTORY, dispatch_id: "o1/c1/1", owner_app: "mstar-factory" },
      },
    ];
    expect(await hubB.listWorkers({ factoryId: FACTORY })).toMatchObject({ ok: true });
    expect(fakeB.calls.filter((call) => call.method === "worktreeHead")).toHaveLength(1);
    expect(listTrackedDispatches(shared)).toEqual([]);
    await hubB.dispose();
  } finally {
    db.close();
  }
});

test("startup recovery restores live dispatch labels and reopens missing worktrees", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    ensureHubEventSchema(shared);
    ensureRepoMountSchema(shared);
    upsertRepoMount(shared, { repoHandle: REPO_HANDLE, path: "/fixture/repo", factoryId: FACTORY, now: 1 });
    upsertTrackedDispatch(shared, {
      dispatchId: "o1/c1/1",
      factoryId: FACTORY,
      worktreeHandle: "wt_live",
      now: 100,
    });
    upsertTrackedDispatch(shared, {
      dispatchId: "o2/c2/1",
      factoryId: FACTORY,
      worktreeHandle: "wt_old",
      workerAddress: "old-addr",
      now: 200,
    });
    upsertTrackedDispatch(shared, {
      dispatchId: "o3/c3/1",
      factoryId: FACTORY,
      worktreeHandle: "wt_keep",
      now: 300,
    });
    const fake = fakeFactoryExec({
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [{ address: "local/t1", name: "orche-1", state: "live", status: "working" }],
        },
      }),
      getHcTerminalDetail: async (address) =>
        address === "local/t1"
          ? {
              ok: true,
              value: {
                address,
                created_ms: 1,
                finished_ms: null,
                status_ms: null,
                foreground: null,
                labels: { factory_id: FACTORY, dispatch_id: "o1/c1/1", session_role: "orche" },
                keep: true,
                title: null,
              },
            }
          : { ok: false, code: "WORKER_NOT_FOUND" },
      openWorktree: async (request) =>
        request.cellId === "c3"
          ? { ok: false, code: "WORKTREE_NOT_OWNED" }
          : {
              ok: true,
              value: {
                ...worktreeFor({
                  repoHandle: request.repoHandle,
                  factoryId: request.factoryId,
                  cellId: request.cellId,
                }),
                worktreeHandle: "wt_recovered",
              },
            },
    });
    const hub = hubOn(shared, {
      factoryExec: fake.port,
      dataDir: DATA_DIR,
      readWorkTemplates: async () => [],
    });
    await hub.whenReady();
    expect(fake.calls.filter((call) => call.method === "openWorktree").map((call) => call.args[0])).toEqual([
      { repoHandle: REPO_HANDLE, factoryId: FACTORY, cellId: "c1" },
      { repoHandle: REPO_HANDLE, factoryId: FACTORY, cellId: "c2" },
      { repoHandle: REPO_HANDLE, factoryId: FACTORY, cellId: "c3" },
    ]);
    const persisted = listTrackedDispatches(shared);
    expect(persisted.find((row) => row.dispatchId === "o1/c1/1")?.worktreeHandle).toBe("wt_recovered");
    expect(persisted.find((row) => row.dispatchId === "o1/c1/1")?.workerAddress).toBe("local/t1");
    expect(persisted.find((row) => row.dispatchId === "o2/c2/1")?.worktreeHandle).toBe("wt_recovered");
    expect(persisted.find((row) => row.dispatchId === "o3/c3/1")?.worktreeHandle).toBe("wt_keep");

    await hub.listWorkers({ factoryId: FACTORY });
    expect(
      fake.calls.filter((call) => call.method === "worktreeHead").map((call) => call.args[0]),
    ).toEqual(["wt_recovered", "wt_recovered"]);
    expect(listTrackedDispatches(shared).map((row) => row.dispatchId)).toEqual(["o3/c3/1"]);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("setTakingOver pauses L2 auto-nudge and resumes after handback", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const nowMs = 40_000;
    const brain = fakeBrain({ reply: "收到" });
    const gate = gateOn(shared, () => nowMs);
    const hub = eventCoreHub(shared, { brain: brain.port, attentionGate: gate, now: () => nowMs });
    await hub.whenReady();
    const sceneEvents: SceneEventIR[] = [];
    hub.subscribeSceneEvents?.((event) => sceneEvents.push(event));
    expect(await hub.setTakingOver?.(FACTORY, true)).toEqual({
      ok: true,
      value: { actorId: FACTORY, takingOver: true },
    });
    const first = enqueueInboxEvent(shared, {
      dedupeKey: "takeover-l2-1",
      sessionKey: FACTORY,
      factoryId: FACTORY,
      source: "worker",
      eventType: "decision.required",
      tier: "L2",
      payload: { summary: "Blocked while taking over" },
      now: nowMs,
    });
    const firstRow = (): ReturnType<typeof listInboxEvents>[number] | undefined =>
      listInboxEvents(shared, { factoryId: FACTORY }).find(
        (row) => row.eventId === first.event.eventId,
      );
    await waitUntil(
      () =>
        sceneEvents.some(
          (event) => event.kind === "decision_requested" && event.label === "Blocked while taking over",
        ),
    );
    expect(firstRow()?.status).toBe("pending");
    expect(firstRow()?.attempts).toBe(1);
    expect(brain.turnStarted()).toBe(0);
    expect(brain.openCalls()).toEqual([]);
    expect((await hub.readChiefConversation())?.entries ?? []).toEqual([]);

    expect(await hub.setTakingOver?.(FACTORY, false)).toEqual({
      ok: true,
      value: { actorId: FACTORY, takingOver: false },
    });
    await waitUntil(() => firstRow()?.status === "done");
    await waitUntil(() => brain.turnStarted() > 0);
    await waitUntil(() => brain.prompts().some((prompt) => prompt.includes("Blocked while taking over")));
    await chiefConversationWith(hub, 2);
    const second = enqueueInboxEvent(shared, {
      dedupeKey: "takeover-l2-2",
      sessionKey: FACTORY,
      factoryId: FACTORY,
      source: "worker",
      eventType: "decision.required",
      tier: "L2",
      payload: { summary: "Resume report" },
      now: nowMs,
    });
    await waitUntil(
      () =>
        listInboxEvents(shared, { factoryId: FACTORY }).find(
          (row) => row.eventId === second.event.eventId,
        )?.status === "done",
    );
    await waitUntil(() => brain.turnStarted() > 0);
    await waitUntil(() => brain.prompts().some((prompt) => prompt.includes("Resume report")));
    brain.finishTurn();
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("setTakingOver pauses listWorkers head verification until handback", async () => {
  const { db } = memoryDb();
  let head = BASE_HEAD;
  let workers: WorkerSnapshot[] = [];
  const fake = fakeFactoryExec({
    worktreeHead: async () => ({ ok: true, value: { head } }),
    listWorkers: async () => ({ ok: true, value: { workers } }),
  });
  const hub = await repoHub(db, {
    factoryExec: fake.port,
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
  });
  const outcome = await hub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
    dispatchText("c1", "Ship the fix"),
  );
  expect(outcome).toMatchObject({ ok: true, dispatched: true });
  const headCalls = (): number => fake.calls.filter((call) => call.method === "worktreeHead").length;
  const before = headCalls();
  await hub.setTakingOver?.(FACTORY, true);
  workers = [
    {
      address: "t7",
      name: "mf-worker",
      state: "finished",
      labels: { factory_id: FACTORY, dispatch_id: "o1/c1/1", owner_app: "mstar-factory" },
    },
  ];
  await hub.listWorkers({ factoryId: FACTORY });
  expect(headCalls()).toBe(before);
  expect(listTrackedDispatches(db)).toHaveLength(1);

  await hub.setTakingOver?.(FACTORY, false);
  head = MOVED_HEAD;
  await hub.listWorkers({ factoryId: FACTORY });
  expect(headCalls()).toBe(before + 1);
  expect(listTrackedDispatches(db)).toEqual([]);
  await hub.dispose();
});

test("herdrFocus marks taking over on focus success and subscribeSceneEvents unsubscribes", async () => {
  const { db } = memoryDb();
  const nowMs = 50_000;
  const fake = fakeFactoryExec({
    listAllHcTerminals: async () => ({
      ok: true,
      value: {
        machines: [{ name: "local", state: "connected" }],
        terminals: [{ address: "local/t1", name: "shell", state: "live", status: "idle" }],
      },
    }),
    getHcTerminalDetail: async (address) => ({
      ok: true,
      value: {
        address,
        created_ms: 1_700_000_000_000,
        finished_ms: null,
        status_ms: null,
        foreground: null,
        labels: {},
        keep: true,
        title: null,
      },
    }),
    herdrFocus: async (address) => ({ ok: true, value: { focused: true, address } }),
  });
  const hub = hubOn(db, {
    factoryExec: fake.port,
    now: () => nowMs,
    hubMind: null,
    factoryMindFor: () => null,
  });
  await hub.whenReady();
  const events: SceneEventIR[] = [];
  const unsubscribe = hub.subscribeSceneEvents?.((event) => events.push(event)) ?? (() => {});
  const stopThrowing =
    hub.subscribeSceneEvents?.(() => {
      throw new Error("listener boom");
    }) ?? (() => {});
  expect(await hub.herdrFocus?.("local/t1")).toEqual({
    ok: true,
    value: { focused: true, address: "local/t1" },
  });
  stopThrowing();
  expect(events.map((event) => ({ kind: event.kind, actorId: event.actorId, label: event.label }))).toEqual([
    { kind: "takeover_changed", actorId: "local/t1", label: "你正在亲自处理" },
  ]);
  const taking = await hub.getSceneSnapshot?.();
  expect(taking?.actors).toHaveLength(1);
  expect(taking?.actors[0]).toMatchObject({
    id: "local/t1",
    state: "taking_over",
    takingOver: true,
  });
  expect(await hub.setTakingOver?.("local/t1", false)).toEqual({
    ok: true,
    value: { actorId: "local/t1", takingOver: false },
  });
  expect(events[1]).toMatchObject({
    kind: "takeover_changed",
    actorId: "local/t1",
    label: "交还给团队",
  });
  unsubscribe();
  await hub.setTakingOver?.("local/t1", true);
  expect(events).toHaveLength(2);
  await hub.dispose();
});

test("herdrFocus failure returns its closed code without marking taking over", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec({
    listAllHcTerminals: async () => ({
      ok: true,
      value: {
        machines: [],
        terminals: [{ address: "local/t1", name: "shell", state: "live", status: "idle" }],
      },
    }),
    getHcTerminalDetail: async (address) => ({
      ok: true,
      value: {
        address,
        created_ms: null,
        finished_ms: null,
        status_ms: null,
        foreground: null,
        labels: {},
        keep: true,
        title: null,
      },
    }),
    herdrFocus: async () => ({ ok: false, code: "HERDR_NOT_INSTALLED" }),
  });
  const hub = hubOn(db, { factoryExec: fake.port, hubMind: null, factoryMindFor: () => null });
  await hub.whenReady();
  const events: SceneEventIR[] = [];
  hub.subscribeSceneEvents?.((event) => events.push(event));
  expect(await hub.herdrFocus?.("local/t1")).toEqual({ ok: false, code: "HERDR_NOT_INSTALLED" });
  expect(events).toEqual([]);
  const snapshot = await hub.getSceneSnapshot?.();
  expect(snapshot?.actors[0]?.takingOver).toBe(false);
  expect(snapshot?.actors[0]?.state).toBe("idle");
  await hub.dispose();

  const second = memoryDb();
  try {
    const missing = fakeFactoryExec({
      herdrFocus: undefined as never,
      listAllHcTerminals: undefined as never,
      getHcTerminalDetail: undefined as never,
      listHerdrTemplates: undefined as never,
    });
    const hub2 = hubOn(second.db, {
      factoryExec: missing.port,
      hubMind: null,
      factoryMindFor: () => null,
    });
    await hub2.whenReady();
    expect(await hub2.herdrFocus?.("local/t1")).toEqual({ ok: false, code: "HERDR_UNAVAILABLE" });
    expect(await hub2.listAllHcTerminals?.()).toEqual({ ok: false, code: "HC_UNAVAILABLE" });
    expect(await hub2.getHcTerminalDetail?.("local/t1")).toEqual({
      ok: false,
      code: "HC_UNAVAILABLE",
    });
    expect(await hub2.listHerdrTemplates?.()).toEqual({ ok: false, code: "HERDR_UNAVAILABLE" });
    await hub2.dispose();
  } finally {
    second.db.close();
  }
});

test("getSceneSnapshot maps multi-machine hc terminals, managed vs external actors and zero-preselect decisions", async () => {
  const { db } = memoryDb();
  const nowMs = 1_700_000_000_000;
  let managedFactoryId = "";
  const fake = fakeFactoryExec({
    listAllHcTerminals: async () => ({
      ok: true,
      value: {
        machines: [
          { name: "local", state: "connected" },
          { name: "local-mini", state: "connected" },
          { name: "gcp-vps", state: "offline" },
        ],
        terminals: [
          { address: "local/t1", name: "orche-1", state: "live", status: "working" },
          { address: "local-mini/t4c", name: "my-shell", state: "live", status: "idle" },
          { address: "gcp-vps/t9", name: "batch", state: "finished", status: "done" },
        ],
      },
    }),
    getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => {
      if (address === "local/t1") {
        return {
          ok: true,
          value: {
            address,
            created_ms: 1_700_000_000_000,
            finished_ms: null,
            status_ms: 1_700_000_001_000,
            foreground: null,
            labels: {
              factory_id: managedFactoryId,
              session_role: "orche",
              "mstar.view": "1",
              preview_url: "http://localhost:4100/preview",
              branch: "factory/living/c1",
            },
            keep: true,
            title: "orche-1",
          },
        };
      }
      if (address === "local-mini/t4c") {
        return {
          ok: true,
          value: {
            address,
            created_ms: 1_700_000_002_000,
            finished_ms: null,
            status_ms: null,
            foreground: null,
            labels: {},
            keep: false,
            title: "my-shell",
          },
        };
      }
      return { ok: false, code: "WORKER_NOT_FOUND" };
    },
  });
  const hub = hubOn(db, {
    factoryExec: fake.port,
    now: () => nowMs,
    hubMind: null,
    factoryMindFor: () => null,
  });
  await hub.whenReady();
  const created = await hub.createFactory("Living");
  expect(created).not.toBeNull();
  managedFactoryId = created!.id;
  appendOutboxCard(db, {
    cardId: "card-1",
    factoryId: managedFactoryId,
    tier: "L2",
    conclusion: "Ship the release?",
    deliverableRef: "org/repo#42",
    body: "All checks are green.",
    options: [
      { id: "approve", label: "Approve" },
      { id: "hold", label: "Hold" },
    ],
    now: nowMs,
  });
  enqueueInboxEvent(db, {
    dedupeKey: "card-1",
    sessionKey: "main",
    factoryId: managedFactoryId,
    source: "worker",
    eventType: "decision.required",
    tier: "L2",
    payload: { card_id: "card-1", bundleId: "bundle-7" },
    now: nowMs,
  });
  const scene = await hub.getSceneSnapshot?.();
  expect(scene).toBeDefined();
  expect(scene!.schemaVersion).toBe(1);
  expect(scene!.generatedAtMs).toBe(nowMs);
  expect(scene!.machines.map((machine) => ({ id: machine.id, kind: machine.kind, status: machine.status }))).toEqual([
    { id: "gcp-vps", kind: "tailscale", status: "offline" },
    { id: "local", kind: "local", status: "connected" },
    { id: "local-mini", kind: "lan", status: "connected" },
  ]);
  const managed = scene!.actors.find((actor) => actor.id === "local/t1");
  expect(managed).toMatchObject({
    kind: "managed_orche",
    role: "orche",
    factoryId: managedFactoryId,
    machineId: "local",
    title: "orche-1",
    statusSummary: "working",
    state: "working",
    takingOver: false,
    createdMs: 1_700_000_000_000,
    updatedMs: 1_700_000_001_000,
    hasMStarView: true,
    previewUrl: "http://localhost:4100/preview",
    branch: "factory/living/c1",
  });
  const external = scene!.actors.find((actor) => actor.id === "local-mini/t4c");
  expect(external).toMatchObject({
    kind: "external_hc",
    role: "external",
    machineId: "local-mini",
    title: "my-shell",
    statusSummary: "idle",
    state: "idle",
    takingOver: false,
    createdMs: 1_700_000_002_000,
    updatedMs: null,
    hasMStarView: false,
  });
  expect(external?.factoryId).toBeUndefined();
  const failedDetail = scene!.actors.find((actor) => actor.id === "gcp-vps/t9");
  expect(failedDetail).toMatchObject({
    kind: "external_hc",
    state: "done",
    createdMs: null,
    updatedMs: null,
  });
  const factoryScene = scene!.factories.find((factory) => factory.id === managedFactoryId);
  expect(factoryScene).toMatchObject({
    name: "Living",
    activeActorCount: 1,
    pendingDecisionCount: 1,
    takingOverCount: 0,
  });
  expect(scene!.decisions).toHaveLength(1);
  const decision = scene!.decisions[0]!;
  expect(decision).toMatchObject({
    id: "card-1",
    factoryId: managedFactoryId,
    title: "Ship the release?",
    summary: "All checks are green.",
    createdMs: nowMs,
    prRef: "org/repo#42",
    bundleId: "bundle-7",
  });
  expect(decision.options).toEqual([
    { id: "approve", label: "Approve" },
    { id: "hold", label: "Hold" },
  ]);
  expect(Object.keys(decision.options[0]!).sort()).toEqual(["id", "label"]);
  expect(scene!.memories).toEqual([]);
  expect(scene!.summary).toEqual({
    activeFactories: 1,
    runningActors: 1,
    externalActors: 2,
    pendingDecisions: 1,
    takingOverActors: 0,
    blockedActors: 0,
    filteredNoiseCount: 0,
  });
  await hub.dispose();
});

test("getSceneSnapshot degrades to an empty valid scene when hc listing fails", async () => {
  const { db } = memoryDb();
  const nowMs = 60_000;
  const fake = fakeFactoryExec({
    listAllHcTerminals: async () => ({ ok: false, code: "HC_UNAVAILABLE" }),
  });
  const hub = hubOn(db, {
    factoryExec: fake.port,
    now: () => nowMs,
    hubMind: null,
    factoryMindFor: () => null,
  });
  await hub.whenReady();
  expect(await hub.listAllHcTerminals?.()).toEqual({ ok: false, code: "HC_UNAVAILABLE" });
  expect(await hub.getSceneSnapshot?.()).toEqual({
    schemaVersion: 1,
    generatedAtMs: nowMs,
    machines: [],
    factories: [],
    actors: [],
    decisions: [],
    memories: [],
    summary: {
      activeFactories: 0,
      runningActors: 0,
      externalActors: 0,
      pendingDecisions: 0,
      takingOverActors: 0,
      blockedActors: 0,
      filteredNoiseCount: 0,
    },
    exchanges: [],
    recentExchanges: [],
    collapsedShellCount: 0,
    hcLabelSyncEnabled: true,
  });
  await hub.dispose();
});

test("two L2 inbox events for one factory produce two distinct wake claims and turns (I-000398)", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const nowMs = 21_000;
    const brain = fakeBrain({ reply: "收到" });
    const gate = gateOn(shared, () => nowMs);
    const hub = eventCoreHub(shared, { brain: brain.port, attentionGate: gate, now: () => nowMs });
    await hub.whenReady();
    const created = await hub.createFactory("Alpha");
    expect(created).not.toBeNull();
    const id = created!.id;
    enqueueInboxEvent(shared, {
      eventId: "evt-398-a",
      dedupeKey: "evt-398-a",
      sessionKey: id,
      factoryId: id,
      source: "worker",
      eventType: "decision.required",
      tier: "L2",
      payload: { summary: "First decision" },
      now: nowMs,
    });
    enqueueInboxEvent(shared, {
      eventId: "evt-398-b",
      dedupeKey: "evt-398-b",
      sessionKey: id,
      factoryId: id,
      source: "worker",
      eventType: "decision.required",
      tier: "L2",
      payload: { summary: "Second decision" },
      now: nowMs,
    });
    const wakeIds = (): string[] =>
      (
        shared.connection
          .prepare("SELECT wake_id FROM foreman_wake_claims WHERE factory_id = ? ORDER BY wake_id")
          .all(id) as unknown as readonly { readonly wake_id: string }[]
      ).map((row) => row.wake_id);
    await waitUntil(
      () =>
        wakeIds().length === 2 &&
        listInboxEvents(shared, { factoryId: id }).every((row) => row.status === "done"),
    );
    const ids = wakeIds();
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    for (const wakeId of ids) {
      expect(wakeId).toMatch(/^cell\.ready:event-/);
      expect(wakeId.length).toBeLessThanOrEqual("cell.ready:".length + 80);
    }
    await waitUntil(
      () =>
        (
          shared.connection
            .prepare(
              "SELECT wake_id FROM foreman_archive WHERE factory_id = ? AND kind = 'outcome' AND text = ?",
            )
            .all(id, OUTCOME_SEALED) as unknown as readonly { readonly wake_id: string }[]
        ).length === 2,
    );
    expect(brain.turnStarted()).toBeGreaterThanOrEqual(2);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("herdrFocus takeover defers L2 events until handback wakes the resident (I-000399)", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const nowMs = 41_000;
    let factoryLabel = "";
    const brain = fakeBrain({ reply: "收到" });
    const gate = gateOn(shared, () => nowMs);
    const fake = fakeFactoryExec({
      getHcTerminalDetail: async (address) => ({
        ok: true,
        value: {
          address,
          created_ms: 1,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: { factory_id: factoryLabel, dispatch_id: "o1/c1/1", session_role: "orche" },
          keep: true,
          title: "orche-1",
        },
      }),
      herdrFocus: async (address) => ({ ok: true, value: { focused: true, address } }),
    });
    const hub = eventCoreHub(shared, {
      brain: brain.port,
      factoryExec: fake.port,
      attentionGate: gate,
      now: () => nowMs,
    });
    await hub.whenReady();
    const created = await hub.createFactory("Alpha");
    expect(created).not.toBeNull();
    const id = created!.id;
    factoryLabel = id;
    expect(await hub.herdrFocus?.("local/t1")).toEqual({
      ok: true,
      value: { focused: true, address: "local/t1" },
    });
    const event = enqueueInboxEvent(shared, {
      dedupeKey: "takeover-focus-l2",
      sessionKey: id,
      factoryId: id,
      source: "worker",
      eventType: "decision.required",
      tier: "L2",
      payload: { summary: "Deferred decision" },
      now: nowMs,
    });
    const row = (): HubInboxEvent | undefined =>
      listInboxEvents(shared, { factoryId: id }).find(
        (item) => item.eventId === event.event.eventId,
      );
    await waitUntil(() => row()?.status === "pending" && row()?.attempts === 1);
    // Platform setInterval pump has no fake timers under nsh/test; wait one pump period.
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    expect(row()?.status).toBe("pending");
    expect(row()?.attempts).toBe(1);
    expect(brain.turnStarted()).toBe(0);
    expect((await hub.readChiefConversation())?.entries ?? []).toEqual([]);
    const wakeIds = (): string[] =>
      (
        shared.connection
          .prepare("SELECT wake_id FROM foreman_wake_claims WHERE factory_id = ?")
          .all(id) as unknown as readonly { readonly wake_id: string }[]
      ).map((item) => item.wake_id);
    expect(wakeIds()).toEqual([]);

    expect(await hub.setTakingOver?.("local/t1", false)).toEqual({
      ok: true,
      value: { actorId: "local/t1", takingOver: false },
    });
    await waitUntil(() => row()?.status === "done");
    await waitUntil(() => brain.turnStarted() > 0);
    await waitUntil(() =>
      brain.prompts().some((prompt) => prompt.includes("Deferred decision")),
    );
    await chiefConversationWith(hub, 2);
    const entries = (await hub.readChiefConversation())?.entries ?? [];
    expect(
      entries.some(
        (entry) => entry.role === "foreman" && entry.text.includes("[event] Deferred decision"),
      ),
    ).toBe(true);
    expect(entries.some((entry) => entry.role === "human")).toBe(false);
    const ids = wakeIds();
    expect(ids).toHaveLength(1);
    expect(ids[0]).toMatch(/^cell\.ready:event-/);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("L2 inbox summary with object payload reaches hub_chief as a non-human report (I-000400)", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const nowMs = 42_000;
    const brain = fakeBrain({ reply: "收到" });
    const gate = gateOn(shared, () => nowMs);
    const hub = eventCoreHub(shared, { brain: brain.port, attentionGate: gate, now: () => nowMs });
    await hub.whenReady();
    const created = await hub.createFactory("Alpha");
    expect(created).not.toBeNull();
    const id = created!.id;
    gate.ingest({
      sessionKey: id,
      factoryId: id,
      cardId: "card-400",
      source: "worker",
      eventType: "decision.required",
      summary: "是否发布 v0.4？",
      payload: { ticket: "REL-400", checks: 3 },
      options: [
        { id: "yes", label: "发布" },
        { id: "no", label: "暂缓" },
      ],
      at: nowMs,
    });
    await waitUntil(() =>
      listInboxEvents(shared, { factoryId: id }).some(
        (row) => row.eventType === "decision.required" && row.status === "done",
      ),
    );
    const inbox = listInboxEvents(shared, { factoryId: id }).find(
      (row) => row.eventType === "decision.required",
    );
    expect(JSON.parse(inbox!.payloadJson)).toMatchObject({
      ticket: "REL-400",
      checks: 3,
      summary: "是否发布 v0.4？",
    });
    await waitUntil(() => brain.prompts().some((prompt) => prompt.includes("是否发布 v0.4？")));
    const prompt = brain.prompts().find((item) => item.includes("是否发布 v0.4？")) ?? "";
    expect(prompt).toContain("事件: 是否发布 v0.4？");
    await chiefConversationWith(hub, 2);
    const entries = (await hub.readChiefConversation())?.entries ?? [];
    expect(
      entries.some(
        (entry) => entry.role === "foreman" && entry.text.includes("[event] 是否发布 v0.4？"),
      ),
    ).toBe(true);
    expect(entries.some((entry) => entry.role === "human")).toBe(false);
    const card = readOutboxFromCursor(shared, 0).find((item) => item.cardId === "card-400");
    expect(card).toMatchObject({ conclusion: "是否发布 v0.4？", status: "delivered" });
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("hub_chief prompt lists factories and dispatch resolves Chinese/space names and cell_id main to a single-segment worktree cell (I-000401)", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec();
  const factoryName = "星 工厂 Alpha";
  let resolvedId: FactoryId | null = null;
  const brain = fakeBrain({
    replies: [
      dispatchText(factoryName, "Ship task one"),
      dispatchText("main", "Ship task two"),
    ],
  });
  const hub = await repoHub(db, {
    brain: brain.port,
    factoryExec: fake.port,
    intentContext: (_factoryId, ids) => ({ ...ids, workerProfile: "omp" }),
    resolveChiefDispatchTarget: (intent) => (intent.cellId === "main" ? resolvedId : null),
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
    chiefCwd: "/fixture/chief",
  });
  const created = await hub.createFactory(factoryName);
  expect(created).not.toBeNull();
  resolvedId = created!.id;
  const id = created!.id;

  expect((await hub.sendChiefMessage("给星 工厂 Alpha 派个活")).status).toBe("admitted");
  await waitFor(() => fake.calls.filter((call) => call.method === "runSession").length === 1);
  await chiefConversationWith(hub, 2);
  expect(brain.prompts()[0]).toContain("### Factories");
  expect(brain.prompts()[0]).toContain(`- id: ${id} | name: ${factoryName}`);

  expect((await hub.sendChiefMessage("再派一个活")).status).toBe("admitted");
  await waitFor(() => fake.calls.filter((call) => call.method === "runSession").length === 2);
  await chiefConversationWith(hub, 4);

  const worktreeCells = fake.calls
    .filter((call) => call.method === "createWorktree")
    .map((call) => {
      const request = call.args[0];
      if (typeof request !== "object" || request === null || !("cellId" in request)) return "";
      return typeof request.cellId === "string" ? request.cellId : "";
    });
  expect(worktreeCells).toEqual(["main", "main"]);
  expect(worktreeCells.every((cell) => !/[\s/\\]/.test(cell))).toBe(true);
  expect(fake.calls.filter((call) => call.method === "runSession")).toHaveLength(2);
  expect(hub.listIntents(id)).toMatchObject([
    { action: "dispatch", cellId: "main", status: "applied" },
    { action: "dispatch", cellId: "main", status: "applied" },
  ]);
  expect(hub.listAlarms()).toEqual([]);
  await hub.dispose();
});

test("global hcEvents managed-terminal L2 event resolves factoryId and wakes the owning resident (I-000402)", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const nowMs = 43_000;
    let delivered = false;
    const brain = fakeBrain({ reply: "收到" });
    const gate = gateOn(shared, () => nowMs);
    const fake = fakeFactoryExec({
      startHcEvents: async () => ({
        ok: true,
        value: { subscriptionId: "sub-402", maxBuffer: 256 },
      }),
      drainHcEvents: async () => {
        if (delivered) {
          return {
            ok: true,
            value: { subscriptionId: "sub-402", events: [], dropped: 0, closed: false },
          };
        }
        delivered = true;
        return {
          ok: true,
          value: {
            subscriptionId: "sub-402",
            events: [{ type: "restarted", address: "local/t1", argv: ["/bin/zsh", "-l"] }],
            dropped: 0,
            closed: false,
          },
        };
      },
      stopHcEvents: async () => ({ ok: true, value: { stopped: true, count: 1 } }),
      getHcTerminalDetail: async (address) => ({
        ok: true,
        value: {
          address,
          created_ms: 1,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: { factory_id: FACTORY, session_role: "orche" },
          keep: true,
          title: "orche-1",
        },
      }),
    });
    const hub = eventCoreHub(shared, {
      brain: brain.port,
      factoryExec: fake.port,
      attentionGate: gate,
      hcEvents: { pollIntervalMs: 10 },
      now: () => nowMs,
    });
    await hub.whenReady();
    await waitUntil(() =>
      listInboxEvents(shared, { factoryId: FACTORY }).some(
        (row) => row.eventType === "session.shell_fallback" && row.status === "done",
      ),
    );
    const row = listInboxEvents(shared, { factoryId: FACTORY }).find(
      (item) => item.eventType === "session.shell_fallback",
    );
    expect(row).toMatchObject({ factoryId: FACTORY, sessionKey: FACTORY, tier: "L2" });
    const wakeIds = (): string[] =>
      (
        shared.connection
          .prepare("SELECT wake_id FROM foreman_wake_claims WHERE factory_id = ?")
          .all(FACTORY) as unknown as readonly { readonly wake_id: string }[]
      ).map((item) => item.wake_id);
    await waitUntil(() => wakeIds().length === 1);
    const ids = wakeIds();
    expect(ids).toHaveLength(1);
    expect(ids[0]).toMatch(/^cell\.ready:event-/);
    await waitUntil(() => brain.turnStarted() > 0);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("scene snapshot retains delivered decisions until acknowledgement (I-000403)", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const nowMs = 44_000;
    const brain = fakeBrain({ reply: "收到" });
    const gate = gateOn(shared, () => nowMs);
    const hub = eventCoreHub(shared, { brain: brain.port, attentionGate: gate, now: () => nowMs });
    await hub.whenReady();
    const created = await hub.createFactory("Alpha");
    expect(created).not.toBeNull();
    const id = created!.id;
    appendOutboxCard(shared, {
      cardId: "card-403",
      factoryId: id,
      tier: "L2",
      conclusion: "Deliver then acknowledge",
      body: "Decision body",
      now: nowMs,
    });
    await waitUntil(
      () =>
        readOutboxFromCursor(shared, 0).find((card) => card.cardId === "card-403")?.status ===
        "delivered",
    );
    const before = await hub.getSceneSnapshot();
    expect(before.decisions.map((decision) => decision.id)).toEqual(["card-403"]);
    expect(before.summary.pendingDecisions).toBe(1);
    expect(before.factories.find((factory) => factory.id === id)?.pendingDecisionCount).toBe(1);

    expect(acknowledgeOutboxCard(shared, "card-403", nowMs + 1)).toBe(true);
    const after = await hub.getSceneSnapshot();
    expect(after.decisions).toEqual([]);
    expect(after.summary.pendingDecisions).toBe(0);
    expect(after.factories.find((factory) => factory.id === id)?.pendingDecisionCount).toBe(0);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("startup recovery reopens worktrees for live-matched persisted dispatches and tracks the reopened handle (I-000404)", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    ensureHubEventSchema(shared);
    ensureRepoMountSchema(shared);
    upsertRepoMount(shared, {
      repoHandle: REPO_HANDLE,
      path: "/fixture/repo",
      factoryId: FACTORY,
      now: 1,
    });
    upsertTrackedDispatch(shared, {
      dispatchId: "o9/c9/1",
      factoryId: FACTORY,
      worktreeHandle: "wt_stale",
      now: 100,
    });
    let workers: WorkerSnapshot[] = [];
    const fake = fakeFactoryExec({
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [{ address: "local/t1", name: "orche-9", state: "live", status: "working" }],
        },
      }),
      getHcTerminalDetail: async (address) => ({
        ok: true,
        value: {
          address,
          created_ms: 1,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: { factory_id: FACTORY, dispatch_id: "o9/c9/1", session_role: "orche" },
          keep: true,
          title: "orche-9",
        },
      }),
      openWorktree: async (request) => ({
        ok: true,
        value: {
          ...worktreeFor({
            repoHandle: request.repoHandle,
            factoryId: request.factoryId,
            cellId: request.cellId,
          }),
          worktreeHandle: "wt_reopened",
        },
      }),
      listWorkers: async () => ({ ok: true, value: { workers } }),
    });
    const hub = hubOn(shared, {
      factoryExec: fake.port,
      dataDir: DATA_DIR,
      readWorkTemplates: async () => [],
    });
    await hub.whenReady();
    expect(
      fake.calls
        .filter((call) => call.method === "openWorktree")
        .map((call) => call.args[0]),
    ).toEqual([{ repoHandle: REPO_HANDLE, factoryId: FACTORY, cellId: "c9" }]);
    expect(listTrackedDispatches(shared)).toMatchObject([
      {
        dispatchId: "o9/c9/1",
        factoryId: FACTORY,
        worktreeHandle: "wt_reopened",
        workerAddress: "local/t1",
      },
    ]);
    workers = [
      {
        address: "local/t1",
        name: "orche-9",
        state: "finished",
        labels: { factory_id: FACTORY, dispatch_id: "o9/c9/1", owner_app: "mstar-factory" },
      },
    ];
    await hub.listWorkers({ factoryId: FACTORY });
    expect(
      fake.calls
        .filter((call) => call.method === "worktreeHead")
        .map((call) => call.args[0]),
    ).toEqual(["wt_reopened"]);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("outbox envelope bundleId/cardId/prRef flows through ingest and gate into hub_outbox and the scene snapshot (I-000405)", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const nowMs = 45_000;
    const brain = fakeBrain({ reply: "收到" });
    const gate = gateOn(shared, () => nowMs);
    const files = [
      {
        fileName: "decision-405.json",
        content: JSON.stringify({
          eventId: "evt-405",
          cardId: "card-405",
          factoryId: FACTORY,
          kind: "decision",
          summary: "Ship v0.5?",
          bundleId: "bundle-405",
          prRef: "org/repo#405",
          options: [
            { id: "ship", label: "Ship" },
            { id: "hold", label: "Hold" },
          ],
        }),
        bytes: 200,
      },
    ];
    const fake = fakeFactoryExec({
      startOutboxWatch: async (request) => ({
        ok: true,
        value: { watchId: `watch-${request.factoryId}`, kind: "outbox", factoryId: request.factoryId },
      }),
      drainWatchEvents: async (request) => ({
        ok: true,
        value: { watchId: request.watchId, events: [], dropped: 0 },
      }),
      scanOutbox: async () => ({ ok: true, value: { files } }),
      ackOutbox: async (request) => ({ ok: true, value: { acked: request.fileNames } }),
      stopWatch: async () => ({ ok: true, value: { stopped: true, count: 1 } }),
    });
    const hub = eventCoreHub(shared, {
      brain: brain.port,
      factoryExec: fake.port,
      attentionGate: gate,
      outboxIngest: { pollIntervalMs: 10, outboxDir: "/fixture/outbox" },
      now: () => nowMs,
    });
    await hub.whenReady();
    expect(await hub.createFactory("Alpha")).not.toBeNull();
    await waitUntil(
      () =>
        readOutboxFromCursor(shared, 0).find((card) => card.cardId === "card-405")?.status ===
        "delivered",
    );
    const card = readOutboxFromCursor(shared, 0).find((item) => item.cardId === "card-405");
    expect(card).toMatchObject({
      cardId: "card-405",
      factoryId: FACTORY,
      conclusion: "Ship v0.5?",
      deliverableRef: "org/repo#405",
      bundleId: "bundle-405",
      status: "delivered",
    });
    const inbox = listInboxEvents(shared, { factoryId: FACTORY }).find(
      (row) => row.eventType === "outbox.decision",
    );
    expect(JSON.parse(inbox!.payloadJson)).toMatchObject({
      eventId: "evt-405",
      cardId: "card-405",
      kind: "decision",
      bundleId: "bundle-405",
      prRef: "org/repo#405",
      summary: "Ship v0.5?",
    });
    const scene = await hub.getSceneSnapshot();
    expect(scene.decisions.find((decision) => decision.id === "card-405")).toMatchObject({
      factoryId: FACTORY,
      title: "Ship v0.5?",
      bundleId: "bundle-405",
      prRef: "org/repo#405",
    });
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("scene noise count counts each suppression once and foreground L0 projects as actor_progressed (I-000407)", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    let nowMs = 50_000;
    const brain = fakeBrain({ reply: "收到" });
    const gate = gateOn(shared, () => nowMs, { cooldownMs: 1_000, batchWindowMs: 100 });
    const hub = eventCoreHub(shared, { brain: brain.port, attentionGate: gate, now: () => nowMs });
    await hub.whenReady();
    const sceneEvents: SceneEventIR[] = [];
    hub.subscribeSceneEvents?.((event) => sceneEvents.push(event));

    gate.ingest({
      sessionKey: FACTORY,
      factoryId: FACTORY,
      source: "worker",
      eventType: "task.completed",
      summary: "First feed",
      at: nowMs,
    });
    nowMs += 100;
    await waitUntil(() =>
      listInboxEvents(shared, { factoryId: FACTORY }).some(
        (row) => row.status === "done" && row.eventType === "task.completed",
      ),
    );
    // Second identical L1 inside cooldown is suppressed; a fresh L1 queues the next flush.
    gate.ingest({
      sessionKey: FACTORY,
      factoryId: FACTORY,
      source: "worker",
      eventType: "task.completed",
      summary: "First feed",
      at: nowMs,
    });
    gate.ingest({
      sessionKey: FACTORY,
      factoryId: FACTORY,
      source: "worker",
      eventType: "task.completed",
      summary: "Second feed",
      at: nowMs,
    });
    nowMs += 100;
    await waitUntil(
      () =>
        listInboxEvents(shared, { factoryId: FACTORY }).filter(
          (row) => row.status === "done" && row.eventType === "task.completed",
        ).length === 2,
    );
    await waitUntil(() =>
      sceneEvents.some(
        (event) => event.kind === "noise_filtered" && event.label === "attention gate suppressed",
      ),
    );
    const noiseEvents = (): SceneEventIR[] =>
      sceneEvents.filter((event) => event.kind === "noise_filtered");
    expect(noiseEvents()).toHaveLength(1);
    expect(noiseEvents()[0]).toMatchObject({ count: 1 });
    expect((await hub.getSceneSnapshot()).summary.filteredNoiseCount).toBe(1);

    // A foreground L0 projection is ordinary progress, not filtered noise.
    gate.ingest({
      sessionKey: FACTORY,
      factoryId: FACTORY,
      nodeKey: "local/t1",
      source: "hc.events",
      eventType: "foreground",
      explicitTier: "L0",
      state: "foreground",
      summary: "foreground local/t1",
      at: nowMs,
    });
    nowMs += 100;
    await waitUntil(() =>
      sceneEvents.some(
        (event) => event.kind === "actor_progressed" && event.label === "foreground local/t1",
      ),
    );
    expect(
      sceneEvents.some(
        (event) => event.kind === "noise_filtered" && event.label === "foreground local/t1",
      ),
    ).toBe(false);
    expect((await hub.getSceneSnapshot()).summary.filteredNoiseCount).toBe(1);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("pending chief turn is active work, drain awaits it and refuses new chief messages until resume restarts event core (I-000408)", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const nowMs = 51_000;
    const brain = fakeBrain({ pendingChiefTurn: true, reply: "稍等" });
    const gate = gateOn(shared, () => nowMs);
    const hub = eventCoreHub(shared, { brain: brain.port, attentionGate: gate, now: () => nowMs });
    await hub.whenReady();
    expect((await hub.sendChiefMessage("长任务")).status).toBe("admitted");
    await waitUntil(() => brain.turnStarted() === 1);
    expect(hub.activeWork()).toBeGreaterThan(0);

    let drainSettled = false;
    const draining = hub.drain().then(() => {
      drainSettled = true;
    });
    await settle();
    expect(drainSettled).toBe(false);
    expect(await hub.sendChiefMessage("排队中")).toEqual({
      status: "refused",
      reason: "hub-stopping",
    });

    const queued = enqueueInboxEvent(shared, {
      dedupeKey: "after-resume",
      sessionKey: FACTORY,
      factoryId: FACTORY,
      source: "worker",
      eventType: "task.completed",
      tier: "L1",
      payload: { summary: "Queued while drained" },
      now: nowMs,
    });
    // Platform setInterval pump has no fake timers under nsh/test; wait one pump period.
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
    expect(
      listInboxEvents(shared, { factoryId: FACTORY }).find(
        (row) => row.eventId === queued.event.eventId,
      )?.status,
    ).toBe("pending");

    brain.finishTurn();
    await draining;
    expect(drainSettled).toBe(true);
    expect(hub.activeWork()).toBe(0);

    await hub.resume();
    await waitUntil(
      () =>
        listInboxEvents(shared, { factoryId: FACTORY }).find(
          (row) => row.eventId === queued.event.eventId,
        )?.status === "done",
    );
    await hub.dispose();
  } finally {
    db.close();
  }
});

function memoryPreferencesIo() {
  const files = new Map<string, string>();
  const io: PreferencesIo = {
    async mkdir() {},
    async readFile(path, encoding) {
      if (encoding !== "utf8") throw new Error("expected utf8");
      const content = files.get(path);
      if (content === undefined) throw new Error("ENOENT");
      return content;
    },
    async writeFile(path, data) {
      files.set(path, data);
    },
    async rename(from, to) {
      const content = files.get(from);
      if (content === undefined) throw new Error("ENOENT");
      files.delete(from);
      files.set(to, content);
    },
    async unlink(path) {
      files.delete(path);
    },
  };
  return { io, files };
}

test("scene snapshot projects terminal parent/agent/where fields and collapses external shell noise", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec({
    listAllHcTerminals: async () => ({
      ok: true,
      value: {
        machines: [{ name: "gcp-vps", state: "connected" }],
        terminals: [
          {
            address: "gcp-vps/t9",
            name: "foreman",
            parent: "t1",
            agent: "omp",
            where: "gcp-vps",
            cwd: "/repo/mindcore",
            state: "live",
            status: "working",
          },
          {
            address: "gcp-vps/t10",
            name: "shell",
            agent: null,
            where: "gcp-vps",
            state: "live",
            status: "idle",
          },
          {
            address: "gcp-vps/t11",
            name: "zsh-shell",
            parent: "t1",
            agent: "zsh",
            where: "gcp-vps",
            state: "live",
            status: "idle",
          },
        ],
      },
    }),
    getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
      ok: true,
      value: {
        address,
        created_ms: null,
        finished_ms: null,
        status_ms: null,
        foreground: null,
        labels: {},
        keep: true,
        title: null,
      },
    }),
  });
  const hub = await mountedHubOn(db, { factoryExec: fake.port });
  const scene = await hub.getSceneSnapshot?.();
  const foreman = scene?.actors.find((actor) => actor.id === "gcp-vps/t9");
  expect(foreman).toMatchObject({
    parentId: "t1",
    agentKind: "omp",
    isShellNoise: false,
    workspaceLabel: "gcp-vps",
    kind: "external_hc",
  });
  const shell = scene?.actors.find((actor) => actor.id === "gcp-vps/t10");
  expect(shell).toMatchObject({ isShellNoise: true, kind: "external_hc", workspaceLabel: "gcp-vps" });
  expect("parentId" in (shell as object)).toBe(false);
  expect("agentKind" in (shell as object)).toBe(false);
  expect(scene?.collapsedShellCount).toBe(2);
  const zsh = scene?.actors.find((actor) => actor.id === "gcp-vps/t11");
  expect(zsh).toMatchObject({
    isShellNoise: true,
    kind: "external_hc",
    workspaceLabel: "gcp-vps",
    parentId: "t1",
    agentKind: "zsh",
  });
  await hub.dispose();
});

test("adopted external identity rebinds across hub restart and projects into the scene snapshot", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const fake = fakeFactoryExec({
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [{ address: "t1", name: "mindcore", agent: "omp", cwd: "/repo/mindcore", state: "live", status: "idle" }],
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: {},
          keep: true,
          title: "mindcore",
        },
      }),
    });
    const first = await mountedHubOn(shared, { factoryExec: fake.port });
    const adopted = await first.adoptExternalActor?.({ address: "t1", alias: "mindcore", duty: "PR 核验" });
    expect(adopted).toMatchObject({
      ok: true,
      value: { alias: "mindcore", duty: "PR 核验", adoptionMode: "adopted_external", hcLabelSynced: true },
    });
    await first.dispose();

    const second = await mountedHubOn(shared, { factoryExec: fake.port });
    const scene = await second.getSceneSnapshot?.();
    const actor = scene?.actors.find((item) => item.id === "t1");
    expect(actor).toMatchObject({
      alias: "mindcore",
      duty: "PR 核验",
      adoptionMode: "adopted_external",
      hcLabelSynced: true,
    });
    expect(scene?.exchanges).toEqual([]);
    expect(scene?.recentExchanges).toEqual([]);
    expect(scene?.collapsedShellCount).toBe(0);
    expect(scene?.hcLabelSyncEnabled).toBe(true);
    await second.dispose();
  } finally {
    db.close();
  }
});

test("hc label sync defaults on, writes mstar.alias/mstar.duty, and toggle persists to preferences", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  const prefs = memoryPreferencesIo();
  try {
    const fake = fakeFactoryExec({
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: {},
          keep: true,
          title: null,
        },
      }),
    });
    const hub = await mountedHubOn(shared, {
      factoryExec: fake.port,
      dataDir: DATA_DIR,
      preferencesIo: prefs.io,
    });
    expect(hub.getHcLabelSyncEnabled?.()).toBe(true);
    expect((await hub.adoptExternalActor?.({ address: "t1", alias: "mindcore", duty: "PR 核验" }))?.ok).toBe(true);
    const syncCall = fake.calls.find((call) => call.method === "setHcTerminalLabels");
    expect(syncCall?.args[0]).toEqual({
      address: "t1",
      labels: { "mstar.alias": "mindcore", "mstar.duty": "PR 核验" },
    });

    expect(await hub.setHcLabelSyncEnabled?.(false)).toBe(true);
    expect(hub.getHcLabelSyncEnabled?.()).toBe(false);
    const saved = JSON.parse([...prefs.files.values()][0] ?? "{}") as Record<string, unknown>;
    expect(saved.syncHcLabels).toBe(false);
    const callsBefore = fake.calls.filter((call) => call.method === "setHcTerminalLabels").length;
    expect((await hub.upsertActorIdentity?.({ address: "t2", alias: "other" }))?.ok).toBe(true);
    expect(fake.calls.filter((call) => call.method === "setHcTerminalLabels")).toHaveLength(callsBefore);
    await hub.dispose();

    const restarted = await mountedHubOn(shared, {
      factoryExec: fake.port,
      dataDir: DATA_DIR,
      preferencesIo: prefs.io,
    });
    expect(restarted.getHcLabelSyncEnabled?.()).toBe(false);
    await restarted.dispose();
  } finally {
    db.close();
  }
});

test("chief prompt injects Live Foremen & Aliases roster and (none) when empty", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const brain = fakeBrain({ reply: "收到" });
    const fake = fakeFactoryExec({
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [{ address: "t1", name: "mindcore", state: "live", status: "idle" }],
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: {},
          keep: true,
          title: "mindcore",
        },
      }),
    });
    const hub = await mountedHubOn(shared, { brain: brain.port, factoryExec: fake.port });
    expect((await hub.adoptExternalActor?.({ address: "t1", alias: "mindcore", duty: "PR 核验" }))?.ok).toBe(true);
    expect((await hub.sendChiefMessage?.("看下进度"))?.status).toBe("admitted");
    await chiefConversationWith(hub, 2);
    const prompt = brain.prompts()[0] ?? "";
    expect(prompt).toContain("### Live Foremen & Aliases");
    expect(prompt).toContain("- @mindcore | idle | adopted_external | PR 核验");
    await hub.dispose();

    const { db: emptyDb } = memoryDb();
    const emptyBrain = fakeBrain({ reply: "收到" });
    const emptyHub = await mountedHubOn(emptyDb, { brain: emptyBrain.port, factoryExec: fakeFactoryExec().port });
    expect((await emptyHub.sendChiefMessage?.("看下进度"))?.status).toBe("admitted");
    await chiefConversationWith(emptyHub, 2);
    expect(emptyBrain.prompts()[0]).toContain("### Live Foremen & Aliases");
    expect(emptyBrain.prompts()[0]).toContain("(none)");
    await emptyHub.dispose();
  } finally {
    db.close();
  }
});

test("chief prompt lists unclaimed live external Foremen with derived aliases without persisted identities", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const brain = fakeBrain({ reply: "收到" });
    const fake = fakeFactoryExec({
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [{ address: "t1", cwd: "/repo/mindcore", state: "live", status: "idle" }],
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: {},
          keep: true,
          title: null,
        },
      }),
    });
    const hub = await mountedHubOn(shared, { brain: brain.port, factoryExec: fake.port });
    expect((await hub.sendChiefMessage?.("看下进度"))?.status).toBe("admitted");
    await chiefConversationWith(hub, 2);
    const prompt = brain.prompts()[0] ?? "";
    expect(prompt).toContain("### Live Foremen & Aliases");
    expect(prompt).toContain("- @mindcore | idle | readonly_external |");
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("sendToAlias routes adopted, managed, unadopted, taking-over, unknown and ambiguous targets safely", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    let terminals: readonly HcTerminal[] = [
      { address: "t1", name: "mindcore", state: "live", status: "idle" },
      { address: "t7", name: "orch", state: "live", status: "working" },
    ];
    let detailLabels: Record<string, Record<string, string>> = {
      t1: {},
      t7: { factory_id: FACTORY, dispatch_id: "d-7", session_role: "orche" },
    };
    const fake = fakeFactoryExec({
      listAllHcTerminals: async () => ({
        ok: true,
        value: { machines: [{ name: "local", state: "connected" }], terminals: [...terminals] },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: detailLabels[address] ?? {},
          keep: true,
          title: null,
        },
      }),
    });
    const hub = await mountedHubOn(shared, { factoryExec: fake.port });
    const events: SceneEventIR[] = [];
    hub.subscribeSceneEvents?.((event) => events.push(event));
    expect((await hub.adoptExternalActor?.({ address: "t1", alias: "mindcore", duty: "PR 核验" }))?.ok).toBe(true);
    expect((await hub.upsertActorIdentity?.({ address: "t2", alias: "ro", adoptionMode: "readonly_external" }))?.ok).toBe(true);
    expect(
      (await hub.upsertActorIdentity?.({ address: "t7", alias: "orch", adoptionMode: "managed" }))?.ok,
    ).toBe(true);

    const sent = await hub.sendToAlias?.({ alias: "@mindcore", text: "PASS PR#12" });
    expect(sent).toMatchObject({ ok: true, value: { sent: true, actorId: "t1", alias: "mindcore" } });
    const adoptedSends = fake.calls.filter((call) => call.method === "sendToAdoptedTerminal");
    expect(adoptedSends).toHaveLength(1);
    expect(adoptedSends[0]?.args[0]).toEqual({
      address: "t1",
      text: "PASS PR#12",
      expectedAlias: "mindcore",
    });
    expect(await hub.listActorExchanges?.({ alias: "mindcore" })).toHaveLength(1);
    expect(events.filter((event) => event.kind === "exchange_observed")).toHaveLength(1);
    expect(events.find((event) => event.kind === "exchange_observed")).toMatchObject({
      fromActorId: "hub-chief",
      toActorId: "t1",
      exchangeKind: "verdict",
      protocol: "chief_route",
    });

    expect(await hub.sendToAlias?.({ alias: "ro", text: "hello" })).toEqual({
      ok: false,
      code: "UNADOPTED_EXTERNAL",
    });
    expect(await hub.sendToAlias?.({ alias: "nobody", text: "hello" })).toEqual({
      ok: false,
      code: "UNKNOWN_ALIAS",
    });
    const sendsBefore = fake.calls.filter(
      (call) => call.method === "sendToWorker" || call.method === "sendToAdoptedTerminal",
    ).length;
    expect(await hub.listActorExchanges?.()).toHaveLength(1);

    await hub.setTakingOver?.("t1", true);
    terminals = [
      ...terminals.map((terminal) => (terminal.address === "t1" ? { ...terminal, status: "idle" } : terminal)),
    ];
    expect(await hub.sendToAlias?.({ alias: "mindcore", text: "blocked" })).toEqual({
      ok: false,
      code: "TAKING_OVER",
    });
    await hub.setTakingOver?.("t1", false);

    detailLabels = { ...detailLabels, t1: { "mstar.alias": "mindcore" }, t3: { "mstar.alias": "mindcore" } };
    terminals = [...terminals, { address: "t3", name: "dup", state: "live", status: "idle" }];
    expect(await hub.sendToAlias?.({ alias: "mindcore", text: "ambiguous" })).toEqual({
      ok: false,
      code: "AMBIGUOUS_ALIAS",
    });
    expect(
      fake.calls.filter((call) => call.method === "sendToWorker" || call.method === "sendToAdoptedTerminal"),
    ).toHaveLength(sendsBefore);

    detailLabels = { ...detailLabels, t1: {}, t3: {} };
    terminals = terminals.filter((terminal) => terminal.address !== "t3");
    const managed = await hub.sendToAlias?.({ alias: "orch", text: "fix tests" });
    expect(managed).toMatchObject({ ok: true, value: { sent: true, actorId: "t7", alias: "orch" } });
    expect(fake.calls.find((call) => call.method === "sendToWorker")?.args[0]).toMatchObject({
      address: "t7",
      expectedFactoryId: FACTORY,
      expectedDispatchId: "d-7",
      text: "fix tests",
    });
    expect(await hub.listActorExchanges?.({ alias: "orch" })).toHaveLength(1);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("sendToAlias dedupes identical sends to one exchange row and one observed event", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const fake = fakeFactoryExec({
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [{ address: "t1", name: "mindcore", agent: "omp", state: "live", status: "idle" }],
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: {},
          keep: true,
          title: "mindcore",
        },
      }),
    });
    const hub = await mountedHubOn(shared, { factoryExec: fake.port });
    const events: SceneEventIR[] = [];
    hub.subscribeSceneEvents?.((event) => events.push(event));
    expect((await hub.adoptExternalActor?.({ address: "t1", alias: "mindcore" }))?.ok).toBe(true);

    const first = await hub.sendToAlias?.({ alias: "mindcore", text: "PASS PR#12" });
    const second = await hub.sendToAlias?.({ alias: "mindcore", text: "PASS PR#12" });
    expect(first).toMatchObject({ ok: true, value: { sent: true, actorId: "t1", alias: "mindcore" } });
    expect(second).toEqual(first);
    expect(fake.calls.filter((call) => call.method === "sendToAdoptedTerminal")).toHaveLength(2);
    expect(await hub.listActorExchanges?.({ alias: "mindcore" })).toHaveLength(1);
    expect(events.filter((event) => event.kind === "exchange_observed")).toHaveLength(1);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("two live terminals sharing repo/cwd/role keep isolated identities and shell noise never rebinds", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const fake = fakeFactoryExec({
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [
            { address: "t1", name: "mindcore", agent: "omp", cwd: "/repo/mindcore", state: "live", status: "idle" },
            { address: "t2", name: "mindcore", agent: "omp", cwd: "/repo/mindcore", state: "live", status: "idle" },
            { address: "t3", name: "mindcore", agent: null, cwd: "/repo/mindcore", state: "live", status: "idle" },
          ],
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: { cwd: "/repo/mindcore" },
          labels: {},
          keep: true,
          title: "mindcore",
        },
      }),
    });
    const hub = await mountedHubOn(shared, { factoryExec: fake.port });
    expect((await hub.adoptExternalActor?.({ address: "t1" }))?.ok).toBe(true);
    const second = await hub.upsertActorIdentity?.({ address: "t2" });
    expect(second).toMatchObject({ ok: true, value: { actorId: "t2", alias: "t2", adoptionMode: "readonly_external" } });
    const firstRow = listActorIdentityRows(shared).find((row) => row.actorId === "t1");
    expect(firstRow?.alias).toBe("mindcore");
    expect(second?.ok && second.value.alias).not.toBe("mindcore");

    expect((await hub.upsertActorIdentity?.({ address: "t3" }))?.ok).toBe(true);
    const rows = listActorIdentityRows(shared);
    const shellRow = rows.find((row) => row.actorId === "t3");
    expect(shellRow?.alias).not.toBe("mindcore");
    expect(rows.filter((row) => row.actorId !== "t3")).toHaveLength(2);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("derived-alias collision on upsert allocates a bounded numeric suffix", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const fake = fakeFactoryExec({
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [
            { address: "t1", name: "mindcore", agent: "omp", cwd: "/repo/mindcore", state: "live", status: "idle" },
            { address: "t2", name: "t2", agent: "omp", cwd: "/repo/other", state: "live", status: "idle" },
          ],
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: { cwd: address === "t1" ? "/repo/mindcore" : "/repo/other" },
          labels: {},
          keep: true,
          title: address === "t1" ? "mindcore" : "t2",
        },
      }),
    });
    const hub = await mountedHubOn(shared, { factoryExec: fake.port });
    expect((await hub.adoptExternalActor?.({ address: "t1", alias: "t2" }))?.ok).toBe(true);
    const second = await hub.upsertActorIdentity?.({ address: "t2" });
    expect(second).toMatchObject({ ok: true, value: { actorId: "t2", alias: "t2-2", adoptionMode: "readonly_external" } });
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("external hc events consumer starts unfiltered on mount and stops on dispose", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const fake = fakeFactoryExec({
      startHcEvents: async (request) => ({
        ok: true,
        value: {
          subscriptionId: request?.unfiltered === true ? "sub-ext" : "sub-main",
          maxBuffer: 256,
        },
      }),
      drainHcEvents: async (request) => ({
        ok: true,
        value: { subscriptionId: request.subscriptionId, events: [], dropped: 0, closed: false },
      }),
      stopHcEvents: async () => ({ ok: true, value: { stopped: true, count: 1 } }),
    });
    const hub = eventCoreHub(shared, { factoryExec: fake.port, hcEvents: { pollIntervalMs: 1_000 } });
    await hub.whenReady();
    expect(hub.externalHcEvents?.isRunning()).toBe(true);
    const starts = fake.calls.filter((call) => call.method === "startHcEvents");
    expect(
      starts.some((call) => (call.args[0] as { readonly unfiltered?: boolean } | undefined)?.unfiltered === true),
    ).toBe(true);

    await hub.dispose();
    expect(hub.externalHcEvents?.isRunning()).toBe(false);
    const stops = fake.calls.filter((call) => call.method === "stopHcEvents");
    expect(
      stops.some(
        (call) => (call.args[0] as { readonly subscriptionId?: string } | undefined)?.subscriptionId === "sub-ext",
      ),
    ).toBe(true);
  } finally {
    db.close();
  }
});

test("adopted external send carries expectedCwd without alias when sync is off and both when on", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  const prefs = memoryPreferencesIo();
  try {
    const fake = fakeFactoryExec({
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [
            { address: "t1", name: "mindcore", state: "live", status: "idle", cwd: "/repo/mindcore" },
            { address: "t2", name: "other", state: "live", status: "idle", cwd: "/repo/other" },
            { address: "t3", name: "bare", state: "live", status: "idle" },
          ],
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground:
            address === "t3" ? null : { cwd: address === "t1" ? "/repo/mindcore" : "/repo/other" },
          labels: {},
          keep: true,
          title: address === "t1" ? "mindcore" : address === "t2" ? "other" : "bare",
        },
      }),
      sendToAdoptedTerminal: async (request) => {
        if (request.expectedAlias === undefined && request.expectedCwd === undefined) {
          return { ok: false, code: "INVALID_INPUT" };
        }
        return { ok: true, value: { sent: true } };
      },
    });
    const hub = await mountedHubOn(shared, {
      factoryExec: fake.port,
      dataDir: DATA_DIR,
      preferencesIo: prefs.io,
    });
    expect(await hub.setHcLabelSyncEnabled?.(false)).toBe(true);
    expect((await hub.adoptExternalActor?.({ address: "t1", alias: "mindcore" }))?.ok).toBe(true);
    expect((await hub.upsertActorIdentity?.({ address: "t2", alias: "other" }))?.ok).toBe(true);
    expect(fake.calls.filter((call) => call.method === "setHcTerminalLabels")).toHaveLength(0);

    const sentOff = await hub.sendToAlias?.({ alias: "mindcore", text: "hello" });
    expect(sentOff).toMatchObject({ ok: true, value: { sent: true, actorId: "t1" } });
    expect(fake.calls.find((call) => call.method === "sendToAdoptedTerminal")?.args[0]).toEqual({
      address: "t1",
      text: "hello",
      expectedCwd: "/repo/mindcore",
    });

    expect(await hub.setHcLabelSyncEnabled?.(true)).toBe(true);
    expect((await hub.adoptExternalActor?.({ address: "t2", alias: "other" }))?.ok).toBe(true);
    const callsBeforeSend = fake.calls.filter((call) => call.method === "sendToAdoptedTerminal").length;
    const sentOn = await hub.sendToAlias?.({ alias: "other", text: "hello" });
    expect(sentOn).toMatchObject({ ok: true, value: { sent: true, actorId: "t2" } });
    const sends = fake.calls.filter((call) => call.method === "sendToAdoptedTerminal");
    expect(sends).toHaveLength(callsBeforeSend + 1);
    expect(sends[sends.length - 1]?.args[0]).toEqual({
      address: "t2",
      text: "hello",
      expectedAlias: "other",
      expectedCwd: "/repo/other",
    });

    // An adopted identity with neither synced label nor persisted cwd fails safe and writes nothing.
    await hub.setHcLabelSyncEnabled?.(false);
    expect((await hub.adoptExternalActor?.({ address: "t3", alias: "bare" }))?.ok).toBe(true);
    const events: SceneEventIR[] = [];
    hub.subscribeSceneEvents?.((event) => events.push(event));
    const rowsBefore = (await hub.listActorExchanges?.())?.length ?? 0;
    const bare = await hub.sendToAlias?.({ alias: "bare", text: "blocked" });
    expect(bare).toEqual({ ok: false, code: "INVALID_INPUT" });
    expect(await hub.listActorExchanges?.()).toHaveLength(rowsBefore);
    expect(events.filter((event) => event.kind === "exchange_observed")).toHaveLength(0);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("getSceneSnapshot exposes actual exchange values and hcLabelSyncEnabled state", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  const prefs = memoryPreferencesIo();
  try {
    const fake = fakeFactoryExec({
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [{ address: "t1", name: "mindcore", state: "live", status: "idle", cwd: "/repo/mindcore" }],
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: { cwd: "/repo/mindcore" },
          labels: {},
          keep: true,
          title: "mindcore",
        },
      }),
    });
    const nowMs = 12345;
    const hub = await mountedHubOn(shared, {
      factoryExec: fake.port,
      dataDir: DATA_DIR,
      preferencesIo: prefs.io,
      now: () => nowMs,
    });
    expect((await hub.adoptExternalActor?.({ address: "t1", alias: "mindcore" }))?.ok).toBe(true);
    expect((await hub.sendToAlias?.({ alias: "mindcore", text: "PASS PR#12" }))?.ok).toBe(true);

    const scene = await hub.getSceneSnapshot?.();
    expect(scene?.hcLabelSyncEnabled).toBe(true);
    expect(scene?.exchanges).toEqual([
      {
        pairKey: "hub-chief|t1",
        actorAId: "hub-chief",
        actorBId: "t1",
        count: 1,
        bidirectional: false,
        latestDirection: "a_to_b",
        latestAtMs: nowMs,
        latestKind: "verdict",
        latestSummary: "PASS PR#12",
        crossSpace: false,
      },
    ]);
    expect(scene?.recentExchanges).toHaveLength(1);
    expect(typeof scene?.recentExchanges?.[0]?.id).toBe("string");
    expect(scene?.recentExchanges?.[0]).toMatchObject({
      fromActorId: "hub-chief",
      toActorId: "t1",
      fromAlias: "chief",
      toAlias: "mindcore",
      protocol: "chief_route",
      kind: "verdict",
      summary: "PASS PR#12",
      body: "PASS PR#12",
      occurredAtMs: nowMs,
    });

    expect(await hub.setHcLabelSyncEnabled?.(false)).toBe(true);
    expect((await hub.getSceneSnapshot?.())?.hcLabelSyncEnabled).toBe(false);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("track-2 capture ingests deduped hc envelopes with zero LLM calls and skips managed terminals", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const fake = fakeFactoryExec({
      startHcEvents: async () => ({ ok: true, value: { subscriptionId: "sub-ext", maxBuffer: 256 } }),
      drainHcEvents: async () => ({
        ok: true,
        value: { subscriptionId: "sub-ext", events: [], dropped: 0, closed: false },
      }),
      stopHcEvents: async () => ({ ok: true, value: { stopped: true, count: 1 } }),
      readHcTerminalTail: async () => ({
        ok: true,
        value: {
          address: "t1",
          text: [
            '<hc from="t2vr pm-v04-viewer">PASS PR#12</hc>',
            'quoted ` <hc from="t2fb">hello</hc> ` should not parse',
          ].join("\n"),
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: address === "local/tM" ? { factory_id: FACTORY } : {},
          keep: true,
          title: null,
        },
      }),
    });
    const hub = eventCoreHub(shared, {
      factoryExec: fake.port,
      hcEvents: { pollIntervalMs: 1_000 },
    });
    await hub.whenReady();
    const events: SceneEventIR[] = [];
    hub.subscribeSceneEvents?.((event) => events.push(event));
    expect(hub.externalHcEvents).not.toBeNull();

    await hub.externalHcEvents!.processEvents([{ type: "turn", address: "t1", turn: 2 }]);
    await waitFor(() => events.some((event) => event.kind === "exchange_observed"));
    const rows = await hub.listActorExchanges?.();
    expect(rows).toHaveLength(1);
    expect(rows?.[0]).toMatchObject({
      fromActorId: "t2vr",
      toActorId: "t1",
      fromAlias: "pm-v04-viewer",
      toAlias: "t1",
      protocol: "hc_envelope",
      kind: "verdict",
    });
    await hub.externalHcEvents!.processEvents([{ type: "turn", address: "t1", turn: 2 }]);
    await settle();
    expect(await hub.listActorExchanges?.()).toHaveLength(1);
    const observedAfterDuplicate = events.filter((event) => event.kind === "exchange_observed").length;
    expect(observedAfterDuplicate).toBe(1);
    await hub.externalHcEvents!.processEvents([{ type: "turn", address: "t1", turn: 2 }]);
    await settle();
    expect(await hub.listActorExchanges?.()).toHaveLength(1);
    expect(events.filter((event) => event.kind === "exchange_observed").length).toBe(observedAfterDuplicate);
    expect(hub.hcEvents?.stats().modelCalls).toBe(0);
    expect(hub.externalHcEvents?.stats().modelCalls).toBe(0);

    await hub.externalHcEvents!.processEvents([{ type: "status", address: "local/tM", status: "working" }]);
    await settle();
    expect(
      fake.calls
        .filter((call) => call.method === "readHcTerminalTail")
        .map((call) => call.args[0])
        .filter((arg) => typeof arg === "object" && arg !== null && "address" in arg)
        .map((arg) => (arg as ReadHcTerminalTailRequest).address),
    ).not.toContain("local/tM");
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("generic upsert writes labels only for non-readonly non-takeover targets and preserves stored alias", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  const prefs = memoryPreferencesIo();
  try {
    let t1Labels: Record<string, string> = {};
    let t1Title: string | null = "alpha";
    const fake = fakeFactoryExec({
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [
            { address: "t1", name: t1Title ?? "t1", state: "live", status: "idle" },
            { address: "t2", name: "t2", state: "live", status: "idle" },
          ],
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: address === "t1" ? t1Labels : {},
          keep: true,
          title: address === "t1" ? t1Title : null,
        },
      }),
    });
    const hub = await mountedHubOn(shared, {
      factoryExec: fake.port,
      dataDir: DATA_DIR,
      preferencesIo: prefs.io,
    });
    const labelWrites = () => fake.calls.filter((call) => call.method === "setHcTerminalLabels");

    expect((await hub.upsertActorIdentity?.({ address: "t-ro", alias: "ro", adoptionMode: "readonly_external" }))?.ok).toBe(true);
    expect((await hub.upsertActorIdentity?.({ address: "t-ro2", alias: "ro2" }))?.ok).toBe(true);
    expect(labelWrites()).toHaveLength(0);

    expect((await hub.adoptExternalActor?.({ address: "t1", alias: "alpha" }))?.ok).toBe(true);
    expect(labelWrites()).toHaveLength(1);

    expect((await hub.upsertActorIdentity?.({ address: "t-m", alias: "orch", adoptionMode: "managed" }))?.ok).toBe(true);
    expect(labelWrites()).toHaveLength(2);

    t1Labels = { "mstar.alias": "beta" };
    t1Title = "beta";
    const kept = await hub.upsertActorIdentity?.({ address: "t1", duty: "watcher" });
    expect(kept).toMatchObject({ ok: true, value: { alias: "alpha", adoptionMode: "adopted_external", duty: "watcher" } });
    expect(labelWrites()).toHaveLength(3);

    const renamed = await hub.upsertActorIdentity?.({ address: "t1", alias: "gamma" });
    expect(renamed).toMatchObject({ ok: true, value: { alias: "gamma", adoptionMode: "adopted_external" } });
    expect(labelWrites()).toHaveLength(4);

    expect((await hub.setTakingOver?.("t1", true))?.ok).toBe(true);
    const duringTakeover = await hub.upsertActorIdentity?.({ address: "t1", duty: "renamed during takeover" });
    expect(duringTakeover).toMatchObject({ ok: true, value: { alias: "gamma", adoptionMode: "adopted_external" } });
    expect(labelWrites()).toHaveLength(4);
    await hub.setTakingOver?.("t1", false);

    const afterTakeover = await hub.upsertActorIdentity?.({ address: "t1" });
    expect(afterTakeover).toMatchObject({ ok: true, value: { alias: "gamma", adoptionMode: "adopted_external" } });
    expect(labelWrites()).toHaveLength(5);
    expect(labelWrites()[4]?.args[0]).toMatchObject({ address: "t1", labels: { "mstar.alias": "gamma" } });
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("rename after adoption keeps stored alias and routes while unadopted rename stays readonly with zero sends", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  const prefs = memoryPreferencesIo();
  try {
    let liveLabel = "alpha";
    let liveName = "alpha";
    const fake = fakeFactoryExec({
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [
            { address: "t1", name: liveName, state: "live", status: "idle", cwd: "/repo/t1" },
            { address: "t2", name: liveName, state: "live", status: "idle", cwd: "/repo/t2" },
          ],
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: { cwd: `/repo/${address}` },
          labels: address === "t1" || address === "t2" ? { "mstar.alias": liveLabel } : {},
          keep: true,
          title: liveName,
        },
      }),
    });
    const hub = await mountedHubOn(shared, {
      factoryExec: fake.port,
      dataDir: DATA_DIR,
      preferencesIo: prefs.io,
    });
    const events: SceneEventIR[] = [];
    hub.subscribeSceneEvents?.((event) => events.push(event));

    expect((await hub.adoptExternalActor?.({ address: "t1", alias: "alpha" }))?.ok).toBe(true);
    expect((await hub.upsertActorIdentity?.({ address: "t2", alias: "ro", adoptionMode: "readonly_external" }))?.ok).toBe(true);
    expect(fake.calls.filter((call) => call.method === "setHcTerminalLabels")).toHaveLength(1);
    // Live label/name changes after adoption; the stored alias and adoption mode stay authoritative.
    liveLabel = "gamma";
    liveName = "gamma";

    const scene = await hub.getSceneSnapshot?.();
    expect(scene?.actors.find((actor) => actor.id === "t1")).toMatchObject({
      alias: "alpha",
      adoptionMode: "adopted_external",
    });
    expect(scene?.actors.find((actor) => actor.id === "t2")).toMatchObject({
      alias: "ro",
      adoptionMode: "readonly_external",
    });

    const sent = await hub.sendToAlias?.({ alias: "alpha", text: "still adopted" });
    expect(sent).toMatchObject({ ok: true, value: { sent: true, actorId: "t1", alias: "alpha" } });
    expect(fake.calls.filter((call) => call.method === "sendToAdoptedTerminal")).toHaveLength(1);
    expect(await hub.listActorExchanges?.({ alias: "alpha" })).toHaveLength(1);
    expect(events.filter((event) => event.kind === "exchange_observed")).toHaveLength(1);

    expect(await hub.sendToAlias?.({ alias: "ro", text: "never sent" })).toEqual({
      ok: false,
      code: "UNADOPTED_EXTERNAL",
    });
    expect(fake.calls.filter((call) => call.method === "sendToAdoptedTerminal")).toHaveLength(1);
    expect(await hub.listActorExchanges?.({ alias: "ro" })).toHaveLength(0);
    expect(events.filter((event) => event.kind === "exchange_observed")).toHaveLength(1);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("secret-shaped duty is redacted in snapshot, chief prompt and persisted identity", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const brain = fakeBrain({ reply: "收到" });
    const fake = fakeFactoryExec({
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [{ address: "t1", name: "mindcore", state: "live", status: "idle" }],
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: {},
          keep: true,
          title: "mindcore",
        },
      }),
    });
    const hub = await mountedHubOn(shared, { brain: brain.port, factoryExec: fake.port });
    expect(
      (await hub.adoptExternalActor?.({ address: "t1", alias: "mindcore", duty: "duty token=secretvalue123" }))?.ok,
    ).toBe(true);

    const scene = await hub.getSceneSnapshot?.();
    const actor = scene?.actors.find((item) => item.id === "t1");
    expect(actor?.duty).toContain("[redacted]");
    expect(actor?.duty).not.toContain("secretvalue123");

    expect((await hub.sendChiefMessage?.("看下进度"))?.status).toBe("admitted");
    await chiefConversationWith(hub, 2);
    const prompt = brain.prompts()[0] ?? "";
    expect(prompt).toContain("[redacted]");
    expect(prompt).not.toContain("secretvalue123");

    const persisted = listActorIdentityRows(shared).find((row) => row.actorId === "t1");
    expect(persisted?.duty).toContain("[redacted]");
    expect(persisted?.duty).not.toContain("secretvalue123");
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("steerActor records a steer exchange only on confirmed delivery", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    let workerResult: FactoryExecResult<{ readonly sent: boolean }> = { ok: true, value: { sent: true } };
    const fake = fakeFactoryExec({ sendToWorker: async () => workerResult });
    const hub = await repoHub(shared, {
      factoryExec: fake.port,
      dataDir: DATA_DIR,
      readWorkTemplates: async () => [],
    });
    const events: SceneEventIR[] = [];
    hub.subscribeSceneEvents?.((event) => events.push(event));
    expect(
      await hub.dispatchIntent(
        FACTORY,
        { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
        dispatchText("c1", "Ship the fix"),
      ),
    ).toMatchObject({ ok: true, dispatched: true });

    expect(await hub.steerActor("o1/c1/1", "please fix tests")).toEqual({ ok: true, value: { sent: true } });
    const rows = await hub.listActorExchanges?.({ actorId: "t7" });
    expect(rows).toHaveLength(1);
    expect(rows?.[0]).toMatchObject({
      fromActorId: "hub-chief",
      fromAlias: "chief",
      toActorId: "t7",
      protocol: "steer",
      kind: "task",
      body: "please fix tests",
    });
    const observed = events.filter((event) => event.kind === "exchange_observed");
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({ fromActorId: "hub-chief", toActorId: "t7", protocol: "steer" });

    workerResult = { ok: true, value: { sent: false } };
    expect(await hub.steerActor("o1/c1/1", "not delivered")).toEqual({ ok: true, value: { sent: false } });
    workerResult = { ok: false, code: "WORKER_NOT_FOUND" };
    expect(await hub.steerActor("o1/c1/1", "failed send")).toEqual({ ok: false, code: "WORKER_NOT_FOUND" });
    expect(await hub.listActorExchanges?.({ actorId: "t7" })).toHaveLength(1);
    expect(events.filter((event) => event.kind === "exchange_observed")).toHaveLength(1);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("outbox accepted envelope records an outbox exchange once and duplicates do not re-record", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const nowMs = 46_000;
    const gate = gateOn(shared, () => nowMs);
    const files = [
      {
        fileName: "report-1.json",
        content: JSON.stringify({
          eventId: "evt-report-1",
          factoryId: FACTORY,
          kind: "report",
          summary: "Phase done",
        }),
        bytes: 120,
      },
    ];
    const fake = fakeFactoryExec({
      startOutboxWatch: async (request) => ({
        ok: true,
        value: { watchId: `watch-${request.factoryId}`, kind: "outbox", factoryId: request.factoryId },
      }),
      drainWatchEvents: async (request) => ({
        ok: true,
        value: { watchId: request.watchId, events: [], dropped: 0 },
      }),
      scanOutbox: async () => ({ ok: true, value: { files } }),
      ackOutbox: async (request) => ({ ok: true, value: { acked: request.fileNames } }),
      stopWatch: async () => ({ ok: true, value: { stopped: true, count: 1 } }),
    });
    const hub = eventCoreHub(shared, {
      factoryExec: fake.port,
      attentionGate: gate,
      outboxIngest: { pollIntervalMs: 10, outboxDir: "/fixture/outbox" },
      now: () => nowMs,
    });
    await hub.whenReady();
    const events: SceneEventIR[] = [];
    hub.subscribeSceneEvents?.((event) => events.push(event));
    const created = await hub.createFactory("Alpha");
    expect(created).not.toBeNull();

    await waitUntil(() => {
      const row = shared.connection
        .prepare("SELECT 1 AS hit FROM actor_exchanges WHERE protocol = 'outbox' LIMIT 1")
        .get() as { readonly hit?: number } | undefined;
      return row !== undefined;
    });
    const rows = await hub.listActorExchanges?.();
    expect(rows).toHaveLength(1);
    expect(rows?.[0]).toMatchObject({
      fromActorId: `factory:${created!.id}`,
      toActorId: "hub-chief",
      fromAlias: "Alpha",
      toAlias: "chief",
      protocol: "outbox",
      body: "Phase done",
    });
    expect(events.filter((event) => event.kind === "exchange_observed")).toHaveLength(1);
    expect(events.find((event) => event.kind === "exchange_observed")).toMatchObject({
      protocol: "outbox",
      toActorId: "hub-chief",
    });

    await hub.outboxIngestor?.scanOnce();
    expect(await hub.listActorExchanges?.()).toHaveLength(1);
    expect(events.filter((event) => event.kind === "exchange_observed")).toHaveLength(1);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("upsertActorIdentity maps alias conflicts and invalid input and listActorExchanges filters rows", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const fake = fakeFactoryExec({
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: {},
          keep: true,
          title: null,
        },
      }),
    });
    const hub = await mountedHubOn(shared, { factoryExec: fake.port });
    expect((await hub.upsertActorIdentity?.({ address: "t1", alias: "mindcore" }))?.ok).toBe(true);
    expect(await hub.upsertActorIdentity?.({ address: "t2", alias: "mindcore" })).toEqual({
      ok: false,
      code: "LABEL_MISMATCH",
    });
    expect(await hub.upsertActorIdentity?.({ actorId: "t9", alias: "   " })).toEqual({
      ok: false,
      code: "INVALID_INPUT",
    });
    expect((await hub.adoptExternalActor?.({ address: "t1", alias: "mindcore" }))?.ok).toBe(true);
    expect((await hub.sendToAlias?.({ alias: "mindcore", text: "first note" }))?.ok).toBe(true);
    expect((await hub.sendToAlias?.({ alias: "mindcore", text: "second memo" }))?.ok).toBe(true);
    expect(await hub.listActorExchanges?.({ alias: "mindcore" })).toHaveLength(2);
    expect(await hub.listActorExchanges?.({ actorId: "hub-chief" })).toHaveLength(2);
    expect(await hub.listActorExchanges?.({ alias: "mindcore", limit: 1 })).toHaveLength(1);
    expect(await hub.listActorExchanges?.({ alias: "nobody" })).toHaveLength(0);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("getSceneSnapshot projects multi-repo, harnessSummary, outbox source/targetAlias, MCP status and shared factoryId across restart", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const nowMs = 77_000;
    const repoA: AttachedRepo = { ...ATTACHED_REPO, repoHandle: "repo_aaaaaaaaaaaaaaaa", displayName: "alpha-repo", defaultBranch: "main" };
    const repoB: AttachedRepo = { ...ATTACHED_REPO, repoHandle: "repo_bbbbbbbbbbbbbbbb", displayName: "beta-repo", defaultBranch: "develop" };
    const repoUnbound: AttachedRepo = { ...ATTACHED_REPO, repoHandle: "repo_cccccccccccccccc", displayName: "unbound-repo" };
    let factoryIdValue = "";
    const fake = fakeFactoryExec({
      attachRepo: async (path) => ({
        ok: true,
        value: path.includes("alpha") ? repoA : path.includes("beta") ? repoB : repoUnbound,
      }),
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [
            { address: "local/t1", name: "managed-orche", agent: "omp", cwd: "/repos/alpha", state: "live", status: "working" },
            { address: "local/t2", name: "adopted-orche", agent: "omp", cwd: "/repos/alpha", state: "live", status: "idle" },
          ],
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: { cwd: "/repos/alpha" },
          labels: address === "local/t1" ? { factory_id: factoryIdValue, session_role: "orche" } : {},
          keep: true,
          title: address === "local/t1" ? "managed-orche" : "adopted-orche",
        },
      }),
    });
    const first = await mountedHubOn(shared, {
      factoryExec: fake.port,
      now: () => nowMs,
      hubMind: fakeMindcoreHandle("hub"),
      factoryMindFor: () => null,
    });
    const created = await first.createFactory("Alpha");
    expect(created).not.toBeNull();
    factoryIdValue = created!.id;
    expect((await first.attachRepo("/repos/alpha", created!.id)).ok).toBe(true);
    expect((await first.attachRepo("/repos/beta", created!.id)).ok).toBe(true);
    expect((await first.attachRepo("/repos/unbound")).ok).toBe(true);

    const adopted = await first.adoptExternalActor?.({
      address: "local/t2",
      alias: "adopted-orche",
      factoryId: created!.id,
    });
    expect(adopted).toMatchObject({ ok: true, value: { factoryId: created!.id, adoptionMode: "adopted_external" } });
    const upserted = await first.upsertActorIdentity?.({
      address: "local/t3",
      alias: "named-orche",
      factoryId: created!.id,
    });
    expect(upserted).toMatchObject({ ok: true, value: { factoryId: created!.id } });

    appendOutboxCard(shared, {
      cardId: "card-repo-a",
      factoryId: created!.id,
      tier: "L2",
      conclusion: "Approve release?",
      body: "All checks green.",
      now: nowMs,
    });
    enqueueInboxEvent(shared, {
      dedupeKey: "card-repo-a",
      sessionKey: "main",
      factoryId: created!.id,
      source: "worker",
      eventType: "decision.required",
      tier: "L2",
      payload: { card_id: "card-repo-a", targetAlias: "@Orche-Lead" },
      now: nowMs,
    });
    appendOutboxCard(shared, {
      cardId: "card-repo-b",
      factoryId: created!.id,
      tier: "L2",
      conclusion: "Second pending item",
      body: "Pending.",
      now: nowMs,
    });
    appendOutboxCard(shared, {
      cardId: "card-acked",
      factoryId: created!.id,
      tier: "L2",
      conclusion: "Already handled",
      body: "Handled.",
      now: nowMs,
    });
    expect(acknowledgeOutboxCard(shared, "card-acked", nowMs + 1)).toBe(true);

    const firstScene = await first.getSceneSnapshot?.();
    const factoryScene = firstScene?.factories.find((factory) => factory.id === created!.id);
    expect(factoryScene?.repos).toEqual([
      { repoHandle: repoA.repoHandle, displayName: "alpha-repo", defaultBranch: "main", path: "/repos/alpha" },
      { repoHandle: repoB.repoHandle, displayName: "beta-repo", defaultBranch: "develop", path: "/repos/beta" },
    ]);
    expect(factoryScene?.harnessSummary).toEqual({
      activeWorkflows: 0,
      pendingBundleCount: 0,
      pendingDecisionCount: 2,
      updatedAtMs: nowMs,
      source: "fallback",
    });
    const withAlias = firstScene?.decisions.find((decision) => decision.id === "card-repo-a");
    expect(withAlias).toMatchObject({ source: "outbox", targetAlias: "orche-lead" });
    const withoutAlias = firstScene?.decisions.find((decision) => decision.id === "card-repo-b");
    expect(withoutAlias).toMatchObject({ source: "outbox" });
    expect(Object.hasOwn(withoutAlias!, "targetAlias")).toBe(false);
    const hubMemory = firstScene?.memories.find((memory) => memory.scope === "hub");
    expect(hubMemory).toMatchObject({ mcpBinaryAvailable: false, mcpCommandHint: "mstar-factory-mind mcp" });
    const managedActor = firstScene?.actors.find((actor) => actor.id === "local/t1");
    const adoptedActor = firstScene?.actors.find((actor) => actor.id === "local/t2");
    expect(managedActor).toMatchObject({ factoryId: created!.id, kind: "managed_orche", role: "orche" });
    expect(adoptedActor).toMatchObject({ factoryId: created!.id, adoptionMode: "adopted_external" });
    expect(managedActor?.factoryId).toBe(adoptedActor?.factoryId);
    expect(Array.isArray(firstScene?.exchanges)).toBe(true);
    expect(Array.isArray(firstScene?.recentExchanges)).toBe(true);
    expect(firstScene?.hcLabelSyncEnabled).toBe(true);
    await first.dispose();

    const second = await mountedHubOn(shared, {
      factoryExec: fake.port,
      now: () => nowMs,
      hubMind: fakeMindcoreHandle("hub"),
      factoryMindFor: () => null,
      mcpBinaryPath: "/opt/mind/mstar-factory-mind",
    });
    const secondScene = await second.getSceneSnapshot?.();
    const persistedAdopted = secondScene?.actors.find((actor) => actor.id === "local/t2");
    expect(persistedAdopted).toMatchObject({
      factoryId: created!.id,
      adoptionMode: "adopted_external",
      alias: "adopted-orche",
    });
    const persistedManaged = secondScene?.actors.find((actor) => actor.id === "local/t1");
    expect(persistedManaged?.factoryId).toBe(persistedAdopted?.factoryId);
    expect(secondScene?.memories.find((memory) => memory.scope === "hub")).toMatchObject({
      mcpBinaryAvailable: true,
      mcpCommandHint: "/opt/mind/mstar-factory-mind mcp",
    });
    expect(listActorIdentityRows(shared).find((row) => row.actorId === "local/t3")?.factoryId).toBe(created!.id);
    await second.dispose();
  } finally {
    db.close();
  }
});

test("buildChiefPrompt injects live decisions, alarms, machines, repos, active orchestrators and exchanges within budget", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const brain = fakeBrain({ reply: "收到" });
    let managedFactoryId = "";
    const fake = fakeFactoryExec({
      attachRepo: async (path) => ({
        ok: true,
        value: { ...ATTACHED_REPO, repoHandle: `repo_${path.slice(-1).repeat(2)}`, displayName: `repo-${path.slice(-1)}` },
      }),
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [
            { name: "local", state: "connected" },
            { name: "gcp-vps", state: "offline" },
          ],
          terminals: [
            { address: "local/t1", name: "alpha-orche", state: "live", status: "working" },
            { address: "local/t2", name: "beta-orche", state: "live", status: "idle" },
          ],
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => {
        if (address === "local/t1") {
          return {
            ok: true,
            value: {
              address,
              created_ms: null,
              finished_ms: null,
              status_ms: null,
              foreground: null,
              labels: {
                factory_id: managedFactoryId,
                session_role: "orche",
                pr_ref: "org/repo#42",
                "mstar.alias": "alpha-orch",
              },
              keep: true,
              title: "alpha-orche",
            },
          };
        }
        return {
          ok: true,
          value: {
            address,
            created_ms: null,
            finished_ms: null,
            status_ms: null,
            foreground: null,
            labels: { "mstar.alias": "beta-orch" },
            keep: true,
            title: "beta-orche",
          },
        };
      },
    });
    const hub = await mountedHubOn(shared, {
      brain: brain.port,
      factoryExec: fake.port,
      hubMind: null,
      factoryMindFor: () => null,
    });
    const alpha = await hub.createFactory("Alpha");
    const beta = await hub.createFactory("Beta");
    expect(alpha).not.toBeNull();
    expect(beta).not.toBeNull();
    managedFactoryId = alpha!.id;
    await hub.attachRepo("/fixture/a", alpha!.id);
    await hub.attachRepo("/fixture/b", beta!.id);
    await hub.adoptExternalActor?.({ address: "local/t2", alias: "beta-orch", factoryId: beta!.id });
    appendOutboxCard(shared, {
      cardId: "card-a",
      factoryId: alpha!.id,
      tier: "L2",
      conclusion: "Approve release token=supersecret123",
      body: "Checks green.",
      options: [{ id: "approve", label: "Approve" }],
      now: 1_000,
    });
    appendOutboxCard(shared, {
      cardId: "card-b",
      factoryId: beta!.id,
      tier: "L2",
      conclusion: "Ship beta?",
      body: "Ready.",
      options: [{ id: "yes", label: "Yes" }],
      now: 1_001,
    });
    ensureForemanAlarmSchema(shared);
    recordForemanAlarm(shared, { factoryId: alpha!.id, reason: "HC_UNAVAILABLE", now: 1_002 });
    const oldExchange = recordActorExchange(shared, {
      fromActorId: "local/t1",
      toActorId: "local/t2",
      fromAlias: "alpha-orch",
      toAlias: "beta-orch",
      protocol: "hc_envelope",
      kind: "report",
      summary: "old status",
      body: "old status",
      occurredAtMs: 1_003,
      source: "hc",
    });
    recordActorExchange(shared, {
      fromActorId: "local/t1",
      toActorId: "local/t2",
      fromAlias: "alpha-orch",
      toAlias: "beta-orch",
      protocol: "hc_envelope",
      kind: "sync",
      summary: "PR#42 ready for beta review",
      body: "PR#42 ready for beta review",
      occurredAtMs: 1_004,
      source: "hc",
    });
    expect(oldExchange.inserted).toBe(true);
    await hub.setTakingOver?.("local/t1", true);

    expect((await hub.sendChiefMessage?.("汇报当前产线状态"))?.status).toBe("admitted");
    await chiefConversationWith(hub, 2);
    const prompt = brain.prompts()[0] ?? "";
    expect(prompt).toContain("### Pending Decisions");
    expect(prompt).toContain("card-a");
    expect(prompt).toContain("card-b");
    expect(prompt).toContain("### Unconfirmed Alarms");
    expect(prompt).toContain("HC_UNAVAILABLE");
    expect(prompt).toContain("### Machines");
    expect(prompt).toContain("local | local | connected");
    expect(prompt).toContain("gcp-vps | tailscale | offline");
    expect(prompt).toContain("repos: repo-a");
    expect(prompt).toContain("repos: repo-b");
    expect(prompt).toContain("### Live Foremen & Aliases");
    expect(prompt).toContain("- @alpha-orch | taking_over |");
    expect(prompt).toContain(`factory: ${alpha!.id}`);
    expect(prompt).toContain("PR: org/repo#42");
    expect(prompt).toContain("- @beta-orch |");
    expect(prompt).toContain(`factory: ${beta!.id}`);
    expect(prompt).toContain("### Recent Collaborations");
    expect(prompt).toContain("alpha-orch -> beta-orch [hc_envelope/sync]: PR#42 ready for beta review");
    expect(prompt).not.toContain("supersecret123");
    expect(prompt.indexOf("PR#42 ready for beta review")).toBeLessThan(prompt.indexOf("old status"));
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("acknowledgeDecision reconciles outbox and alarm ledgers, writes mstar view decide only with exact bundle, and delivers to waiting orchestrator", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const detailLabels: Record<string, Record<string, string>> = {
      t1: {},
      t2: { "mstar.alias": "beta-orch" },
    };
    const decideCalls: unknown[] = [];
    const sentTexts: string[] = [];
    const fake = fakeFactoryExec({
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [
            { address: "t1", name: "alpha-orch", state: "live", status: "idle" },
            { address: "t2", name: "beta-orch", state: "live", status: "idle" },
            { address: "t3", name: "ro-orch", state: "live", status: "idle" },
          ],
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: detailLabels[address] ?? {},
          keep: true,
          title: address,
        },
      }),
      sendToAdoptedTerminal: async (request) => {
        sentTexts.push(request.text);
        return { ok: true, value: { sent: true } };
      },
      mstarViewDecide: async (request) => {
        decideCalls.push(request);
        return { ok: true, value: { data: { ok: true } } };
      },
      mstarStatusSnapshot: async () => ({
        ok: true,
        value: {
          supported: true,
          fallbackRequired: false,
          data: {
            execution: { available: true, workflows: [] },
            review: {
              bundles: [],
              pendingDecisions: [
                {
                  id: "view::approve",
                  bundleId: "bundle-exact-1",
                  decisionKey: "approve",
                  targetRevision: 2,
                  title: "Approve view bundle",
                  prompt: "Approve?",
                  options: [{ id: "approve", label: "Approve" }],
                },
              ],
            },
          },
        },
      }),
      startMstarWatch: async () => ({
        ok: true,
        value: { watchId: "w_mstar", kind: "mstar", watchedSubdirs: ["notes", "evidence"] },
      }),
      stopWatch: async () => ({ ok: true, value: { stopped: true, count: 1 } }),
    });
    const hub = await mountedHubOn(shared, {
      factoryExec: fake.port,
      mstarView: {},
      hubMind: null,
      factoryMindFor: () => null,
    });
    expect((await hub.adoptExternalActor?.({ address: "t1", alias: "alpha-orch" }))?.ok).toBe(true);
    expect((await hub.adoptExternalActor?.({ address: "t2", alias: "beta-orch" }))?.ok).toBe(true);
    expect((await hub.upsertActorIdentity?.({ address: "t3", alias: "ro-orch", adoptionMode: "readonly_external" }))?.ok).toBe(true);
    appendOutboxCard(shared, {
      cardId: "card-1",
      tier: "L2",
      conclusion: "Ship release?",
      body: "All green.",
      bundleId: "bundle-exact-1",
      options: [{ id: "approve", label: "Approve" }, { id: "hold", label: "Hold" }],
      now: 2_000,
    });
    enqueueInboxEvent(shared, {
      dedupeKey: "card-1",
      sessionKey: "main",
      source: "worker",
      eventType: "decision.required",
      tier: "L2",
      payload: { card_id: "card-1", targetAlias: "@alpha-orch" },
      now: 2_000,
    });
    await hub.refreshProjectHarnessState?.();

    const delivered = await hub.acknowledgeDecision?.({
      decisionId: "card-1",
      optionId: "approve",
      source: "outbox",
      note: "go ahead",
    });
    expect(delivered).toMatchObject({
      ok: true,
      acknowledged: true,
      deliveredToOrche: true,
    });
    expect(delivered?.message).toContain("@alpha-orch");
    expect(delivered?.deliveryCode).toBeUndefined();
    expect(sentTexts).toHaveLength(1);
    expect(sentTexts[0]).toContain("Ship release?");
    expect(sentTexts[0]).toContain("approve（Approve）");
    expect(sentTexts[0]).toContain("go ahead");
    expect(decideCalls).toHaveLength(1);
    expect(decideCalls[0]).toMatchObject({
      bundle: "bundle-exact-1",
      key: "card-1",
      revision: "1",
      action: "approve",
      option: "approve",
      humanConfirmed: true,
      source: "owner_click",
    });
    const row = shared.connection.prepare("SELECT status FROM hub_outbox WHERE card_id = ?").get("card-1") as { status: string };
    expect(row.status).toBe("acknowledged");

    // Retry after ledger settlement keeps acknowledged true and re-attempts delivery only.
    expect(await hub.acknowledgeDecision?.({ decisionId: "card-1", optionId: "approve", source: "outbox" })).toMatchObject({
      ok: true,
      acknowledged: true,
      deliveredToOrche: true,
    });
    expect(await hub.acknowledgeDecision?.({ decisionId: "card-1", optionId: "bogus", source: "outbox" })).toMatchObject({
      ok: false,
      acknowledged: false,
      deliveryCode: "INVALID_OPTION",
    });

    ensureForemanAlarmSchema(shared);
    const alarm = recordForemanAlarm(shared, { reason: "HC_UNAVAILABLE", now: 2_100 });
    const acked = await hub.acknowledgeDecision?.({
      decisionId: alarm.alarmId,
      optionId: "acknowledge",
      source: "alarm",
    });
    expect(acked).toMatchObject({ ok: true, acknowledged: true, deliveredToOrche: false, deliveryCode: "NO_ORCH" });
    expect(await hub.acknowledgeDecision?.({ decisionId: alarm.alarmId, optionId: "acknowledge", source: "alarm" })).toMatchObject({
      ok: true,
      acknowledged: true,
      deliveredToOrche: false,
      deliveryCode: "NO_ORCH",
    });

    const viewAcked = await hub.acknowledgeDecision?.({
      decisionId: "view::approve",
      optionId: "approve",
      source: "mstar_view",
    });
    expect(viewAcked).toMatchObject({ ok: true, acknowledged: true, deliveredToOrche: false, deliveryCode: "NO_ORCH" });
    expect(decideCalls).toHaveLength(2);
    expect(decideCalls[1]).toMatchObject({
      bundle: "bundle-exact-1",
      key: "approve",
      revision: "2",
      humanConfirmed: true,
      source: "owner_click",
    });
    expect(await hub.acknowledgeDecision?.({ decisionId: "missing", optionId: "approve", source: "mstar_view" })).toMatchObject({
      ok: false,
      deliveryCode: "NOT_FOUND",
    });

    appendOutboxCard(shared, {
      cardId: "card-wildcard",
      tier: "L2",
      conclusion: "Wildcard bundle",
      body: "x",
      bundleId: "bundle-*",
      now: 2_200,
    });
    const wildcard = await hub.acknowledgeDecision?.({ decisionId: "card-wildcard", optionId: "x", source: "outbox" });
    expect(wildcard).toMatchObject({ ok: false, acknowledged: true, deliveredToOrche: false, deliveryCode: "INVALID_BUNDLE" });
    expect(wildcard?.message).toContain("INVALID_BUNDLE");
    expect(decideCalls).toHaveLength(2);

    appendOutboxCard(shared, { cardId: "card-bad-option", tier: "L2", conclusion: "Choose", body: "x", options: [{ id: "a", label: "A" }], now: 2_300 });
    expect(await hub.acknowledgeDecision?.({ decisionId: "card-bad-option", optionId: "z", source: "outbox" })).toMatchObject({
      ok: false,
      acknowledged: false,
      deliveryCode: "INVALID_OPTION",
    });
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("acknowledgeDecision retries a TAKING_OVER deferred send-back after handover without a second ledger write", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const sends: string[] = [];
    const fake = fakeFactoryExec({
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [{ address: "t1", name: "alpha", state: "live", status: "idle" }],
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: {},
          keep: true,
          title: address,
        },
      }),
      sendToAdoptedTerminal: async (request) => {
        sends.push(request.text);
        return { ok: true, value: { sent: true } };
      },
    });
    const hub = await mountedHubOn(shared, {
      factoryExec: fake.port,
      hubMind: null,
      factoryMindFor: () => null,
    });
    expect((await hub.adoptExternalActor?.({ address: "t1", alias: "alpha" }))?.ok).toBe(true);
    await hub.setTakingOver?.("t1", true);
    appendOutboxCard(shared, { cardId: "card-retry", tier: "L2", conclusion: "Deferred", body: "x", now: 4_000 });
    const first = await hub.acknowledgeDecision?.({
      decisionId: "card-retry",
      optionId: "approve",
      source: "outbox",
      targetActorId: "t1",
    });
    expect(first).toMatchObject({ ok: true, acknowledged: true, deliveredToOrche: false, deliveryCode: "TAKING_OVER" });
    expect(sends).toHaveLength(0);
    interface AckRow { readonly acknowledged_at: string | null }
    const ackRow = shared.connection
      .prepare("SELECT acknowledged_at FROM hub_outbox WHERE card_id = ?")
      .get("card-retry") as unknown as AckRow;
    expect(ackRow.acknowledged_at).not.toBeNull();

    await hub.setTakingOver?.("t1", false);
    const retry = await hub.acknowledgeDecision?.({
      decisionId: "card-retry",
      optionId: "approve",
      source: "outbox",
    });
    expect(retry).toMatchObject({ ok: true, acknowledged: true, deliveredToOrche: true });
    expect(sends).toHaveLength(1);
    const afterRow = shared.connection
      .prepare("SELECT acknowledged_at FROM hub_outbox WHERE card_id = ?")
      .get("card-retry") as unknown as AckRow;
    // The retry must not overwrite the original ledger timestamp (no second ledger write).
    expect(afterRow.acknowledged_at).toBe(ackRow.acknowledged_at);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("getSceneSnapshot decisions carries outbox key/revision/actorId and mstar_view pending items compatibly with projectUnifiedL2Cards", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const decideCalls: unknown[] = [];
    const fake = fakeFactoryExec({
      attachRepo: async () => ({
        ok: true,
        value: { ...ATTACHED_REPO, repoHandle: "repo_aaaaaaaaaaaaaaaa" },
      }),
      mstarViewDecide: async (request) => {
        decideCalls.push(request);
        return { ok: true, value: { data: { ok: true } } };
      },
      mstarStatusSnapshot: async () => ({
        ok: true,
        value: {
          supported: true,
          fallbackRequired: false,
          data: {
            execution: { available: true, workflows: [] },
            review: {
              bundles: [],
              pendingDecisions: [
                {
                  id: "view::approve",
                  bundleId: "bundle-exact-1",
                  decisionKey: "approve",
                  targetRevision: 2,
                  title: "Approve view bundle",
                  prompt: "Approve?",
                  options: [{ id: "approve", label: "Approve" }],
                },
              ],
            },
          },
        },
      }),
      startMstarWatch: async () => ({
        ok: true,
        value: { watchId: "w_mstar", kind: "mstar", watchedSubdirs: ["notes", "evidence"] },
      }),
      stopWatch: async () => ({ ok: true, value: { stopped: true, count: 1 } }),
    });
    const hub = await mountedHubOn(shared, {
      factoryExec: fake.port,
      mstarView: {},
      hubMind: null,
      factoryMindFor: () => null,
    });
    const alpha = await hub.createFactory("Alpha");
    expect(alpha).not.toBeNull();
    await hub.attachRepo("/repos/alpha", alpha!.id);
    appendOutboxCard(shared, {
      cardId: "card-outbox-1",
      factoryId: alpha!.id,
      tier: "L2",
      conclusion: "Ship?",
      body: "All green.",
      bundleId: "bundle-outbox-1",
      options: [{ id: "approve", label: "Approve" }],
      now: 5_000,
    });
    enqueueInboxEvent(shared, {
      dedupeKey: "card-outbox-1",
      sessionKey: "main",
      factoryId: alpha!.id,
      source: "worker",
      eventType: "decision.required",
      tier: "L2",
      payload: {
        card_id: "card-outbox-1",
        targetAlias: "@alpha-orch",
        targetActorId: "t1",
        decisionKey: "ship-key",
        revision: 3,
      },
      now: 5_000,
    });
    await hub.refreshProjectHarnessState?.(alpha!.id);

    const scene = await hub.getSceneSnapshot?.();
    const outbox = scene?.decisions.find((decision) => decision.id === "card-outbox-1");
    expect(outbox).toMatchObject({
      source: "outbox",
      factoryId: alpha!.id,
      actorId: "t1",
      key: "ship-key",
      revision: 3,
      bundleId: "bundle-outbox-1",
    });
    const view = scene?.decisions.find((decision) => decision.id === "view::approve");
    expect(view).toMatchObject({
      source: "mstar_view",
      factoryId: alpha!.id,
      bundleId: "bundle-exact-1",
      key: "approve",
      revision: 2,
    });
    expect(view?.options).toEqual([{ id: "approve", label: "Approve" }]);

    // W2 projectUnifiedL2Cards-compatible fields feed the unified card list.
    const unified = view === undefined ? [] : [view];
    expect(unified[0]?.source).toBe("mstar_view");
    expect(unified[0]?.key).toBe("approve");
    expect(unified[0]?.revision).toBe(2);

    // mstar_view acknowledge uses the exact factory bridge and matching key/revision.
    const acked = await hub.acknowledgeDecision?.({
      decisionId: "view::approve",
      optionId: "approve",
      source: "mstar_view",
    });
    expect(acked).toMatchObject({ ok: true, acknowledged: true });
    expect(decideCalls).toHaveLength(1);
    expect(decideCalls[0]).toMatchObject({
      bundle: "bundle-exact-1",
      key: "approve",
      revision: "2",
      humanConfirmed: true,
      source: "owner_click",
    });
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("packaged companion resolution verifies existence, rejects bogus override paths, and injects JSON stdio config", async () => {
  const { db } = memoryDb();
  const original = console.error;
  console.error = () => {};
  try {
    const fake = fakeFactoryExec({
      attachRepo: async () => ({ ok: true, value: { ...ATTACHED_REPO, repoHandle: REPO_HANDLE } }),
      resolveMcpBinary: async (request) => ({
        ok: true,
        value: {
          path:
            request?.path === undefined
              ? "/Applications/MorningStarFactory.app/Contents/MacOS/mstar-factory-mind"
              : request.path === "/opt/bad/missing" || request.path.endsWith("gone")
                ? null
                : request.path.endsWith("mstar-factory-mind")
                  ? request.path
                  : null,
        },
      }),
    });
    const hub = await repoHub(db, {
      factoryExec: fake.port,
      dataDir: DATA_DIR,
      readWorkTemplates: async () => [],
      factoryMindFor: () => null,
      readinessWait: async () => {},
    });
    const outcome = await hub.dispatchIntent(
      FACTORY,
      { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
      dispatchText("c1", "Use bundled companion"),
    );
    expect(outcome).toMatchObject({ ok: true, dispatched: true });
    const sendCall = fake.calls.find((call) => call.method === "sendToWorker");
    const sent = (sendCall?.args[0] as { readonly text: string }).text;
    expect(sent).toContain("/Applications/MorningStarFactory.app/Contents/MacOS/mstar-factory-mind mcp");
    expect(sent).toContain('"mcpServers"');
    expect(sent).toContain('"mstar-factory-mind"');
    expect(sent).toContain('"args":["mcp"]');
    expect(sent).toContain("MINDCORE_MIND_ID");
    await hub.dispose();

    const { db: db2 } = memoryDb();
    const bogus = await mountedHubOn(db2, {
      factoryExec: fake.port,
      mcpBinaryPath: "/opt/bad/missing",
      hubMind: fakeMindcoreHandle("hub"),
      factoryMindFor: () => null,
    });
    const scene = await bogus.getSceneSnapshot?.();
    expect(scene?.memories.find((memory) => memory.scope === "hub")).toMatchObject({
      mcpBinaryAvailable: false,
      mcpCommandHint: "mstar-factory-mind mcp",
    });
    await bogus.dispose();
    db2.close();
  } finally {
    console.error = original;
    await db.close();
  }
});

test("acknowledgeDecision blocks TAKING_OVER, unclaimed and readonly targets with zero sends while keeping ledger ack", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    let sendCalls = 0;
    const fake = fakeFactoryExec({
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [
            { address: "t1", name: "alpha", state: "live", status: "idle" },
            { address: "t2", name: "beta", state: "live", status: "idle" },
            { address: "t3", name: "ro", state: "live", status: "idle" },
          ],
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: {},
          keep: true,
          title: address,
        },
      }),
      sendToAdoptedTerminal: async () => {
        sendCalls += 1;
        return { ok: true, value: { sent: true } };
      },
    });
    const hub = await mountedHubOn(shared, { factoryExec: fake.port, hubMind: null, factoryMindFor: () => null });
    expect((await hub.adoptExternalActor?.({ address: "t1", alias: "alpha" }))?.ok).toBe(true);
    expect((await hub.upsertActorIdentity?.({ address: "t3", alias: "ro", adoptionMode: "readonly_external" }))?.ok).toBe(true);
    await hub.setTakingOver?.("t1", true);

    appendOutboxCard(shared, { cardId: "card-takeover", tier: "L2", conclusion: "A", body: "x", now: 3_000 });
    const takeover = await hub.acknowledgeDecision?.({
      decisionId: "card-takeover",
      optionId: "approve",
      source: "outbox",
      targetActorId: "t1",
    });
    expect(takeover).toMatchObject({ ok: true, acknowledged: true, deliveredToOrche: false, deliveryCode: "TAKING_OVER" });

    appendOutboxCard(shared, { cardId: "card-unclaimed", tier: "L2", conclusion: "B", body: "x", now: 3_001 });
    const unclaimed = await hub.acknowledgeDecision?.({
      decisionId: "card-unclaimed",
      optionId: "approve",
      source: "outbox",
      targetActorId: "t2",
    });
    expect(unclaimed).toMatchObject({ ok: true, acknowledged: true, deliveredToOrche: false, deliveryCode: "UNCLAIMED" });

    appendOutboxCard(shared, { cardId: "card-readonly", tier: "L2", conclusion: "C", body: "x", now: 3_002 });
    const readonly = await hub.acknowledgeDecision?.({
      decisionId: "card-readonly",
      optionId: "approve",
      source: "outbox",
      targetActorId: "t3",
    });
    expect(readonly).toMatchObject({ ok: true, acknowledged: true, deliveredToOrche: false, deliveryCode: "UNADOPTED_EXTERNAL" });

    // Retryable send failure keeps the ledger ack and reports honest code.
    const failing = fakeFactoryExec({
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [{ address: "t4", name: "gamma", state: "live", status: "idle" }],
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: {},
          keep: true,
          title: address,
        },
      }),
      sendToAdoptedTerminal: async () => ({ ok: false, code: "IO_FAILED" }),
    });
    const hub2 = await mountedHubOn(shared, { factoryExec: failing.port, hubMind: null, factoryMindFor: () => null });
    expect((await hub2.adoptExternalActor?.({ address: "t4", alias: "gamma" }))?.ok).toBe(true);
    appendOutboxCard(shared, { cardId: "card-fail-send", tier: "L2", conclusion: "D", body: "x", now: 3_003 });
    const failed = await hub2.acknowledgeDecision?.({
      decisionId: "card-fail-send",
      optionId: "approve",
      source: "outbox",
      targetActorId: "t4",
    });
    expect(failed).toMatchObject({ ok: true, acknowledged: true, deliveredToOrche: false, deliveryCode: "IO_FAILED" });
    expect(failed?.message).toContain("可稍后重试");
    expect(sendCalls).toBe(0);
    await hub2.dispose();
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("readActorTail clamps lines, redacts secrets, caps length and reports honest errors", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const seenRequests: ReadHcTerminalTailRequest[] = [];
    const rawText = [
      ...Array.from({ length: 300 }, (_, i) => `line-${i + 1}`),
      "\u001b[32mok end\u001b[0m token=supersecret123 sk-abcdefghijklmnop1234567890",
    ].join("\n");
    let failNext = false;
    const fake = fakeFactoryExec({
      readHcTerminalTail: async (request) => {
        seenRequests.push(request);
        if (failNext) return { ok: false, code: "WORKER_NOT_FOUND" };
        return { ok: true, value: { address: request.address, text: rawText } };
      },
    });
    const hub = await mountedHubOn(shared, { factoryExec: fake.port, hubMind: null, factoryMindFor: () => null });

    expect(await hub.readActorTail?.({ address: "   " })).toEqual({ ok: false, code: "INVALID_INPUT" });
    const tail = await hub.readActorTail?.({ address: " t1 ", lines: 9999 });
    expect(tail?.ok).toBe(true);
    if (tail?.ok) {
      expect(tail.value.address).toBe("t1");
      expect(tail.value.text).toContain("ok end");
      expect(tail.value.text).toContain("[redacted]");
      expect(tail.value.text).not.toContain("supersecret123");
      expect(tail.value.text).not.toContain("sk-abcdefghijklmnop");
      expect(tail.value.text).not.toContain("\u001b");
      expect(tail.value.text.split("\n").length).toBeLessThanOrEqual(200);
      expect(tail.value.text.length).toBeLessThanOrEqual(4_000);
    }
    const capped = await hub.readActorTail?.({ address: "t2", lines: 5 });
    expect(capped?.ok).toBe(true);
    expect(seenRequests[1]).toEqual({ address: "t2", lines: 5 });
    if (capped?.ok) expect(capped.value.text.split("\n")).toHaveLength(5);

    failNext = true;
    expect(await hub.readActorTail?.({ address: "t1" })).toEqual({ ok: false, code: "WORKER_NOT_FOUND" });
    await hub.dispose();

    const noTail = fakeFactoryExec({ readHcTerminalTail: undefined });
    const { db: db2 } = memoryDb();
    const hub2 = await mountedHubOn(db2, { factoryExec: noTail.port, hubMind: null, factoryMindFor: () => null });
    expect(await hub2.readActorTail?.({ address: "t1" })).toEqual({ ok: false, code: "HC_UNAVAILABLE" });
    await hub2.dispose();
    db2.close();
  } finally {
    db.close();
  }
});

test("launchFactoryOrche dispatches through the T5 path with repo, name and parent address and reports honest failures", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const sentTasks: string[] = [];
    let runFail = false;
    const fake = fakeFactoryExec({
      runSession: async (request) => {
        if (runFail) return { ok: false, code: "HC_UNAVAILABLE" };
        return { ok: true, value: runSessionOk(request, request.name ?? "mf-orche") };
      },
      sendToWorker: async (request) => {
        sentTasks.push(request.text);
        return { ok: true, value: { sent: true } };
      },
    });
    const hub = await mountedHubOn(shared, {
      factoryExec: fake.port,
      dataDir: DATA_DIR,
      readWorkTemplates: async () => [],
      hubMind: null,
      factoryMindFor: () => null,
    });
    const created = await hub.createFactory("Alpha");
    expect(created).not.toBeNull();
    await hub.attachRepo("/fixture/a", created!.id);

    const outcome = await hub.launchFactoryOrche?.({
      factoryId: created!.id,
      repoHandle: REPO_HANDLE,
      task: "推进当前项目任务",
      name: "alpha-lead",
      parentAddress: "t-parent",
    });
    expect(outcome).toMatchObject({ ok: true, dispatched: true, workerAddress: "t7" });
    expect(sentTasks).toHaveLength(1);
    expect(sentTasks[0]).toContain("推进当前项目任务");
    expect(sentTasks[0]).toContain("## Factory Mindcore 规矩/决策摘要");
    expect(sentTasks[0]).toContain("## 团队分工配置");
    const runCall = fake.calls.find((call) => call.method === "runSession");
    expect(runCall?.args[0]).toMatchObject({
      repoHandle: REPO_HANDLE,
      name: "alpha-lead",
      parentAddress: "t-parent",
      labels: { factory_id: created!.id, session_role: "orche" },
    });
    expect(hub.listAlarms()).toEqual([]);

    expect(await hub.launchFactoryOrche?.({ factoryId: created!.id, task: "   " })).toEqual({
      ok: false,
      code: "INVALID_INPUT",
    });
    expect(await hub.launchFactoryOrche?.({ factoryId: OTHER_FACTORY, task: "x" })).toEqual({
      ok: false,
      code: "INVALID_INPUT",
    });

    runFail = true;
    const failed = await hub.launchFactoryOrche?.({ factoryId: created!.id, task: "second task" });
    expect(failed).toMatchObject({ ok: false, code: "HC_UNAVAILABLE" });
    expect(hub.listAlarms().some((alarm) => alarm.reason === "HC_UNAVAILABLE")).toBe(true);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("refreshProjectHarnessState refreshes + watches bridges, projects snapshot harnessSummary and disposes bridges cleanly", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const watchStarts: string[] = [];
    let watchStops = 0;
    const fake = fakeFactoryExec({
      attachRepo: async (path) => ({
        ok: true,
        value: { ...ATTACHED_REPO, repoHandle: path.endsWith("b") ? "repo_bbbbbbbbbbbbbbbb" : "repo_aaaaaaaaaaaaaaaa" },
      }),
      mstarStatusSnapshot: async (request) => {
        const isBeta = request?.repoHandle === "repo_bbbbbbbbbbbbbbbb";
        return {
          ok: true,
          value: {
            supported: true,
            fallbackRequired: false,
            data: {
              execution: {
                available: true,
                workflows: isBeta
                  ? [{ id: "wf-1", status: "running" }, { id: "wf-2", status: "completed" }]
                  : [{ id: "wf-0", status: "running" }],
              },
              review: {
                bundles: isBeta
                  ? [{ bundleId: "b1", pendingCount: 1 }, { bundleId: "b2", pendingCount: 0 }, { bundleId: "b3", pendingCount: 2 }]
                  : [],
                pendingDecisions: isBeta
                  ? [{ id: "d1", bundleId: "b1", decisionKey: "approve" }, { id: "d2", bundleId: "b3", decisionKey: "hold" }]
                  : [],
              },
            },
          },
        };
      },
      startMstarWatch: async (request) => {
        watchStarts.push(request?.repoHandle ?? "");
        return { ok: true, value: { watchId: `w_${watchStarts.length}`, kind: "mstar", watchedSubdirs: ["notes", "evidence"] } };
      },
      stopWatch: async () => {
        watchStops += 1;
        return { ok: true, value: { stopped: true, count: 1 } };
      },
    });
    const hub = await mountedHubOn(shared, {
      factoryExec: fake.port,
      mstarView: {},
      now: () => 9_000,
      hubMind: null,
      factoryMindFor: () => null,
    });
    const alpha = await hub.createFactory("Alpha");
    const beta = await hub.createFactory("Beta");
    expect(alpha).not.toBeNull();
    expect(beta).not.toBeNull();
    await hub.attachRepo("/fixture/a", alpha!.id);
    await hub.attachRepo("/fixture/b", beta!.id);
    await waitUntil(() => watchStarts.includes("repo_bbbbbbbbbbbbbbbb"));

    await hub.refreshProjectHarnessState?.(beta!.id);
    expect(watchStarts).toContain("repo_bbbbbbbbbbbbbbbb");
    const snapshot = await hub.getSceneSnapshot?.();
    const betaSummary = snapshot?.factories.find((factory) => factory.id === beta!.id)?.harnessSummary;
    expect(betaSummary).toEqual({
      activeWorkflows: 1,
      pendingBundleCount: 2,
      pendingDecisionCount: 2,
      updatedAtMs: 9_000,
      source: "snapshot",
    });
    // A second refresh reuses the same bridge and does not duplicate the watch.
    const startsBefore = watchStarts.length;
    await hub.refreshProjectHarnessState?.(beta!.id);
    expect(watchStarts.length).toBe(startsBefore);

    await hub.dispose();
    expect(watchStops).toBeGreaterThanOrEqual(1);
  } finally {
    db.close();
  }
});

test("hub watch drain pump updates harnessSummary from watched events without a manual refresh", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    let workflowCount = 1;
    let drainCalls = 0;
    const secondSnapshot = deferred<void>();
    const fake = fakeFactoryExec({
      attachRepo: async () => ({
        ok: true,
        value: { ...ATTACHED_REPO, repoHandle: "repo_aaaaaaaaaaaaaaaa" },
      }),
      mstarStatusSnapshot: async () => {
        if (workflowCount === 2) secondSnapshot.resolve();
        return {
        ok: true,
        value: {
          supported: true,
          fallbackRequired: false,
          data: {
            execution: {
              available: true,
              workflows: Array.from({ length: workflowCount }, (_, i) => ({ id: `wf-${i}`, status: "running" })),
            },
            review: { bundles: [], pendingDecisions: [] },
          },
        },
        };
      },
      startMstarWatch: async () => ({
        ok: true,
        value: { watchId: "w_pump", kind: "mstar", watchedSubdirs: ["notes", "evidence"] },
      }),
      drainWatchEvents: async (request) => {
        drainCalls += 1;
        const hasChange = drainCalls <= 3;
        return {
          ok: true,
          value: {
            watchId: request.watchId,
            events: hasChange ? [{ path: ".mstar/notes/a.md", fileName: "a.md", kind: "modify" }] : [],
            dropped: 0,
          },
        };
      },
      stopWatch: async () => ({ ok: true, value: { stopped: true, count: 1 } }),
    });
    const hub = await mountedHubOn(shared, {
      factoryExec: fake.port,
      mstarView: {},
      inboxPollMs: 10,
      now: () => 9_000,
      hubMind: null,
      factoryMindFor: () => null,
    });
    const alpha = await hub.createFactory("Alpha");
    expect(alpha).not.toBeNull();
    await hub.attachRepo("/fixture/a", alpha!.id);
    await hub.refreshProjectHarnessState?.(alpha!.id);
    const before = (await hub.getSceneSnapshot?.())?.factories.find((f) => f.id === alpha!.id)?.harnessSummary;
    expect(before).toMatchObject({ activeWorkflows: 1, source: "snapshot" });

    // Simulate a .mstar change picked up by the watch queue while the bridge snapshot updates.
    workflowCount = 2;
    await secondSnapshot.promise;
    await settle();
    const after = (await hub.getSceneSnapshot?.())?.factories.find((f) => f.id === alpha!.id)?.harnessSummary;
    expect(after).toMatchObject({ activeWorkflows: 2, source: "snapshot" });
    expect(drainCalls).toBeGreaterThan(0);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("denoise gate ignores status quick chips but captures explicit decision statements", async () => {
  const { db } = memoryDb();
  const captured: string[] = [];
  const hubMind = fakeMindcoreHandle("hub", {
    capture: async (request) => {
      captured.push(request.content);
      return { ok: true, value: undefined };
    },
  });
  const brain = fakeBrain({ reply: "好的" });
  const hub = hubOn(db, { brain: brain.port, hubMind });
  await hub.whenReady();
  let turns = 0;
  for (const chip of ["汇报当前产线状态", "列出待拍板事项"]) {
    expect((await hub.sendChiefMessage(chip)).status).toBe("admitted");
    turns += 1;
    await chiefConversationWith(hub, turns * 2);
  }
  expect(captured).toEqual([]);
  expect((await hub.sendChiefMessage("拍板决定：发布方案 A")).status).toBe("admitted");
  await chiefConversationWith(hub, 6);
  expect(captured).toHaveLength(1);
  expect(captured[0]).toContain("拍板决定：发布方案 A");
  await hub.dispose();
  db.close();
});

test("chief prompt redacts secret-shaped memory and history and enforces one total input budget", async () => {
  const { db } = memoryDb();
  const brain = fakeBrain({ reply: "收到" });
  const hubHandle = fakeMindcoreHandle("hub", {
    recallContext: async () => ({
      ok: true,
      value: {
        records: [{ recordId: "r1", content: "MEMORY-SECRET token=supersecretvalue123" }],
        knowledge: [{ entryId: "k1", title: "Key sk-abcdefghijklmnop1234567890", content: "KEEP-MEMORY-MARKER" }],
      },
    }),
  });
  const hub = hubOn(db, {
    brain: brain.port,
    dataDir: DATA_DIR,
    mindcore: { openHub: async () => ({ ok: true, value: fakeMindcoreClient({ handle: hubHandle }) }) },
  });
  await hub.whenReady();
  expect((await hub.sendChiefMessage("记住：之前的话 token=historysecret999")).status).toBe("admitted");
  await chiefConversationWith(hub, 2);
  const prompt = brain.prompts()[0] ?? "";
  expect(prompt).toContain("KEEP-MEMORY-MARKER");
  expect(prompt).not.toContain("supersecretvalue123");
  expect(prompt).not.toContain("sk-abcdefghijklmnop1234567890");
  // History entry from the first turn is redacted too.
  expect((await hub.sendChiefMessage("记住：第二轮")).status).toBe("admitted");
  await chiefConversationWith(hub, 4);
  const second = brain.prompts()[1] ?? "";
  expect(second).not.toContain("historysecret999");
  // Oversized input/memory is truncated honestly rather than unbounded.
  const huge = "记住：" + "x".repeat(20_000);
  expect((await hub.sendChiefMessage(huge)).status).toBe("admitted");
  await chiefConversationWith(hub, 6);
  const third = brain.prompts()[2] ?? "";
  expect(third).toContain("truncated by budget");
  expect(Buffer.byteLength(third, "utf8")).toBeLessThan(20_000);
  await hub.dispose();
  db.close();
});

test("sceneActorFromTerminal prefers persisted identity factoryId over a diverging label", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const fake = fakeFactoryExec({
      ...singleOrcheTerminal(() => ({ factory_id: OTHER_FACTORY, session_role: "orche" })),
    });
    const hub = await mountedHubOn(shared, { factoryExec: fake.port, hubMind: null, factoryMindFor: () => null });
    expect((await hub.upsertActorIdentity?.({
      address: "local/t1",
      alias: "orche-1",
      factoryId: FACTORY,
    }))?.ok).toBe(true);
    const scene = await hub.getSceneSnapshot?.();
    const actor = scene?.actors.find((item) => item.id === "local/t1");
    expect(actor?.factoryId).toBe(FACTORY);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("grant and ingest mutations borrow read_write and close while reads stay on the read handle", async () => {
  const { db } = memoryDb();
  const events: string[] = [];
  const writeHandle = fakeMindcoreHandle("hub", {
    issueGrant: async () => {
      events.push("issueGrant");
      return {
        ok: true,
        value: { grantId: "g1", mindId: "hub", principalId: "p", permissions: [] },
      };
    },
    revokeGrant: async () => {
      events.push("revokeGrant");
      return { ok: true, value: undefined };
    },
    startIngest: async () => {
      events.push("startIngest");
      return { ok: true, value: { runId: "run-1", state: "running" } };
    },
    ingestStep: async () => {
      events.push("ingestStep");
      return { ok: true, value: { kind: "completed", status: { runId: "run-1", state: "completed" } } };
    },
    ingestAnswer: async () => {
      events.push("ingestAnswer");
      return { ok: true, value: { runId: "run-1", state: "running", detail: "c1" } };
    },
    close: async () => {
      events.push("handle.close");
      return { ok: true, value: undefined };
    },
  });
  const writeClient = fakeMindcoreClient({
    handle: writeHandle,
    minds: [{ mindId: "hub", label: "Hub Mind" }],
    onClose: () => {
      events.push("client.close");
    },
  });
  const readHandle = fakeMindcoreHandle("hub", {
    listGrants: async () => {
      events.push("listGrants");
      return { ok: true, value: [] };
    },
    ingestStep: async () => {
      events.push("read.ingestStep");
      return { ok: false, code: "UNAVAILABLE", message: "read handle must not step ingest" };
    },
    ingestStatus: async (runId) => {
      events.push("ingestStatus");
      return { ok: true, value: { runId, state: "running" } };
    },
    runContributions: async (runId) => {
      events.push("runContributions");
      const value: MindcoreRunContributions = {
        runId,
        memoryRecordIds: [],
        knowledgeEntryIds: [],
        cognitionAppendSeqs: [],
        revisedCognitionAppendSeqs: [],
      };
      return { ok: true, value };
    },
  });
  let readOpens = 0;
  const hub = hubOn(db, {
    dataDir: DATA_DIR,
    mindcore: {
      openHub: async () => {
        readOpens += 1;
        return { ok: true, value: fakeMindcoreClient({ handle: readHandle }) };
      },
      writeHub: async () => ({ ok: true, value: writeClient }),
    },
  });
  await hub.whenReady();
  const handle = hub.hubMind();
  expect(handle).not.toBeNull();
  if (handle === null) return;
  expect(await handle.listGrants()).toEqual({ ok: true, value: [] });
  expect(events).toContain("listGrants");
  expect((await handle.ingestStatus("run-1")).ok).toBe(true);
  expect((await handle.runContributions("run-1")).ok).toBe(true);
  expect(events).toContain("ingestStatus");
  expect(events).toContain("runContributions");
  expect(events).not.toContain("client.close");
  expect(readOpens).toBeGreaterThan(0);

  expect((await handle.issueGrant({ principalId: "p", permissions: ["read"] })).ok).toBe(true);
  expect((await handle.revokeGrant("g1")).ok).toBe(true);
  expect((await handle.startIngest({ content: "doc" })).ok).toBe(true);
  expect((await handle.ingestStep("run-1")).ok).toBe(true);
  expect(events).toContain("ingestStep");
  expect(events).not.toContain("read.ingestStep");
  expect((await handle.ingestAnswer("run-1", { callId: "c1", role: "reviewer", output: {} })).ok).toBe(true);
  expect(events.filter((event) => event === "client.close")).toHaveLength(5);
  await hub.dispose();
  db.close();
});

test("template dispatch delivers the composed task as initial message and verifies first_message.sent", async () => {
  const { db } = memoryDb();
  try {
    const composedMind = fakeMindcoreHandle(`factory:${FACTORY}`, {
      recallContext: async () => ({
        ok: true,
        value: {
          records: [{ recordId: "r1", content: "始终使用 pnpm token=supersecretvalue123 跑测试" }],
          knowledge: [{ entryId: "k1", title: "提交规矩", content: "提交前先跑定向测试" }],
        },
      }),
    });
    const templateFake = fakeFactoryExec({
      runSession: async (request) => ({
        ok: true,
        value: {
          ...runSessionOk(request),
          mode: "template",
          isTemplateRun: true,
          firstMessageSent: true,
        },
      }),
    });
    const template = {
      id: "team-template",
      name: "项目团队模板",
      templateName: "team-run",
      defaultEngine: "claude",
      roleEngines: { foreman: "codex", pm: "claude", mgr: "opencode", drt: "dsh" },
      leafRoleMode: "inherit-plugin",
    } as const;
    const templateHub = await repoHub(db, {
      factoryExec: templateFake.port,
      dataDir: DATA_DIR,
      readWorkTemplates: async () => [template],
      factoryMindFor: () => composedMind,
      readinessWait: async () => {},
      mcpBinaryPath: "/opt/mind/mstar-factory-mind",
    });
    const templateOutcome = await templateHub.dispatchIntent(
      FACTORY,
      { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
      dispatchText("c1", "Template composed task"),
    );
    expect(templateOutcome).toMatchObject({ ok: true, dispatched: true });
    const templateSpec = templateFake.calls.find((call) => call.method === "runSession")
      ?.args[0] as RunSessionRequest;
    expect(templateSpec.templateName).toBe("team-run");
    expect(templateSpec.task).toContain("Template composed task");
    expect(templateSpec.task).toContain("## Factory Mindcore 规矩/决策摘要");
    expect(templateSpec.task).toContain("始终使用 pnpm");
    expect(templateSpec.task).toContain("[redacted]");
    expect(templateSpec.task).not.toContain("supersecretvalue123");
    expect(templateSpec.task).toContain("提交规矩: 提交前先跑定向测试");
    expect(templateSpec.task).toContain("pm（研发 / session_role=pm）: claude");
    expect(templateSpec.task).toContain("/opt/mind/mstar-factory-mind mcp");
    expect(templateSpec.task).toContain("MINDCORE_MIND_ID=factory:factory-1");
    expect(templateFake.calls.some((call) => call.method === "sendToWorker")).toBe(false);
    await templateHub.dispose();
  } finally {
    await db.close();
  }
});

test("mstar view decide is idempotent for a duplicate owner click and acknowledgeDecision routes per factory", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const decideCalls: { readonly repoHandle?: string; readonly bundle?: string }[] = [];
    const decidedRevisions = new Set<string>();
    let failNext = false;
    const fake = fakeFactoryExec({
      attachRepo: async (path) => ({
        ok: true,
        value: {
          ...ATTACHED_REPO,
          repoHandle: path.includes("alpha") ? "repo_aaaaaaaaaaaaaaaa" : "repo_bbbbbbbbbbbbbbbb",
        },
      }),
      mstarViewDecide: async (request) => {
        decideCalls.push({ ...(request.repoHandle !== undefined ? { repoHandle: request.repoHandle } : {}), bundle: request.bundle });
        if (failNext) return { ok: false, code: "IO_FAILED" };
        const key = `${request.bundle}:${request.key}:${request.revision}`;
        if (decidedRevisions.has(key)) {
          return { ok: false, code: "IO_FAILED" };
        }
        decidedRevisions.add(key);
        return { ok: true, value: { data: { decided: true } } };
      },
      mstarStatusSnapshot: async (request) => {
        const isBeta = request?.repoHandle === "repo_bbbbbbbbbbbbbbbb";
        return {
          ok: true,
          value: {
            supported: true,
            fallbackRequired: false,
            data: {
              execution: { available: true, workflows: [] },
              review: {
                bundles: [],
                pendingDecisions: isBeta
                  ? [
                      {
                        id: "view::beta",
                        bundleId: "bundle-beta-1",
                        decisionKey: "beta-key",
                        targetRevision: 4,
                        title: "Beta view decision",
                        prompt: "Beta?",
                        options: [{ id: "yes", label: "Yes" }],
                      },
                    ]
                  : [
                      {
                        id: "view::alpha",
                        bundleId: "bundle-alpha-1",
                        decisionKey: "alpha-key",
                        targetRevision: 2,
                        title: "Alpha view decision",
                        prompt: "Alpha?",
                        options: [{ id: "yes", label: "Yes" }],
                      },
                    ],
              },
            },
          },
        };
      },
      startMstarWatch: async () => ({
        ok: true,
        value: { watchId: "w_x", kind: "mstar", watchedSubdirs: ["notes", "evidence"] },
      }),
      stopWatch: async () => ({ ok: true, value: { stopped: true, count: 1 } }),
    });
    const hub = await mountedHubOn(shared, {
      factoryExec: fake.port,
      mstarView: {},
      hubMind: null,
      factoryMindFor: () => null,
    });
    const alpha = await hub.createFactory("Alpha");
    const beta = await hub.createFactory("Beta");
    expect(alpha).not.toBeNull();
    expect(beta).not.toBeNull();
    await hub.attachRepo("/fixture/alpha", alpha!.id);
    await hub.attachRepo("/fixture/beta", beta!.id);
    await hub.refreshProjectHarnessState?.(alpha!.id);
    await hub.refreshProjectHarnessState?.(beta!.id);

    // W2 recordDecision calls bridge.decide first; acknowledgeDecision repeats the identical request.
    const alphaBridge = await hub.acknowledgeDecision?.({
      decisionId: "view::alpha",
      optionId: "yes",
      source: "mstar_view",
    });
    expect(alphaBridge).toMatchObject({ ok: true, acknowledged: true });
    expect(decideCalls).toHaveLength(1);
    expect(decideCalls[0]?.repoHandle).toBe("repo_aaaaaaaaaaaaaaaa");
    expect(decideCalls[0]?.bundle).toBe("bundle-alpha-1");

    // Duplicate identical call returns ok idempotently without a second CLI call.
    const repeat = await hub.acknowledgeDecision?.({
      decisionId: "view::alpha",
      optionId: "yes",
      source: "mstar_view",
    });
    expect(repeat).toMatchObject({ ok: true, acknowledged: true });
    expect(decideCalls).toHaveLength(1);

    // Beta decision routes to beta's repo, never alpha's bridge.
    const betaDecision = await hub.acknowledgeDecision?.({
      decisionId: "view::beta",
      optionId: "yes",
      source: "mstar_view",
    });
    expect(betaDecision).toMatchObject({ ok: true, acknowledged: true });
    expect(decideCalls).toHaveLength(2);
    expect(decideCalls[1]?.repoHandle).toBe("repo_bbbbbbbbbbbbbbbb");
    expect(decideCalls[1]?.bundle).toBe("bundle-beta-1");
    await hub.dispose();

    // View decide failure is surfaced structurally instead of "already delivered".
    const { db: db2 } = memoryDb();
    const shared2: LeaseDb = { path: db2.path, connection: db2.connection, close: () => {} };
    try {
      failNext = false;
      const hub2 = await mountedHubOn(shared2, {
        factoryExec: fake.port,
        mstarView: {},
        hubMind: null,
        factoryMindFor: () => null,
      });
      const alpha2 = await hub2.createFactory("Alpha2");
      await hub2.attachRepo("/fixture/alpha2", alpha2!.id);
      await hub2.refreshProjectHarnessState?.(alpha2!.id);
      failNext = true;
      const failed = await hub2.acknowledgeDecision?.({
        decisionId: "view::alpha",
        optionId: "yes",
        source: "mstar_view",
      });
      expect(failed).toMatchObject({ ok: false, acknowledged: false, deliveredToOrche: false, deliveryCode: "MSTAR_VIEW_DECIDE_FAILED" });
      await hub2.dispose();
    } finally {
      db2.close();
    }

    // mstarView: null disables all bridge construction and refuses mstar_view decisions honestly.
    const { db: db3 } = memoryDb();
    try {
      const hub3 = await mountedHubOn(db3, {
        factoryExec: fake.port,
        mstarView: null,
        hubMind: null,
        factoryMindFor: () => null,
      });
      const gamma = await hub3.createFactory("Gamma");
      await hub3.attachRepo("/fixture/alpha3", gamma!.id);
      await hub3.refreshProjectHarnessState?.(gamma!.id);
      expect(hub3.mstarViewBridge).toBeNull();
      const refused = await hub3.acknowledgeDecision?.({
        decisionId: "view::alpha",
        optionId: "yes",
        source: "mstar_view",
      });
      expect(refused).toMatchObject({ ok: false, deliveryCode: "MSTAR_VIEW_DECIDE_FAILED" });
      await hub3.dispose();
    } finally {
      db3.close();
    }
  } finally {
    db.close();
  }
});

test("chief prompt aggregates mstar_view pending decisions across all active per-factory bridges", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const brain = fakeBrain({ reply: "收到" });
    const fake = fakeFactoryExec({
      attachRepo: async (path) => ({
        ok: true,
        value: {
          ...ATTACHED_REPO,
          repoHandle: path.includes("alpha") ? "repo_aaaaaaaaaaaaaaaa" : "repo_bbbbbbbbbbbbbbbb",
        },
      }),
      mstarStatusSnapshot: async (request) => {
        const isBeta = request?.repoHandle === "repo_bbbbbbbbbbbbbbbb";
        return {
          ok: true,
          value: {
            supported: true,
            fallbackRequired: false,
            data: {
              execution: { available: true, workflows: [] },
              review: {
                bundles: [],
                pendingDecisions: [
                  isBeta
                    ? {
                        id: "view::beta-only",
                        bundleId: "bundle-beta-2",
                        decisionKey: "beta",
                        targetRevision: 1,
                        title: "BETA-PENDING-MARKER",
                        prompt: "Beta?",
                        options: [{ id: "ok", label: "OK" }],
                      }
                    : {
                        id: "view::alpha-only",
                        bundleId: "bundle-alpha-2",
                        decisionKey: "alpha",
                        targetRevision: 1,
                        title: "ALPHA-PENDING-MARKER",
                        prompt: "Alpha?",
                        options: [{ id: "ok", label: "OK" }],
                      },
                ],
              },
            },
          },
        };
      },
      startMstarWatch: async () => ({
        ok: true,
        value: { watchId: "w_agg", kind: "mstar", watchedSubdirs: ["notes", "evidence"] },
      }),
      stopWatch: async () => ({ ok: true, value: { stopped: true, count: 1 } }),
    });
    const hub = await mountedHubOn(shared, {
      brain: brain.port,
      factoryExec: fake.port,
      mstarView: {},
      hubMind: null,
      factoryMindFor: () => null,
    });
    const alpha = await hub.createFactory("Alpha");
    const beta = await hub.createFactory("Beta");
    expect(alpha).not.toBeNull();
    expect(beta).not.toBeNull();
    await hub.attachRepo("/fixture/alpha", alpha!.id);
    await hub.attachRepo("/fixture/beta", beta!.id);
    await hub.refreshProjectHarnessState?.(alpha!.id);
    await hub.refreshProjectHarnessState?.(beta!.id);
    expect((await hub.sendChiefMessage("列出待拍板事项")).status).toBe("admitted");
    await chiefConversationWith(hub, 2);
    const prompt = brain.prompts()[0] ?? "";
    expect(prompt).toContain("ALPHA-PENDING-MARKER");
    expect(prompt).toContain("BETA-PENDING-MARKER");
    expect(prompt).toContain("mstar_view");
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("hub counts runs[] (skipping terminal/archived), applies fallback summaries, and emits scene events", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    let useFallback = false;
    let pendingCount = 0;
    const fake = fakeFactoryExec({
      attachRepo: async () => ({
        ok: true,
        value: { ...ATTACHED_REPO, repoHandle: "repo_runs_1" },
      }),
      mstarStatusSnapshot: async () => {
        if (useFallback) {
          return {
            ok: true,
            value: { supported: false, fallbackRequired: true, reason: "snapshot_unavailable" },
          };
        }
        return {
          ok: true,
          value: {
            supported: true,
            fallbackRequired: false,
            data: {
              version: 1,
              data: {
                runs: [
                  { id: "r-active", status: "active", archived: null },
                  { id: "r-stopped", status: "stopped", archived: null },
                  { id: "r-archived", status: "active", archived: "2026-12-31T00:00:00Z" },
                  { id: "r-done", status: "done", archived: null },
                ],
                review: {
                  bundles: [{ bundleId: "notes:2026-12-31/demo", pendingCount, deeplinkPath: "/p/notes/2026-12-31/demo", primaryFile: "00-overview.md" }],
                  pendingDecisions: pendingCount > 0 ? [{ id: "d1", bundleId: "notes:2026-12-31/demo", decisionKey: "k1", title: "Lock", options: [] }] : [],
                },
              },
            },
          },
        };
      },
      mstarViewList: async () => ({
        ok: true,
        value: {
          data: {
            version: 1,
            data: { bundles: [{ bundleId: "notes:2026-12-31/demo", pendingCount: 1, primaryFile: "00-overview.md" }] },
          },
        },
      }),
      mstarViewDecisions: async () => ({
        ok: true,
        value: {
          data: {
            version: 1,
            data: {
              decisions: [{ id: "d-fb", bundleId: "notes:2026-12-31/demo", decisionKey: "k-fb", targetRevision: "r1", title: "Fallback decision", options: [] }],
              records: [],
            },
          },
        },
      }),
      startMstarWatch: async () => ({
        ok: true,
        value: { watchId: "w_runs", kind: "mstar", watchedSubdirs: ["notes", "evidence", "runs"] },
      }),
      stopWatch: async () => ({ ok: true, value: { stopped: true, count: 1 } }),
    });

    const events: string[] = [];
    const hub = await mountedHubOn(shared, {
      factoryExec: fake.port,
      mstarView: {},
      now: () => 12_000,
      hubMind: null,
      factoryMindFor: () => null,
    });
    const unsub = hub.subscribeSceneEvents?.((ev) => events.push(ev.kind));
    const alpha = await hub.createFactory("Alpha");
    await hub.attachRepo("/fixture/runs", alpha!.id);
    await hub.refreshProjectHarnessState?.(alpha!.id);

    let summary = (await hub.getSceneSnapshot?.())?.factories.find((f) => f.id === alpha!.id)?.harnessSummary;
    expect(summary).toEqual({
      activeWorkflows: 1,
      pendingBundleCount: 0,
      pendingDecisionCount: 0,
      updatedAtMs: 12_000,
      source: "snapshot",
    });
    expect(events).toContain("actor_progressed");

    pendingCount = 1;
    await hub.refreshProjectHarnessState?.(alpha!.id);
    expect(events).toContain("decision_requested");

    useFallback = true;
    await hub.refreshProjectHarnessState?.(alpha!.id);
    summary = (await hub.getSceneSnapshot?.())?.factories.find((f) => f.id === alpha!.id)?.harnessSummary;
    expect(summary).toEqual({
      activeWorkflows: 0,
      pendingBundleCount: 1,
      pendingDecisionCount: 1,
      updatedAtMs: 12_000,
      source: "fallback",
    });
    expect(hub.resolveMstarDeeplink?.(alpha!.id, "notes:2026-12-31/demo")).toEqual({
      deeplinkPath: "/p/notes/2026-12-31/demo",
      file: "00-overview.md",
      repoHandle: "repo_runs_1",
    });
    unsub?.();
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("multi-repo factory aggregates harness summaries, routes mstar_view decisions per repo, and sends lock/choice/supersedes args", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    const decideCalls: Record<string, unknown>[] = [];
    const fake = fakeFactoryExec({
      attachRepo: async (path) => ({
        ok: true,
        value: {
          ...ATTACHED_REPO,
          repoHandle: path.endsWith("repo-b") ? "repo_bbbbbbbbbbbbbbbb" : "repo_aaaaaaaaaaaaaaaa",
        },
      }),
      mstarStatusSnapshot: async (request) => {
        const isB = request?.repoHandle === "repo_bbbbbbbbbbbbbbbb";
        return {
          ok: true,
          value: {
            supported: true,
            fallbackRequired: false,
            data: {
              runs: [{ id: isB ? "r-b" : "r-a", status: "active", archived: null }],
              review: {
                bundles: [
                  {
                    bundleId: isB ? "notes:2026-12-31/b" : "notes:2026-12-31/a",
                    pendingCount: 1,
                    deeplinkPath: isB ? "/p/notes/2026-12-31/b" : "/p/notes/2026-12-31/a",
                    primaryFile: isB ? "b.md" : "a.md",
                  },
                ],
                pendingDecisions: [
                  isB
                    ? {
                        id: "dec-choice-b",
                        bundleId: "notes:2026-12-31/b",
                        decisionKey: "pick-key",
                        kind: "choice",
                        targetRevision: "r2",
                        supersedesDecisionId: "dec-prev-99",
                        title: "Pick B",
                        options: [{ id: "opt-b", label: "Opt B" }],
                      }
                    : {
                        id: "dec-lock-a",
                        bundleId: "notes:2026-12-31/a",
                        decisionKey: "lock-key",
                        kind: "lock",
                        targetRevision: "r1",
                        title: "Lock A",
                        options: [
                          { id: "lock-direction", label: "Lock" },
                          { id: "request-revision", label: "Revise" },
                        ],
                      },
                ],
              },
            },
          },
        };
      },
      mstarViewDecide: async (req) => {
        decideCalls.push(req as unknown as Record<string, unknown>);
        return { ok: true, value: { data: { ok: true } } };
      },
      startMstarWatch: async () => ({
        ok: true,
        value: { watchId: "w_multi", kind: "mstar", watchedSubdirs: ["notes", "evidence", "runs"] },
      }),
      stopWatch: async () => ({ ok: true, value: { stopped: true, count: 1 } }),
    });

    const hub = await mountedHubOn(shared, {
      factoryExec: fake.port,
      mstarView: {},
      now: () => 15_000,
      hubMind: null,
      factoryMindFor: () => null,
    });
    const f = await hub.createFactory("Multi");
    await hub.attachRepo("/fixture/repo-a", f!.id);
    await hub.attachRepo("/fixture/repo-b", f!.id);
    await hub.refreshProjectHarnessState?.(f!.id);

    const summary = (await hub.getSceneSnapshot?.())?.factories.find((item) => item.id === f!.id)?.harnessSummary;
    expect(summary).toEqual({
      activeWorkflows: 2,
      pendingBundleCount: 2,
      pendingDecisionCount: 2,
      updatedAtMs: 15_000,
      source: "snapshot",
    });
    expect(hub.getMstarViewBridge?.(f!.id, "repo_aaaaaaaaaaaaaaaa")).not.toBeNull();
    expect(hub.getMstarViewBridge?.(f!.id, "repo_bbbbbbbbbbbbbbbb")).not.toBeNull();
    expect(hub.getMstarViewBridge?.(f!.id, "repo_aaaaaaaaaaaaaaaa")).not.toBe(
      hub.getMstarViewBridge?.(f!.id, "repo_bbbbbbbbbbbbbbbb"),
    );
    expect(hub.resolveMstarDeeplink?.(f!.id, "notes:2026-12-31/b")).toEqual({
      deeplinkPath: "/p/notes/2026-12-31/b",
      file: "b.md",
      repoHandle: "repo_bbbbbbbbbbbbbbbb",
    });

    // lock decision omits `option` and routes to repo-a.
    expect(
      await hub.acknowledgeDecision?.({
        decisionId: "dec-lock-a",
        optionId: "lock-direction",
        source: "mstar_view",
      }),
    ).toMatchObject({ ok: true, acknowledged: true });
    expect(decideCalls[0]?.repoHandle).toBe("repo_aaaaaaaaaaaaaaaa");
    expect(decideCalls[0]?.action).toBe("lock-direction");
    expect("option" in decideCalls[0]!).toBe(false);

    // choice decision sends action="select", option="opt-b", supersedes="dec-prev-99" to repo-b.
    expect(
      await hub.acknowledgeDecision?.({
        decisionId: "dec-choice-b",
        optionId: "opt-b",
        source: "mstar_view",
      }),
    ).toMatchObject({ ok: true, acknowledged: true });
    expect(decideCalls[1]?.repoHandle).toBe("repo_bbbbbbbbbbbbbbbb");
    expect(decideCalls[1]?.action).toBe("select");
    expect(decideCalls[1]?.option).toBe("opt-b");
    expect(decideCalls[1]?.supersedes).toBe("dec-prev-99");

    await hub.dispose();
  } finally {
    db.close();
  }
});

test("I-000427: outbox card calls bridge.decide before sendToAlias, preserves exact error code, and retries incomplete steps idempotently", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    let viewCalls = 0;
    let sendCalls = 0;
    let failView = true;
    let failSend = true;
    const callOrder: string[] = [];

    const fake = fakeFactoryExec({
      attachRepo: async () => ({
        ok: true,
        value: { ...ATTACHED_REPO, repoHandle: "repo_427" },
      }),
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [{ address: "t1", name: "alpha", state: "live", status: "idle" }],
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: {},
          keep: true,
          title: address,
        },
      }),
      mstarViewDecide: async () => {
        viewCalls += 1;
        callOrder.push("view");
        if (failView) return { ok: false, code: "TIMEOUT" };
        return { ok: true, value: { data: { decided: true } } };
      },
      sendToAdoptedTerminal: async () => {
        sendCalls += 1;
        callOrder.push("send");
        if (failSend) return { ok: false, code: "IO_FAILED" };
        return { ok: true, value: { sent: true } };
      },
    });

    const hub = await mountedHubOn(shared, {
      factoryExec: fake.port,
      mstarView: {},
      hubMind: null,
      factoryMindFor: () => null,
    });
    const f = await hub.createFactory("F427");
    await hub.attachRepo("/fixture/427", f!.id);
    expect((await hub.adoptExternalActor?.({ address: "t1", alias: "alpha" }))?.ok).toBe(true);
    appendOutboxCard(shared, {
      cardId: "card-427",
      factoryId: f!.id,
      tier: "L2",
      conclusion: "Lock?",
      body: "Need decision",
      bundleId: "notes:2026-12-31/d427",
      options: [{ id: "lock-direction", label: "Lock" }],
      now: 1_000,
    });
    enqueueInboxEvent(shared, {
      dedupeKey: "card-427",
      sessionKey: "main",
      factoryId: f!.id,
      source: "worker",
      eventType: "decision.required",
      tier: "L2",
      payload: {
        card_id: "card-427",
        targetActorId: "t1",
        decisionKey: "approve",
        revision: "r1",
      },
      now: 1_000,
    });

    // Attempt 1: view decide fails with TIMEOUT -> MUST NOT call sendToAlias, MUST pass exact code.
    const a1 = await hub.acknowledgeDecision?.({
      decisionId: "card-427",
      optionId: "lock-direction",
      source: "outbox",
    });
    expect(a1).toMatchObject({
      ok: false,
      acknowledged: true,
      deliveredToOrche: false,
      deliveryCode: "TIMEOUT",
    });
    expect(viewCalls).toBe(1);
    expect(sendCalls).toBe(0);
    expect(callOrder).toEqual(["view"]);

    // Attempt 2: view succeeds, send fails -> viewSettled becomes true, deliveredToOrche stays false.
    failView = false;
    failSend = true;
    const a2 = await hub.acknowledgeDecision?.({
      decisionId: "card-427",
      optionId: "lock-direction",
      source: "outbox",
    });
    expect(a2).toMatchObject({
      ok: true,
      acknowledged: true,
      deliveredToOrche: false,
      deliveryCode: "IO_FAILED",
    });
    expect(viewCalls).toBe(2);
    expect(sendCalls).toBe(1);
    expect(callOrder).toEqual(["view", "view", "send"]);

    // Attempt 3: retry skips already-settled view decide and only retries sendToAlias.
    failSend = false;
    const a3 = await hub.acknowledgeDecision?.({
      decisionId: "card-427",
      optionId: "lock-direction",
      source: "outbox",
    });
    expect(a3).toMatchObject({
      ok: true,
      acknowledged: true,
      deliveredToOrche: true,
    });
    expect(viewCalls).toBe(2);
    expect(sendCalls).toBe(2);
    expect(callOrder).toEqual(["view", "view", "send", "send"]);

    await hub.dispose();
  } finally {
    db.close();
  }
});

test("takingOverKeys persist across hub restart and suppress auto-send and label sync until cleared", async () => {
  const { db } = memoryDb();
  const shared: LeaseDb = { path: db.path, connection: db.connection, close: () => {} };
  try {
    let sendCalls = 0;
    let labelCalls = 0;
    const fake = fakeFactoryExec({
      listAllHcTerminals: async () => ({
        ok: true,
        value: {
          machines: [{ name: "local", state: "connected" }],
          terminals: [{ address: "t1", name: "alpha", state: "live", status: "idle" }],
        },
      }),
      getHcTerminalDetail: async (address): Promise<FactoryExecResult<HcTerminalDetail>> => ({
        ok: true,
        value: {
          address,
          created_ms: null,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: {},
          keep: true,
          title: address,
        },
      }),
      setHcTerminalLabels: async () => {
        labelCalls += 1;
        return { ok: true, value: { address: "t1", labels: {} } };
      },
      sendToAdoptedTerminal: async () => {
        sendCalls += 1;
        return { ok: true, value: { sent: true } };
      },
    });

    const hub1 = await mountedHubOn(shared, {
      factoryExec: fake.port,
      hubMind: null,
      factoryMindFor: () => null,
    });
    expect((await hub1.adoptExternalActor?.({ address: "t1", alias: "alpha" }))?.ok).toBe(true);
    expect(labelCalls).toBe(1);
    await hub1.setTakingOver?.("t1", true);
    await hub1.dispose();

    // Restart Hub on the same SQLite DB -> TAKING_OVER must remain active.
    const hub2 = await mountedHubOn(shared, {
      factoryExec: fake.port,
      hubMind: null,
      factoryMindFor: () => null,
    });
    expect(await hub2.sendToAlias?.({ alias: "alpha", text: "auto-msg" })).toEqual({
      ok: false,
      code: "TAKING_OVER",
    });
    expect(sendCalls).toBe(0);
    expect((await hub2.upsertActorIdentity?.({ address: "t1", alias: "alpha", duty: "updated" }))?.ok).toBe(true);
    expect(labelCalls).toBe(1);

    // Clearing TAKING_OVER removes persisted keys across a subsequent restart.
    await hub2.setTakingOver?.("t1", false);
    await hub2.dispose();

    const hub3 = await mountedHubOn(shared, {
      factoryExec: fake.port,
      hubMind: null,
      factoryMindFor: () => null,
    });
    expect((await hub3.sendToAlias?.({ alias: "alpha", text: "after-release" }))?.ok).toBe(true);
    expect(sendCalls).toBe(1);
    await hub3.dispose();
  } finally {
    db.close();
  }
});

test("dispatchIntent forwards non-omp workerProfile into both runSession and composed task when no stored templates exist", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec();
  const hub = await repoHub(db, {
    factoryExec: fake.port,
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
    readinessWait: async () => {},
  });

  const outcome = await hub.dispatchIntent(
    FACTORY,
    { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "claude" },
    dispatchText("c1", "Use claude foreman"),
  );
  expect(outcome).toMatchObject({ ok: true, dispatched: true });
  const runSpec = fake.calls.find((call) => call.method === "runSession")?.args[0] as RunSessionRequest;
  expect(runSpec.workerProfile).toBe("claude");
  const sent = fake.calls.find((call) => call.method === "sendToWorker")?.args[0] as { readonly text: string };
  expect(sent.text).toContain("foreman（工头 / session_role=orche）: claude");
  await hub.dispose();
});

test("dispatchIntent preserves Herdr .md template at index 0 and honors explicit context.templateName", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec({
    runSession: async (request) => ({
      ok: true,
      value: {
        ...runSessionOk(request),
        mode: request.templateName ? "template" : "interactive",
        isTemplateRun: request.templateName !== undefined,
        firstMessageSent: true,
      },
    }),
  });
  const herdrFirst = {
    id: "herdr-1",
    name: "Herdr Foreman",
    templateName: "mstar-foreman.md",
    defaultEngine: "codex",
    roleEngines: { foreman: "codex" },
    leafRoleMode: "inherit-plugin",
  } as const;
  const plainSecond = {
    id: "plain-2",
    name: "Plain Team",
    defaultEngine: "claude",
    roleEngines: { foreman: "claude" },
    leafRoleMode: "inherit-plugin",
  } as const;
  const hub = await repoHub(db, {
    factoryExec: fake.port,
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [herdrFirst, plainSecond],
    readinessWait: async () => {},
  });

  // Without context.templateName, templates[0] (the Herdr .md template) is NOT filtered out.
  expect(
    await hub.dispatchIntent(
      FACTORY,
      { factoryId: FACTORY, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "omp" },
      dispatchText("c1", "Run herdr template"),
    ),
  ).toMatchObject({ ok: true, dispatched: true });
  const firstSpec = fake.calls.filter((call) => call.method === "runSession")[0]?.args[0] as RunSessionRequest;
  expect(firstSpec.templateName).toBe("mstar-foreman.md");

  // With explicit context.templateName matching id, the plain template is chosen.
  expect(
    await hub.dispatchIntent(
      FACTORY,
      {
        factoryId: FACTORY,
        orderId: "o2",
        cellId: "c2",
        attemptNo: 1,
        dispatchId: "o2/c2/1",
        workerProfile: "omp",
        templateName: "plain-2",
      },
      dispatchText("c2", "Run plain template"),
    ),
  ).toMatchObject({ ok: true, dispatched: true });
  const secondSpec = fake.calls.filter((call) => call.method === "runSession")[1]?.args[0] as RunSessionRequest;
  expect(secondSpec.templateName).toBeUndefined();
  expect(secondSpec.workerProfile).toBe("claude");
  await hub.dispose();
});

test("dispatchIntent matches a unique bound repo from intent.task and reports honest Chinese ambiguity otherwise", async () => {
  const { db } = memoryDb();
  let mountSeq = 0;
  const fake = fakeFactoryExec({
    attachRepo: async (path) => {
      mountSeq += 1;
      const displayName = path.split("/").filter(Boolean).pop() ?? `repo-${mountSeq}`;
      return {
        ok: true,
        value: {
          repoHandle: `repo_${displayName}`,
          displayName,
          defaultBranch: "main",
          ignoresMstar: true,
          headCommit: `head-${mountSeq}`,
        },
      };
    },
  });
  const hub = await mountedHubOn(db, {
    factoryExec: fake.port,
    dataDir: DATA_DIR,
    readWorkTemplates: async () => [],
    readinessWait: async () => {},
  });
  const factory = await hub.createFactory("MultiRepo");
  expect(factory).not.toBeNull();
  await hub.attachRepo("/fixture/alpha-web", factory!.id);
  await hub.attachRepo("/fixture/beta-api", factory!.id);

  // Unique match by displayName succeeds without explicit repoHandle.
  const matched = await hub.dispatchIntent(
    factory!.id,
    { factoryId: factory!.id, orderId: "o1", cellId: "c1", attemptNo: 1, dispatchId: "o1/c1/1", workerProfile: "codex" },
    dispatchText("c1", "请修复 alpha-web 登录按钮"),
  );
  expect(matched).toMatchObject({ ok: true, dispatched: true });
  const createCall = fake.calls.find((call) => call.method === "createWorktree")?.args[0] as {
    readonly repoHandle: string;
  };
  expect(createCall.repoHandle).toBe("repo_alpha-web");

  // Ambiguous task naming no repo fails with honest Chinese guidance listing mounted repo names.
  const ambiguous = await hub.dispatchIntent(
    factory!.id,
    { factoryId: factory!.id, orderId: "o2", cellId: "c2", attemptNo: 1, dispatchId: "o2/c2/1", workerProfile: "codex" },
    dispatchText("c2", "修复一个问题"),
  );
  expect(ambiguous.ok).toBe(false);
  if (!ambiguous.ok) {
    expect(ambiguous.code).toBe("INVALID_INPUT");
    expect(ambiguous.message).toContain("alpha-web");
    expect(ambiguous.message).toContain("beta-api");
  }
  await hub.dispose();
});

test("recoverTrackedDispatches tries subsequent mounted repos when the first openWorktree refuses", async () => {
  const { db } = memoryDb();
  try {
    const fId = "factory-multi" as FactoryId;
    const nowMs = Date.now();
    ensureRepoMountSchema(db);
    upsertRepoMount(db, { repoHandle: "repo_first", path: "/fixture/first", factoryId: fId, now: nowMs });
    upsertRepoMount(db, { repoHandle: "repo_second", path: "/fixture/second", factoryId: fId, now: nowMs });
    ensureHubEventSchema(db);
    upsertTrackedDispatch(db, {
      dispatchId: `${fId}/o1/c1/1`,
      factoryId: fId,
      worktreeHandle: "wt_old",
      workerAddress: "t9",
      now: nowMs,
    });
    const triedRepos: string[] = [];
    const fake = fakeFactoryExec({
      rehydrateRepos: async (entries) => ({
        ok: true,
        value: {
          results: entries.map((entry) => ({
            repoHandle: entry.repoHandle,
            status: "active" as const,
            displayName: entry.repoHandle,
            defaultBranch: "main",
            ignoresMstar: true,
            headCommit: "abc",
          })),
        },
      }),
      openWorktree: async (req) => {
        triedRepos.push(req.repoHandle);
        if (req.repoHandle === "repo_first") return { ok: false, code: "WORKTREE_NOT_OWNED" };
        return {
          ok: true,
          value: {
            worktreeHandle: "wt_recovered",
            repoHandle: req.repoHandle,
            factoryId: req.factoryId,
            cellId: req.cellId,
            branch: "factory/recovered",
            path: "/fixture/second/.mstar/wt",
            baseHead: "abc",
            identity: { dev: 1, ino: 2, birthtimeMs: 0 },
          },
        };
      },
    });
    const hub = await mountedHubOn(db, { factoryExec: fake.port, dataDir: DATA_DIR });
    await hub.whenReady();
    expect(triedRepos).toEqual(["repo_first", "repo_second"]);
    await hub.dispose();
  } finally {
    db.close();
  }
});

test("non-whitelist engine falls back to WorkTemplate foreman/Herdr template or reports honest WORKER_PROFILE_UNSUPPORTED", async () => {
  // Case 1: chief dispatch with intentContext returning null and NO templates reports WORKER_PROFILE_UNSUPPORTED + Chinese message.
  {
    const { db } = memoryDb();
    const fake = fakeFactoryExec();
    const brain = fakeBrain({ reply: dispatchText("Alpha", "Try unsupported") });
    const hub = await repoHub(db, {
      brain: brain.port,
      factoryExec: fake.port,
      intentContext: () => null,
      dataDir: DATA_DIR,
      readWorkTemplates: async () => [],
      chiefCwd: "/fixture/chief",
    });
    const alpha = await hub.createFactory("Alpha");
    expect(alpha).not.toBeNull();
    expect((await hub.sendChiefMessage("派给 Alpha")).status).toBe("admitted");
    await waitFor(() => hub.listAlarms().length === 1);
    expect(hub.listAlarms()).toMatchObject([{ factoryId: alpha!.id, reason: "WORKER_PROFILE_UNSUPPORTED" }]);
    const snapshot = await chiefConversationWith(hub, 2);
    const reply = snapshot?.entries[1]?.text ?? "";
    expect(reply).toContain("codex");
    expect(reply).toContain("omp");
    expect(reply).not.toContain("CHIEF_DISPATCH_UNRESOLVED");

    const launched = await hub.launchFactoryOrche({ factoryId: alpha!.id, task: "Direct launch" });
    expect(launched.ok).toBe(false);
    if (!launched.ok) {
      expect(launched.code).toBe("WORKER_PROFILE_UNSUPPORTED");
      expect(launched.message).toContain("codex");
    }
    await hub.dispose();
  }

  // Case 2: chief dispatch + launchFactoryOrche fall back to a saved WorkTemplate with a valid foreman engine.
  {
    const { db } = memoryDb();
    const fake = fakeFactoryExec();
    const brain = fakeBrain({ reply: dispatchText("Alpha", "Fallback via template") });
    const hub = await repoHub(db, {
      brain: brain.port,
      factoryExec: fake.port,
      intentContext: () => null,
      dataDir: DATA_DIR,
      readWorkTemplates: async () => [
        {
          id: "fallback-team",
          name: "Fallback Team",
          defaultEngine: "codex",
          roleEngines: { foreman: "codex" },
          leafRoleMode: "inherit-plugin",
        },
      ],
      readinessWait: async () => {},
      chiefCwd: "/fixture/chief",
    });
    const alpha = await hub.createFactory("Alpha");
    expect((await hub.sendChiefMessage("用模板兜底派活")).status).toBe("admitted");
    await waitFor(() => fake.calls.filter((call) => call.method === "runSession").length === 1);
    const spec = fake.calls.find((call) => call.method === "runSession")?.args[0] as RunSessionRequest;
    expect(spec.workerProfile).toBe("codex");

    const launched = await hub.launchFactoryOrche({ factoryId: alpha!.id, task: "Launch fallback" });
    expect(launched).toMatchObject({ ok: true, dispatched: true });
    await hub.dispose();
  }
});

test("ensureChiefSession forwards model and setChiefModel switches in place, falls back to reopen, and defers while busy", async () => {
  const openRequests: ExternalBrainOpenRequest[] = [];
  const setModelCalls: ExternalBrainModelPreference[] = [];
  let closeCount = 0;
  let sessionIndex = 0;
  let nextSetModelResult: ExternalBrainResult<void> = { ok: true, value: undefined };
  let releaseTurn: (() => void) | null = null;
  let holdNextTurn = false;

  const port: ExternalBrainPort = {
    async discover() {
      return { ok: true, value: [] };
    },
    async probe() {
      return { ok: true, value: undefined };
    },
    async openSession(request) {
      openRequests.push(request);
      sessionIndex += 1;
      const idx = sessionIndex;
      const omitSetModel = idx === 3;
      const session: ExternalBrainSession = {
        async turn(_prompt, onFrame) {
          if (holdNextTurn) {
            holdNextTurn = false;
            await new Promise<void>((resolve) => {
              releaseTurn = resolve;
            });
          }
          onFrame({ kind: "text", text: `reply-${idx}` });
          return { ok: true, value: undefined };
        },
        cancel() {},
        async close() {
          closeCount += 1;
          return { pgid: null, treeState: "gone" };
        },
        ...(omitSetModel
          ? {}
          : {
              async setModel(model: ExternalBrainModelPreference) {
                setModelCalls.push(model);
                return nextSetModelResult;
              },
            }),
      };
      return { ok: true, value: session };
    },
  };

  const { db } = memoryDb();
  let currentModel: ExternalBrainModelPreference | null = { provider: "anthropic", modelId: "claude-a" };
  const hub = await mountedHubOn(db, {
    brain: port,
    chiefCwd: "/fixture/chief",
    resolveChiefModel: () => currentModel,
  });

  // First turn opens with initial model from resolveChiefModel.
  expect((await hub.sendChiefMessage("first")).status).toBe("admitted");
  await chiefConversationWith(hub, 2);
  expect(openRequests).toHaveLength(1);
  expect(openRequests[0]?.model).toEqual({ provider: "anthropic", modelId: "claude-a" });

  // Idle switch via supported setModel updates in place without closing or reopening.
  currentModel = { provider: "anthropic", modelId: "claude-b" };
  expect(await hub.setChiefModel(currentModel)).toBe(true);
  expect(setModelCalls).toEqual([{ provider: "anthropic", modelId: "claude-b" }]);
  expect(closeCount).toBe(0);
  expect(openRequests).toHaveLength(1);

  // Failed setModel closes and forces reopen on next turn.
  nextSetModelResult = { ok: false, code: "UNSUPPORTED", message: "unsupported" };
  currentModel = { provider: "openai", modelId: "gpt-5" };
  expect(await hub.setChiefModel(currentModel)).toBe(true);
  expect(closeCount).toBe(1);
  expect((await hub.sendChiefMessage("second")).status).toBe("admitted");
  await chiefConversationWith(hub, 4);
  expect(openRequests).toHaveLength(2);
  expect(openRequests[1]?.model).toEqual({ provider: "openai", modelId: "gpt-5" });

  // Busy turn defers switching until idle.
  holdNextTurn = true;
  expect((await hub.sendChiefMessage("third-busy")).status).toBe("admitted");
  await waitFor(() => releaseTurn !== null);
  currentModel = { provider: "anthropic", modelId: "claude-c" };
  expect(await hub.setChiefModel(currentModel)).toBe(true);
  expect(closeCount).toBe(1);
  releaseTurn!();
  await chiefConversationWith(hub, 6);

  // Next idle turn opens/switches with the deferred model.
  nextSetModelResult = { ok: true, value: undefined };
  expect((await hub.sendChiefMessage("fourth-after-defer")).status).toBe("admitted");
  await chiefConversationWith(hub, 8);
  expect(setModelCalls[setModelCalls.length - 1]).toEqual({ provider: "anthropic", modelId: "claude-c" });

  // setChiefModel(null) closes the session and clears the model on reopen.
  currentModel = null;
  expect(await hub.setChiefModel(null)).toBe(true);
  expect(closeCount).toBe(2);
  expect((await hub.sendChiefMessage("fifth-default")).status).toBe("admitted");
  await chiefConversationWith(hub, 10);
  expect(openRequests[2]?.model).toBeUndefined();

  await hub.dispose();
});

test("externalHcEvents emits debounced SceneEventIR for external lifecycle events and clears timer on dispose", async () => {
  const { db } = memoryDb();
  const fake = fakeFactoryExec();
  const hub = await mountedHubOn(db, {
    factoryExec: fake.port,
    eventCore: true,
    externalExchangeCapture: true,
    externalSceneRefreshDebounceMs: 30,
  });
  expect(hub.externalHcEvents).not.toBeNull();

  const sceneEvents: SceneEventIR[] = [];
  hub.subscribeSceneEvents((event) => sceneEvents.push(event));

  // Coalesce burst events; higher-signal actor_blocked wins within the debounce window.
  await hub.externalHcEvents!.processEvents([
    { type: "title", address: "ext-1", title: "spin" },
    { type: "start", address: "ext-1" },
    { type: "status", address: "ext-1", status: "blocked" },
  ]);
  await waitUntil(() => sceneEvents.length === 1);
  expect(sceneEvents[0]).toMatchObject({ kind: "actor_blocked", actorId: "ext-1" });

  // Verify create emits actor_started.
  await hub.externalHcEvents!.processEvents([{ type: "create", address: "ext-2" }]);
  await waitUntil(() => sceneEvents.length === 2);
  expect(sceneEvents[1]).toMatchObject({ kind: "actor_started", actorId: "ext-2" });

  // Verify dispose clears pending debounce timer so no post-dispose event fires.
  await hub.externalHcEvents!.processEvents([{ type: "activity", address: "ext-3" }]);
  await hub.dispose();
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(sceneEvents).toHaveLength(2);
});

test("pendingDecisionCounts counts unacknowledged outboxL2 cards and deduplicates mstar_view decisions", async () => {
  const { db } = memoryDb();
  try {
    const nowMs = Date.now();
    const fake = fakeFactoryExec({
      mstarStatusSnapshot: async () => ({
        ok: true,
        value: {
          supported: true,
          fallbackRequired: false,
          data: {
            version: 1,
            data: {
              runs: [],
              review: {
                bundles: [{ bundleId: "notes:2026-12-31/demo", pendingCount: 2, primaryFile: "00-overview.md" }],
                pendingDecisions: [
                  { id: "shared-id", bundleId: "notes:2026-12-31/demo", decisionKey: "k-shared", targetRevision: "r1", title: "Dup with outbox", options: [{ id: "ok", label: "OK" }] },
                  { id: "view-only-1", bundleId: "notes:2026-12-31/demo", decisionKey: "k-view-1", targetRevision: "r1", title: "View 1", options: [{ id: "ok", label: "OK" }] },
                ],
              },
            },
          },
        },
      }),
    });
    const hub = await mountedHubOn(db, {
      factoryExec: fake.port,
      mstarView: {},
      hubMind: null,
      factoryMindFor: () => null,
    });
    const alpha = await hub.createFactory("Alpha");
    expect(alpha).not.toBeNull();
    const fId = alpha!.id;
    await hub.attachRepo("/fixture/repo", fId);

    ensureHubEventSchema(db);
    appendOutboxCard(db, {
      cardId: "shared-id",
      tier: "L2",
      factoryId: fId,
      conclusion: "Shared Card",
      body: "Body",
      options: [],
      now: nowMs,
    });
    appendOutboxCard(db, {
      cardId: "outbox-only",
      tier: "L2",
      factoryId: fId,
      conclusion: "Outbox Only",
      body: "Body",
      options: [],
      now: nowMs + 1,
    });
    appendOutboxCard(db, {
      cardId: "acked-card",
      tier: "L2",
      factoryId: fId,
      conclusion: "Acked",
      body: "Body",
      options: [],
      now: nowMs + 2,
    });
    acknowledgeOutboxCard(db, "acked-card", nowMs + 3);

    await hub.refreshProjectHarnessState?.(fId);
    expect(hub.pendingDecisionCounts()).toEqual({ outboxL2: 2, mstarView: 1 });
    await hub.dispose();
  } finally {
    db.close();
  }
});
