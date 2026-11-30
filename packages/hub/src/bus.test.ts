import { describe, expect, it } from "vitest";
import {
  createCell,
  createFactory,
  type Cell,
  type Factory,
  type Result,
} from "@mstar-factory/node";
import { createBus } from "./bus.js";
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
