import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { Cell, Factory } from "@mstar-factory/node";
import { openLeaseDb, type LeaseDb } from "@mstar-factory/node/src/workspace/lease.js";
import { worktreePathFor } from "@mstar-factory/node/src/workspace/worktree.js";
import { createBus } from "./bus.js";
import { startServer, type ServerHandle } from "./server.js";
import { createStore } from "./store.js";

const execFileAsync = promisify(execFile);

const repos: string[] = [];
const stateDirs: string[] = [];
const dbs: LeaseDb[] = [];
const servers: ServerHandle[] = [];

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);
  return stdout;
}

/** A real repository with one commit; `ignore` is the `.gitignore` body. */
async function newRepo(ignore = ".mstar/\n"): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "mstar-hub-"));
  repos.push(repo);
  await git(repo, ["init", "-q", "-b", "main"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  await git(repo, ["config", "core.excludesFile", join(tmpdir(), "mstar-no-excludes")]);
  await git(repo, ["config", "core.hooksPath", join(repo, ".git", "no-hooks")]);
  await writeFile(join(repo, ".gitignore"), ignore);
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

async function newDb(): Promise<LeaseDb> {
  const stateDir = await mkdtemp(join(tmpdir(), "mstar-hub-state-"));
  stateDirs.push(stateDir);
  const db = openLeaseDb(stateDir);
  dbs.push(db);
  return db;
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const db of dbs.splice(0)) db.close();
  await Promise.all(stateDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  await Promise.all(
    repos.splice(0).flatMap((repo) => [
      rm(repo, { recursive: true, force: true }),
      rm(`${repo}.worktrees`, { recursive: true, force: true }),
    ]),
  );
});

interface Hub {
  readonly server: ServerHandle;
  readonly base: string;
}

async function startHub(port = 0): Promise<Hub> {
  const server = await startServer({
    port,
    deps: {
      store: createStore(),
      bus: createBus(),
      db: await newDb(),
      slotCap: 3,
      ttlMs: 60_000,
      portPool: { base: 51_000, sliceSize: 10 },
    },
  });
  servers.push(server);
  return { server, base: `http://127.0.0.1:${server.port}` };
}

async function send(
  base: string,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

// The bodies come from our own server; each reader checks the fields it then reads.
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) throw new Error("body is not an object");
  return value as Record<string, unknown>;
}

/** A factory body. The cast is unchecked on purpose: the wire shape is the domain shape. */
function aFactoryBody(value: unknown): Factory {
  const body = record(value);
  if (typeof body["id"] !== "string" || typeof body["name"] !== "string") {
    throw new Error("body is not a factory");
  }
  return body as unknown as Factory;
}

/** A cell body; same unchecked cast as `aFactoryBody`. */
function aCellBody(value: unknown): Cell {
  const body = record(value);
  if (typeof body["id"] !== "string" || typeof body["state"] !== "string") {
    throw new Error("body is not a cell");
  }
  return body as unknown as Cell;
}

function anErrorBody(value: unknown): { code: string; details: Record<string, unknown> } {
  const error = record(record(value)["error"]);
  if (typeof error["code"] !== "string") throw new Error("body is not a domain error");
  return { code: error["code"], details: record(error["details"]) };
}

async function createFactory(base: string): Promise<Factory> {
  const created = await send(base, "POST", "/factories", { name: "factory-1" });
  expect(created.status).toBe(201);
  return aFactoryBody(created.body);
}

async function createCell(
  base: string,
  factoryId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  return send(base, "POST", `/factories/${factoryId}/cells`, body);
}

