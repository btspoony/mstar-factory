import {
  readFactories,
  writeFactory,
  type Cell,
  type CellId,
  type Factory,
  type FactoryId,
  type LeaseDb,
} from "@mstar-factory/node";

export interface Store {
  putFactory(factory: Factory): void;
  getFactory(id: FactoryId): Factory | undefined;
  listFactories(): Factory[];
  putCell(cell: Cell): void;
  getCell(id: CellId): Cell | undefined;
  listCells(): Cell[];
}

/**
 * `db` makes factories durable: the registry hydrates the map once at construction and every
 * publish writes it before the map, so a restart answers with the factory it was given. Without
 * `db` the store is in-memory, which is all a route test needs.
 */
export function createStore(db?: LeaseDb): Store {
  const factories = new Map<FactoryId, Factory>();
  for (const factory of db === undefined ? [] : readFactories(db)) factories.set(factory.id, factory);
  const cells = new Map<CellId, Cell>();

  return {
    putFactory: (factory) => {
      if (db !== undefined) writeFactory(db, factory);
      factories.set(factory.id, factory);
    },
    getFactory: (id) => factories.get(id),
    listFactories: () => [...factories.values()],
    putCell: (cell) => void cells.set(cell.id, cell),
    getCell: (id) => cells.get(id),
    listCells: () => [...cells.values()],
  };
}
