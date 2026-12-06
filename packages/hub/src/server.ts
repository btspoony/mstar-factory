import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isAbsolute } from "node:path";
import {
  createCell,
  createFactory,
  err,
  factoryId,
  landCell,
  listArchiveEntries,
  MAX_ALARM_READ_LIMIT,
  ok,
  type AlarmPage,
  type AlarmProjection,
  type Cell,
  type DomainError,
  type DomainErrorCode,
  type Factory,
  type FactoryId,
  type FailedLanding,
  type LandInput,
  type LandResult,
  type LeaseDb,
  type Result,
} from "@mstar-factory/node";
import { authorize } from "./auth.ts";
import type { Bus } from "./bus.ts";
import { redact } from "./dsh/redact.ts";
import { probeEnvironmentAsync, type ProbeReport } from "./env-probe.ts";
import type { ForemanEpisodeService } from "./foreman-episode.ts";
import {
  projectConversation,
  type ConversationSnapshot,
} from "./foreman-conversation.ts";
import { projectTimeline } from "./foreman-timeline.ts";
import { isAttemptId, type SigninService } from "./signin.ts";
import type { Store } from "./store.ts";
import { attachWebSocket } from "./ws.ts";

export interface HubDeps {
  readonly store: Store;
  readonly bus: Bus;
  /** The bearer every mutating route requires; the Hub writes it to `hub.token` at start. */
  readonly token: string;
  /** Opened by the caller; the Hub never closes it. */
  readonly db: LeaseDb;
  readonly slotCap: number;
  readonly ttlMs: number;
  /** Absent → cells land without a port lease. */
  readonly portPool?: { readonly base: number; readonly sliceSize: number };
  /**
   * Test seam: awaited after admission and before the landing runs, so a fixture can hold a
   * request in flight. Never set in production.
   */
  readonly beforeLand?: () => Promise<void>;
  /**
   * Test seam: the toolchain probe behind `GET /env`. Defaults to the real, non-blocking one;
   * the synchronous `probeEnvironment` fits too, because the route awaits either.
   */
  readonly probeEnv?: () => ProbeReport | Promise<ProbeReport>;
  /** How long `close()` waits for buffered responses before resetting their sockets. */
  readonly closeDrainTimeoutMs?: number;
  /** Test seams: the WebSocket fan-out bound and the close-to-termination grace. */
  readonly maxBufferedBytes?: number;
  readonly closeGraceMs?: number;
  /**
   * Absent under `pnpm dev`: `POST /signin` answers `SIGNIN_UNAVAILABLE`, and a read or a cancel
   * reports that no attempt exists.
   */
  readonly signin?: SigninService;
  /** Absent when no managed runtime was handed over: a landing succeeds without waking an episode. */
  readonly episodes?: ForemanEpisodeService;
  /**
   * The operator alarm surface over the factory notepads. Absent under `pnpm dev`: the read and
   * acknowledgement routes then answer `ALARMS_UNAVAILABLE` instead of inventing state.
   */
  readonly alarms?: AlarmAccess;
  /**
   * The Hub startup `MSTAR_OPERATOR_ID`, already validated. Absent when missing or invalid, which
   * refuses acknowledgement; it is never read from a request or forwarded to dsh/MCP/model.
   */
  readonly operatorId?: string;
}

/**
 * The Hub's only alarm capability: reads and acknowledgements inside one factory's own notepad.
 * There is no create route and no model-visible tool; the factory-tools core writes alarms.
 */
export interface AlarmAccess {
  list(
    factoryId: FactoryId,
    options?: { readonly limit?: number; readonly after?: { readonly createdAt: string; readonly alarmId: string } },
  ): Result<AlarmPage>;
  acknowledge(
    factoryId: FactoryId,
    input: { readonly alarmId: string; readonly operatorId: string },
  ): Result<AlarmProjection>;
  /** The attempt's durable `CARRIER_UNAVAILABLE` alarm, or null; absent when no lookup exists. */
  findCarrier?(factoryId: FactoryId, attemptId: string): Result<AlarmProjection | null>;
}

export interface ServerHandle {
  readonly port: number;
  /** The address the listener actually bound (`127.0.0.1` by construction). */
  readonly address: string;
  /**
   * Graceful stop: refuses with `HUB_PENDING_LANDINGS` while a recovery handle stands, closes
   * every WebSocket client with `1001` and waits for them, and waits for buffered responses up to
   * `CLOSE_DRAIN_TIMEOUT_MS`. `force` skips both waits and terminates clients and sockets — the
   * only way to stop a Hub whose pending landing will never be recovered. A completed stop also
   * disposes the WebSocket bus subscription; a refused one keeps it, and its clients, alive.
   */
  close(force?: boolean): Promise<void>;
}

