import { afterEach, describe, expect, it } from "vitest";
import { request, slowPost, type Response } from "./fixtures/http.js";
import { cleanupHubs, startHub, type SpawnedHub } from "./fixtures/process.js";
import { makeRepo, type TempRepo } from "./fixtures/repo.js";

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
  // Every Hub here is stopped explicitly; one still running is a leak `cleanupHubs` reports.
  if (hub !== undefined) {
    hub.stop("SIGKILL");
    await hub.exited;
    hub = undefined;
  }
  await cleanupHubs(context);
  await temp?.cleanup();
  temp = undefined;
});

/** A fresh temp root and the spawned Hub on it; both are gone after the test. */
async function spawn(): Promise<SpawnedHub> {
  const repo = makeRepo();
  temp = repo;
  const started = await startHub(repo.stateDir);
  hub = started;
  return started;
}

/** A stopped Hub refuses the next request; `node:http` surfaces that as its own error code. */
async function refused(base: string): Promise<void> {
  await expect(request(base, "GET", "/health")).rejects.toMatchObject({ code: "ECONNREFUSED" });
}

/**
 * The signal reaches the child's event loop asynchronously, so a probe sent right after `kill()`
 * can still be answered by a Hub that has not started draining. Poll the drain state itself.
 */
async function untilDraining(base: string): Promise<Response> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    const response = await request(base, "GET", "/health");
    if (response.status === 503) return response;
    if (Date.now() > deadline) throw new Error(`hub still answers ${response.status} after SIGTERM`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("shutdown", () => {
  it("exits 0 on an idle SIGTERM and refuses the next request", async () => {
    const hub = await spawn();
    const base = `http://127.0.0.1:${hub.port}`;
    expect(await request(base, "GET", "/health")).toEqual({ status: 200, body: { ok: true } });

    hub.stop("SIGTERM");

    expect(await hub.exited).toEqual({ code: 0, signal: null });
    await refused(base);
  });

  it("drains an in-flight request: refuses new work with 503, finishes the accepted one, exits 0", async () => {
    const hub = await spawn();
    const base = `http://127.0.0.1:${hub.port}`;

    const post = slowPost(base, "/factories", '{"name":"e2e"');
    await post.received;
    hub.stop("SIGTERM");

    // Draining, not gone: the listener answers, but refuses to start new work.
    const draining = await untilDraining(base);
    expect((draining.body as ErrorBody).error.code).toBe("SHUTTING_DOWN");

    post.end("}");
    const landed = await post.response;
    expect(landed.status).toBe(201);
    expect(landed.body).toMatchObject({ name: "e2e", charterPath: null, runState: "running" });

    expect(await hub.exited).toEqual({ code: 0, signal: null });
    await refused(base);
  });

  it("forces a stuck drain on a second SIGTERM: resets the socket, still exits 0", async () => {
    const hub = await spawn();
    const base = `http://127.0.0.1:${hub.port}`;

    const post = slowPost(base, "/factories", '{"name":"e2e"');
    await post.received;
    hub.stop("SIGTERM");
    hub.stop("SIGTERM");

    await expect(post.response).rejects.toMatchObject({ code: "ECONNRESET" });
    // A forced stop that completes is a success.
    expect(await hub.exited).toEqual({ code: 0, signal: null });
    await refused(base);
  });
});
