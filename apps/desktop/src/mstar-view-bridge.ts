/**
 * Desktop bridge to the `mstar` CLI view/status surface via `factory-exec`.
 *
 * Enforces I-001580 hard rules:
 * - Lazy single-instance `mstar view serve --bind 127.0.0.1 --port 0 --lang zh` (no `--target`, no `--focus`).
 * - Single-shot `mstar status snapshot` (no `--json` flag) with graceful fallback to `view list` + `view decisions`.
 * - Zero-daemon refresh driven by `startMstarWatch` on `<repo>/.mstar/{notes,evidence}` or explicit triggers.
 * - HARD RED LINE: `decide()` strictly requires `humanConfirmed === true && source === "owner_click"`
 *   and an exact non-wildcard bundle identifier. AI callers may never auto-invoke `mstar view decide`.
 */
import type { FactoryExecCode, FactoryExecPort } from "./factory-exec";

const LOOPBACK_ORIGIN_RE = /^http:\/\/127\.0\.0\.1(?::\d{1,5})?$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const WHITESPACE_RE = /\s/;

/** Validates that a bundle identifier is exact and contains no wildcards or path traversal. */
export function isValidExactBundle(bundle: string): boolean {
  if (typeof bundle !== "string") return false;
  if (bundle.length === 0 || bundle.trim() !== bundle) return false;
  if (WHITESPACE_RE.test(bundle) || CONTROL_CHAR_RE.test(bundle)) return false;
  if (bundle.includes("*") || bundle.includes("?") || bundle.includes("[") || bundle.includes("]")) {
    return false;
  }
  if (bundle.includes("..") || bundle.includes("\\")) return false;
  return true;
}

/**
 * Builds `${origin}${deeplinkPath}?token=${token}` (plus optional `&file=...`)
 * enforcing loopback-only origin and traversal-free paths.
 */
export function buildMstarViewDeeplink(
  origin: string,
  deeplinkPath: string,
  token: string,
  file?: string,
): string {
  if (typeof origin !== "string" || !LOOPBACK_ORIGIN_RE.test(origin)) {
    throw new Error("INVALID_ORIGIN: mstar view origin must be loopback http://127.0.0.1[:port]");
  }
  if (
    typeof deeplinkPath !== "string" ||
    !deeplinkPath.startsWith("/") ||
    deeplinkPath.includes("..") ||
    deeplinkPath.includes("?") ||
    deeplinkPath.includes("#") ||
    WHITESPACE_RE.test(deeplinkPath) ||
    CONTROL_CHAR_RE.test(deeplinkPath)
  ) {
    throw new Error("INVALID_DEEPLINK_PATH: deeplinkPath must start with / without traversal or query");
  }
  if (
    typeof token !== "string" ||
    token.trim().length === 0 ||
    WHITESPACE_RE.test(token) ||
    CONTROL_CHAR_RE.test(token)
  ) {
    throw new Error("INVALID_TOKEN: view serve token must be a non-empty opaque token");
  }
  const base = `${origin}${deeplinkPath}?token=${encodeURIComponent(token)}`;
  if (file === undefined) return base;
  if (
    typeof file !== "string" ||
    file.trim().length === 0 ||
    file.startsWith("/") ||
    file.includes("..") ||
    file.includes("\\") ||
    CONTROL_CHAR_RE.test(file)
  ) {
    throw new Error("INVALID_FILE: file must be a relative path without traversal");
  }
  return `${base}&file=${encodeURIComponent(file)}`;
}

export interface MstarStatusSnapshot {
  readonly source: "snapshot" | "fallback";
  readonly refreshedAt: number;
  readonly execution: unknown;
  readonly review: unknown;
  readonly raw: unknown;
}

interface MstarOpenNodeTarget {
  readonly deeplinkPath: string;
  readonly file?: string;
  readonly repoHandle?: string;
}

interface MstarOpenNodeResult {
  readonly ok: true;
  readonly serverKey: string;
  readonly origin: string;
  readonly url: string;
  readonly reused: boolean;
}

interface MstarViewDecideInput {
  readonly bundle: string;
  readonly key: string;
  readonly revision: string | number;
  readonly action: string;
  readonly option?: string;
  readonly note?: string;
  readonly supersedes?: string;
  readonly humanConfirmed: boolean;
  readonly source: "owner_click" | (string & {});
}

