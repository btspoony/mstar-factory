/**
 * Typed desktop adapter over the opaque `factory-exec` NSHM. Every native method answers a
 * JSON envelope `{ ok: true, value } | { ok: false, code }`; malformed output, an unknown code
 * or a rejected call maps to `IO_FAILED`, so callers only ever switch on the closed twenty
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
  "TIMEOUT",
  "HERDR_NOT_INSTALLED",
  "HERDR_UNAVAILABLE",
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

type RehydratedRepo =
  | (AttachedRepo & { readonly status: "active" })
  | { readonly repoHandle: string; readonly status: "stale" }
  | { readonly repoHandle: string; readonly status: "timeout"; readonly code: "TIMEOUT" };

export interface RepoRehydrateEntry {
  readonly repoHandle: string;
  readonly path?: string;
}

export interface RehydrateReposValue {
  readonly results: readonly RehydratedRepo[];
}

interface WorktreeIdentity {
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

interface DetachedRepo {
  readonly detached: boolean;
}

export interface HcVersion {
  readonly version: string;
  readonly minVersion: string;
  readonly capabilities: readonly string[];
  readonly optionalCapabilities?: readonly string[];
}

export interface HcMachine {
  readonly name: string;
  readonly state: string;
}

export interface HcTerminal {
  readonly address: string;
  readonly agent?: string | null;
  readonly cwd?: string | null;
  readonly exit_code?: number | null;
  readonly name?: string | null;
  readonly parent?: string | null;
  readonly reason?: string | null;
  readonly state?: string | null;
  readonly status?: string | null;
  readonly turn?: number | null;
  readonly where?: string | null;
}

export interface AllHcTerminals {
  readonly machines: readonly HcMachine[];
  readonly terminals: readonly HcTerminal[];
}

export interface HcTerminalDetail {
  readonly address: string;
  readonly created_ms: number | null;
  readonly finished_ms: number | null;
  readonly status_ms: number | null;
  readonly foreground: {
    readonly argv?: readonly string[];
    readonly cwd?: string | null;
    readonly name?: string | null;
    readonly pid?: number | null;
  } | null;
  readonly labels: Readonly<Record<string, string>>;
  readonly keep: boolean | null;
  readonly title: string | null;
}

export interface HerdrFocusResult {
  readonly focused: boolean;
  readonly address: string;
}

export interface HerdrTemplate {
  readonly name: string;
  readonly content: string;
}

export interface HerdrTemplatesResult {
  readonly templates: readonly HerdrTemplate[];
}

const WORKER_PROFILES = ["codex", "claude", "opencode", "dsh", "pi", "omp"] as const;

export type WorkerProfile = (typeof WORKER_PROFILES)[number];

export function isWorkerProfile(value: unknown): value is WorkerProfile {
  return typeof value === "string" && (WORKER_PROFILES as readonly string[]).includes(value);
}

export const MINDCORE_ENV_KEYS = [
  "MINDCORE_AUTHORITY_ROOT",
  "MINDCORE_JOURNAL_DIR",
  "MINDCORE_TENANT",
  "MINDCORE_MIND_ID",
  "MINDCORE_PRINCIPAL_ID",
] as const;

export type MindcoreEnvKey = (typeof MINDCORE_ENV_KEYS)[number];
export type MindcoreEnvMap = Readonly<Partial<Record<MindcoreEnvKey, string>>>;

export type WorkerSessionRole =
  | "orche"
  | "pm"
  | "mgr"
  | "drt"
  | "worker"
  | "gate"
  | "inspector";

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

export interface RunSessionRequest {
  readonly repoHandle?: string;
  readonly worktreeHandle?: string;
  readonly workerProfile?: WorkerProfile;
  readonly templateName?: string;
  readonly task: string;
  readonly labels: WorkerLabels;
  readonly name?: string;
  readonly parentAddress?: string;
  readonly keep?: boolean;
  readonly extraArgs?: readonly string[];
  readonly mindcoreEnv?: MindcoreEnvMap;
}

export interface RunSessionResult {
  readonly address: string;
  readonly name: string;
  readonly profile: WorkerProfile | string;
  readonly mode: "interactive" | "template";
  readonly state: string;
  readonly keep: boolean;
  readonly readyWaitMs: number;
  readonly isTemplateRun: boolean;
  readonly firstMessageSent: boolean | null;
  readonly labels: Readonly<Record<string, string>>;
}

export interface WorkerInfo {
  readonly address: string;
  readonly name: string;
  readonly profile: WorkerProfile;
  readonly state: string;
  readonly labels: Readonly<Record<string, string>>;
}

export interface GetWorkerRequest {
  readonly address: string;
  readonly expectedFactoryId: string;
}

export interface GetWorkerResult {
  readonly address: string;
  readonly name: string;
  readonly state: string;
  readonly status: string | null;
  readonly turn: number | null;
  readonly argv: readonly string[];
  readonly shellFallback: boolean;
  readonly labels: Readonly<Record<string, string>>;
}

export interface RmWorkerRequest {
  readonly address: string;
  readonly expectedFactoryId: string;
  readonly expectedCellId: string;
  readonly expectedDispatchId: string;
}

export interface RmWorkerResult {
  readonly removed: boolean;
}

export interface SendToWorkerRequest {
  readonly address: string;
  readonly expectedFactoryId: string;
  readonly expectedDispatchId: string;
  readonly text: string;
  readonly onlyIfStatus?: "idle" | "working";
}

export interface SendToWorkerResult {
  readonly sent: boolean;
  readonly started?: boolean;
  readonly status?: string;
  readonly turn?: number;
  readonly wait?: unknown;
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

export interface ReadHcTerminalTailRequest {
  readonly address: string;
  readonly lines?: number;
}

export interface ReadHcTerminalTailResult {
  readonly address: string;
  readonly text: string;
}

export interface HcTerminalLabelUpdate {
  readonly "mstar.alias"?: string;
  readonly "mstar.duty"?: string;
}

export interface SetHcTerminalLabelsRequest {
  readonly address: string;
  readonly labels: HcTerminalLabelUpdate;
}

export interface SetHcTerminalLabelsResult {
  readonly address: string;
  readonly labels: Readonly<Record<string, string>>;
}

export interface SendToAdoptedTerminalRequest {
  readonly address: string;
  readonly text: string;
  readonly onlyIfStatus?: "idle" | "working";
  readonly expectedAlias?: string;
  readonly expectedCwd?: string;
}

export interface StartHcEventsRequest {
  readonly factoryId?: string;
  readonly terminal?: string;
  readonly maxBuffer?: number;
  readonly unfiltered?: boolean;
}

export interface StartHcEventsResult {
  readonly subscriptionId: string;
  readonly maxBuffer: number;
}

export interface DrainHcEventsRequest {
  readonly subscriptionId: string;
  readonly maxEvents?: number;
}

export interface DrainHcEventsResult {
  readonly subscriptionId: string;
  readonly events: readonly Record<string, unknown>[];
  readonly dropped: number;
  readonly closed: boolean;
}

export interface StopHcEventsRequest {
  readonly subscriptionId?: string;
}

export interface StopHcEventsResult {
  readonly stopped: boolean;
  readonly count: number;
}

export interface StartOutboxWatchRequest {
  readonly factoryId: string;
  readonly outboxDir: string;
  readonly maxBuffer?: number;
}

export interface StartMstarWatchRequest {
  readonly repoHandle?: string;
  readonly harnessPath?: string;
  readonly maxBuffer?: number;
}

export interface StartWatchResult {
  readonly watchId: string;
  readonly kind: "outbox" | "mstar";
  readonly factoryId?: string;
  readonly watchedSubdirs?: readonly string[];
}

export interface DrainWatchEventsRequest {
  readonly watchId: string;
  readonly maxEvents?: number;
}

export interface WatchEventEntry {
  readonly path: string;
  readonly fileName?: string;
  readonly kind: string;
}

export interface DrainWatchEventsResult {
  readonly watchId: string;
  readonly events: readonly WatchEventEntry[];
  readonly dropped: number;
}

export interface StopWatchRequest {
  readonly watchId?: string;
}

export interface StopWatchResult {
  readonly stopped: boolean;
  readonly count: number;
}

export interface ScanOutboxRequest {
  readonly outboxDir: string;
  readonly maxBytes?: number;
}

export interface ScannedOutboxFile {
  readonly fileName: string;
  readonly content: string;
  readonly bytes: number;
}

export interface ScanOutboxResult {
  readonly files: readonly ScannedOutboxFile[];
}

export interface AckOutboxRequest {
  readonly outboxDir: string;
  readonly fileNames: readonly string[];
}

export interface AckOutboxResult {
  readonly acked: readonly string[];
}

export interface MstarStatusSnapshotRequest {
  readonly repoHandle?: string;
  readonly harnessPath?: string;
  readonly root?: string;
  readonly pending?: boolean;
}

export interface MstarStatusSnapshotResult {
  readonly supported: boolean;
  readonly fallbackRequired: boolean;
  readonly reason?: string;
  readonly data?: unknown;
}

export interface MstarViewListRequest {
  readonly repoHandle?: string;
  readonly harnessPath?: string;
  readonly root?: string;
  readonly pending?: boolean;
}

export interface MstarViewDecisionsRequest {
  readonly repoHandle?: string;
  readonly harnessPath?: string;
  readonly bundle?: string;
  readonly pending?: boolean;
  readonly since?: string;
}

export interface MstarViewDataResult {
  readonly data: unknown;
}

export interface MstarViewServeStartRequest {
  readonly repoHandle?: string;
  readonly harnessPath?: string;
  readonly lang?: "zh" | "en" | "auto";
}

export interface MstarViewServeStartResult {
  readonly serverKey: string;
  readonly origin: string;
  readonly token: string | null;
  readonly reused: boolean;
}

export interface MstarViewServeStopRequest {
  readonly serverKey?: string;
  readonly repoHandle?: string;
  readonly harnessPath?: string;
}

export interface MstarViewServeStopResult {
  readonly stopped: boolean;
  readonly count: number;
}

export interface ResolveMcpBinaryRequest {
  readonly path?: string;
}

export interface ResolvedMcpBinary {
  readonly path: string | null;
}

export interface MstarViewDecideRequest {
  readonly repoHandle?: string;
  readonly harnessPath?: string;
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
  sendToWorker(request: SendToWorkerRequest): Promise<FactoryExecResult<SendToWorkerResult>>;
  listWorkers(request: ListWorkersRequest): Promise<FactoryExecResult<WorkerList>>;
  readWorker(request: ReadWorkerRequest): Promise<FactoryExecResult<WorktreeStatus>>;
  killWorker(request: KillWorkerRequest): Promise<FactoryExecResult<WorkerKill>>;
  // Optional on the interface so existing V1 fake fixtures keep compiling; live ports
  // returned by `createFactoryExec` implement every V2 member (see LiveFactoryExecPort).
  runSession?(request: RunSessionRequest): Promise<FactoryExecResult<RunSessionResult>>;
  getWorker?(request: GetWorkerRequest): Promise<FactoryExecResult<GetWorkerResult>>;
  rmWorker?(request: RmWorkerRequest): Promise<FactoryExecResult<RmWorkerResult>>;
  startHcEvents?(request?: StartHcEventsRequest): Promise<FactoryExecResult<StartHcEventsResult>>;
  drainHcEvents?(request: DrainHcEventsRequest): Promise<FactoryExecResult<DrainHcEventsResult>>;
  stopHcEvents?(request?: StopHcEventsRequest): Promise<FactoryExecResult<StopHcEventsResult>>;
  startOutboxWatch?(request: StartOutboxWatchRequest): Promise<FactoryExecResult<StartWatchResult>>;
  startMstarWatch?(request: StartMstarWatchRequest): Promise<FactoryExecResult<StartWatchResult>>;
  drainWatchEvents?(request: DrainWatchEventsRequest): Promise<FactoryExecResult<DrainWatchEventsResult>>;
  stopWatch?(request?: StopWatchRequest): Promise<FactoryExecResult<StopWatchResult>>;
  scanOutbox?(request: ScanOutboxRequest): Promise<FactoryExecResult<ScanOutboxResult>>;
  ackOutbox?(request: AckOutboxRequest): Promise<FactoryExecResult<AckOutboxResult>>;
  mstarStatusSnapshot?(
    request?: MstarStatusSnapshotRequest,
  ): Promise<FactoryExecResult<MstarStatusSnapshotResult>>;
  mstarViewList?(request?: MstarViewListRequest): Promise<FactoryExecResult<MstarViewDataResult>>;
  mstarViewDecisions?(
    request?: MstarViewDecisionsRequest,
  ): Promise<FactoryExecResult<MstarViewDataResult>>;
  mstarViewServeStart?(
    request?: MstarViewServeStartRequest,
  ): Promise<FactoryExecResult<MstarViewServeStartResult>>;
  mstarViewServeStop?(
    request?: MstarViewServeStopRequest,
  ): Promise<FactoryExecResult<MstarViewServeStopResult>>;
  mstarViewDecide?(request: MstarViewDecideRequest): Promise<FactoryExecResult<MstarViewDataResult>>;
  resolveMcpBinary?(request?: ResolveMcpBinaryRequest): Promise<FactoryExecResult<ResolvedMcpBinary>>;
  listAllHcTerminals?(): Promise<FactoryExecResult<AllHcTerminals>>;
  getHcTerminalDetail?(address: string): Promise<FactoryExecResult<HcTerminalDetail>>;
  herdrFocus?(address: string): Promise<FactoryExecResult<HerdrFocusResult>>;
  listHerdrTemplates?(): Promise<FactoryExecResult<HerdrTemplatesResult>>;
  readHcTerminalTail?(
    request: ReadHcTerminalTailRequest,
  ): Promise<FactoryExecResult<ReadHcTerminalTailResult>>;
  setHcTerminalLabels?(
    request: SetHcTerminalLabelsRequest,
  ): Promise<FactoryExecResult<SetHcTerminalLabelsResult>>;
  sendToAdoptedTerminal?(
    request: SendToAdoptedTerminalRequest,
  ): Promise<FactoryExecResult<SendToWorkerResult>>;
}

export type LiveFactoryExecPort = Required<FactoryExecPort>;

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
  sendToWorker(requestJson: string): Promise<string>;
  listWorkers(requestJson: string): Promise<string>;
  readWorker(requestJson: string): Promise<string>;
  killWorker(requestJson: string): Promise<string>;
  runSession(requestJson: string): Promise<string>;
  getWorker(requestJson: string): Promise<string>;
  rmWorker(requestJson: string): Promise<string>;
  startHcEvents(requestJson: string): Promise<string>;
  drainHcEvents(requestJson: string): Promise<string>;
  stopHcEvents(requestJson: string): Promise<string>;
  startOutboxWatch(requestJson: string): Promise<string>;
  startMstarWatch(requestJson: string): Promise<string>;
  drainWatchEvents(requestJson: string): Promise<string>;
  stopWatch(requestJson: string): Promise<string>;
  scanOutbox(requestJson: string): Promise<string>;
  ackOutbox(requestJson: string): Promise<string>;
  mstarStatusSnapshot(requestJson: string): Promise<string>;
  mstarViewList(requestJson: string): Promise<string>;
  mstarViewDecisions(requestJson: string): Promise<string>;
  mstarViewServeStart(requestJson: string): Promise<string>;
  mstarViewServeStop(requestJson: string): Promise<string>;
  mstarViewDecide(requestJson: string): Promise<string>;
  resolveMcpBinary(requestJson: string): Promise<string>;
  listAllHcTerminals(): Promise<string>;
  getHcTerminalDetail(address: string): Promise<string>;
  herdrFocus(address: string): Promise<string>;
  listHerdrTemplates(): Promise<string>;
  readHcTerminalTail(requestJson: string): Promise<string>;
  setHcTerminalLabels(requestJson: string): Promise<string>;
  sendToAdoptedTerminal(requestJson: string): Promise<string>;
}

interface NativeFactoryExecBinding {
  readonly FactoryExec?: FactoryExecNativeModule;
}

interface FactoryExecOptions {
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

export function createFactoryExec(options: FactoryExecOptions = {}): LiveFactoryExecPort {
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
      if (typeof fn !== "function") return { ok: false, code: "IO_FAILED" };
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
    sendToWorker: (request) => call("sendToWorker", JSON.stringify(request)),
    listWorkers: (request) => call("listWorkers", JSON.stringify(request)),
    readWorker: (request) => call("readWorker", JSON.stringify(request)),
    killWorker: (request) => call("killWorker", JSON.stringify(request)),
    runSession: (request) => call("runSession", JSON.stringify(request)),
    getWorker: (request) => call("getWorker", JSON.stringify(request)),
    rmWorker: (request) => call("rmWorker", JSON.stringify(request)),
    startHcEvents: (request) => call("startHcEvents", JSON.stringify(request ?? {})),
    drainHcEvents: (request) => call("drainHcEvents", JSON.stringify(request)),
    stopHcEvents: (request) => call("stopHcEvents", JSON.stringify(request ?? {})),
    startOutboxWatch: (request) => call("startOutboxWatch", JSON.stringify(request)),
    startMstarWatch: (request) => call("startMstarWatch", JSON.stringify(request)),
    drainWatchEvents: (request) => call("drainWatchEvents", JSON.stringify(request)),
    stopWatch: (request) => call("stopWatch", JSON.stringify(request ?? {})),
    scanOutbox: (request) => call("scanOutbox", JSON.stringify(request)),
    ackOutbox: (request) => call("ackOutbox", JSON.stringify(request)),
    mstarStatusSnapshot: (request) => call("mstarStatusSnapshot", JSON.stringify(request ?? {})),
    mstarViewList: (request) => call("mstarViewList", JSON.stringify(request ?? {})),
    mstarViewDecisions: (request) => call("mstarViewDecisions", JSON.stringify(request ?? {})),
    mstarViewServeStart: (request) => call("mstarViewServeStart", JSON.stringify(request ?? {})),
    mstarViewServeStop: (request) => call("mstarViewServeStop", JSON.stringify(request ?? {})),
    mstarViewDecide: (request) => call("mstarViewDecide", JSON.stringify(request)),
    resolveMcpBinary: (request) => call("resolveMcpBinary", JSON.stringify(request ?? {})),
    listAllHcTerminals: () => call("listAllHcTerminals"),
    getHcTerminalDetail: (address) => call("getHcTerminalDetail", address),
    herdrFocus: (address) => call("herdrFocus", address),
    listHerdrTemplates: () => call("listHerdrTemplates"),
    readHcTerminalTail: (request) => call("readHcTerminalTail", JSON.stringify(request)),
    setHcTerminalLabels: (request) => call("setHcTerminalLabels", JSON.stringify(request)),
    sendToAdoptedTerminal: (request) => call("sendToAdoptedTerminal", JSON.stringify(request)),
  };
}
