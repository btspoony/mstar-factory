import { nativeModule, signal, type Accessor } from "nsh";
import {
  checkForUpdate,
  downloadUpdate,
  installAndRestart,
  type AppUpdate,
} from "nsh/updater";

/** The update flow as the console shows it: `idle` is the resting state;
 * `checking`, `downloading` and `installing` are busy; `available`, `ready`
 * and `deferred` carry the found update's version; `verifying` is the
 * window after `installAndRestart` resolved, before this process is gone;
 * `error` always carries the named refusal `code` and a readable `reason`,
 * and never swallows a failed check, download or install. */
export type UpdaterStatus =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "deferred"
  | "installing"
  | "verifying"
  | "error";

/** The release lock this build carries, read from the native coordinator. */
export interface ReleaseLock {
  readonly appVersion: string;
  readonly node: string;
  readonly dsh: string;
}

/** The console's one update state: the version lock, the found update's
 * version, download progress and the last named refusal. */
export interface UpdaterState {
  readonly status: UpdaterStatus;
  readonly lock: ReleaseLock | null;
  readonly updateVersion: string | null;
  readonly received: number | null;
  readonly total: number | null;
  readonly code: string | null;
  readonly reason: string | null;
}

/** The native coordinator's parsed JSON answers; every refusal keeps its
 * named `code` so the console can name what refused. */
export interface PrepareAnswer {
  readonly status: "prepared" | "deferred" | "unavailable";
  readonly code?: string | null;
  readonly reason?: string | null;
}

export interface BeginAnswer {
  readonly status: "begun" | "idle" | "unavailable";
  readonly code?: string | null;
  readonly reason?: string | null;
}

export interface SettleAnswer {
  readonly status: "cleared" | "idle" | "waiting" | "unavailable";
  readonly code?: string | null;
  readonly reason?: string | null;
}

/** The rollback state as the native helper reports it: what a pending or
 * rolled-back attempt was, so the console can surface it instead of hiding
 * it. */
export interface RollbackStatus {
  readonly status: "idle" | "pending" | "rolled-back";
  readonly target: string | null;
  readonly previousVersion: string | null;
  readonly helperRunning: boolean;
}

/** The `Promise<string>` JSON methods of the `updater-native` nshm. TSX
 * keeps no filesystem, process or network grant; the module owns the Hub
 * reads, the update state and the rollback helper. */
export interface NativeUpdaterModule {
  releaseLock(): Promise<string>;
  hubStatus(): Promise<string>;
  prepareUpdate(target: string, build?: number | null): Promise<string>;
  beginInstall(): Promise<string>;
  completeUpdate(): Promise<string>;
  cancelUpdate(): Promise<string>;
  updateStatus(): Promise<string>;
}

/** What this controller needs of NSH's `nsh/updater`: the check/download/
 * restart flow. `installOnQuit` is deliberately not part of it — this
 * iteration restarts only from the user's explicit action. */
export interface NshUpdaterApi {
  checkForUpdate(): Promise<AppUpdate | null>;
  downloadUpdate(onProgress: (progress: { received: number; total?: number | null }) => void): Promise<void>;
  installAndRestart(): Promise<void>;
}

/** Test seams, as `src/shortcut.ts`'s `ShortcutOptions`: a fake NSH updater,
 * a fake native module, or neither. */
export interface UpdaterOptions {
  updater?: NshUpdaterApi;
  native?: NativeUpdaterModule | null;
}

export interface UpdaterControl {
  readonly state: Accessor<UpdaterState>;
  check(): Promise<void>;
  download(): Promise<void>;
  /** Prepares the found update natively (`prepareUpdate(update.version)`),
   * then `beginInstall()` immediately before `installAndRestart`; a
   * deferred or refused preparation never installs, and a failed install
   * withdraws the attempt with `cancelUpdate()`. */
  restart(): Promise<void>;
  /** After the app mounts: settles a started update with the native
   * `completeUpdate()` and reads the rollback state back, so a pending
   * rollback or trial is visible in the console. */
  onAppMount(): Promise<void>;
  dismiss(): void;
}

