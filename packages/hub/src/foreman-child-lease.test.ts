import { describe, expect, it } from "vitest";
import { createChildLease, type ChildLease, type ChildLeaseHold } from "./foreman-child-lease.ts";

/** A hold is always granted here: the test asks for one while the lease is free. */
async function acquired(lease: ChildLease): Promise<ChildLeaseHold> {
  const hold = await lease.acquire();
  if (hold === null) throw new Error("expected a hold");
  return hold;
}

describe("foreman child lease", () => {
  it("resolves one hold at a time in arrival order", async () => {
    const lease = createChildLease();
    const granted: string[] = [];
    let third: ChildLeaseHold | null | undefined;
    const first = await acquired(lease);
    const second = lease.acquire().then((hold) => {
      granted.push("second");
      return hold;
    });
    const last = lease.acquire().then((hold) => {
      granted.push("third");
      third = hold;
      return hold;
    });

    await Promise.resolve();
    expect(granted).toEqual([]);

    first.release("gone");
    const next = await second;
    await Promise.resolve();
    expect(granted).toEqual(["second"]);
    expect(third).toBeUndefined();

    next?.release("gone");
    await last;
    expect(granted).toEqual(["second", "third"]);
    third?.release("gone");
  });

  it("hands the lease to the next holder on a gone release", async () => {
    const lease = createChildLease();
    const first = await acquired(lease);
    const handed = lease.acquire();
    first.release("gone");

    const second = await handed;
    expect(second).not.toBeNull();
    expect(lease.latched).toBe(false);

    second?.release("gone");
    expect(await lease.acquire()).not.toBeNull();
  });

  it("latches on an alive or unverified release and resolves later acquires to null", async () => {
    for (const state of ["alive", "unverified"] as const) {
      const lease = createChildLease();
      const held = await acquired(lease);
      const queued = lease.acquire();
      held.release(state);

      expect(lease.latched).toBe(true);
      expect(await queued).toBeNull();
      expect(await lease.acquire()).toBeNull();
    }
  });

  it("stop resolves pending acquires with null", async () => {
    const lease = createChildLease();
    const held = await acquired(lease);
    const queued = lease.acquire();
    lease.stop();

    expect(await queued).toBeNull();
    expect(await lease.acquire()).toBeNull();

    // A hold in use is released by its holder and hands the slot to nobody.
    held.release("gone");
    expect(lease.latched).toBe(false);
    expect(await lease.acquire()).toBeNull();
  });

  it("ignores a second release", async () => {
    const lease = createChildLease();
    const first = await acquired(lease);
    const handed = lease.acquire();
    first.release("gone");
    first.release("alive");

    expect(await handed).not.toBeNull();
    expect(lease.latched).toBe(false);
  });

  it("takes a free lease at once and answers null while another holder has it", async () => {
    const lease = createChildLease();
    const first = lease.tryAcquire();
    expect(first).not.toBeNull();
    expect(lease.tryAcquire()).toBeNull();

    first?.release("gone");
    expect(lease.tryAcquire()).not.toBeNull();
  });
});
