import type { IncomingMessage, ServerResponse } from "node:http";
import { MAX_ALARM_READ_LIMIT, type DomainError, type Factory, type Result } from "@mstar-factory/node";
import { json, reject, type AlarmAccess } from "./server.ts";
import type { Store } from "./store.ts";

/** `?limit=` is optional; a present value must be an integer inside the alarm read bound. */
type AlarmLimit =
  | { readonly kind: "default" }
  | { readonly kind: "explicit"; readonly limit: number }
  | { readonly kind: "invalid" };

function alarmLimit(raw: string | null): AlarmLimit {
  if (raw === null) return { kind: "default" };
  // Only canonical decimal text names a bound: `Number()` would also read `1e1`, `0x10`, `+2` and `" 2 "`.
  if (!/^[1-9][0-9]*$/.test(raw)) return { kind: "invalid" };
  const value = Number(raw);
  if (value > MAX_ALARM_READ_LIMIT) return { kind: "invalid" };
  return { kind: "explicit", limit: value };
}

/** Canonical ISO text, exactly the shape `AlarmProjection.createdAt` writes (`toISOString`). */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * A cursor half names a real instant only when it round-trips: a calendar-invalid date such as
 * `2026-02-30` parses to a different instant, and no client could have copied it from a projection.
 */
function canonicalTimestamp(raw: string): boolean {
  if (!ISO_TIMESTAMP.test(raw)) return false;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === raw;
}

/** The core's alarm-id rule, mirrored so a malformed cursor half refuses before any read. */
function opaqueAlarmId(raw: string): boolean {
  if (raw.length === 0 || raw.length > 200 || raw.trim() !== raw) return false;
  for (const character of raw) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/** What the alarm routes need from the listener; every generic helper is the listener's own. */
export interface AlarmRouteDeps {
  readonly store: Store;
  /** Absent under `pnpm dev`: the read and acknowledgement routes then answer `ALARMS_UNAVAILABLE`. */
  readonly alarms?: AlarmAccess;
  /** The validated startup operator id; absent leaves acknowledgement unavailable. */
  readonly operatorId?: string;
  /** Origin and bearer, both before a body is read or a store is touched. */
  readonly refuse: () => boolean;
  /** Writes a failed `Result` with its own status, exactly as the other routes do. */
  readonly fail: (error: DomainError) => void;
  readonly findFactory: (store: Store, raw: string) => Factory | undefined;
  readonly readJson: (
    request: IncomingMessage,
    options: { readonly emptyAsEmptyObject?: boolean },
  ) => Promise<Result<Record<string, unknown>>>;
}

/**
 * The two operator alarm routes, dispatched once from the listener. This is the only surface that
 * reads or acknowledges alarms: there is no create route and no model-visible tool.
 * Returns `true` when this module answered the request, `false` when no alarm route matched.
 */
export async function handleAlarmRoute(
  deps: AlarmRouteDeps,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  segments: readonly string[],
): Promise<boolean> {
  // GET /factories/:factoryId/alarms — the operator read; no model tool reaches it.
  if (method === "GET" && segments.length === 3 && segments[0] === "factories" && segments[2] === "alarms") {
    if (deps.refuse()) return true;
    const factory = deps.findFactory(deps.store, segments[1] as string);
    if (factory === undefined) {
      deps.fail({ code: "NOT_FOUND", message: "factory not found", details: { factoryId: segments[1] } });
      return true;
    }
    const alarms = deps.alarms;
    if (alarms === undefined) {
      reject(res, 503, "ALARMS_UNAVAILABLE", "no factory alarm carrier");
      return true;
    }
    const query = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
    const limit = alarmLimit(query.get("limit"));
    if (limit.kind === "invalid") {
      reject(
        res,
        400,
        "BAD_REQUEST",
        `limit must be canonical decimal text between 1 and ${MAX_ALARM_READ_LIMIT}`,
      );
      return true;
    }
    // Both halves of the keyset cursor travel together, and each half must be the shape the page
    // actually carries; a malformed cursor refuses here instead of reaching the read.
    const afterCreatedAt = query.get("afterCreatedAt");
    const afterAlarmId = query.get("afterAlarmId");
    if ((afterCreatedAt === null) !== (afterAlarmId === null)) {
      reject(res, 400, "BAD_REQUEST", "afterCreatedAt and afterAlarmId must be provided together");
      return true;
    }
    if (afterCreatedAt !== null && !canonicalTimestamp(afterCreatedAt)) {
      reject(
        res,
        400,
        "BAD_REQUEST",
        "afterCreatedAt must be a canonical ISO timestamp as returned by next.createdAt",
      );
      return true;
    }
    if (afterAlarmId !== null && !opaqueAlarmId(afterAlarmId)) {
      reject(res, 400, "BAD_REQUEST", "afterAlarmId must be a non-empty opaque id");
      return true;
    }
    const listed = alarms.list(factory.id, {
      ...(limit.kind === "explicit" ? { limit: limit.limit } : {}),
      ...(afterCreatedAt === null || afterAlarmId === null
        ? {}
        : { after: { createdAt: afterCreatedAt, alarmId: afterAlarmId } }),
    });
    if (!listed.ok) {
      deps.fail(listed.error);
      return true;
    }
    json(res, 200, { alarms: listed.value.alarms, next: listed.value.next });
    return true;
  }

  // POST /factories/:factoryId/alarms/:alarmId/acknowledge — operator-only seen state.
  if (
    method === "POST" &&
    segments.length === 5 &&
    segments[0] === "factories" &&
    segments[2] === "alarms" &&
    segments[4] === "acknowledge"
  ) {
    if (deps.refuse()) return true;
    const factory = deps.findFactory(deps.store, segments[1] as string);
    if (factory === undefined) {
      deps.fail({ code: "NOT_FOUND", message: "factory not found", details: { factoryId: segments[1] } });
      return true;
    }
    const alarms = deps.alarms;
    if (alarms === undefined) {
      reject(res, 503, "ALARMS_UNAVAILABLE", "no factory alarm carrier");
      return true;
    }
    // The audit identity is Hub startup configuration; a missing/invalid value has no fallback.
    const operatorId = deps.operatorId;
    if (operatorId === undefined) {
      reject(res, 503, "OPERATOR_UNAVAILABLE", "no validated operator identity");
      return true;
    }
    const body = await deps.readJson(req, { emptyAsEmptyObject: true });
    if (!body.ok) {
      deps.fail(body.error);
      return true;
    }
    // The request carries no actor and no other field: any supplied value is a forged identity.
    if (Object.keys(body.value).length > 0) {
      reject(res, 400, "BAD_REQUEST", "the acknowledgement request accepts no fields");
      return true;
    }
    const acknowledged = alarms.acknowledge(factory.id, {
      alarmId: segments[3] as string,
      operatorId,
    });
    if (!acknowledged.ok) {
      deps.fail(acknowledged.error);
      return true;
    }
    json(res, 200, { alarm: acknowledged.value });
    return true;
  }

  return false;
}
