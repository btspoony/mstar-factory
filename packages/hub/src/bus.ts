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
  const queue: BusEvent[] = [];
  let draining = false;

  return {
    // A handler that emits appends and returns, so the active drain still delivers the
    // outer event to every remaining subscriber first.
    emit(event) {
      queue.push(event);
      if (draining) return;
      draining = true;
      try {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
          for (const handler of handlers.get(next.type) ?? []) handler(next);
        }
      } finally {
        draining = false;
        // A throwing handler abandons the rest, as the direct-call version did.
        queue.length = 0;
      }
    },
    on(type, handler) {
      const set = handlers.get(type) ?? new Set();
      handlers.set(type, set);
      set.add(handler as (event: BusEvent) => void);
    },
  };
}
