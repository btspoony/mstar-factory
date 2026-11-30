import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createCell,
  createFactory,
  err,
  factoryId,
  ok,
  type Cell,
  type DomainError,
  type DomainErrorCode,
  type Factory,
  type Result,
} from "@mstar-factory/node";
import { landCell, type LandInput } from "@mstar-factory/node/src/workspace/land.js";
import type { LeaseDb } from "@mstar-factory/node/src/workspace/lease.js";
import type { Bus } from "./bus.js";
import type { Store } from "./store.js";

export interface HubDeps {
  readonly store: Store;
  readonly bus: Bus;
  /** Opened by the caller; the Hub never closes it. */
  readonly db: LeaseDb;
  readonly slotCap: number;
  readonly ttlMs: number;
  /** Absent → cells land without a port lease. */
  readonly portPool?: { readonly base: number; readonly sliceSize: number };
}

export interface ServerHandle {
  readonly port: number;
  close(): Promise<void>;
}

/** The plan's error → status map; every route answers through it. */
const STATUS: Readonly<Record<DomainErrorCode, number>> = {
  NOT_FOUND: 404,
  CHARTER_INVALID: 400,
  INVALID_TRANSITION: 409,
  TAKEOVER_GUARD: 409,
  SLEEP_PRECONDITION: 409,
  LEASE_REFUSED: 409,
  LANDING_FAILED: 409,
  PORT_FAILURE: 502,
};

const MAX_PORT = 65_535;

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function fail(res: ServerResponse, error: DomainError): void {
  json(res, STATUS[error.code], { error });
}

/** The body is JSON or it is refused; an object is the only shape a route reads. */
function readJson(request: IncomingMessage): Promise<Result<Record<string, unknown>>> {
  return new Promise((settle) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("error", (cause) =>
      settle(err("CHARTER_INVALID", "the request body could not be read", { cause: String(cause) })),
    );
    request.on("end", () => {
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        settle(err("CHARTER_INVALID", "the request body is not JSON", {}));
        return;
      }
      if (typeof body === "object" && body !== null) settle(ok(body as Record<string, unknown>));
      else settle(err("CHARTER_INVALID", "the request body must be an object", {}));
    });
  });
}

function stringField(body: Record<string, unknown>, field: string): Result<string> {
  const value = body[field];
  return typeof value === "string"
    ? ok(value)
    : err("CHARTER_INVALID", `${field} must be a string`, { field });
}

function optionalString(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  return typeof value === "string" ? value : undefined;
}

function optionalNumber(body: Record<string, unknown>, field: string): number | undefined {
  const value = body[field];
  return typeof value === "number" ? value : undefined;
}

type Landing = { readonly ok: true; readonly cell: Cell } | { readonly ok: false; readonly error: DomainError };

/**
 * `portPool` is a hint, not a reservation: every candidate is still leased, and the first one the
 * lease store grants wins. A slice refusal unwinds before the worktree, so the next candidate costs
 * only a slot lease round-trip. Any other refusal is the cell's answer.
 */
async function landOnFreeSlice(input: LandInput, pool: HubDeps["portPool"]): Promise<Landing> {
  if (input.basePort !== undefined || pool === undefined) return toLanding(await landCell(input));
  for (let start = pool.base; start + pool.sliceSize - 1 <= MAX_PORT; start += pool.sliceSize) {
    const result = await landCell({ ...input, basePort: start, portCount: pool.sliceSize });
    if (result.ok) return toLanding(result);
    if (result.error.code !== "LEASE_REFUSED" || result.error.details["reason"] !== "waiting_port_slice") {
      return toLanding(result);
    }
  }
  return {
    ok: false,
    error: { code: "LEASE_REFUSED", message: "no free port slice in the pool", details: { reason: "waiting_port_slice" } },
  };
}

function isCell(value: unknown): value is Cell {
  return (
    typeof value === "object" &&
    value !== null &&
    "state" in value &&
    "factoryId" in value &&
    "repoPath" in value
  );
}

/** A segment that cannot name a factory has no entry; `factoryId` would throw, so it is refused here. */
function findFactory(store: Store, raw: string): Factory | undefined {
  try {
    return store.getFactory(factoryId(raw));
  } catch {
    return undefined;
  }
}

