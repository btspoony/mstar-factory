import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProbeReport } from "../../packages/hub/src/env-probe.js";
import { authedRequest, request } from "./fixtures/http.js";
import { cleanupHubs, startHub, type SpawnedHub } from "./fixtures/process.js";
import { makeRepo, type TempRepo } from "./fixtures/repo.js";

interface FactoryBody {
  readonly id: string;
}

interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details: Record<string, unknown>;
  };
}

let hub: SpawnedHub | undefined;
let temp: TempRepo | undefined;

afterEach(async (context) => {
  try {
    // The graceful stop is requested here; `cleanupHubs` owns the bounded wait and the force-kill,
    // so a Hub that ignores SIGTERM is killed, reaped and reported instead of hanging this hook.
    hub?.stop();
    hub = undefined;
    await cleanupHubs(context);
  } finally {
    // The root goes even when the Hub cleanup reports a leak; that error still reaches the test.
    await temp?.cleanup();
    temp = undefined;
  }
});

/** The temp root and a spawned Hub on it; both are removed after the test. */
async function spawn(): Promise<{ readonly hub: SpawnedHub; readonly temp: TempRepo }> {
  const repo = makeRepo();
  // Registered before the await, so a Hub that fails to start leaves no root behind.
  temp = repo;
  const started = await startHub(repo.stateDir);
  hub = started;
  return { hub: started, temp: repo };
}

describe("http", () => {
  it("answers health, status, factories, cells and the request-level refusals", async () => {
    const { hub } = await spawn();
    const base = `http://127.0.0.1:${hub.port}`;
    const token = hub.token;

    expect(await request(base, "GET", "/health")).toEqual({ status: 200, body: { ok: true } });
    expect(await request(base, "GET", "/status")).toEqual({
      status: 200,
      body: { factories: [], cells: [], pending: [] },
    });

    const created = await authedRequest(base, "POST", "/factories", token, { name: "e2e" });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: "e2e", charterPath: null, runState: "running" });
    const factory = created.body as FactoryBody;
    expect(typeof factory.id).toBe("string");

    const notJson = await authedRequest(base, "POST", "/factories", token, "not json");
    const nameless = await authedRequest(base, "POST", "/factories", token, {});
    const relative = await authedRequest(base, "POST", `/factories/${factory.id}/cells`, token, {
      repo: "relative/repo",
      charterText: "# e2e\n",
    });
    const missing = await request(base, "GET", "/nope");

    expect(notJson.status).toBe(400);
    expect(nameless.status).toBe(400);
    expect(relative.status).toBe(400);
    expect(missing.status).toBe(404);

    // Every error is the one body shape; `details` names the field a caller must repair.
    for (const response of [notJson, nameless, relative, missing]) {
      const { error } = response.body as ErrorBody;
      expect(error).toMatchObject({ code: expect.any(String), message: expect.any(String) });
      expect(typeof error.details).toBe("object");
    }

    expect((notJson.body as ErrorBody).error.code).toBe("CHARTER_INVALID");
    expect((nameless.body as ErrorBody).error).toMatchObject({
      code: "CHARTER_INVALID",
      details: { field: "name" },
    });
    expect((relative.body as ErrorBody).error).toMatchObject({
      code: "CHARTER_INVALID",
      message: "repo must be an absolute path",
      details: { field: "repo" },
    });
    expect((missing.body as ErrorBody).error).toMatchObject({
      code: "NOT_FOUND",
      message: "no route matched",
    });
  });

  it("reports the four probes with a verdict that follows them", async () => {
    const { hub } = await spawn();
    const report = await request(`http://127.0.0.1:${hub.port}`, "GET", "/env");
    expect(report.status).toBe(200);

    const body = report.body as ProbeReport;
    expect(body.probes.map((probe) => probe.id)).toEqual(["node", "pnpm", "hc", "dsh"]);
    // CI pins both; the local toolchain the Hub runs on satisfies the same floors.
    expect(body.probes.find((probe) => probe.id === "node")?.status).toBe("pass");
    expect(body.probes.find((probe) => probe.id === "pnpm")?.status).toBe("pass");
    // `dsh` has no verdict yet, so `ok` follows the judged entries alone.
    expect(body.ok).toBe(
      body.probes
        .filter((probe) => probe.required !== null)
        .every((probe) => probe.status === "pass"),
    );
  });

  it("reports every judged probe as not found when PATH is empty", async () => {
    const repo = makeRepo();
    temp = repo;
    const emptyBin = join(repo.root, "empty-bin");
    mkdirSync(emptyBin);
    const started = await startHub(repo.stateDir, { path: emptyBin });
    hub = started;

    const report = await request(`http://127.0.0.1:${started.port}`, "GET", "/env");
    expect(report.status).toBe(200);

    const body = report.body as ProbeReport;
    expect(body.probes).toHaveLength(4);
    expect(body.ok).toBe(false);
    for (const id of ["node", "pnpm", "hc"] as const) {
      expect(body.probes.find((probe) => probe.id === id)).toMatchObject({
        status: "fail",
        found: false,
        reason: { code: "NOT_FOUND" },
      });
    }
    expect(body.probes.find((probe) => probe.id === "dsh")).toMatchObject({
      status: "reported",
      found: false,
    });
  });
});