/** The plan's error → status map; every error response goes through it. */
const STATUS: Readonly<Record<DomainErrorCode, number>> = {
  NOT_FOUND: 404,
  CHARTER_INVALID: 400,
  INVALID_TRANSITION: 409,
  TAKEOVER_GUARD: 409,
  SLEEP_PRECONDITION: 409,
  INTENT_INVALID: 400,
  INTENT_IDEMPOTENCY_CONFLICT: 409,
  DEADLINE_EXPIRED: 409,
  CLAIM_LOST: 409,
  ALARM_INVALID: 400,
  ALARM_IDENTITY_CONFLICT: 409,
  LEASE_REFUSED: 409,
  LANDING_FAILED: 409,
  PORT_FAILURE: 502,
  FACTORY_ROOT_UNSAFE: 400,
  FACTORY_NOTEPAD_OPEN_FAILED: 500,
  FACTORY_NOTEPAD_UNAVAILABLE: 500,
  FACTORY_REGISTRY_UNAVAILABLE: 500,
};

const MAX_PORT = 65_535;

/** A peer still not reading a buffered response after this has already lost it; stop waiting. */
const CLOSE_DRAIN_TIMEOUT_MS = 5_000;

/** Refusals this process raises itself (shutdown, a bug). No domain rule produced them. */
const OWN_STATUS = { shutdown: 503, internal: 500 } as const;

/** Fixed text: a refusal never echoes the presented header or says which half failed. */
const AUTH_MESSAGE = {
  ORIGIN_REFUSED: "origin not allowed",
  UNAUTHORIZED: "missing or invalid bearer token",
} as const;

/** A landing whose rollback could not finish, and the domain's handle that can still finish it. */
interface PendingLanding {
  readonly factoryId: string;
  readonly cellId: string;
  /** The step the latest rollback attempt stopped on; a retry advances it. */
  residue: string;
  readonly cell: Cell;
  retry(): Promise<Result<void>>;
}

/** The rollback step a failure names, in the same words the landing's own failure used. */
function residueOf(error: DomainError): string {
  return String(error.details["failure"] ?? error.details["rollback"] ?? "cleanup incomplete");
}

function pendingKey(factoryIdValue: string, cellIdValue: string): string {
  return `${factoryIdValue}/${cellIdValue}`;
}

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

function reject(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  details: Record<string, unknown> = {},
): void {
  json(res, status, { error: { code, message, details } });
}

/** A charter travels inline; anything past this is a mistake, not a document. */
const MAX_BODY_BYTES = 1024 * 1024;

/** The body is JSON or it is refused; an object is the only shape a route reads. */
function readJson(request: IncomingMessage): Promise<Result<Record<string, unknown>>> {
  return new Promise((settle) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        // Cap before parsing: an unbounded buffer is an OOM kill, which also strands pending
        // handles. The rest of the body is discarded so the refusal itself can still be written.
        chunks.length = 0;
        settle(err("CHARTER_INVALID", "the request body is too large", { limit: MAX_BODY_BYTES }));
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.on("error", (cause) =>
      settle(err("CHARTER_INVALID", "the request body could not be read", { cause: String(cause) })),
    );
    // Aborted, timed out, or destroyed past the cap: settle, so a stalled client never pins close().
    request.on("close", () =>
      settle(err("CHARTER_INVALID", "the request body was not received", {})),
    );
    request.on("end", () => {
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        settle(err("CHARTER_INVALID", "the request body is not JSON", {}));
        return;
      }
      if (typeof body === "object" && body !== null && !Array.isArray(body)) {
        settle(ok(body as Record<string, unknown>));
      } else settle(err("CHARTER_INVALID", "the request body must be an object", {}));
    });
  });
}

function stringField(body: Record<string, unknown>, field: string): Result<string> {
  const value = body[field];
  return typeof value === "string"
    ? ok(value)
    : err("CHARTER_INVALID", `${field} must be a string`, { field });
}

function optionalString(body: Record<string, unknown>, field: string): Result<string | undefined> {
  const value = body[field];
  if (value === undefined) return ok(undefined);
  return typeof value === "string"
    ? ok(value)
    : err("CHARTER_INVALID", `${field} must be a string`, { field });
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
  // `NaN` and `Infinity` are numbers; only an integer can name a port. The value is not echoed.
  if (typeof basePort !== "number" || !Number.isInteger(basePort)) {
    return { kind: "invalid", field: "basePort" };
  }
  if (typeof portCount !== "number" || !Number.isInteger(portCount)) {
    return { kind: "invalid", field: "portCount" };
  }
  // Integers that cannot name a port slice are refused here, not later as a lease refusal (400).
  if (basePort < 1 || basePort > MAX_PORT) return { kind: "invalid", field: "basePort" };
  if (portCount < 1 || basePort + portCount - 1 > MAX_PORT) {
    return { kind: "invalid", field: "portCount" };
  }
  return { kind: "explicit", basePort, portCount };
}

type Landing =
  | { readonly ok: true; readonly cell: Cell }
  | {
      readonly ok: false;
      readonly error: DomainError;
      /** Present exactly when the domain still holds a handle that can finish the rollback. */
      readonly pending?: PendingLanding;
    };

