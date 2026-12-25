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
  ExternalBrainOpenRequest,
  ExternalBrainPort,
  ExternalBrainRefusalCode,
  ExternalBrainResult,
  ExternalBrainSession,
} from "../../../packages/hub/src/external-brain-port.ts";
import type { ConversationSnapshot } from "../../../packages/hub/src/foreman-conversation.ts";
import type { ForemanAlarm } from "../../../packages/hub/src/foreman-alarms.ts";
import { factoryPaths } from "./app-data";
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

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let step = 0; step < 500 && !predicate(); step += 1) await Promise.resolve();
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
  readonly openCalls: () => readonly ExternalBrainOpenRequest[];
  readonly finishTurn: () => void;
}

function fakeBrain(options: {
  readonly failFirstOpen?: boolean;
  readonly pendingTurn?: boolean;
  readonly cancellable?: boolean;
  readonly reply?: string;
  readonly frames?: readonly ExternalBrainFrame[];
  readonly openFailure?: { readonly code: ExternalBrainRefusalCode; readonly message: string };
  readonly catalog?: ExternalBrainModelCatalog;
  readonly advertised?: readonly ExternalBrainModel[];
  readonly current?: ExternalBrainModel | null;
} = {}): FakeBrain & { readonly finishTurn: () => void } {
  let opened = 0;
  let attempts = 0;
  let started = 0;
  let finish: () => void = () => {};
  const openCalls: ExternalBrainOpenRequest[] = [];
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
      const session: ExternalBrainSession = {
        pgid: null,
        async turn(_prompt, onFrame, signal): Promise<ExternalBrainResult<void>> {
          started += 1;
          if (options.reply !== undefined) onFrame({ kind: "text", text: options.reply });
          for (const frame of options.frames ?? []) onFrame(frame);
          if (options.pendingTurn === true) {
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
        cancel() {},
        async close() {
          return { pgid: null, treeState: "gone" };
        },
        ...(advertised === undefined ? {} : { advertisedModels: async () => ({ ok: true, value: advertised }) }),
        ...(current === undefined ? {} : { currentModel: async () => ({ ok: true, value: current }) }),
      };
      return { ok: true, value: session };
    },
  };
  return {
    port,
    opened: () => opened,
    turnStarted: () => started,
    openCalls: () => openCalls,
    finishTurn: () => finish(),
  };
}

test("the pure-domain node alias barrel loads under the headless runner", () => {
  expect(typeof readFactories).toBe("function");
  expect(typeof appendArchiveEntry).toBe("function");
  expect(typeof escalateToHuman).toBe("function");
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
  const mountedHub = createSingleProcessHub({
    openDb: async () => db,
    brain: fakeBrain().port,
    target: TARGET,
  });
  await mountedHub.whenReady();
  expect(await mountedHub.createFactory("Fixture")).not.toBeNull();
  expect(mountedHub.listFactories()).toHaveLength(1);
  await mountedHub.dispose();
});

test("a completed human turn emits foreman.turn and clears turnActive", async () => {
  const { db } = memoryDb();
  const brain = fakeBrain({ pendingTurn: true });
  const hub = createSingleProcessHub({ openDb: async () => db, brain: brain.port, target: TARGET });
  await mounted(hub);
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

test("overlapping holders aggregate activity and the latest live holder is current", async () => {
  expect(currentSingleProcessHub()).toBeNull();
  const first = memoryDb();
  const brainA = fakeBrain({ pendingTurn: true, cancellable: true });
  const releaseA = holdSingleProcessHub({ openDb: async () => first.db, brain: brainA.port, target: TARGET });
  await settle();
  const hubA = currentSingleProcessHub();
  expect(hubA).not.toBeNull();
  expect((await hubA!.sendMessage(FACTORY, "first")).status).toBe("admitted");
  await waitFor(() => brainA.turnStarted() === 1);
  expect(hubActivity().activeWork()).toBe(1);

  const second = memoryDb();
  const brainB = fakeBrain({ pendingTurn: true, cancellable: true });
  const releaseB = holdSingleProcessHub({ openDb: async () => second.db, brain: brainB.port, target: TARGET });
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
    const releaseMount = holdSingleProcessHub({
      openDb: async () => mountDb,
      brain: fakeBrain().port,
      target: TARGET,
    });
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
  const hub = createSingleProcessHub({ openDb: async () => db, brain: brain.port, target: TARGET });
  await mounted(hub);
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
  const hub = createSingleProcessHub({ openDb: async () => db, brain: brain.port, target: TARGET });
  await mounted(hub);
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
  const hub = createSingleProcessHub({
    openDb: async () => db,
    brain: brain.port,
    target: TARGET,
    sessionRequest: (id) => {
      requested.push(id);
      return request;
    },
  });
  await mounted(hub);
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
  const hub = createSingleProcessHub({ openDb: async () => db, brain: brain.port, target: TARGET });
  await mounted(hub);
  expect(await hub.listModels()).toEqual({ ok: true, value: catalog });
  await hub.dispose();

  const plain = createSingleProcessHub({
    openDb: async () => memoryDb().db,
    brain: fakeBrain().port,
    target: TARGET,
  });
  await mounted(plain);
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
  const hub = createSingleProcessHub({ openDb: async () => db, brain: brain.port, target: TARGET });
  await mounted(hub);

  expect(await hub.advertisedModels(FACTORY)).toMatchObject({ ok: false, code: "UNSUPPORTED" });
  expect(await hub.currentModel(FACTORY)).toMatchObject({ ok: false, code: "UNSUPPORTED" });

  expect((await hub.sendMessage(FACTORY, "hi")).status).toBe("admitted");
  await conversationWith(hub, FACTORY, 2);
  expect(await hub.advertisedModels(FACTORY)).toEqual({ ok: true, value: [model] });
  expect(await hub.currentModel(FACTORY)).toEqual({ ok: true, value: model });
  await hub.dispose();

  const { db: plainDb } = memoryDb();
  const plain = createSingleProcessHub({
    openDb: async () => plainDb,
    brain: fakeBrain({ reply: "ok" }).port,
    target: TARGET,
  });
  await mounted(plain);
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
  const hub = createSingleProcessHub({
    openDb: async () => db,
    brain: brain.port,
    target: TARGET,
    pathsFor: (id) => (id === "null-path" ? null : factoryPaths("/data", id)),
    mkdir: async (path, options) => {
      made.push({ path, options });
    },
  });
  await mounted(hub);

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
  const hub = createSingleProcessHub({ openDb: async () => db, brain: brain.port, target: TARGET });
  await mounted(hub);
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
