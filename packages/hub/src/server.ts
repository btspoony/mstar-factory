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
import { landCell, type LandInput, type LandResult } from "@mstar-factory/node/src/workspace/land.js";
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

/**
 * A refusal this process raises itself. These carry no `DomainErrorCode` because no domain rule
 * produced them (malformed request, shutdown, a bug), so the map above does not apply.
 */
function reject(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  details: Record<string, unknown> = {},
): void {
  json(res, status, { error: { code, message, details } });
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

/** A port slice is both fields or neither; a present-but-invalid or lone field is never coerced. */
type PortInput =
  | { readonly kind: "absent" }
  | { readonly kind: "explicit"; readonly basePort: number; readonly portCount: number }
  | { readonly kind: "invalid"; readonly field: string };

function portInput(body: Record<string, unknown>): PortInput {
  const basePort: unknown = body["basePort"];
  const portCount: unknown = body["portCount"];
  if (basePort === undefined && portCount === undefined) return { kind: "absent" };
  // `NaN` and `Infinity` are numbers; only an integer can name a port.
  if (typeof basePort !== "number" || !Number.isInteger(basePort)) {
    return { kind: "invalid", field: "basePort" };
  }
  if (typeof portCount !== "number" || !Number.isInteger(portCount)) {
    return { kind: "invalid", field: "portCount" };
  }
  return { kind: "explicit", basePort, portCount };
}

type Landing =
  | { readonly ok: true; readonly cell: Cell }
  | { readonly ok: false; readonly error: DomainError; readonly incomplete?: string };

/**
 * `landCell` keeps a `failedLanding` handle only for its caller; the Hub drops it, so the refusal
 * must say whether rollback finished. `details.cleanup` is set exactly when it did not, and
 * `details.rollback` names what could not be undone.
 */
function toLanding(result: LandResult): Landing {
  if (result.ok) return { ok: true, cell: result.value.cell };
  const rollback = result.error.details["rollback"];
  const incomplete =
    result.error.details["cleanup"] !== undefined && typeof rollback === "string" ? rollback : undefined;
  return incomplete === undefined
    ? { ok: false, error: result.error }
    : { ok: false, error: result.error, incomplete };
}

/**
 * `portPool` is a hint, not a reservation: every candidate is still leased, and the first one the
 * lease store grants wins. A slice refusal unwinds before the worktree, so the next candidate costs
 * only a slot lease round-trip. Any other refusal — and any slice refusal whose rollback could not
 * finish — is the cell's answer: another slice would strand the first one's reservations.
 */
async function landOnFreeSlice(input: LandInput, pool: HubDeps["portPool"]): Promise<Landing> {
  if (input.basePort !== undefined || pool === undefined) return toLanding(await landCell(input));
  for (let start = pool.base; start + pool.sliceSize - 1 <= MAX_PORT; start += pool.sliceSize) {
    const landed = toLanding(await landCell({ ...input, basePort: start, portCount: pool.sliceSize }));
    if (landed.ok) return landed;
    const sliceTaken =
      landed.error.code === "LEASE_REFUSED" &&
      landed.error.details["reason"] === "waiting_port_slice";
    if (!sliceTaken || landed.incomplete !== undefined) return landed;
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

/**
 * A refused landing answers with the cell's state and, when rollback could not finish, with
 * `landing: { retryable, residue }`. The domain's own `details.cleanup.retry` hint names an
 * in-process handle the Hub drops, so it is not passed on — this is the reachable fact instead.
 */
function failLanding(res: ServerResponse, landed: Extract<Landing, { ok: false }>, fallback: Cell): void {
  const detail: unknown = landed.error.details["cell"];
  const details: Record<string, unknown> = {
    ...landed.error.details,
    cell: isCell(detail) ? detail : fallback,
  };
  delete details["cleanup"];
  const incomplete = landed.incomplete;
  json(res, STATUS[landed.error.code], {
    error: { ...landed.error, details },
    ...(incomplete === undefined ? {} : { landing: { retryable: true, residue: incomplete } }),
  });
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

    const ports = portInput(body.value);
    if (ports.kind === "invalid") {
      return reject(res, 400, "INVALID_INPUT", `${ports.field} must be an integer port`, {
        field: ports.field,
      });
    }

    // A path segment can be anything; one that cannot name a factory is simply not found (A-24).
    const raw: string | undefined = segments[1];
    const factory = raw === undefined ? undefined : findFactory(deps.store, raw);
    if (factory === undefined) {
      return fail(res, { code: "NOT_FOUND", message: "factory not found", details: { factoryId: raw } });
    }

    const created = createCell({ factoryId: factory.id, repoPath: repo.value });
    if (!created.ok) return fail(res, created.error);

    const landed = await landOnFreeSlice(
      {
        db: deps.db,
        cell: created.value,
        charterText: charterText.value,
        slotCap: deps.slotCap,
        ttlMs: deps.ttlMs,
        ...(ports.kind === "explicit" ? { basePort: ports.basePort, portCount: ports.portCount } : {}),
      },
      deps.portPool,
    );

    if (!landed.ok) return failLanding(res, landed, created.value);

    deps.store.putCell(landed.cell);
    deps.bus.emit({ type: "cell.created", cell: landed.cell });
    json(res, 201, landed.cell);
    return;
  }

  fail(res, { code: "NOT_FOUND", message: "no route matched", details: { path: pathname, method } });
}

/** Rejects with `Error("HUB_PORT_OCCUPIED")` when the port is taken; never retries another port. */
export function startServer(input: { port: number; deps: HubDeps }): Promise<ServerHandle> {
  const { deps } = input;
  const inflight = new Set<Promise<void>>();
  let closing = false;

  const server = createServer((req, res) => {
    // Past this point a request may still be pipelined onto an open connection; it must not
    // start work the drain below would miss.
    if (closing) {
      reject(res, 503, "SHUTTING_DOWN", "the hub is shutting down", {});
      return;
    }
    const work = handle(deps, req, res).catch((cause: unknown) => {
      // No DomainError code describes a bug in this process; it is not a mapped refusal.
      if (!res.headersSent) reject(res, 500, "INTERNAL", String(cause), {});
      else res.destroy();
    });
    inflight.add(work);
    void work.then(() => inflight.delete(work));
  });

  return new Promise((settle, rejectStart) => {
    server.once("error", (cause: NodeJS.ErrnoException) => {
      rejectStart(cause.code === "EADDRINUSE" ? new Error("HUB_PORT_OCCUPIED") : cause);
    });
    server.listen(input.port, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      settle({
        port,
        close: async () => {
          closing = true;
          // Stop accepting, and drop keep-alive sockets that hold no request: nothing new starts.
          const closed = new Promise<void>((resolve) => server.close(() => resolve()));
          server.closeIdleConnections();
          // Accepted requests finish — including any landing they are still running — before the
          // handle resolves, so a caller may close its LeaseDb afterwards without stranding work.
          await Promise.all(inflight);
          server.closeAllConnections();
          await closed;
        },
      });
    });
  });
}