const NATIVE_UNAVAILABLE = "UPDATER_NATIVE_UNAVAILABLE";

/** A plain-data refusal: the resolved boundary for the native module, so a
 * caller needs no typed class bridge over the engine. */
export interface Refusal {
  readonly code: string;
  readonly reason: string;
}

export function namedError(error: unknown): Refusal {
  const value = error as { code?: unknown; message?: unknown } | null | undefined;
  const code = typeof value?.code === "string" && value.code ? value.code : "UPDATE_FAILED";
  const reason = typeof value?.message === "string" && value.message ? value.message : "未知错误 / Unknown error";
  return { code, reason };
}

export function parseJson<T>(raw: string, what: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw { code: "INVALID_NATIVE_JSON", message: `${what} answered invalid JSON` };
  }
}

const IDLE: UpdaterState = {
  status: "idle",
  lock: null,
  updateVersion: null,
  received: null,
  total: null,
  code: null,
  reason: null,
};

const busy = (status: UpdaterStatus) =>
  status === "checking" || status === "downloading" || status === "installing" || status === "verifying";

export function createUpdater(options: UpdaterOptions = {}): UpdaterControl {
  const updater = options.updater ?? {
    checkForUpdate,
    downloadUpdate: (onProgress) => downloadUpdate(onProgress),
    installAndRestart,
  };
  let bound: NativeUpdaterModule | null | undefined = options.native;
  const state = signal<UpdaterState>(IDLE);
  let generation = 0;

  function set(patch: Partial<UpdaterState>) {
    state.set({ ...state(), ...patch });
  }

  function safeNative(): NativeUpdaterModule | null {
    if (bound === undefined) {
      try {
        bound = nativeModule<NativeUpdaterModule>("updater-native");
      } catch {
        bound = null;
      }
    }
    if (bound) return bound;
    return null;
  }

  async function readLock(): Promise<ReleaseLock | null> {
    const native = safeNative();
    if (!native) {
      set({ status: "error", code: NATIVE_UNAVAILABLE, reason: "更新协调器不可用 / Update coordinator unavailable" });
      return null;
    }
    const lock = parseJson<ReleaseLock>(await native.releaseLock(), "releaseLock");
    set({ lock });
    return lock;
  }

  async function cancelNative(): Promise<void> {
    const native = safeNative();
    if (!native) return;
    try {
      await native.cancelUpdate();
    } catch {
      // Withdrawal is best-effort; the install failure is already surfaced.
    }
  }

  async function check() {
    const current = state();
    if (busy(current.status)) {
      set({
        status: "error",
        code: "UPDATE_BUSY",
        reason: "一次更新正在进行,请等待其完成 / An update step is already running",
      });
      return;
    }
    const mine = ++generation;
    set({ status: "checking", code: null, reason: null });
    try {
      const update = await updater.checkForUpdate();
      if (mine !== generation) return;
      if (!update) {
        set({ status: "idle", updateVersion: null, received: null, total: null });
        return;
      }
      set({ status: "available", updateVersion: update.version, received: null, total: null });
    } catch (error) {
      if (mine !== generation) return;
      const refusal = namedError(error);
      set({ status: "error", code: refusal.code, reason: refusal.reason });
    }
  }

  async function download() {
    if (state().status !== "available") return;
    const mine = ++generation;
    set({ status: "downloading", received: 0, total: null, code: null, reason: null });
    try {
      await updater.downloadUpdate((progress) => {
        if (mine !== generation) return;
        set({ received: progress.received, total: progress.total ?? null });
      });
      if (mine !== generation) return;
      set({ status: "ready" });
    } catch (error) {
      if (mine !== generation) return;
      const refusal = namedError(error);
      set({ status: "error", code: refusal.code, reason: refusal.reason });
    }
  }

  async function restart() {
    const current = state();
    if (current.status !== "ready" && current.status !== "deferred") return;
    if (!current.updateVersion) return;
    const version = current.updateVersion;
    const mine = ++generation;
    set({ status: "installing", code: null, reason: null });
    const native = safeNative();
    if (!native) {
      set({
        status: "error",
        code: NATIVE_UNAVAILABLE,
        reason: "更新协调器不可用,未安装 / Update coordinator unavailable, nothing was installed",
      });
      return;
    }
    let prepare: PrepareAnswer;
    try {
      prepare = parseJson<PrepareAnswer>(await native.prepareUpdate(version), "prepareUpdate");
    } catch (error) {
      if (mine !== generation) return;
      const refusal = namedError(error);
      set({ status: "error", code: refusal.code, reason: refusal.reason });
      return;
    }
    if (mine !== generation) return;
    if (prepare.status !== "prepared") {
      if (prepare.status === "deferred") {
        set({ status: "deferred", code: prepare.code ?? null, reason: prepare.reason ?? null });
      } else {
        set({ status: "error", code: prepare.code ?? "UPDATE_UNAVAILABLE", reason: prepare.reason ?? null });
      }
      return;
    }
    let begin: BeginAnswer;
    try {
      begin = parseJson<BeginAnswer>(await native.beginInstall(), "beginInstall");
    } catch (error) {
      if (mine !== generation) return;
      const refusal = namedError(error);
      set({ status: "error", code: refusal.code, reason: refusal.reason });
      await cancelNative();
      return;
    }
    if (mine !== generation) return;
    if (begin.status !== "begun") {
      set({ status: "error", code: begin.code ?? "UPDATE_EXPIRED", reason: begin.reason ?? null });
      await cancelNative();
      return;
    }
    try {
      await updater.installAndRestart();
      if (mine !== generation) return;
      set({ status: "verifying" });
    } catch (error) {
      if (mine !== generation) return;
      const refusal = namedError(error);
      set({ status: "error", code: refusal.code, reason: refusal.reason });
      await cancelNative();
    }
  }

  async function onAppMount() {
    const mine = ++generation;
    let lock: ReleaseLock | null;
    try {
      lock = await readLock();
    } catch (error) {
      if (mine === generation) {
        const refusal = namedError(error);
        set({ status: "error", code: refusal.code, reason: refusal.reason });
      }
      return;
    }
    if (!lock) return;
    const native = safeNative();
    if (!native) return;
    let rollback: RollbackStatus;
    try {
      rollback = parseJson<RollbackStatus>(await native.updateStatus(), "updateStatus");
    } catch (error) {
      if (mine === generation) {
        const refusal = namedError(error);
        set({ status: "error", code: refusal.code, reason: refusal.reason });
      }
      return;
    }
    if (rollback.status === "pending") {
      // A previous attempt never settled: report truthfully, then settle it.
      set({ status: "verifying" });
    }
    let settle: SettleAnswer;
    try {
      settle = parseJson<SettleAnswer>(await native.completeUpdate(), "completeUpdate");
    } catch (error) {
      if (mine === generation) {
        const refusal = namedError(error);
        set({ status: "error", code: refusal.code, reason: refusal.reason });
      }
      return;
    }
    if (mine !== generation) return;
    if (settle.status === "cleared" || settle.status === "idle") {
      if (rollback.status === "pending") set({ status: "idle", code: null, reason: null });
      return;
    }
    set({ status: "error", code: settle.code ?? "UPDATE_SETTLE_FAILED", reason: settle.reason ?? null });
  }

  function dismiss() {
    ++generation;
    set({ status: "idle", code: null, reason: null });
  }

  return { state, check, download, restart, onAppMount, dismiss };
}

export type { AppUpdate };

/** The shell's seam: everything the console needs of the updater. */
export interface ShellUpdater {
  readonly state: Accessor<UpdaterState>;
  check(): Promise<void>;
  download(): Promise<void>;
  restart(): Promise<void>;
  onAppMount(): Promise<void>;
  dismiss(): void;
}

let singleton: UpdaterControl | null = null;

/** The app's updater: built lazily so the module loads even where the
 * `updater-native` nshm is not compiled (a test run, say) — the console
 * then reports the coordinator as unavailable instead of crashing. */
export function appUpdater(): UpdaterControl {
  singleton ??= createUpdater();
  return singleton;
}
