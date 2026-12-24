import { expect, test } from "nsh/test";
import type { LeaseDb } from "../../../packages/node/src/workspace/lease.ts";
import { cellId, factoryId } from "../../../packages/node/src/domain/ids.ts";
import { FACTORY_REGISTRY_SCHEMA, migrateFactoryRegistry } from "../../../packages/node/src/workspace/factory-registry.ts";
import { FOREMAN_ARCHIVE_SCHEMA, migrateForemanArchive } from "../../../packages/node/src/workspace/foreman-archive.ts";
import type {
  ExternalBrainOpenRequest,
  ExternalBrainPort,
  ExternalBrainResult,
  ExternalBrainSession,
} from "../../../packages/hub/src/external-brain-port.ts";
import { appendArchiveEntry, escalateToHuman, readFactories } from "./nsh-node-domain";
import {
  createSingleProcessHub,
  currentSingleProcessHub,
  holdSingleProcessHub,
  hubActivity,
  type MindcoreReasoner,
  type SingleProcessHub,
} from "./single-process-hub";
import { openStore } from "./store-nsh";

const FACTORY = factoryId("factory-1");
const OTHER_FACTORY = factoryId("factory-2");
const TARGET = { id: "fixture-brain", executable: "/opt/fixture-brain" } as const;

async function settle(): Promise<void> {
  for (let step = 0; step < 100; step += 1) await Promise.resolve();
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
  readonly turnStarted: () => number;
}

function fakeBrain(options: {
  readonly failFirstOpen?: boolean;
  readonly pendingTurn?: boolean;
  readonly reply?: string;
} = {}): FakeBrain & { readonly finishTurn: () => void } {
  let opened = 0;
  let attempts = 0;
  let started = 0;
  let finish: () => void = () => {};
  const port: ExternalBrainPort = {
    discover: async () => ({ ok: true, value: [TARGET] }),
    probe: async () => ({ ok: true, value: undefined }),
    async openSession(_request: ExternalBrainOpenRequest): Promise<ExternalBrainResult<ExternalBrainSession>> {
      attempts += 1;
      if (options.failFirstOpen === true && attempts === 1) {
        throw new Error("fixture open failure");
      }
      opened += 1;
      const session: ExternalBrainSession = {
        pgid: null,
        async turn(_prompt, onFrame): Promise<ExternalBrainResult<void>> {
          started += 1;
          if (options.reply !== undefined) onFrame({ kind: "text", text: options.reply });
          if (options.pendingTurn === true) {
            const gate = deferred<void>();
            finish = () => gate.resolve();
            await gate.promise;
          }
          return { ok: true, value: undefined };
        },
        cancel() {},
        async close() {
          return { pgid: null, treeState: "gone" };
        },
      };
      return { ok: true, value: session };
    },
  };
  return { port, opened: () => opened, turnStarted: () => started, finishTurn: () => finish() };
}

test("the pure-domain node alias barrel loads under the headless runner", () => {
  expect(typeof readFactories).toBe("function");
  expect(typeof appendArchiveEntry).toBe("function");
  expect(typeof escalateToHuman).toBe("function");
});

test("a null database leaves the hub inert and keeps the injected reasoner", async () => {
  const reasoner: MindcoreReasoner = {
    async reason(request) {
      return { ok: true, value: request.kind };
    },
  };
  const hub = createSingleProcessHub({ openDb: async () => null, reasoner });
  await hub.resume();
  await hub.drain();
  await hub.resume();
  await hub.dispose();
  await hub.dispose();

  expect(hub.episodes).toBeNull();
  expect(hub.activeWork()).toBe(0);
  expect(hub.store.listFactories()).toEqual([]);
  expect(hub.reasoner).toBe(reasoner);
  expect(await reasoner.reason({ kind: "pure_reasoning", input: { prompt: "x" } })).toEqual({
    ok: true,
    value: "pure_reasoning",
  });
  expect(await reasoner.reason({ kind: "structured_shot", input: 1 })).toEqual({
    ok: true,
    value: "structured_shot",
  });
  expect(createSingleProcessHub({ openDb: async () => null }).reasoner).toBeNull();
});

test("a database mounts store, bus and episode service over the injected brain", async () => {
  const { db } = memoryDb();
  const brain = fakeBrain();
  const hub = createSingleProcessHub({
    openDb: async () => db,
    brain: brain.port,
    target: TARGET,
  });
  await mounted(hub);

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
  const hub = createSingleProcessHub({
    openDb: async () => db,
    brain: brain.port,
    target: TARGET,
  });
  await mounted(hub);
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
  const hub = createSingleProcessHub({
    openDb: async () => db,
    brain: brain.port,
    target: TARGET,
  });
  await mounted(hub);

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
    expect(delivered).toEqual(["foreman.episode", "foreman.episode"]);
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
  const hub = createSingleProcessHub({
    openDb: async () => db,
    brain: brain.port,
    closeBrain: async () => {
      brainCloses += 1;
    },
    target: TARGET,
  });
  await mounted(hub);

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
  const release = holdSingleProcessHub({ openDb: async () => db, brain: fakeBrain().port, target: TARGET });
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

test("the holder disposes a mounted runtime on teardown and closes a late handle at once", async () => {
  const first = memoryDb();
  const firstBrain = fakeBrain();
  let firstBrainCloses = 0;
  const releaseMounted = holdSingleProcessHub({
    openDb: async () => first.db,
    brain: firstBrain.port,
    closeBrain: async () => {
      firstBrainCloses += 1;
    },
    target: TARGET,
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

test("a rejected open is reported with its original error and hubActivity stays inert", async () => {
  const cause = new Error("store open refused");
  const original = console.error;
  const errors: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    errors.push(args);
  };
  try {
    const release = holdSingleProcessHub({ openDb: () => Promise.reject(cause) });
    await settle();
    release();
    await settle();
    expect(errors.some((args) => args.includes(cause))).toBe(true);
  } finally {
    console.error = original;
  }
  expect(hubActivity().activeWork()).toBe(0);
  await hubActivity().drain();
  await hubActivity().resume();
});
