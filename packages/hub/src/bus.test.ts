import { describe, expect, it } from "vitest";
import {
  createCell,
  createFactory,
  type Cell,
  type Factory,
  type Result,
} from "@mstar-factory/node";
import { createBus, type WorkerSnapshot } from "./bus.js";
import { createStore } from "./store.js";

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

function aFactory(): Factory {
  return unwrap(createFactory({ name: "factory-1" }));
}

function aCell(factory: Factory): Cell {
  return unwrap(createCell({ factoryId: factory.id, repoPath: "/tmp/repo" }));
}

describe("bus", () => {
  it("reaches every subscriber of the emitted type", () => {
    const bus = createBus();
    const first: Factory[] = [];
    const second: Factory[] = [];
    bus.on("factory.created", (event) => first.push(event.factory));
    bus.on("factory.created", (event) => second.push(event.factory));

    const factory = aFactory();
    bus.emit({ type: "factory.created", factory });

    expect(first).toEqual([factory]);
    expect(second).toEqual([factory]);
  });

  it("keeps emit order when a subscriber emits while handling an event", () => {
    const bus = createBus();
    const first = aFactory();
    const second = aFactory();
    const recorded: Factory[] = [];
    bus.on("factory.created", (event) => {
      if (event.factory === first) bus.emit({ type: "factory.created", factory: second });
    });
    bus.on("factory.created", (event) => recorded.push(event.factory));

    bus.emit({ type: "factory.created", factory: first });

    expect(recorded).toEqual([first, second]);
  });

  it("does not reach subscribers of another type", () => {
    const bus = createBus();
    const cells: Cell[] = [];
    bus.on("cell.created", (event) => cells.push(event.cell));

    bus.emit({ type: "factory.created", factory: aFactory() });

    expect(cells).toEqual([]);
  });

  it("reaches an any-handler with every event, in emit order", () => {
    const bus = createBus();
    const seen: string[] = [];
    bus.onAny((event) => seen.push(event.type));

    const factory = aFactory();
    bus.emit({ type: "factory.created", factory });
    bus.emit({ type: "cell.created", cell: aCell(factory) });

    expect(seen).toEqual(["factory.created", "cell.created"]);
  });

  it("stops delivering once the returned unsubscribe function is called", () => {
    const bus = createBus();
    const seen: string[] = [];
    const unsubscribe = bus.onAny((event) => seen.push(event.type));

    bus.emit({ type: "factory.created", factory: aFactory() });
    unsubscribe();
    bus.emit({ type: "factory.created", factory: aFactory() });

    expect(seen).toEqual(["factory.created"]);
  });

  it("isolates a throwing subscriber so the later ones still receive the event", () => {
    const bus = createBus();
    const seen: string[] = [];
    bus.onAny(() => {
      throw new Error("boom");
    });
    bus.onAny((event) => seen.push(event.type));

    expect(() => bus.emit({ type: "factory.created", factory: aFactory() })).not.toThrow();

    expect(seen).toEqual(["factory.created"]);
  });

  it("delivers foreman frames and alarms to typed and any subscribers", () => {
    const bus = createBus();
    const frames: { readonly factoryId: string; readonly frame: unknown }[] = [];
    const alarms: unknown[] = [];
    const seen: string[] = [];
    bus.on("foreman.frame", (event) => frames.push({ factoryId: event.factoryId, frame: event.frame }));
    bus.on("foreman.alarm", (event) => alarms.push(event.alarm));
    bus.onAny((event) => seen.push(event.type));

    const frame = { kind: "status", status: "failed" } as const;
    const alarm = {
      alarmId: "alarm-1",
      factoryId: "factory-1",
      reason: "needs a human",
      createdAt: "2026-12-06T00:00:00.000Z",
      acknowledgedAt: null,
    };
    bus.emit({ type: "foreman.frame", factoryId: "factory-1", frame });
    bus.emit({ type: "foreman.alarm", alarm });

    expect(frames).toEqual([{ factoryId: "factory-1", frame }]);
    expect(alarms).toEqual([alarm]);
    expect(seen).toEqual(["foreman.frame", "foreman.alarm"]);
  });

  it("delivers foreman worker snapshots to typed and any subscribers", () => {
    const bus = createBus();
    const workers: { readonly factoryId: string; readonly worker: WorkerSnapshot }[] = [];
    const seen: string[] = [];
    bus.on("foreman.worker", (event) => workers.push({ factoryId: event.factoryId, worker: event.worker }));
    bus.onAny((event) => seen.push(event.type));

    const worker: WorkerSnapshot = {
      address: "t7",
      name: "mf-worker",
      state: "live",
      turn: 0,
      labels: { factory_id: "factory-1", owner_app: "mstar-factory" },
    };
    bus.emit({ type: "foreman.worker", factoryId: "factory-1", worker });

    expect(workers).toEqual([{ factoryId: "factory-1", worker }]);
    expect(seen).toEqual(["foreman.worker"]);
  });

  it("delivers foreman turn settlements to typed subscribers", () => {
    const bus = createBus();
    const turns: { readonly factoryId: string; readonly status: string }[] = [];
    bus.on("foreman.turn", (event) => turns.push({ factoryId: event.factoryId, status: event.status }));

    bus.emit({ type: "foreman.turn", factoryId: "factory-1", status: "completed" });
    bus.emit({ type: "foreman.turn", factoryId: "factory-1", status: "cancelled" });

    expect(turns).toEqual([
      { factoryId: "factory-1", status: "completed" },
      { factoryId: "factory-1", status: "cancelled" },
    ]);
  });

  it("keeps a queued event reachable after a subscriber throws", () => {
    const bus = createBus();
    const first = aFactory();
    const second = aFactory();
    const recorded: Factory[] = [];
    bus.on("factory.created", (event) => {
      if (event.factory !== first) return;
      bus.emit({ type: "factory.created", factory: second });
      throw new Error("boom");
    });
    bus.on("factory.created", (event) => recorded.push(event.factory));

    expect(() => bus.emit({ type: "factory.created", factory: first })).not.toThrow();

    // The thrower's own subscriber set is exhausted for the outer event, and the
    // queued event still reaches the later subscriber in emit order.
    expect(recorded).toEqual([first, second]);
  });
});

describe("store", () => {
  it("round-trips a factory", () => {
    const store = createStore();
    const factory = aFactory();

    store.putFactory(factory);

    expect(store.getFactory(factory.id)).toEqual(factory);
    expect(store.listFactories()).toEqual([factory]);
  });

  it("round-trips a cell", () => {
    const store = createStore();
    const cell = aCell(aFactory());

    store.putCell(cell);

    expect(store.getCell(cell.id)).toEqual(cell);
    expect(store.listCells()).toEqual([cell]);
  });

  it("overwrites an entry put twice under the same id", () => {
    const store = createStore();
    const cell = aCell(aFactory());
    const ready: Cell = { ...cell, state: "READY" };

    store.putCell(cell);
    store.putCell(ready);

    expect(store.getCell(cell.id)).toEqual(ready);
    expect(store.listCells()).toHaveLength(1);
  });
});
