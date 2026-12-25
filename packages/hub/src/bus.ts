import type { Cell, Factory } from "@mstar-factory/node";
import type { ExternalBrainFrame } from "./external-brain-port.ts";
import type { ForemanAlarm } from "./foreman-alarms.ts";
import type { ForemanEpisodeEvent } from "./foreman-episode.ts";

/** One `hc` worker as the desktop boundary reports it. */
export interface WorkerSnapshot {
  readonly address: string;
  readonly name?: string;
  readonly state: string;
  readonly turn?: number;
  readonly labels: Readonly<Record<string, string>>;
}

type BusEvent =
  | { readonly type: "factory.created"; readonly factory: Factory }
  | { readonly type: "cell.created"; readonly cell: Cell }
  | { readonly type: "foreman.episode"; readonly event: ForemanEpisodeEvent }
  | { readonly type: "foreman.frame"; readonly factoryId: string; readonly frame: ExternalBrainFrame }
  | { readonly type: "foreman.alarm"; readonly alarm: ForemanAlarm }
  | { readonly type: "foreman.worker"; readonly factoryId: string; readonly worker: WorkerSnapshot }
  | {
      readonly type: "foreman.turn";
      readonly factoryId: string;
      readonly status: "completed" | "failed" | "cancelled";
    }
  | {
      readonly type: "hub.inbox";
      readonly eventId: string;
      readonly sessionKey: string;
      readonly tier: "L0" | "L1" | "L2";
      readonly status: string;
    }
  | {
      readonly type: "hub.outbox";
      readonly seq: number;
      readonly cardId: string;
      readonly tier: "L0" | "L1" | "L2";
      readonly status: string;
    }
  | {
      readonly type: "canvas.state";
      readonly factoryId: string;
      readonly nodeKey: string;
      readonly state: string;
      readonly summary?: string;
    };

type BusEventType = BusEvent["type"];

type Handler<T extends BusEventType> = (event: Extract<BusEvent, { type: T }>) => void;

export interface Bus {
  emit(event: BusEvent): void;
  on<T extends BusEventType>(type: T, handler: Handler<T>): void;
  /** Sees every event, whatever its type; `on` subscribers of that type run first. Returns the way to stop delivery. */
  onAny(handler: (event: BusEvent) => void): () => void;
}

/** A subscriber observes the bus; its failure is logged and delivery continues to the rest. */
function notify(handler: (event: BusEvent) => void, event: BusEvent): void {
  try {
    handler(event);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`hub: bus subscriber threw: ${detail}`);
  }
}

/** In-process fan-out: subscribers of one type see every event of that type, in emit order. */
export function createBus(): Bus {
  const handlers = new Map<BusEventType, Set<(event: BusEvent) => void>>();
  const anyHandlers = new Set<(event: BusEvent) => void>();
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
          for (const handler of handlers.get(next.type) ?? []) notify(handler, next);
          for (const handler of anyHandlers) notify(handler, next);
        }
      } finally {
        draining = false;
        // A drain interrupted outside the subscribers leaves no queued work to misdeliver.
        queue.length = 0;
      }
    },
    on(type, handler) {
      const set = handlers.get(type) ?? new Set();
      handlers.set(type, set);
      set.add(handler as (event: BusEvent) => void);
    },
    onAny(handler) {
      anyHandlers.add(handler);
      return () => {
        anyHandlers.delete(handler);
      };
    },
  };
}