function isCell(value: unknown): value is Cell {
  return (
    typeof value === "object" &&
    value !== null &&
    "state" in value &&
    "factoryId" in value &&
    "repoPath" in value
  );
}

function isFailedLanding(value: unknown): value is FailedLanding {
  return (
    typeof value === "object" &&
    value !== null &&
    "cell" in value &&
    "retry" in value &&
    typeof value.retry === "function" &&
    isCell(value.cell)
  );
}

/**
 * The handle exists whenever a landing fails, but only a failed unwind leaves work behind: the
 * domain marks that with `details.cleanup` and names the stuck step in `details.rollback`.
 */
function incompleteHandleOf(result: Extract<LandResult, { ok: false }>): FailedLanding | undefined {
  if (result.error.details["cleanup"] === undefined) return undefined;
  const raw: unknown = result;
  if (typeof raw !== "object" || raw === null || !("failedLanding" in raw)) return undefined;
  const handle: unknown = raw.failedLanding;
  return isFailedLanding(handle) ? handle : undefined;
}

/** `landCell` keeps its `failedLanding.retry` handle for the caller only; the Hub is that caller. */
function toLanding(result: LandResult): Landing {
  if (result.ok) return { ok: true, cell: result.value.cell };
  const handle = incompleteHandleOf(result);
  if (handle === undefined) return { ok: false, error: result.error };
  const { cell, retry } = handle;
  return {
    ok: false,
    error: result.error,
    pending: {
      factoryId: cell.factoryId,
      cellId: cell.id,
      residue: residueOf(result.error),
      cell,
      retry,
    },
  };
}

/**
 * `portPool` is a hint, not a reservation: every candidate is still leased, and the first one the
 * lease store grants wins. A slice refusal unwinds before the worktree, so the next candidate costs
 * only a slot lease round-trip. Any other refusal — and any slice refusal that left a pending
 * rollback — is the cell's answer: another slice would strand the first one's reservations.
 */
async function landOnFreeSlice(input: LandInput, pool: HubDeps["portPool"]): Promise<Landing> {
  if (input.basePort !== undefined || pool === undefined) return toLanding(await landCell(input));
  for (let start = pool.base; start + pool.sliceSize - 1 <= MAX_PORT; start += pool.sliceSize) {
    const landed = toLanding(await landCell({ ...input, basePort: start, portCount: pool.sliceSize }));
    if (landed.ok) return landed;
    // A busy store answers `waiting_port_slice` too, but nothing was taken: walking the pool
    // there would just repeat the same refusal on every slice, so it is the cell's answer.
    const sliceTaken =
      landed.error.code === "LEASE_REFUSED" &&
      landed.error.details["reason"] === "waiting_port_slice" &&
      landed.error.details["busy"] !== true;
    if (!sliceTaken || landed.pending !== undefined) return landed;
  }
  return {
    ok: false,
    error: { code: "LEASE_REFUSED", message: "no free port slice in the pool", details: { reason: "waiting_port_slice" } },
  };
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
 * A refused landing answers with the cell's state. When the domain still holds a recovery handle,
 * the entry is registered and the body says `landing: { retryable: true, residue }` — the same
 * fact `GET /status` reports and `POST …/retry` acts on. Without a handle nothing is claimed.
 */
function failLanding(
  res: ServerResponse,
  landed: Extract<Landing, { ok: false }>,
  fallback: Cell,
  pending: Map<string, PendingLanding>,
): void {
  const recovery = landed.pending;
  const detail: unknown = landed.error.details["cell"];
  const details: Record<string, unknown> = {
    ...landed.error.details,
    // The transitioned cell the domain reports is the failing one; `recovery.cell` is the handle's
    // pre-transition snapshot, and a slot refusal never transitioned at all.
    cell: isCell(detail) ? detail : (recovery?.cell ?? fallback),
  };
  // The domain's own `cleanup.retry` hint names an in-process handle, not a wire operation.
  delete details["cleanup"];

  if (recovery === undefined) {
    json(res, STATUS[landed.error.code], { error: { ...landed.error, details } });
    return;
  }

  pending.set(pendingKey(recovery.factoryId, recovery.cellId), recovery);
  json(res, STATUS[landed.error.code], {
    error: { ...landed.error, details },
    landing: { retryable: true, residue: recovery.residue },
  });
}

/** `?limit=` is optional; a present value must be an integer inside the alarm read bound. */
type AlarmLimit =
  | { readonly kind: "default" }
  | { readonly kind: "explicit"; readonly limit: number }
  | { readonly kind: "invalid" };

function alarmLimit(raw: string | null): AlarmLimit {
  if (raw === null) return { kind: "default" };
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_ALARM_READ_LIMIT) return { kind: "invalid" };
  return { kind: "explicit", limit: value };
}

/** The routed pathname, or `undefined` when the raw target cannot be parsed at all. */
function requestPathname(raw: string | undefined): string | undefined {
  try {
    const { pathname } = new URL(raw ?? "/", "http://127.0.0.1");
    // `new URL` keeps invalid percent-encoding; such a target names no route, it is malformed.
    decodeURIComponent(pathname);
    return pathname;
  } catch {
    return undefined;
  }
}

