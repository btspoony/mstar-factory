/**
 * The one owner of the factory's single turn-capable `dsh` child: a hold is granted to one caller
 * at a time, in arrival order, and a tree that cannot be proven gone ends the lease for good.
 */
import type { TreeState } from "./dsh/process.ts";

export interface ChildLeaseHold {
  /** `gone` hands the lease to the next holder; `alive` or `unverified` latches it. A second call is ignored. */
  release(state: TreeState): void;
}

export interface ChildLease {
  /** Resolves the next hold in arrival order, or `null` at once while latched or after `stop`. */
  acquire(): Promise<ChildLeaseHold | null>;
  /**
   * The same grant without the microtask hop: a hold at once while free, `null` while another
   * holder has it, while latched or after `stop`. A caller that must start its child in the
   * current tick takes first and waits through `acquire` only on `null`.
   */
  tryAcquire(): ChildLeaseHold | null;
  readonly latched: boolean;
  /**
   * Latches the lease without taking a hold: a survivor proved elsewhere that no later holder may
   * start a second child, whoever holds the slot at that moment.
   */
  latch(): void;
  /** Resolves every pending `acquire` with `null`; a hold in use is released by its holder. */
  stop(): void;
}

/** The one owner of the factory's single turn-capable `dsh` child; both holders go through it. */
export function createChildLease(): ChildLease {
  /** Acquires waiting for the current hold to end, in arrival order. */
  const waiting: ((hold: ChildLeaseHold | null) => void)[] = [];
  let held = false;
  let latched = false;
  let stopped = false;

  const hold = (): ChildLeaseHold => {
    let released = false;
    return {
      release(state: TreeState): void {
        if (released) return;
        released = true;
        held = false;
        if (state !== "gone") {
          latched = true;
          for (const pending of waiting.splice(0)) pending(null);
          return;
        }
        const next = waiting.shift();
        if (next === undefined) return;
        held = true;
        next(hold());
      },
    };
  };

  /** A hold at once while free; `null` while another holder has it, while latched or after `stop`. */
  const grant = (): ChildLeaseHold | null => {
    if (latched || stopped || held) return null;
    held = true;
    return hold();
  };

  return {
    acquire(): Promise<ChildLeaseHold | null> {
      const immediate = grant();
      if (immediate !== null) return Promise.resolve(immediate);
      if (latched || stopped) return Promise.resolve(null);
      return new Promise((resolve) => waiting.push(resolve));
    },
    tryAcquire: grant,
    get latched(): boolean {
      return latched;
    },
    latch(): void {
      latched = true;
      for (const pending of waiting.splice(0)) pending(null);
    },
    stop(): void {
      stopped = true;
      for (const pending of waiting.splice(0)) pending(null);
    },
  };
}
