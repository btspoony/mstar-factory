import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FactoryId } from "../../packages/node/src/domain/index.js";
import { authedRequest } from "./fixtures/http.js";
import { startHub, type InProcessHub } from "./fixtures/hub.js";
import { listLeases, listMounts, type CellId } from "./fixtures/lease.js";
import { git, makeRepo, type TempRepo } from "./fixtures/repo.js";

interface FactoryBody {
  readonly id: string;
}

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

let hub: InProcessHub | undefined;
let temp: TempRepo | undefined;

afterEach(async () => {
  try {
    await hub?.close();
  } finally {
    // The root goes even when the Hub fails to close; that error still reaches the test.
    hub = undefined;
    await temp?.cleanup();
    temp = undefined;
  }
});

/** A fresh temp root and the in-process Hub on its state dir; both are removed after the test. */
async function setup(options: { readonly slotCap?: number } = {}): Promise<{
  readonly hub: InProcessHub;
  readonly temp: TempRepo;
}> {
  const repo = makeRepo();
  // Registered before the await, so a Hub that fails to start leaves no root behind.
  temp = repo;
  const started = await startHub(repo.stateDir, options);
  hub = started;
  return { hub: started, temp: repo };
}

async function createFactory(hub: InProcessHub): Promise<FactoryBody> {
  const created = await authedRequest(hub.base, "POST", "/factories", hub.token, { name: "e2e" });
  expect(created.status).toBe(201);
  return created.body as FactoryBody;
}

/**
 * The plan's published shapes, spelled out here: expectations must not be produced by the same
 * functions the implementation uses, or a renamed prefix would agree with itself and stay green.
 * `<repo>.worktrees/factory/<fid>/<cid>`, `factory/<fid>/<cid>`, `mstar-factory:<fid>/<cid>`.
 */
function expectedWorktree(repo: string, factoryId: string, cellId: string): string {
  return join(dirname(repo), `${basename(repo)}.worktrees`, "factory", factoryId, cellId);
}

function expectedBranch(factoryId: string, cellId: string): string {
  return `factory/${factoryId}/${cellId}`;
}

function expectedLock(factoryId: string, cellId: string): string {
  return `mstar-factory:${factoryId}/${cellId}`;
}

describe("land/lease", () => {
  it("lands a cell on a real worktree with its charter, lease and mount", async () => {
    const { hub, temp } = await setup();
    const factory = await createFactory(hub);
    const charterText = "# e2e charter\n";

    const landed = await authedRequest(hub.base, "POST", `/factories/${factory.id}/cells`, hub.token, {
      repo: temp.repo,
      charterText,
    });

    expect(landed.status).toBe(201);
    const cell = landed.body as CellBody;
    expect(cell.state).toBe("READY");

    const fid = factory.id as FactoryId;
    const cid = cell.id as CellId;
    const path = expectedWorktree(temp.repo, fid, cid);
    expect(existsSync(path)).toBe(true);

    // Porcelain reports real paths (macOS `/var` → `/private/var`), so the block is matched by that.
    const registration = git(temp.repo, "worktree", "list", "--porcelain")
      .split("\n\n")
      .find((block) => block.split("\n").includes(`worktree ${realpathSync(path)}`));
    // Whole lines: a substring match would accept `…/<cid>-extra` on either line.
    const lines = registration?.split("\n") ?? [];
    expect(lines).toContain(`branch refs/heads/${expectedBranch(fid, cid)}`);
    expect(lines).toContain(`locked ${expectedLock(fid, cid)}`);

    expect(readFileSync(join(path, ".mstar", "runtime", "charter.md"), "utf8")).toBe(charterText);

    const leases = listLeases(hub.db, cid);
    expect(leases.map((lease) => lease.kind)).toEqual(["slot"]);
    expect(leases[0]).toMatchObject({ pid: process.pid, epoch: 1 });
    expect(listMounts(hub.db, temp.repo)).toHaveLength(1);
    // No lockfile is committed, so A-14's `absent` branch skips the install.
    expect(existsSync(join(path, "node_modules"))).toBe(false);
  });

  it("leases the requested port slice alongside the slot", async () => {
    const { hub, temp } = await setup();
    const factory = await createFactory(hub);

    const landed = await authedRequest(hub.base, "POST", `/factories/${factory.id}/cells`, hub.token, {
      repo: temp.repo,
      charterText: "# ported\n",
      basePort: 43_100,
      portCount: 10,
    });

    expect(landed.status).toBe(201);
    const cid = (landed.body as CellBody).id as CellId;
    expect(
      listLeases(hub.db, cid).map(({ kind, basePort, portCount }) => ({ kind, basePort, portCount })),
    ).toEqual([
      { kind: "slot", basePort: null, portCount: null },
      { kind: "port_slice", basePort: 43_100, portCount: 10 },
    ]);
  });

  it("refuses a second cell while the only slot is leased", async () => {
    const { hub, temp } = await setup({ slotCap: 1 });
    const factory = await createFactory(hub);
    const first = await authedRequest(hub.base, "POST", `/factories/${factory.id}/cells`, hub.token, {
      repo: temp.repo,
      charterText: "# one\n",
    });
    expect(first.status).toBe(201);

    const refused = await authedRequest(hub.base, "POST", `/factories/${factory.id}/cells`, hub.token, {
      repo: temp.repo,
      charterText: "# two\n",
    });

    expect(refused.status).toBe(409);
    const { error } = refused.body as ErrorBody;
    expect(error.code).toBe("LEASE_REFUSED");
    expect(error.details["reason"]).toBe("waiting_global_slot");
    // A slot refusal leaves no recovery handle: nothing was created to recover.
    expect(Object.hasOwn(refused.body as object, "landing")).toBe(false);
  });

  it("refuses a repository that does not ignore .mstar/ and unwinds the landing", async () => {
    const { hub, temp } = await setup();
    writeFileSync(join(temp.repo, ".gitignore"), "node_modules/\n");
    git(temp.repo, "add", ".gitignore");
    git(
      temp.repo,
      "-c",
      "user.name=e2e",
      "-c",
      "user.email=e2e@localhost",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "drop the harness ignore",
    );

    const factory = await createFactory(hub);
    const refused = await authedRequest(hub.base, "POST", `/factories/${factory.id}/cells`, hub.token, {
      repo: temp.repo,
      charterText: "# ignored\n",
    });

    expect(refused.status).toBe(409);
    const { error } = refused.body as ErrorBody;
    expect(error.code).toBe("LANDING_FAILED");
    expect(error.details["reason"]).toBe("gitignore_missing_mstar");

    const cell = error.details["cell"] as CellBody;
    const cid = cell.id as CellId;
    expect(existsSync(expectedWorktree(temp.repo, factory.id, cid))).toBe(false);
    expect(listLeases(hub.db, cid)).toEqual([]);
  });
});
