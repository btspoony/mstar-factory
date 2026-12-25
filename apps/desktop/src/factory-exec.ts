/**
 * Typed desktop adapter over the opaque `factory-exec` NSHM. Every native method answers a
 * JSON envelope `{ ok: true, value } | { ok: false, code }`; malformed output, an unknown code
 * or a rejected call maps to `IO_FAILED`, so callers only ever switch on the closed seventeen
 * codes and never see host paths, PIDs or stderr.
 */
import { nativeModule } from "nsh";
import type { WorkerSnapshot } from "../../../packages/hub/src/bus.ts";

export type { WorkerSnapshot };

export const FACTORY_EXEC_CODES = [
  "INVALID_INPUT",
  "REPO_NOT_ATTACHED",
  "REPO_INVALID",
  "GITIGNORE_MISSING_MSTAR",
  "PATH_OUTSIDE_ANCHOR",
  "WORKTREE_NOT_OWNED",
  "WORKTREE_EXISTS",
  "WORKTREE_REMOVE_FAILED",
  "HC_NOT_INSTALLED",
  "HC_VERSION_UNSUPPORTED",
  "HC_UNAVAILABLE",
  "LABEL_INVALID",
  "LABEL_MISMATCH",
  "WORKER_PROFILE_UNSUPPORTED",
  "WORKER_NOT_FOUND",
  "IO_FAILED",
  "OUTPUT_TRUNCATED",
] as const;

export type FactoryExecCode = (typeof FACTORY_EXEC_CODES)[number];

export type FactoryExecResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: FactoryExecCode };

export interface AttachedRepo {
  readonly repoHandle: string;
  readonly displayName: string;
  readonly defaultBranch: string;
  readonly ignoresMstar: boolean;
  readonly headCommit: string;
}

export type RehydratedRepo =
  | (AttachedRepo & { readonly status: "active" })
  | { readonly repoHandle: string; readonly status: "stale" };

export interface RepoRehydrateEntry {
  readonly repoHandle: string;
  readonly path?: string;
}

export interface RehydrateReposValue {
  readonly results: readonly RehydratedRepo[];
}

export interface WorktreeIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly birthtimeMs: number;
}

export interface WorktreeInfo {
  readonly worktreeHandle: string;
  readonly factoryId: string;
  readonly cellId: string;
  readonly branch: string;
  readonly baseHead: string;
  readonly identity: WorktreeIdentity;
}

export interface CreateWorktreeRequest {
  readonly repoHandle: string;
  readonly factoryId: string;
  readonly cellId: string;
  readonly baseRef?: string;
  readonly charterText?: string;
}

export interface OpenWorktreeRequest {
  readonly repoHandle: string;
  readonly factoryId: string;
  readonly cellId: string;
}

export interface RemoveWorktreeRequest {
  readonly worktreeHandle: string;
  readonly expectIdentity: WorktreeIdentity;
}

export interface WorktreeStatus {
  readonly text: string;
}

export interface DiffSummary {
  readonly statText: string;
}

export interface WorktreeHead {
  readonly head: string;
}

export interface RemovedWorktree {
  readonly removed: boolean;
}

export interface DetachedRepo {
  readonly detached: boolean;
}

export interface HcVersion {
  readonly version: string;
  readonly minVersion: string;
  readonly capabilities: readonly string[];
}

export const WORKER_PROFILES = ["codex", "claude", "opencode", "dsh", "pi", "omp"] as const;

export type WorkerProfile = (typeof WORKER_PROFILES)[number];

export function isWorkerProfile(value: unknown): value is WorkerProfile {
  return typeof value === "string" && (WORKER_PROFILES as readonly string[]).includes(value);
}

export type WorkerSessionRole = "worker" | "gate" | "inspector";

/** The six caller labels; Rust injects `owner_app = "mstar-factory"`. */
export interface WorkerLabels {
  readonly factory_id: string;
  readonly order_id: string;
  readonly cell_id: string;
  readonly dispatch_id: string;
  readonly session_role: WorkerSessionRole;
  readonly attempt_no: string;
  readonly owner_app?: "mstar-factory";
}

export interface RunWorkerRequest {
  readonly worktreeHandle: string;
  readonly workerProfile: WorkerProfile;
  readonly task: string;
  readonly labels: WorkerLabels;
  readonly name?: string;
  readonly parentAddress?: string;
  readonly keep?: boolean;
}

export interface WorkerInfo {
  readonly address: string;
  readonly name: string;
  readonly profile: WorkerProfile;
  readonly state: string;
  readonly labels: Readonly<Record<string, string>>;
}

export interface SendToWorkerRequest {
  readonly address: string;
  readonly expectedFactoryId: string;
  readonly expectedDispatchId: string;
  readonly text: string;
  readonly onlyIfStatus?: "idle" | "working";
}

export interface ListWorkersRequest {
  readonly factoryId: string;
  readonly includeFinished?: boolean;
}

export interface ReadWorkerRequest {
  readonly address: string;
  readonly expectedFactoryId: string;
  readonly lines?: number;
}

export interface KillWorkerRequest {
  readonly address: string;
  readonly expectedFactoryId: string;
  readonly expectedCellId: string;
  readonly expectedDispatchId: string;
}

export interface WorkerList {
  readonly workers: readonly WorkerSnapshot[];
}

export interface WorkerKill {
  readonly killed: boolean;
  readonly state: string;
}

