import type { Cell, CellId, Factory, FactoryId } from "@mstar-factory/node";

export interface Store {
  putFactory(factory: Factory): void;
  getFactory(id: FactoryId): Factory | undefined;
  listFactories(): Factory[];
  putCell(cell: Cell): void;
  getCell(id: CellId): Cell | undefined;
  listCells(): Cell[];
}

/** In-memory registry; `GET /status` reads it and a restart starts empty until the DB backs it. */
export function createStore(): Store {
  const factories = new Map<FactoryId, Factory>();
  const cells = new Map<CellId, Cell>();

  return {
    putFactory: (factory) => void factories.set(factory.id, factory),
    getFactory: (id) => factories.get(id),
    listFactories: () => [...factories.values()],
    putCell: (cell) => void cells.set(cell.id, cell),
    getCell: (id) => cells.get(id),
    listCells: () => [...cells.values()],
  };
}