async function handle(
  deps: HubDeps,
  pending: Map<string, PendingLanding>,
  probeOnce: () => Promise<ProbeReport>,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const pathname = requestPathname(req.url);
  if (pathname === undefined) {
    reject(res, 400, "BAD_REQUEST", "malformed request target");
    return;
  }
  // Each segment is percent-decoded once; `requestPathname` proved every escape is well formed.
  const segments = pathname.split("/").filter((segment) => segment !== "").map(decodeURIComponent);
  const method = req.method ?? "GET";

  /**
   * Every mutating route and `GET /signin` call this first: Origin, then bearer, both before a
   * body is read or a store is touched. `closing` already answered 503 ahead of it.
   */
  const refused = (): boolean => {
    const verdict = authorize(
      { origin: req.headers.origin, authorization: req.headers.authorization },
      deps.token,
    );
    if (verdict === "ok") return false;
    reject(res, verdict.status, verdict.code, AUTH_MESSAGE[verdict.code]);
    return true;
  };

  if (method === "GET" && pathname === "/health") {
    json(res, 200, { ok: true });
    return;
  }

  if (method === "GET" && pathname === "/env") {
    json(res, 200, await probeOnce());
    return;
  }

  if (method === "GET" && pathname === "/status") {
    json(res, 200, {
      // Unauthenticated: a name the operator typed may be a credential, so it crosses as redacted.
      factories: deps.store.listFactories().map((factory) => ({ ...factory, name: redact(factory.name) })),
      cells: deps.store.listCells(),
      pending: [...pending.values()].map((entry) => ({
        factoryId: entry.factoryId,
        cellId: entry.cellId,
        residue: entry.residue,
      })),
    });
    return;
  }

  // GET /signin — the card's restore read; a reload must not reopen the browser.
  if (method === "GET" && pathname === "/signin") {
    if (refused()) return;
    const signin = deps.signin;
    json(
      res,
      200,
      signin === undefined
        ? { available: false, reason: "RUNTIME_UNAVAILABLE", attempt: null }
        : signin.isStopped()
          // Reachable after a refused close: `closing` is cleared and the Hub
          // keeps serving with the sign-in service stopped, so the read reports
          // that instead of claiming a runtime is available.
          ? { available: false, reason: "SHUTTING_DOWN", attempt: signin.current() }
          : { available: true, attempt: signin.current() },
    );
    return;
  }

  // GET /foreman/timeline — the console's read-only projection; no Archive SQL runs here.
  if (method === "GET" && pathname === "/foreman/timeline") {
    if (refused()) return;
    const factory = deps.store.listFactories()[0];
    if (factory === undefined) {
      return fail(res, { code: "NOT_FOUND", message: "no factory", details: {} });
    }
    const alarms = deps.alarms;
    const findCarrier = alarms?.findCarrier;
    // The outcome row's attempt is the alarm occurrence key. A read failure is unknown, not absent.
    const alarmFor =
      alarms === undefined || findCarrier === undefined
        ? undefined
        : (attemptId: string): AlarmProjection | null | undefined => {
            const found = findCarrier.call(alarms, factory.id, attemptId);
            return found.ok ? found.value : undefined;
          };
    const projected = projectTimeline(listArchiveEntries(deps.db, factory.id), alarmFor);
    if (!projected.ok) {
      return reject(
        res,
        503,
        "TIMELINE_UNAVAILABLE",
        "the foreman timeline could not be projected",
        projected.reason === "carrier-outcome-unavailable"
          ? { sequence: projected.sequence, reason: projected.reason }
          : { sequence: projected.sequence },
      );
    }
    json(res, 200, { factoryName: redact(factory.name), records: projected.records });
    return;
  }

  // POST /foreman/messages — the human turn's admission; answers as soon as it is decided.
  if (method === "POST" && pathname === "/foreman/messages") {
    if (refused()) return;
    const factory = deps.store.listFactories()[0];
    if (factory === undefined) {
      return fail(res, { code: "NOT_FOUND", message: "no factory", details: {} });
    }
    const episodes = deps.episodes;
    if (episodes === undefined || episodes.turn === undefined) {
      return reject(res, 503, "CONVERSATION_UNAVAILABLE", "no resident episode service");
    }
    const body = await readJson(req);
    if (!body.ok) return reject(res, 400, "BAD_REQUEST", "the request body is not JSON");
    const turnId: unknown = body.value["turnId"];
    if (!isAttemptId(turnId)) return reject(res, 400, "BAD_REQUEST", "turnId is malformed");
    const text: unknown = body.value["text"];
    if (typeof text !== "string" || text.trim().length === 0) {
      return reject(res, 400, "BAD_REQUEST", "text must be a non-blank string");
    }

    const admission = await episodes.turn({ factoryId: factory.id, turnId, text });
    if (admission.status === "busy") return reject(res, 409, "BUSY", "another turn is in flight");
    if (admission.status === "refused") {
      // A stopping Hub is transient, so the desktop retries; a latched lease is terminal until
      // restart and falls through to TURN_REFUSED.
      if (admission.reason === "hub-stopping") {
        return reject(res, 503, "CONVERSATION_UNAVAILABLE", "the conversation is unavailable", {
          reason: admission.reason,
        });
      }
      // The reason is the service's closed list; the submitted text is never echoed.
      return reject(res, 422, "TURN_REFUSED", "the turn was refused before admission", {
        reason: admission.reason,
      });
    }
    json(res, admission.status === "admitted" ? 202 : 200, {
      status: admission.status,
      turnId: admission.turnId,
      humanSequence: admission.humanSequence,
    });
    return;
  }

  // GET /foreman/conversation — the panel's projection of the resident conversation.
  if (method === "GET" && pathname === "/foreman/conversation") {
    if (refused()) return;
    const factory = deps.store.listFactories()[0];
    if (factory === undefined) {
      return fail(res, { code: "NOT_FOUND", message: "no factory", details: {} });
    }
    const episodes = deps.episodes;
    if (episodes === undefined || episodes.conversationState === undefined) {
      return reject(res, 503, "CONVERSATION_UNAVAILABLE", "no resident episode service");
    }
    // The resident's first use runs restart accounting, so the read that triggers it must project
    // after it: the turn-failed rows it writes belong to this answer.
    const turn = episodes.conversationState(factory.id);
    const projected = projectConversation(listArchiveEntries(deps.db, factory.id));
    if (!projected.ok) {
      return reject(res, 503, "CONVERSATION_UNAVAILABLE", "the conversation could not be projected", {
        sequence: projected.sequence,
      });
    }
    const snapshot: ConversationSnapshot = {
      factoryName: redact(factory.name),
      entries: projected.entries,
      turn,
    };
    json(res, 200, snapshot);
    return;
  }

  // POST /signin — mints the attempt and answers before the assertion or any spawn.
  if (method === "POST" && pathname === "/signin") {
    if (refused()) return;
    const signin = deps.signin;
    if (signin === undefined) return reject(res, 503, "SIGNIN_UNAVAILABLE", "no managed runtime");
    const body = await readJson(req);
    if (!body.ok) return fail(res, body.error);
    const attemptId: unknown = body.value["attemptId"];
    if (!isAttemptId(attemptId)) return reject(res, 400, "BAD_REQUEST", "attemptId is malformed");

    const started = signin.start(attemptId);
    if (started.ok) return json(res, 202, { attempt: started.attempt });
    if (started.code === "SIGNIN_BUSY") {
      return reject(res, 409, "SIGNIN_BUSY", "another sign-in attempt is active", {
        attempt: started.attempt,
      });
    }
    if (started.code === "SHUTTING_DOWN") {
      return reject(res, 503, "SHUTTING_DOWN", "the hub is shutting down");
    }
    return reject(res, 400, "BAD_REQUEST", "attemptId is malformed");
  }

  // POST /signin/cancel — only the active attempt may be cancelled.
  if (method === "POST" && pathname === "/signin/cancel") {
    if (refused()) return;
    const body = await readJson(req);
    if (!body.ok) return fail(res, body.error);
    const attemptId: unknown = body.value["attemptId"];
    if (!isAttemptId(attemptId)) return reject(res, 400, "BAD_REQUEST", "attemptId is malformed");

    const signin = deps.signin;
    if (signin === undefined) {
      return reject(res, 409, "SIGNIN_NOT_ACTIVE", "no sign-in attempt is active", { attemptId });
    }
    const cancelled = signin.cancel(attemptId);
    if (cancelled.ok) return json(res, 202, { attempt: cancelled.attempt });
    if (cancelled.code === "SHUTTING_DOWN") {
      return reject(res, 503, "SHUTTING_DOWN", "the hub is shutting down");
    }
    if (cancelled.code === "BAD_REQUEST") {
      return reject(res, 400, "BAD_REQUEST", "attemptId is malformed");
    }
    return reject(res, 409, "SIGNIN_NOT_ACTIVE", "no sign-in attempt is active", { attemptId });
  }

  if (method === "POST" && segments.length === 1 && segments[0] === "factories") {
    if (refused()) return;
    const body = await readJson(req);
    if (!body.ok) return fail(res, body.error);

    const name = stringField(body.value, "name");
    if (!name.ok) return fail(res, name.error);

    const charterPath = optionalString(body.value, "charterPath");
    if (!charterPath.ok) return fail(res, charterPath.error);

    const created = createFactory({
      name: name.value,
      ...(charterPath.value === undefined ? {} : { charterPath: charterPath.value }),
    });
    if (!created.ok) return fail(res, created.error);

    deps.store.putFactory(created.value);
    deps.bus.emit({ type: "factory.created", factory: created.value });
    json(res, 201, created.value);
    return;
  }

  // GET /factories/:factoryId/alarms — the operator read; no model tool reaches it.
  if (method === "GET" && segments.length === 3 && segments[0] === "factories" && segments[2] === "alarms") {
    if (refused()) return;
    const factory = findFactory(deps.store, segments[1] as string);
    if (factory === undefined) {
      return fail(res, { code: "NOT_FOUND", message: "factory not found", details: { factoryId: segments[1] } });
    }
    const alarms = deps.alarms;
    if (alarms === undefined) return reject(res, 503, "ALARMS_UNAVAILABLE", "no factory alarm carrier");
    const query = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
    const limit = alarmLimit(query.get("limit"));
    if (limit.kind === "invalid") {
      return reject(res, 400, "BAD_REQUEST", `limit must be an integer between 1 and ${MAX_ALARM_READ_LIMIT}`);
    }
    // Both halves of the keyset cursor travel together; a lone or empty half names no page.
    const afterCreatedAt = query.get("afterCreatedAt");
    const afterAlarmId = query.get("afterAlarmId");
    if (
      (afterCreatedAt === null) !== (afterAlarmId === null) ||
      afterCreatedAt === "" ||
      afterAlarmId === ""
    ) {
      return reject(
        res,
        400,
        "BAD_REQUEST",
        "afterCreatedAt and afterAlarmId must be provided together and be non-empty",
      );
    }
    const listed = alarms.list(factory.id, {
      ...(limit.kind === "explicit" ? { limit: limit.limit } : {}),
      ...(afterCreatedAt === null || afterAlarmId === null
        ? {}
        : { after: { createdAt: afterCreatedAt, alarmId: afterAlarmId } }),
    });
    if (!listed.ok) return fail(res, listed.error);
    json(res, 200, { alarms: listed.value.alarms, next: listed.value.next });
    return;
  }

  // POST /factories/:factoryId/alarms/:alarmId/acknowledge — operator-only seen state.
  if (
    method === "POST" &&
    segments.length === 5 &&
    segments[0] === "factories" &&
    segments[2] === "alarms" &&
    segments[4] === "acknowledge"
  ) {
    if (refused()) return;
    const factory = findFactory(deps.store, segments[1] as string);
    if (factory === undefined) {
      return fail(res, { code: "NOT_FOUND", message: "factory not found", details: { factoryId: segments[1] } });
    }
    const alarms = deps.alarms;
    if (alarms === undefined) return reject(res, 503, "ALARMS_UNAVAILABLE", "no factory alarm carrier");
    // The audit identity is Hub startup configuration; a missing/invalid value has no fallback.
    const operatorId = deps.operatorId;
    if (operatorId === undefined) {
      return reject(res, 503, "OPERATOR_UNAVAILABLE", "no validated operator identity");
    }
    const body = await readJson(req);
    if (!body.ok) return fail(res, body.error);
    // The request carries no actor and no other field: any supplied value is a forged identity.
    if (Object.keys(body.value).length > 0) {
      return reject(res, 400, "BAD_REQUEST", "the acknowledgement request accepts no fields");
    }
    const acknowledged = alarms.acknowledge(factory.id, {
      alarmId: segments[3] as string,
      operatorId,
    });
    if (!acknowledged.ok) return fail(res, acknowledged.error);
    json(res, 200, { alarm: acknowledged.value });
    return;
  }

  // POST /factories/:factoryId/cells/:cellId/retry — finish a rollback the landing could not.
  if (
    method === "POST" &&
    segments.length === 5 &&
    segments[0] === "factories" &&
    segments[2] === "cells" &&
    segments[4] === "retry"
  ) {
    if (refused()) return;
    const key = pendingKey(segments[1] as string, segments[3] as string);
    const entry = pending.get(key);
    if (entry === undefined) {
      return fail(res, { code: "NOT_FOUND", message: "no pending landing", details: { key } });
    }

    const retried = await entry.retry();
    if (!retried.ok) {
      // The handle stays and the residue follows the retry: it may now be stuck on a later step.
      entry.residue = residueOf(retried.error);
      json(res, STATUS[retried.error.code], {
        error: retried.error,
        resolved: false,
        landing: { retryable: true, residue: entry.residue },
      });
      return;
    }
    pending.delete(key);
    json(res, 200, { resolved: true });
    return;
  }

  if (method === "POST" && segments.length === 3 && segments[0] === "factories" && segments[2] === "cells") {
    if (refused()) return;
    const body = await readJson(req);
    if (!body.ok) return fail(res, body.error);

    const repo = stringField(body.value, "repo");
    if (!repo.ok) return fail(res, repo.error);
    // The caller's working directory does not cross the wire; only its resolved path does.
    if (!isAbsolute(repo.value)) {
      return fail(res, {
        code: "CHARTER_INVALID",
        message: "repo must be an absolute path",
        details: { field: "repo" },
      });
    }
    const charterText = stringField(body.value, "charterText");
    if (!charterText.ok) return fail(res, charterText.error);

    const ports = portInput(body.value);
    if (ports.kind === "invalid") {
      // The settled request-validation error: `CHARTER_INVALID` is the mapped 400.
      return fail(res, {
        code: "CHARTER_INVALID",
        message: `${ports.field} must be an integer port`,
        details: { field: ports.field },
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

    // Test seam: admission has happened, the landing has not — a fixture can hold it here.
    if (deps.beforeLand !== undefined) await deps.beforeLand();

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

    if (!landed.ok) return failLanding(res, landed, created.value, pending);

    deps.store.putCell(landed.cell);
    deps.bus.emit({ type: "cell.created", cell: landed.cell });
    // Not awaited: the synchronous claim and the asynchronous episode both run behind a promise
    // whose failure is swallowed here, so the landing's answer is unchanged and nothing goes unhandled.
    void Promise.resolve()
      .then(() => deps.episodes?.wake({ factoryId: landed.cell.factoryId, cellId: landed.cell.id, event: "cell.ready" }))
      .catch(() => undefined);
    json(res, 201, landed.cell);
    return;
  }

  fail(res, { code: "NOT_FOUND", message: "no route matched", details: { path: pathname, method } });
}

/**
 * Rejects with `Error("HUB_PORT_OCCUPIED")` when the port is taken; never retries another port.
 *
 * `close()` refuses with `Error("HUB_PENDING_LANDINGS: <keys>")` while a retained recovery handle
 * stands — shutting down would strand the reservations that handle exists to release — and keeps
 * serving so `POST …/retry` can still finish them.
 *
 * A successful `close()` waits for every accepted request's *response* to finish writing, not just
 * for its handler: a handler resolves at `res.end()`, which may still sit in Node's send buffer.
 */
export function startServer(input: { port: number; deps: HubDeps }): Promise<ServerHandle> {
  const { deps } = input;
  const pending = new Map<string, PendingLanding>();
  const inflight = new Set<Promise<void>>();
  /** Responses still writing; a `finish`/`close` on one retires it. */
  const writing = new Set<ServerResponse>();
  /** One shared drain signal: every caller awaits the same promise, so none can lose its wake-up. */
  let drainWaiter: { promise: Promise<void>; resolve: () => void } | undefined;
  let attempt: Promise<void> | undefined;
  /** Set by a `close(true)` that arrives during a graceful attempt; the attempt then abandons it. */
  let forced = false;
  /** Resolves as soon as `forced` is set, so a waiting step stops waiting. */
  let escalate: (() => void) | undefined;
  let closing = false;

  /**
   * One probe batch at a time: a concurrent `GET /env` joins the batch already running instead of
   * spawning four more children. A finished batch keeps no result, so the next request probes again.
   */
  let probing: Promise<ProbeReport> | undefined;
  const probeOnce = (): Promise<ProbeReport> => {
    probing ??= Promise.resolve()
      .then(() => (deps.probeEnv ?? probeEnvironmentAsync)())
      .finally(() => {
        probing = undefined;
      });
    return probing;
  };

  const track = (res: ServerResponse): void => {
    writing.add(res);
    const done = (): void => {
      writing.delete(res);
      if (writing.size === 0 && drainWaiter !== undefined) {
        drainWaiter.resolve();
        drainWaiter = undefined;
      }
    };
    res.once("finish", done);
    res.once("close", done);
  };

  /** Resolves once every accepted response has flushed or its peer is gone. */
  const drained = (): Promise<void> => {
    if (writing.size === 0) return Promise.resolve();
    if (drainWaiter === undefined) {
      let resolve!: () => void;
      const promise = new Promise<void>((settle) => {
        resolve = settle;
      });
      drainWaiter = { promise, resolve };
    }
    return drainWaiter.promise;
  };

  /** The drain, bounded, and abandoned the moment the attempt is escalated to force. */
  const drainedOrTimeout = async (
    timeoutMs: number,
    stop: Promise<"forced">,
  ): Promise<boolean> => {
    const pending = drained();
    let timer: NodeJS.Timeout | undefined;
    const timed = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
      timer.unref();
    });
    try {
      const outcome = await Promise.race([pending.then(() => "drained" as const), timed, stop]);
      return outcome === "drained";
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  // The timeout interval is what makes `requestTimeout` real: the default check runs every 30 s,
  // so a 3 s threshold could still pin a drain for half a minute.
  const server = createServer({ connectionsCheckingInterval: 500 }, (req, res) => {
    track(res);
    if (closing) {
      reject(res, OWN_STATUS.shutdown, "SHUTTING_DOWN", "the hub is shutting down");
      return;
    }
    const work = handle(deps, pending, probeOnce, req, res).catch((cause: unknown) => {
      // No DomainError code describes a bug in this process; it is not a mapped refusal, and its
      // text may carry internals, so it stays on stderr.
      console.error(cause);
      if (!res.headersSent) reject(res, OWN_STATUS.internal, "INTERNAL", "internal error");
      else res.destroy();
    });
    inflight.add(work);
    void work.then(() => inflight.delete(work));
  });

  return new Promise((settle, rejectStart) => {
    server.once("error", (cause: NodeJS.ErrnoException) => {
      rejectStart(cause.code === "EADDRINUSE" ? new Error("HUB_PORT_OCCUPIED") : cause);
    });
    // A client that sends headers then stalls would otherwise pin the drain for Node's 300 s
    // default; this caps it while still fitting a large local charter.
    server.requestTimeout = 3_000;
    server.headersTimeout = 5_000;
    server.listen(input.port, "127.0.0.1", () => {
      // Created only once the listener owns the port: a failed bind must subscribe nothing.
      const sockets = attachWebSocket(server, {
        bus: deps.bus,
        token: deps.token,
        isClosing: () => closing,
        factoryExists: (id) => findFactory(deps.store, id) !== undefined,
        ...(deps.maxBufferedBytes === undefined ? {} : { maxBufferedBytes: deps.maxBufferedBytes }),
        ...(deps.closeGraceMs === undefined ? {} : { closeGraceMs: deps.closeGraceMs }),
      });
      const { port, address } = server.address() as AddressInfo;
      /** One shutdown, graceful or forced; a later `close(true)` upgrades a graceful one in place. */
      const shutdown = async (): Promise<void> => {
        // Resolved by a later `close(true)`: every wait below abandons itself when it settles.
        const stop = new Promise<"forced">((resolve) => {
          escalate = () => resolve("forced");
          if (forced) resolve("forced");
        });
        // Checked first for a fast, informative refusal, and again after the drain: an accepted
        // landing can fail while closing and register a handle no earlier check could see.
        const refuse = (): never => {
          throw new Error(`HUB_PENDING_LANDINGS: ${[...pending.keys()].join(", ")}`);
        };
        closing = true;
        try {
          if (!forced) {
            // Accepted requests finish — including any landing they are still running — so their
            // outcome, pending entries included, is settled before shutdown is judged. A force
            // that arrives meanwhile abandons this wait: it exists to stop, not to wait.
            await Promise.race([Promise.all(inflight), stop]);
          }
          let flushed = false;
          if (!forced) {
            // Then their responses: `res.end()` only queues bytes, and destroying the socket here
            // would truncate a result the caller has already committed to. The bound is the
            // truncation rule: a peer silent this long has already lost the response.
            flushed = await drainedOrTimeout(
              deps.closeDrainTimeoutMs ?? CLOSE_DRAIN_TIMEOUT_MS,
              stop,
            );
          }
          if (!forced && pending.size > 0) {
            // Nothing is closed yet: stay serving so `POST …/retry` can still finish the cleanup.
            closing = false;
            refuse();
          }
          // Sign-in stops with the last handler and before the transport: its `cancelled` terminal
          // still reaches summary subscribers. A force that lands meanwhile escalates the join.
          const signin = deps.signin;
          if (signin !== undefined) {
            await (forced
              ? signin.stop(true)
              : Promise.race([signin.stop(), stop.then(() => signin.stop(true))]));
          }
          // A stop closes every WebSocket client before the listener: gracefully with 1001, and
          // immediately once the attempt is (or becomes) forced.
          await (forced
            ? sockets.closeAll(1001, true)
            : Promise.race([
                sockets.closeAll(1001),
                stop.then(() => sockets.closeAll(1001, true)),
              ]));
          // A refused close threw above, so only a completed shutdown gets here: the subscription
          // ends with the last client and before `close()` resolves.
          sockets.dispose();
          // A reset here is only for the peer the bound above gave up on and for a forced stop.
          const reset = (): void => server.closeAllConnections();
          const closed = new Promise<void>((resolve) => server.close(() => resolve()));
          if (forced || !flushed) reset();
          else server.closeIdleConnections();
          // The listener's own close can wait on a socket it will not retire. A force that arrives
          // now resets those sockets, so the wait still ends without inheriting the stall.
          const outcome = await Promise.race([
            closed.then(() => "closed" as const),
            stop.then(() => {
              reset();
              return "forced" as const;
            }),
          ]);
          if (outcome === "forced") await closed;
        } catch (cause) {
          // A refusal or a failed drain leaves the hub as it was, still reachable.
          closing = false;
          throw cause;
        } finally {
          escalate = undefined;
        }
      };

      const close = (force = false): Promise<void> => {
        if (force) {
          // Whatever is running, or whatever starts next, is now a forced stop.
          forced = true;
          escalate?.();
        }
        // One attempt shared by every caller: an overlapping call must settle with the same outcome
        // instead of racing for the drain's wake-up. A later graceful call simply awaits a forced
        // attempt — the stronger request wins.
        if (attempt === undefined) {
          attempt = shutdown().catch((cause: unknown) => {
            // A refusal is retryable: drop the attempt so the next call starts a fresh one.
            attempt = undefined;
            forced = false;
            throw cause;
          });
        }
        return attempt;
      };

      settle({ port, address, close });
    });
  });
}