type MstarViewDecideResult =
  | { readonly ok: true; readonly data: unknown }
  | {
      readonly ok: false;
      readonly code: "AI_DECIDE_FORBIDDEN" | "INVALID_BUNDLE" | "INVALID_INPUT" | FactoryExecCode;
      readonly message: string;
    };

type MstarViewBridgeResult<T> =
  | T
  | { readonly ok: false; readonly code: FactoryExecCode | "INVALID_INPUT"; readonly message: string };

export interface MstarViewBridgeOptions {
  readonly factoryExec: FactoryExecPort;
  readonly repoHandle?: string;
  readonly resolveRepoHandle?: () => string | undefined;
  readonly harnessPath?: string;
  readonly root?: string;
  readonly lang?: "zh" | "en" | "auto";
  readonly pending?: boolean;
  readonly onSnapshot?: (snapshot: MstarStatusSnapshot) => void;
  readonly now?: () => number;
  /** Shared cache of successful decisions so repeated owner clicks produce one CLI call. */
  readonly recordedDecisions?: Map<string, unknown>;
}

export interface MstarViewBridge {
  openNode(target: MstarOpenNodeTarget): Promise<MstarViewBridgeResult<MstarOpenNodeResult>>;
  attachWatch(): Promise<{ readonly ok: boolean; readonly watchId: string | null }>;
  drainWatch(): Promise<{ readonly changedPaths: readonly string[]; readonly refreshed: boolean }>;
  refresh(): Promise<MstarViewBridgeResult<{ readonly ok: true; readonly snapshot: MstarStatusSnapshot }>>;
  decide(request: MstarViewDecideInput): Promise<MstarViewDecideResult>;
  lastSnapshot(): MstarStatusSnapshot | null;
  serverInfo(target?: {
    readonly repoHandle?: string;
    readonly harnessPath?: string;
  }): { readonly serverKey: string; readonly origin: string; readonly token: string } | null;
  dispose(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapCliEnvelopeData(value: unknown): unknown {
  if (isRecord(value) && isRecord(value.data)) {
    if (
      value.bundles === undefined &&
      value.decisions === undefined &&
      value.pendingDecisions === undefined &&
      value.pending === undefined
    ) {
      return value.data;
    }
  }
  return value;
}

function normalizeSnapshotPayload(
  data: unknown,
  refreshedAt: number,
): MstarStatusSnapshot {
  if (isRecord(data)) {
    const rec = data;
    // mstar 7.0.0 wraps `status snapshot` output in the shared CLI envelope (`data.data`).
    const payload =
      rec.runs === undefined &&
      rec.execution === undefined &&
      rec.review === undefined &&
      isRecord(rec.data)
        ? rec.data
        : rec;
    const execution =
      isRecord(payload.execution) && Array.isArray(payload.runs)
        ? { ...payload.execution, runs: payload.runs }
        : Array.isArray(payload.runs)
          ? { runs: payload.runs }
          : (payload.execution ?? payload.status ?? payload.list ?? null);
    return {
      source: "snapshot",
      refreshedAt,
      execution,
      review: payload.review ?? payload.decisions ?? null,
      raw: data,
    };
  }
  return {
    source: "snapshot",
    refreshedAt,
    execution: data,
    review: null,
    raw: data,
  };
}

export function createMstarViewBridge(options: MstarViewBridgeOptions): MstarViewBridge {
  const now = options.now ?? Date.now;
  const lang = options.lang ?? "zh";
  const resolveTargetArgs = (): { readonly repoHandle?: string; readonly harnessPath?: string } => {
    const dynamicRepoHandle = options.resolveRepoHandle?.();
    return {
      ...(options.repoHandle !== undefined
        ? { repoHandle: options.repoHandle }
        : dynamicRepoHandle !== undefined && dynamicRepoHandle.trim() !== ""
          ? { repoHandle: dynamicRepoHandle }
          : {}),
      ...(options.harnessPath !== undefined ? { harnessPath: options.harnessPath } : {}),
    };
  };

  interface ActiveMstarServer {
    readonly serverKey: string;
    readonly origin: string;
    readonly token: string;
  }

  const resolveScopeTarget = (
    target?: { readonly repoHandle?: string; readonly harnessPath?: string },
  ): { readonly repoHandle?: string; readonly harnessPath?: string } => {
    const base = resolveTargetArgs();
    const overrideRepo =
      target?.repoHandle !== undefined && target.repoHandle.trim() !== ""
        ? target.repoHandle
        : undefined;
    const overrideHarness =
      target?.harnessPath !== undefined && target.harnessPath.trim() !== ""
        ? target.harnessPath
        : undefined;
    return {
      ...base,
      ...(overrideRepo !== undefined ? { repoHandle: overrideRepo } : {}),
      ...(overrideHarness !== undefined ? { harnessPath: overrideHarness } : {}),
    };
  };

  const scopeKeyFor = (
    target: { readonly repoHandle?: string; readonly harnessPath?: string },
  ): string => JSON.stringify([target.harnessPath ?? null, target.repoHandle ?? null]);

  const activeServers = new Map<string, ActiveMstarServer>();
  const startingPromises = new Map<
    string,
    Promise<MstarViewBridgeResult<{ readonly ok: true; readonly server: ActiveMstarServer }>>
  >();
  let watchId: string | null = null;
  let watchStarting: Promise<{ readonly ok: boolean; readonly watchId: string | null }> | null = null;
  let snapshot: MstarStatusSnapshot | null = null;
  let disposed = false;
  const recordedDecisions = options.recordedDecisions ?? new Map<string, unknown>();

  const ensureServer = async (
    target?: MstarOpenNodeTarget,
  ): Promise<
    MstarViewBridgeResult<{
      readonly ok: true;
      readonly server: ActiveMstarServer;
      readonly reused: boolean;
    }>
  > => {
    const scopeTarget = resolveScopeTarget(target);
    const key = scopeKeyFor(scopeTarget);
    const existing = activeServers.get(key);
    if (existing !== undefined) {
      return { ok: true, server: existing, reused: true };
    }
    const inflight = startingPromises.get(key);
    if (inflight !== undefined) {
      const joined = await inflight;
      if (!joined.ok) return joined;
      return { ok: true, server: joined.server, reused: true };
    }
    if (options.factoryExec.mstarViewServeStart === undefined) {
      return { ok: false, code: "IO_FAILED", message: "mstarViewServeStart is unavailable" };
    }
    const startCall = (async () => {
      const started = await options.factoryExec.mstarViewServeStart!({
        ...scopeTarget,
        lang,
      });
      if (!started.ok) {
        return {
          ok: false as const,
          code: started.code,
          message: `mstar view serve start failed: ${started.code}`,
        };
      }
      if (disposed) {
        await options.factoryExec.mstarViewServeStop?.({ serverKey: started.value.serverKey });
        return { ok: false as const, code: "IO_FAILED" as const, message: "bridge disposed" };
      }
      if (started.value.token === null || started.value.token.trim().length === 0) {
        await options.factoryExec.mstarViewServeStop?.({ serverKey: started.value.serverKey });
        return {
          ok: false as const,
          code: "IO_FAILED" as const,
          message: "mstar view serve did not emit an auth token",
        };
      }
      const server = {
        serverKey: started.value.serverKey,
        origin: started.value.origin,
        token: started.value.token,
      };
      activeServers.set(key, server);
      return { ok: true as const, server };
    })();
    startingPromises.set(key, startCall);
    try {
      const resolved = await startCall;
      if (!resolved.ok) return resolved;
      return { ok: true, server: resolved.server, reused: false };
    } finally {
      if (startingPromises.get(key) === startCall) {
        startingPromises.delete(key);
      }
    }
  };

  const openNode = async (
    target: MstarOpenNodeTarget,
  ): Promise<MstarViewBridgeResult<MstarOpenNodeResult>> => {
    const ensured = await ensureServer(target);
    if (!ensured.ok) return ensured;
    let url: string;
    try {
      url = buildMstarViewDeeplink(
        ensured.server.origin,
        target.deeplinkPath,
        ensured.server.token,
        target.file,
      );
    } catch (error) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    return {
      ok: true,
      serverKey: ensured.server.serverKey,
      origin: ensured.server.origin,
      url,
      reused: ensured.reused,
    };
  };

  const attachWatch = async (): Promise<{ readonly ok: boolean; readonly watchId: string | null }> => {
    if (watchId !== null) return { ok: true, watchId };
    if (watchStarting !== null) return watchStarting;
    if (options.factoryExec.startMstarWatch === undefined) {
      return { ok: false, watchId: null };
    }
    const starting = (async (): Promise<{ readonly ok: boolean; readonly watchId: string | null }> => {
      const started = await options.factoryExec.startMstarWatch!(resolveTargetArgs());
      if (!started.ok) return { ok: false, watchId: null };
      if (disposed) {
        await options.factoryExec.stopWatch?.({ watchId: started.value.watchId });
        return { ok: false, watchId: null };
      }
      watchId = started.value.watchId;
      return { ok: true, watchId };
    })();
    watchStarting = starting;
    try {
      return await starting;
    } finally {
      if (watchStarting === starting) watchStarting = null;
    }
  };

  const refresh = async (): Promise<
    MstarViewBridgeResult<{ readonly ok: true; readonly snapshot: MstarStatusSnapshot }>
  > => {
    if (options.factoryExec.mstarStatusSnapshot === undefined) {
      return { ok: false, code: "IO_FAILED", message: "mstarStatusSnapshot is unavailable" };
    }
    const res = await options.factoryExec.mstarStatusSnapshot({
      ...resolveTargetArgs(),
      ...(options.root !== undefined ? { root: options.root } : {}),
      ...(options.pending !== undefined ? { pending: options.pending } : {}),
    });
    if (!res.ok) {
      return { ok: false, code: res.code, message: `mstar status snapshot failed: ${res.code}` };
    }

    const at = now();
    let next: MstarStatusSnapshot;
    if (res.value.fallbackRequired || !res.value.supported) {
      if (
        options.factoryExec.mstarViewList === undefined ||
        options.factoryExec.mstarViewDecisions === undefined
      ) {
        return {
          ok: false,
          code: "IO_FAILED",
          message: "snapshot fallback requires mstarViewList and mstarViewDecisions",
        };
      }
      const [listRes, decisionsRes] = await Promise.all([
        options.factoryExec.mstarViewList({
          ...resolveTargetArgs(),
          ...(options.root !== undefined ? { root: options.root } : {}),
          ...(options.pending !== undefined ? { pending: options.pending } : {}),
        }),
        options.factoryExec.mstarViewDecisions({
          ...resolveTargetArgs(),
          ...(options.pending !== undefined ? { pending: options.pending } : {}),
        }),
      ]);
      if (!listRes.ok) {
        return { ok: false, code: listRes.code, message: `mstar view list failed: ${listRes.code}` };
      }
      if (!decisionsRes.ok) {
        return {
          ok: false,
          code: decisionsRes.code,
          message: `mstar view decisions failed: ${decisionsRes.code}`,
        };
      }
      const listPayload = unwrapCliEnvelopeData(listRes.value.data);
      const decisionsPayload = unwrapCliEnvelopeData(decisionsRes.value.data);
      const bundles =
        isRecord(listPayload) && Array.isArray(listPayload.bundles)
          ? listPayload.bundles
          : Array.isArray(listPayload)
            ? listPayload
            : [];
      const decisionsRec = isRecord(decisionsPayload) ? decisionsPayload : null;
      const pendingDecisions =
        decisionsRec !== null && Array.isArray(decisionsRec.pendingDecisions)
          ? decisionsRec.pendingDecisions
          : decisionsRec !== null && Array.isArray(decisionsRec.pending)
            ? decisionsRec.pending
            : decisionsRec !== null && Array.isArray(decisionsRec.decisions)
              ? decisionsRec.decisions
              : Array.isArray(decisionsPayload)
                ? decisionsPayload
                : [];
      const records =
        decisionsRec !== null && Array.isArray(decisionsRec.records)
          ? decisionsRec.records
          : undefined;
      next = {
        source: "fallback",
        refreshedAt: at,
        execution: { runs: [], bundles },
        review: {
          bundles,
          pendingDecisions,
          ...(records !== undefined ? { records } : {}),
        },
        raw: { list: listRes.value.data, decisions: decisionsRes.value.data },
      };
    } else {
      next = normalizeSnapshotPayload(res.value.data, at);
    }

    snapshot = next;
    options.onSnapshot?.(next);
    return { ok: true, snapshot: next };
  };

  const drainWatch = async (): Promise<{
    readonly changedPaths: readonly string[];
    readonly refreshed: boolean;
  }> => {
    if (watchId === null || options.factoryExec.drainWatchEvents === undefined) {
      return { changedPaths: [], refreshed: false };
    }
    const drained = await options.factoryExec.drainWatchEvents({ watchId });
    if (!drained.ok || drained.value.events.length === 0) {
      return { changedPaths: [], refreshed: false };
    }
    const changedPaths = drained.value.events.map((event) => event.path);
    const refreshed = await refresh();
    return { changedPaths, refreshed: refreshed.ok };
  };

  const decide = async (request: MstarViewDecideInput): Promise<MstarViewDecideResult> => {
    // HARD RED LINE: Never allow AI / non-owner-click callers to invoke `mstar view decide`.
    if (request.humanConfirmed !== true || request.source !== "owner_click") {
      return {
        ok: false,
        code: "AI_DECIDE_FORBIDDEN",
        message: "mstar view decide requires humanConfirmed === true and source === 'owner_click'",
      };
    }
    if (!isValidExactBundle(request.bundle)) {
      return {
        ok: false,
        code: "INVALID_BUNDLE",
        message: "bundle must be an exact non-empty identifier without wildcards or traversal",
      };
    }
    if (
      typeof request.key !== "string" ||
      request.key.trim().length === 0 ||
      typeof request.action !== "string" ||
      request.action.trim().length === 0 ||
      (typeof request.revision !== "string" &&
        !(typeof request.revision === "number" && Number.isFinite(request.revision))) ||
      String(request.revision).trim().length === 0
    ) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        message: "key, revision, and action are required",
      };
    }
    if (options.factoryExec.mstarViewDecide === undefined) {
      return {
        ok: false,
        code: "IO_FAILED",
        message: "mstarViewDecide is unavailable",
      };
    }
    const targetArgs = resolveTargetArgs();
    const dedupeKey = JSON.stringify([
      request.bundle,
      request.key,
      String(request.revision),
      request.action,
      request.option ?? null,
      request.supersedes ?? null,
      targetArgs.repoHandle ?? null,
      targetArgs.harnessPath ?? null,
    ]);
    if (recordedDecisions.has(dedupeKey)) {
      return { ok: true, data: recordedDecisions.get(dedupeKey) };
    }
    const res = await options.factoryExec.mstarViewDecide({
      ...targetArgs,
      ...request,
      revision: String(request.revision),
    });
    if (!res.ok) {
      return {
        ok: false,
        code: res.code,
        message: `mstar view decide failed: ${res.code}`,
      };
    }
    if (recordedDecisions.size >= 512) {
      const oldest = recordedDecisions.keys().next().value;
      if (oldest !== undefined) recordedDecisions.delete(oldest);
    }
    recordedDecisions.set(dedupeKey, res.value.data);
    return { ok: true, data: res.value.data };
  };

  const serverInfo = (target?: {
    readonly repoHandle?: string;
    readonly harnessPath?: string;
  }): ActiveMstarServer | null => {
    if (target !== undefined) {
      return activeServers.get(scopeKeyFor(resolveScopeTarget(target))) ?? null;
    }
    const defaultMatch = activeServers.get(scopeKeyFor(resolveTargetArgs()));
    if (defaultMatch !== undefined) return defaultMatch;
    return activeServers.values().next().value ?? null;
  };

  const dispose = async (): Promise<void> => {
    disposed = true;
    const activeWatch = watchId;
    watchId = null;
    if (activeWatch !== null && options.factoryExec.stopWatch !== undefined) {
      await options.factoryExec.stopWatch({ watchId: activeWatch });
    }
    const servers = [...activeServers.values()];
    activeServers.clear();
    if (options.factoryExec.mstarViewServeStop !== undefined) {
      for (const server of servers) {
        await options.factoryExec.mstarViewServeStop({
          serverKey: server.serverKey,
        });
      }
    }
  };

  return {
    openNode,
    attachWatch,
    drainWatch,
    refresh,
    decide,
    lastSnapshot: () => snapshot,
    serverInfo,
    dispose,
  };
}