function toLanding(result: Awaited<ReturnType<typeof landCell>>): Landing {
  return result.ok ? { ok: true, cell: result.value.cell } : { ok: false, error: result.error };
}

async function handle(deps: HubDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1");
  const segments = pathname.split("/").filter((segment) => segment !== "");
  const method = req.method ?? "GET";

  if (method === "GET" && pathname === "/health") {
    json(res, 200, { ok: true });
    return;
  }

  if (method === "GET" && pathname === "/status") {
    json(res, 200, { factories: deps.store.listFactories(), cells: deps.store.listCells() });
    return;
  }

  if (method === "POST" && segments.length === 1 && segments[0] === "factories") {
    const body = await readJson(req);
    if (!body.ok) return fail(res, body.error);

    const name = stringField(body.value, "name");
    if (!name.ok) return fail(res, name.error);

    const charterPath = optionalString(body.value, "charterPath");
    const created = createFactory({
      name: name.value,
      ...(charterPath === undefined ? {} : { charterPath }),
    });
    if (!created.ok) return fail(res, created.error);

    deps.store.putFactory(created.value);
    deps.bus.emit({ type: "factory.created", factory: created.value });
    json(res, 201, created.value);
    return;
  }

  if (method === "POST" && segments.length === 3 && segments[0] === "factories" && segments[2] === "cells") {
    const body = await readJson(req);
    if (!body.ok) return fail(res, body.error);

    const repo = stringField(body.value, "repo");
    if (!repo.ok) return fail(res, repo.error);
    const charterText = stringField(body.value, "charterText");
    if (!charterText.ok) return fail(res, charterText.error);

    // A path segment can be anything; one that cannot name a factory is simply not found (A-24).
    const raw: string | undefined = segments[1];
    const factory = raw === undefined ? undefined : findFactory(deps.store, raw);
    if (factory === undefined) {
      return fail(res, { code: "NOT_FOUND", message: "factory not found", details: { factoryId: raw } });
    }

    const created = createCell({ factoryId: factory.id, repoPath: repo.value });
    if (!created.ok) return fail(res, created.error);

    const basePort = optionalNumber(body.value, "basePort");
    const portCount = optionalNumber(body.value, "portCount");
    const landed = await landOnFreeSlice(
      {
        db: deps.db,
        cell: created.value,
        charterText: charterText.value,
        slotCap: deps.slotCap,
        ttlMs: deps.ttlMs,
        ...(basePort === undefined ? {} : { basePort }),
        ...(portCount === undefined ? {} : { portCount }),
      },
      deps.portPool,
    );

    if (!landed.ok) {
      // A refusal still answers with the cell's state; a slot refusal never saw the cell land.
      const detail: unknown = landed.error.details["cell"];
      const refused = isCell(detail) ? detail : created.value;
      return fail(res, { ...landed.error, details: { ...landed.error.details, cell: refused } });
    }

    const cell: Cell = landed.cell;
    deps.store.putCell(cell);
    deps.bus.emit({ type: "cell.created", cell });
    json(res, 201, cell);
    return;
  }

  fail(res, { code: "NOT_FOUND", message: "no route matched", details: { path: pathname, method } });
}

/** Rejects with `Error("HUB_PORT_OCCUPIED")` when the port is taken; never retries another port. */
export function startServer(input: { port: number; deps: HubDeps }): Promise<ServerHandle> {
  const { deps } = input;
  const server = createServer((req, res) => {
    handle(deps, req, res).catch((cause: unknown) => {
      // No DomainError code describes a bug in this process; it is not a mapped refusal.
      if (!res.headersSent) json(res, 500, { error: { code: "INTERNAL", message: String(cause), details: {} } });
      else res.destroy();
    });
  });

  return new Promise((settle, reject) => {
    server.once("error", (cause: NodeJS.ErrnoException) => {
      reject(cause.code === "EADDRINUSE" ? new Error("HUB_PORT_OCCUPIED") : cause);
    });
    server.listen(input.port, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      settle({
        port,
        close: () =>
          new Promise((closed) => {
            server.close(() => closed());
            // Keep-alive sockets would otherwise hold the port until the client goes away.
            server.closeAllConnections();
          }),
      });
    });
  });
}