describe("hub server", () => {
  it("creates a factory and lists it in /status", async () => {
    const { base } = await startHub();

    const factory = await createFactory(base);
    expect(factory.name).toBe("factory-1");
    expect(factory.runState).toBe("running");

    const status = await send(base, "GET", "/status");
    expect(status.status).toBe(200);
    expect(status.body).toEqual({ factories: [factory], cells: [] });
  });

  it("lands a cell on a real worktree and lists it in /status", async () => {
    const { base } = await startHub();
    const repo = await newRepo();
    const factory = await createFactory(base);

    const created = await createCell(base, factory.id, { repo, charterText: "# charter\n" });

    expect(created.status).toBe(201);
    const cell = aCellBody(created.body);
    expect(cell.factoryId).toBe(factory.id);
    expect(cell.state).toBe("READY");
    expect(existsSync(worktreePathFor(repo, factory.id, cell.id))).toBe(true);

    const status = await send(base, "GET", "/status");
    expect(status.body).toEqual({ factories: [factory], cells: [cell] });
  });

  it("refuses a cell for an unknown factory with 404 NOT_FOUND", async () => {
    const { base } = await startHub();

    const refused = await createCell(base, "missing", {
      repo: await newRepo(),
      charterText: "# charter\n",
    });

    expect(refused.status).toBe(404);
    expect(anErrorBody(refused.body).code).toBe("NOT_FOUND");
  });

  it("answers an unknown route with 404", async () => {
    const { base } = await startHub();

    const missing = await send(base, "GET", "/nowhere");

    expect(missing.status).toBe(404);
    expect(anErrorBody(missing.body).code).toBe("NOT_FOUND");
  });

  it("reports a repository that does not ignore .mstar/ as 409 LANDING_FAILED", async () => {
    const { base } = await startHub();
    const repo = await newRepo("node_modules/\n");
    const factory = await createFactory(base);

    const refused = await createCell(base, factory.id, { repo, charterText: "# charter\n" });

    expect(refused.status).toBe(409);
    const error = anErrorBody(refused.body);
    expect(error.code).toBe("LANDING_FAILED");
    expect(aCellBody(error.details["cell"]).state).toBe("CELL_SETUP_FAILED");
  });

  it("reports a taken port slice as 409 LEASE_REFUSED with the queued cell", async () => {
    const { base } = await startHub();
    const repo = await newRepo();
    const factory = await createFactory(base);
    const first = await createCell(base, factory.id, { repo, charterText: "# charter\n" });
    expect(first.status).toBe(201);

    const refused = await createCell(base, factory.id, {
      repo,
      charterText: "# charter\n",
      basePort: 51_000,
      portCount: 10,
    });

    expect(refused.status).toBe(409);
    const error = anErrorBody(refused.body);
    expect(error.code).toBe("LEASE_REFUSED");
    expect(aCellBody(error.details["cell"]).state).toBe("QUEUED");
  });

  it("answers /health", async () => {
    const { base } = await startHub();

    const health = await send(base, "GET", "/health");

    expect(health.status).toBe(200);
    expect(health.body).toEqual({ ok: true });
  });

  it("binds 127.0.0.1 only", async () => {
    const { server } = await startHub();

    const refusal = await new Promise<string>((settle) => {
      const socket = connect({ port: server.port, host: "::1" });
      socket.once("connect", () => {
        socket.destroy();
        settle("connected");
      });
      socket.once("error", (cause: NodeJS.ErrnoException) => settle(cause.code ?? "error"));
    });

    expect(refusal).toBe("ECONNREFUSED");
  });

  it("rejects a second server on the same port with HUB_PORT_OCCUPIED", async () => {
    const { server, base } = await startHub();

    await expect(
      startServer({
        port: server.port,
        deps: { store: createStore(), bus: createBus(), db: await newDb(), slotCap: 3, ttlMs: 60_000 },
      }),
    ).rejects.toThrow("HUB_PORT_OCCUPIED");

    // The refused start never displaced the running server.
    expect((await send(base, "GET", "/health")).status).toBe(200);
  });

  it("keeps the worktree on disk when the server closes", async () => {
    const { server, base } = await startHub();
    const repo = await newRepo();
    const factory = await createFactory(base);
    const created = await createCell(base, factory.id, { repo, charterText: "# charter\n" });
    const cell = aCellBody(created.body);

    await server.close();

    expect(existsSync(worktreePathFor(repo, factory.id, cell.id))).toBe(true);
  });
});