export interface FactoryExecPort {
  attachRepo(path: string): Promise<FactoryExecResult<AttachedRepo>>;
  rehydrateRepos(entries: readonly RepoRehydrateEntry[]): Promise<FactoryExecResult<RehydrateReposValue>>;
  verifyRepo(handle: string): Promise<FactoryExecResult<AttachedRepo>>;
  detachRepo(handle: string): Promise<FactoryExecResult<DetachedRepo>>;
  createWorktree(request: CreateWorktreeRequest): Promise<FactoryExecResult<WorktreeInfo>>;
  openWorktree(request: OpenWorktreeRequest): Promise<FactoryExecResult<WorktreeInfo>>;
  worktreeStatus(handle: string): Promise<FactoryExecResult<WorktreeStatus>>;
  diffSummary(handle: string, baseRef?: string): Promise<FactoryExecResult<DiffSummary>>;
  worktreeHead(handle: string): Promise<FactoryExecResult<WorktreeHead>>;
  removeWorktree(request: RemoveWorktreeRequest): Promise<FactoryExecResult<RemovedWorktree>>;
  probeHcVersion(): Promise<FactoryExecResult<HcVersion>>;
  runWorker(request: RunWorkerRequest): Promise<FactoryExecResult<WorkerInfo>>;
  sendToWorker(request: SendToWorkerRequest): Promise<FactoryExecResult<{ readonly sent: boolean }>>;
  listWorkers(request: ListWorkersRequest): Promise<FactoryExecResult<WorkerList>>;
  readWorker(request: ReadWorkerRequest): Promise<FactoryExecResult<WorktreeStatus>>;
  killWorker(request: KillWorkerRequest): Promise<FactoryExecResult<WorkerKill>>;
}

/** The `Promise<string>` JSON methods of the `factory-exec` nshm (`.nsh/types/factory-exec.d.ts`). */
export interface FactoryExecNativeModule {
  attachRepo(repoPath: string): Promise<string>;
  rehydrateRepos(entriesJson: string): Promise<string>;
  verifyRepo(repoHandle: string): Promise<string>;
  detachRepo(repoHandle: string): Promise<string>;
  createWorktree(requestJson: string): Promise<string>;
  openWorktree(requestJson: string): Promise<string>;
  worktreeStatus(worktreeHandle: string): Promise<string>;
  diffSummary(worktreeHandle: string, baseRef?: string | null): Promise<string>;
  worktreeHead(worktreeHandle: string): Promise<string>;
  removeWorktree(requestJson: string): Promise<string>;
  probeHcVersion(): Promise<string>;
  runWorker(requestJson: string): Promise<string>;
  sendToWorker(requestJson: string): Promise<string>;
  listWorkers(requestJson: string): Promise<string>;
  readWorker(requestJson: string): Promise<string>;
  killWorker(requestJson: string): Promise<string>;
}

interface NativeFactoryExecBinding {
  readonly FactoryExec?: FactoryExecNativeModule;
}

export interface FactoryExecOptions {
  /** Test seam: an explicit native module, or `null` to disable native calls. */
  readonly native?: FactoryExecNativeModule | null;
}

function isFactoryExecCode(value: unknown): value is FactoryExecCode {
  return typeof value === "string" && (FACTORY_EXEC_CODES as readonly string[]).includes(value);
}

function parseEnvelope<T>(raw: unknown): FactoryExecResult<T> {
  if (typeof raw !== "string") return { ok: false, code: "IO_FAILED" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, code: "IO_FAILED" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, code: "IO_FAILED" };
  }
  const record = parsed as Record<string, unknown>;
  if (record.ok === true && Object.hasOwn(record, "value")) {
    return { ok: true, value: record.value as T };
  }
  if (record.ok === false && isFactoryExecCode(record.code)) {
    return { ok: false, code: record.code };
  }
  return { ok: false, code: "IO_FAILED" };
}

export function createFactoryExec(options: FactoryExecOptions = {}): FactoryExecPort {
  let bound: FactoryExecNativeModule | null | undefined = options.native;
  const resolve = (): FactoryExecNativeModule | null => {
    if (bound !== undefined) return bound;
    try {
      const binding = nativeModule<NativeFactoryExecBinding>("factory-exec");
      bound = binding.FactoryExec ?? (binding as unknown as FactoryExecNativeModule);
    } catch {
      bound = null;
    }
    return bound;
  };

  const call = async <T>(
    method: keyof FactoryExecNativeModule,
    ...args: unknown[]
  ): Promise<FactoryExecResult<T>> => {
    const native = resolve();
    if (native === null) return { ok: false, code: "IO_FAILED" };
    try {
      const fn = native[method] as (...a: unknown[]) => Promise<string>;
      return parseEnvelope<T>(await fn(...args));
    } catch {
      return { ok: false, code: "IO_FAILED" };
    }
  };

  return {
    attachRepo: (path) => call("attachRepo", path),
    rehydrateRepos: (entries) => call("rehydrateRepos", JSON.stringify(entries)),
    verifyRepo: (handle) => call("verifyRepo", handle),
    detachRepo: (handle) => call("detachRepo", handle),
    createWorktree: (request) => call("createWorktree", JSON.stringify(request)),
    openWorktree: (request) => call("openWorktree", JSON.stringify(request)),
    worktreeStatus: (handle) => call("worktreeStatus", handle),
    diffSummary: (handle, baseRef) => call("diffSummary", handle, baseRef ?? null),
    worktreeHead: (handle) => call("worktreeHead", handle),
    removeWorktree: (request) => call("removeWorktree", JSON.stringify(request)),
    probeHcVersion: () => call("probeHcVersion"),
    runWorker: (request) => call("runWorker", JSON.stringify(request)),
    sendToWorker: (request) => call("sendToWorker", JSON.stringify(request)),
    listWorkers: (request) => call("listWorkers", JSON.stringify(request)),
    readWorker: (request) => call("readWorker", JSON.stringify(request)),
    killWorker: (request) => call("killWorker", JSON.stringify(request)),
  };
}
