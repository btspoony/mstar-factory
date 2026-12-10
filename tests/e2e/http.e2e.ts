import { afterEach, describe, expect, it } from "vitest";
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
      body: { factories: [], cells: [], pending: [], active: { cells: 0, pending: 0, episodes: 0 } },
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
});
