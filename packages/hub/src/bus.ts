import type { Cell, Factory } from "@mstar-factory/node";

export type BusEvent =
  | { readonly type: "factory.created"; readonly factory: Factory }
  | { readonly type: "cell.created"; readonly cell: Cell };

export type BusEventType = BusEvent["type"];

type Handler<T extends BusEventType> = (event: Extract<BusEvent, { type: T }>) => void;

export interface Bus {
  emit(event: BusEvent): void;
  on<T extends BusEventType>(type: T, handler: Handler<T>): void;
}

/** In-process fan-out: subscribers of one type see every event of that type, in emit order. */
export function createBus(): Bus {
  const handlers = new Map<BusEventType, Set<(event: BusEvent) => void>>();

  return {
    emit(event) {
      for (const handler of handlers.get(event.type) ?? []) handler(event);
    },
    on(type, handler) {
      const set = handlers.get(type) ?? new Set();
      handlers.set(type, set);
      set.add(handler as (event: BusEvent) => void);
    },
  };
}
