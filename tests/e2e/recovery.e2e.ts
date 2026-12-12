import { existsSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { Factory, FactoryId } from "../../packages/node/src/domain/index.js";
import { worktreePathFor } from "../../packages/node/src/workspace/worktree.js";
import { openStore } from "../../packages/node/src/workspace/store-runtime.js";
import { authedRequest, request } from "./fixtures/http.js";
import {
  expireAllLeases,
  listLeases,
  openLeaseDb,
  type CellId,
  type LeaseDb,
} from "./fixtures/lease.js";
import { cleanupHubs, startHub } from "./fixtures/process.js";
import { makeRepo, type TempRepo } from "./fixtures/repo.js";

interface CellBody {
  readonly id: string;
  readonly state: string;
}

interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details: Record<string, unknown>;
  };
}

let temp: TempRepo | undefined;
let db: LeaseDb | undefined;

afterEach(async (context) => {
  // Each scenario stops every Hub it starts; one still running is a leak `cleanupHubs` reports.
  try {
    await cleanupHubs(context);
  } finally {
    db?.close();
    db = undefined;
    await temp?.cleanup();
    temp = undefined;
  }
});

async function createFactory(base: string, token: string): Promise<Factory> {
  const created = await authedRequest(base, "POST", "/factories", token, { name: "e2e" });
  expect(created.status).toBe(201);
  return created.body as Factory;
}

describe("recovery", () => {
  it("keeps a dead hub's leases live until they expire, then lands again with a higher epoch", async () => {
    const repo = makeRepo();
    temp = repo;

    const a = await startHub(repo.stateDir);
    const baseA = `http://127.0.0.1:${a.port}`;
    const factory = await createFactory(baseA, a.token);

    const cells: CellBody[] = [];
    // The entry's `slotCap` is 4: four cells fill the slots exactly.
    for (let index = 0; index < 4; index += 1) {
      const landed = await authedRequest(baseA, "POST", `/factories/${factory.id}/cells`, a.token, {
        repo: repo.repo,
        charterText: `# cell ${index}\n`,
      });
      expect(landed.status).toBe(201);
      cells.push(landed.body as CellBody);
    }

    a.stop("SIGKILL");
    expect(await a.exited).toEqual({ code: null, signal: "SIGKILL" });

    // Killing the process reclaims nothing: the worktrees stay on disk.
    const fid = factory.id as FactoryId;
    for (const cell of cells) {
      expect(existsSync(worktreePathFor(repo.repo, fid, cell.id as CellId))).toBe(true);
    }

    // A lease is judged by its TTL, never by a pid: the dead hub's rows are still live.
    const leasesDb = await openLeaseDb(repo.stateDir, openStore);
    db = leasesDb;
    const leases = cells.flatMap((cell) => listLeases(leasesDb, cell.id as CellId));
    expect(leases).toHaveLength(4);
    expect(leases.every((lease) => lease.kind === "slot")).toBe(true);
    const now = Date.now();
    for (const lease of leases) {
      expect(lease.pid).toBe(a.pid);
      expect(Date.parse(lease.expiresAt)).toBeGreaterThan(now);
    }
    const epochs = leases.map((lease) => lease.epoch);

    const b = await startHub(repo.stateDir);
    const baseB = `http://127.0.0.1:${b.port}`;

    // The registry is durable: a restart answers with the factory published before the kill,
    // while cells and pending stay in memory.
    expect(await request(baseB, "GET", "/status")).toEqual({
      status: 200,
      body: { factories: [factory], cells: [], pending: [], active: { cells: 0, pending: 0, episodes: 0 } },
    });

    // Recovery lands in that same factory; the surviving Hub publishes no second one.
    const landing = { repo: repo.repo, charterText: "# recovered\n" };
    const refused = await authedRequest(
      baseB,
      "POST",
      `/factories/${factory.id}/cells`,
      b.token,
      landing,
    );
    expect(refused.status).toBe(409);
    const { error } = refused.body as ErrorBody;
    expect(error.code).toBe("LEASE_REFUSED");
    // The dead hub's leases still hold every slot until their deadline passes.
    expect(error.details["reason"]).toBe("waiting_global_slot");

    expireAllLeases(leasesDb);
    const relanded = await authedRequest(
      baseB,
      "POST",
      `/factories/${factory.id}/cells`,
      b.token,
      landing,
    );
    expect(relanded.status).toBe(201);
    const recovered = relanded.body as CellBody;
    expect(recovered.state).toBe("READY");

    const fresh = listLeases(leasesDb, recovered.id as CellId);
    expect(fresh.map((lease) => lease.kind)).toEqual(["slot"]);
    // The epoch is monotonic across the restart: the new lease never reuses a dead one's value.
    expect(fresh[0]?.epoch).toBeGreaterThan(Math.max(...epochs));

    // B is the last Hub: stopped here, so the leak checker has nothing to kill and report.
    b.stop("SIGTERM");
    expect(await b.exited).toEqual({ code: 0, signal: null });
  });
});
