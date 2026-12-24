import { nativeModule, signal, type Accessor } from "nsh";
import {
  checkForUpdate,
  downloadUpdate,
  installAndRestart,
  type AppUpdate,
} from "nsh/updater";
import { hubActivity } from "./single-process-hub";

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
interface ReleaseLock {
  readonly appVersion: string;
}

/** The rollback state as the native helper reports it (the
 * `updateStatus()` contract: idle/pending carry `failedCopy`/`restored` as
 * null; rolled-back carries the failed copy's path string and normally
 * `restored: true`, with `target`/`previousVersion` null after the marker
 * is removed), preserved in the console independently of the transient
 * check/download/install status, so a restored trial stays visible after
 * the settle that reported it. */
export interface RollbackStatus {
  readonly status: "idle" | "pending" | "rolled-back";
  readonly target: string | null;
  readonly previousVersion: string | null;
  readonly previousBuild: number | null;
  readonly backup: string | null;
  readonly healthVersion: string | null;
  readonly helperRunning: boolean;
  readonly cancelled: boolean;
  /** The path of the failed copy the helper kept, once a rollback ran. */
  readonly failedCopy: string | null;
  /** Whether the restore completed; null until a rollback records it. */
  readonly restored: boolean | null;
}

/** What a failed step needs before the flow can be trusted again:
 * `settle` — the health write that commits a mounted update never
 * confirmed, or a pending attempt that is not this app's to withdraw (another
 * bundle's, or a bundle the attempt does not describe); `cancel` — the install
 * was interrupted before the bundle was replaced, so only a withdrawal can
 * clear this app's attempt. `null` means no recovery pending. */
type RecoveryAction = "settle" | "cancel";

/** The native coordinator's parsed and validated JSON answers; every
 * refusal keeps its named `code` so the console can name what refused. */
interface PrepareAnswer {
  readonly status: "prepared" | "deferred" | "unavailable";
  readonly code: string | null;
  readonly reason: string | null;
}

interface BeginAnswer {
  readonly status: "begun" | "idle" | "unavailable";
  readonly code: string | null;
  readonly reason: string | null;
}

interface SettleAnswer {
  readonly status: "cleared" | "idle" | "waiting" | "unavailable";
  readonly code: string | null;
  readonly reason: string | null;
}

interface CancelAnswer {
  readonly status: "cancelled" | "idle" | "unavailable";
  readonly code: string | null;
  readonly reason: string | null;
}

/** The `Promise<string>` JSON methods of the `updater-native` nshm. TSX
 * keeps no filesystem or process grant; the module owns the update state
 * and the rollback helper. */
export interface NativeUpdaterModule {
  releaseLock(): Promise<string>;
  prepareUpdate(target: string, build?: number | null, activeWork?: number): Promise<string>;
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
 * a fake native module, an in-process activity gate, or none of them. */
interface UpdaterOptions {
  updater?: NshUpdaterApi;
  native?: NativeUpdaterModule | null;
  hub?: { activeWork(): number; drain(): Promise<void>; resume?(): Promise<void> };
}

/** The console's one update state: the version lock, the found update's
 * version, download progress, the preserved rollback/trial report and the
 * last named refusal. When `recovery` is set, `recoveryCode` and
 * `recoveryReason` carry the refusal that needs retrying (the withdrawal
 * failure beside a preserved install error, or the settle refusal), so the
 * console can show both. */
export interface UpdaterState {
  readonly status: UpdaterStatus;
  readonly lock: ReleaseLock | null;
  readonly updateVersion: string | null;
  readonly received: number | null;
  readonly total: number | null;
  readonly code: string | null;
  readonly reason: string | null;
  readonly rollback: RollbackStatus | null;
  readonly recovery: RecoveryAction | null;
  readonly recoveryCode: string | null;
  readonly recoveryReason: string | null;
}

export interface UpdaterControl {
  readonly state: Accessor<UpdaterState>;
  /** A no-op while any step is busy: no state change, no generation bump,
   * so an in-flight operation keeps owning the state and its native
   * attempt. */
  check(): Promise<void>;
  download(): Promise<void>;
  /** Prepares the found update natively with `prepareUpdate(update.version, null,
   * hub.activeWork())` before touching the in-process Hub, so a deferred or refused
   * preparation leaves it running. Only a `prepared` answer drains the Hub
   * (`hub.drain()`), then `beginInstall()` runs immediately before `installAndRestart`;
   * a failed begin or install resumes the Hub and withdraws the attempt with
   * `cancelUpdate()` — a failed withdrawal is surfaced with a `recovery: "cancel"` retry. */
  restart(): Promise<void>;
  /** After the app mounts, and retryable from the UI: settles a started
   * update with the native `completeUpdate()` and refreshes the preserved
   * rollback report, independent of the user-operation generation. */
  settle(): Promise<void>;
  /** Retries withdrawing a failed install's native attempt
   * (`cancelUpdate`) after `recovery: "cancel"`. */
  withdraw(): Promise<void>;
  /** The mount entry point; one settle round, retryable through `settle`. */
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

function namedError(error: unknown): Refusal {
  const value = error as { code?: unknown; message?: unknown; reason?: unknown } | null | undefined;
  const code = typeof value?.code === "string" && value.code ? value.code : "UPDATE_FAILED";
  const reason =
    typeof value?.message === "string" && value.message
      ? value.message
      : typeof value?.reason === "string" && value.reason
        ? value.reason
        : "未知错误 / Unknown error";
  return { code, reason };
}

/** A nullable field of a native payload: null is legitimate; a wrong
 * non-null type is a payload refusal, never silently normalized. */
function nullableString(value: unknown, what: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw invalidPayload(what);
  return value;
}

function nullableNumber(value: unknown, what: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalidPayload(what);
  return value;
}

function nullableBoolean(value: unknown, what: string): boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "boolean") throw invalidPayload(what);
  return value;
}

function invalidPayload(what: string): Refusal {
  return { code: "INVALID_NATIVE_PAYLOAD", reason: `${what} answered valid JSON with an invalid shape` };
}

/** Asserts only object-ness at the boundary; every field a validator uses
 * is then checked with `typeof` against the named payload type. */
function asFields(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidPayload(what);
  return value as Record<string, unknown>;
}

/** Validates the parsed JSON of one native call: object shape, status
 * discriminant and the nullable field types, before any use. */
function parseNative<T>(raw: string, what: string, validate: (value: unknown) => T): T {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw { code: "INVALID_NATIVE_JSON", message: `${what} answered invalid JSON` };
  }
  return validate(value);
}

function validateAnswer(value: unknown, what: string, statuses: readonly string[]): Record<string, unknown> {
  const answer = asFields(value, what);
  if (!statuses.includes(answer.status as string)) throw invalidPayload(what);
  return answer;
}

function nullableRefusalFields(value: Record<string, unknown>): { code: string | null; reason: string | null } {
  return { code: nullableString(value.code, "refusal fields"), reason: nullableString(value.reason, "refusal fields") };
}

function validateLock(value: unknown): ReleaseLock {
  const lock = asFields(value, "releaseLock");
  if (typeof lock.appVersion !== "string") throw invalidPayload("releaseLock");
  return { appVersion: lock.appVersion };
}

function validatePrepare(value: unknown): PrepareAnswer {
  const answer = validateAnswer(value, "prepareUpdate", ["prepared", "deferred", "unavailable"]);
  return { status: answer.status as PrepareAnswer["status"], ...nullableRefusalFields(answer) };
}

function validateBegin(value: unknown): BeginAnswer {
  const answer = validateAnswer(value, "beginInstall", ["begun", "idle", "unavailable"]);
  return { status: answer.status as BeginAnswer["status"], ...nullableRefusalFields(answer) };
}

function validateSettle(value: unknown): SettleAnswer {
  const answer = validateAnswer(value, "completeUpdate", ["cleared", "idle", "waiting", "unavailable"]);
  return { status: answer.status as SettleAnswer["status"], ...nullableRefusalFields(answer) };
}

function validateCancel(value: unknown): CancelAnswer {
  const answer = validateAnswer(value, "cancelUpdate", ["cancelled", "idle", "unavailable"]);
  return { status: answer.status as CancelAnswer["status"], ...nullableRefusalFields(answer) };
}

function validateRollback(value: unknown): RollbackStatus {
  const report = asFields(value, "updateStatus");
  if (!["idle", "pending", "rolled-back"].includes(report.status as string)) throw invalidPayload("updateStatus");
  if (typeof report.helperRunning !== "boolean" || typeof report.cancelled !== "boolean") {
    throw invalidPayload("updateStatus");
  }
  return {
    status: report.status as RollbackStatus["status"],
    target: nullableString(report.target, "updateStatus target"),
    previousVersion: nullableString(report.previousVersion, "updateStatus previousVersion"),
    previousBuild: nullableNumber(report.previousBuild, "updateStatus previousBuild"),
    backup: nullableString(report.backup, "updateStatus backup"),
    healthVersion: nullableString(report.healthVersion, "updateStatus healthVersion"),
    helperRunning: report.helperRunning,
    cancelled: report.cancelled,
    failedCopy: nullableString(report.failedCopy, "updateStatus failedCopy"),
    restored: nullableBoolean(report.restored, "updateStatus restored"),
  };
}

const IDLE: UpdaterState = {
  status: "idle",
  lock: null,
  updateVersion: null,
  received: null,
  total: null,
  code: null,
  reason: null,
  rollback: null,
  recovery: null,
  recoveryCode: null,
  recoveryReason: null,
};

const busy = (status: UpdaterStatus) =>
  status === "checking" || status === "downloading" || status === "installing" || status === "verifying";

/** What the `updater-native` nshm exports: the module namespace carries
 * the `Updater` unit (`.nsh/types/updater-native.d.ts`). */
interface NativeUpdaterBinding {
  readonly Updater?: NativeUpdaterModule;
}

export function createUpdater(options: UpdaterOptions = {}): UpdaterControl {
  const hub = options.hub;
  const updater = options.updater ?? {
    checkForUpdate,
    downloadUpdate: (onProgress) => downloadUpdate(onProgress),
    installAndRestart,
  };
  let bound: NativeUpdaterModule | null | undefined = options.native;
  const state = signal<UpdaterState>(IDLE);
  let generation = 0;
  // The mount lifecycle owns its generation: a user check overlapping a
  // settle must never suppress a settlement error.
  let mountGeneration = 0;
  // Single-flight before the first await: the panel offers both recovery
  // actions while their promise runs, and two native mutations would share
  // one temporary file and one attempt.
  let settling = false;
  let withdrawing = false;

  function set(patch: Partial<UpdaterState>) {
    state.set({ ...state(), ...patch });
  }

  function safeNative(): NativeUpdaterModule | null {
    if (bound === undefined) {
      try {
        const binding = nativeModule<NativeUpdaterBinding>("updater-native");
        bound = binding.Updater ?? (binding as unknown as NativeUpdaterModule);
      } catch {
        bound = null;
      }
    }
    return bound;
  }

  async function fetchNative<T>(
    method: keyof NativeUpdaterModule,
    what: string,
    validate: (value: unknown) => T,
    ...args: unknown[]
  ): Promise<T> {
    const native = safeNative();
    if (!native) {
      throw { code: NATIVE_UNAVAILABLE, message: "更新协调器不可用 / Update coordinator unavailable" };
    }
    const raw: string = await (native[method] as (...a: unknown[]) => Promise<string>)(...args);
    return parseNative(raw, what, validate);
  }

  async function readLock(): Promise<ReleaseLock | null> {
    const lock = await fetchNative("releaseLock", "releaseLock", validateLock);
    set({ lock });
    return lock;
  }

  /** Withdraws the native attempt of a failed install. Resolves with null
   * when the attempt is withdrawn (or none was live); resolves with the
   * named refusal when the native module rejects or refuses, so the caller
   * can surface a `recovery: "cancel"` retry. */
  async function cancelNative(): Promise<Refusal | null> {
    const native = safeNative();
    if (!native) {
      return { code: NATIVE_UNAVAILABLE, reason: "更新协调器不可用,无法撤回 / Update coordinator unavailable, cannot withdraw" };
    }
    try {
      const answer = parseNative(await native.cancelUpdate(), "cancelUpdate", validateCancel);
      if (answer.status === "unavailable") {
        return { code: answer.code ?? "WITHDRAW_UNAVAILABLE", reason: answer.reason ?? "未知原因 / Unknown reason" };
      }
      return null;
    } catch (error) {
      const refusal = namedError(error);
      return { code: refusal.code, reason: refusal.reason };
    }
  }

  /** Resumes a Hub drained for a prepared install that did not begin or failed; a
   * resume failure is logged, never allowed to mask the install error. */
  async function resumeHub(): Promise<void> {
    if (hub?.resume === undefined) return;
    try {
      await hub.resume();
    } catch (error) {
      const refusal = namedError(error);
      console.error(`updater: the Hub could not resume after a failed install: ${refusal.code}: ${refusal.reason}`);
    }
  }

  /** Preserves the install failure and, when the withdrawal fails too,
   * keeps the operation busy until the withdrawal settles, then shows both
   * refusals: the install error as the main code/reason, the withdrawal
   * refusal as the recovery detail a 重试撤回 retry acts on. */
  async function failInstall(mine: number, error: unknown) {
    const refusal = namedError(error);
    await resumeHub();
    const withdrawal = await cancelNative();
    if (mine !== generation) return;
    if (withdrawal) {
      set({
        status: "error",
        code: refusal.code,
        reason: refusal.reason,
        recovery: "cancel",
        recoveryCode: withdrawal.code,
        recoveryReason: withdrawal.reason,
      });
    } else {
      set({ status: "error", code: refusal.code, reason: refusal.reason, recovery: null, recoveryCode: null, recoveryReason: null });
    }
  }

  async function check() {
    // Busy re-entry and unresolved recovery are no-ops: no state change, no
    // generation bump, so an in-flight operation (including its native
    // withdrawal) keeps owning the state, and a tray or panel check can
    // neither clear an unresolved recovery nor start another update.
    if (busy(state().status) || state().recovery !== null) return;
    const mine = ++generation;
    set({ status: "checking", code: null, reason: null, recovery: null, recoveryCode: null, recoveryReason: null });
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
      set({ status: "error", code: refusal.code, reason: refusal.reason, recovery: null, recoveryCode: null, recoveryReason: null });
    }
  }

  async function download() {
    if (state().status !== "available") return;
    const mine = ++generation;
    set({ status: "downloading", received: 0, total: null, code: null, reason: null, recovery: null, recoveryCode: null, recoveryReason: null });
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
      set({ status: "error", code: refusal.code, reason: refusal.reason, recovery: null, recoveryCode: null, recoveryReason: null });
    }
  }

  async function restart() {
    const current = state();
    if (current.status !== "ready" && current.status !== "deferred") return;
    if (!current.updateVersion) return;
    const version = current.updateVersion;
    const mine = ++generation;
    set({ status: "installing", code: null, reason: null, recovery: null, recoveryCode: null, recoveryReason: null });
    let prepare: PrepareAnswer;
    try {
      const activeWork = hub ? hub.activeWork() : 0;
      prepare = await fetchNative("prepareUpdate", "prepareUpdate", validatePrepare, version, null, activeWork);
    } catch (error) {
      if (mine !== generation) return;
      const refusal = namedError(error);
      set({ status: "error", code: refusal.code, reason: refusal.reason, recovery: null, recoveryCode: null, recoveryReason: null });
      return;
    }
    if (mine !== generation) return;
    if (prepare.status !== "prepared") {
      if (prepare.status === "deferred") {
        set({ status: "deferred", code: prepare.code, reason: prepare.reason });
      } else {
        set({ status: "error", code: prepare.code ?? "UPDATE_UNAVAILABLE", reason: prepare.reason, recovery: null, recoveryCode: null, recoveryReason: null });
      }
      return;
    }
    try {
      if (hub) await hub.drain();
    } catch (error) {
      await failInstall(mine, error);
      return;
    }
    if (mine !== generation) {
      await resumeHub();
      return;
    }
    let begin: BeginAnswer;
    try {
      begin = await fetchNative("beginInstall", "beginInstall", validateBegin);
    } catch (error) {
      await failInstall(mine, error);
      return;
    }
    if (begin.status !== "begun") {
      await failInstall(mine, {
        code: begin.code ?? "UPDATE_EXPIRED",
        message: begin.reason ?? "the helper refused the install",
      });
      return;
    }
    if (mine !== generation) return;
    try {
      await updater.installAndRestart();
      if (mine !== generation) return;
      set({ status: "verifying" });
    } catch (error) {
      await failInstall(mine, error);
    }
  }

  /** One settle round, retryable from the UI: refresh the preserved
   * rollback report, then commit the health file with `completeUpdate()`.
   * Independent of the user-operation generation, and attempted even when
   * an ancillary read (release lock, rollback report) failed. A repeated
   * activation while it runs is ignored, never a second native mutation. */
  async function settle() {
    if (settling) return;
    settling = true;
    try {
      await settleOnce();
    } finally {
      settling = false;
    }
  }

  async function settleOnce() {
    const mine = ++mountGeneration;
    const native = safeNative();
    if (!native) {
      set({ status: "error", code: NATIVE_UNAVAILABLE, reason: "更新协调器不可用 / Update coordinator unavailable", recovery: null, recoveryCode: null, recoveryReason: null });
      return;
    }
    let readFailure: Refusal | null = null;
    let sawPending = false;
    try {
      await readLock();
    } catch (error) {
      readFailure = namedError(error);
    }
    try {
      const rollback = await fetchNative("updateStatus", "updateStatus", validateRollback);
      if (mine !== mountGeneration) return;
      sawPending = rollback.status === "pending";
      if (rollback.status !== "idle") set({ rollback });
    } catch (error) {
      if (mine !== mountGeneration) return;
      readFailure ??= namedError(error);
    }
    let settleAnswer: SettleAnswer;
    try {
      settleAnswer = await fetchNative("completeUpdate", "completeUpdate", validateSettle);
    } catch (error) {
      if (mine !== mountGeneration) return;
      const refusal = namedError(error);
      // An interrupted install refuses settlement by design: only the withdrawal that stops the
      // waiting helper can clear this app's attempt. Another bundle's attempt is not this app's
      // to withdraw, so it keeps the settlement recovery and never offers one.
      const interrupted = refusal.code === "PENDING_TARGET_MISMATCH";
      set({
        status: "error",
        code: refusal.code,
        reason: `安装结果未能确认 / The install outcome is unconfirmed: ${refusal.reason}`,
        recovery: interrupted ? "cancel" : "settle",
        // No withdrawal has been attempted yet: only an actual refusal may claim one failed.
        recoveryCode: interrupted ? null : refusal.code,
        recoveryReason: interrupted ? null : refusal.reason,
      });
      return;
    }
    if (mine !== mountGeneration) return;
    if (settleAnswer.status === "cleared" || settleAnswer.status === "idle") {
      if (readFailure) {
        set({
          status: "error",
          code: readFailure.code,
          reason: readFailure.reason,
          recovery: "settle",
          recoveryCode: readFailure.code,
          recoveryReason: readFailure.reason,
        });
      } else if (state().recovery === "settle" || sawPending || state().status === "verifying") {
        // The attempt is settled; a genuine rolled-back record, when there
        // is one, stays visible through state.rollback.
        set({ status: "idle", code: null, reason: null, recovery: null, recoveryCode: null, recoveryReason: null });
      }
      // The pending snapshot this round settled must not keep claiming
      // pending: refresh the report (a rolled-back record is retained), or
      // clear it when the refresh itself fails — the successful settle is
      // the authority that the attempt is done.
      if (sawPending) {
        try {
          const fresh = await fetchNative("updateStatus", "updateStatus", validateRollback);
          if (mine !== mountGeneration) return;
          set({ rollback: fresh.status === "idle" ? null : fresh });
        } catch {
          if (mine !== mountGeneration) return;
          set({ rollback: null });
        }
      }
      return;
    }
    const code = settleAnswer.code ?? "UPDATE_SETTLE_FAILED";
    const interrupted = code === "PENDING_TARGET_MISMATCH";
    set({
      status: "error",
      code,
      reason: settleAnswer.reason ?? null,
      recovery: interrupted ? "cancel" : "settle",
      // Send no withdrawal-failure detail for a withdrawal that has not been attempted.
      recoveryCode: interrupted ? null : (settleAnswer.code ?? null),
      recoveryReason: interrupted ? null : (settleAnswer.reason ?? null),
    });
  }

  async function onAppMount() {
    // Ancillary read failures must not prevent the health settlement: the
    // settle round below retries them and is itself retryable from the UI.
    await settle();
  }

  /** Withdraws the attempt a failed or interrupted install left behind. A
   * repeated activation while it runs is ignored: the first withdrawal owns
   * the attempt and the result the user sees. */
  async function withdraw() {
    if (withdrawing || state().recovery !== "cancel") return;
    withdrawing = true;
    try {
      await withdrawOnce();
    } finally {
      withdrawing = false;
    }
  }

  async function withdrawOnce() {
    const mine = ++generation;
    const withdrawal = await cancelNative();
    if (mine !== generation) return;
    if (withdrawal) {
      set({
        status: "error",
        code: withdrawal.code,
        reason: withdrawal.reason,
        recovery: "cancel",
        recoveryCode: withdrawal.code,
        recoveryReason: withdrawal.reason,
      });
      return;
    }
    // A withdrawal after a failed restart returns to the retained download; after an interrupted
    // install on a fresh launch there is none to retry, so the panel returns to idle where a new
    // check can start. The settled attempt must stop claiming pending: refresh the report, and
    // clear it when the refresh fails — the successful withdrawal is the authority.
    let fresh: RollbackStatus | null = null;
    try {
      const report = await fetchNative("updateStatus", "updateStatus", validateRollback);
      fresh = report.status === "idle" ? null : report;
    } catch {
      // The attempt is gone even when its report cannot be read.
    }
    if (mine !== generation) return;
    set({
      status: state().updateVersion ? "ready" : "idle",
      rollback: fresh,
      recovery: null,
      recoveryCode: null,
      recoveryReason: null,
    });
  }

  function dismiss() {
    ++generation;
    set({ status: "idle", code: null, reason: null, recovery: null, recoveryCode: null, recoveryReason: null });
  }

  return { state, check, download, restart, settle, withdraw, onAppMount, dismiss };
}

export type { AppUpdate };

let singleton: UpdaterControl | null = null;

/** The app's updater: built lazily so the module loads even where the
 * `updater-native` nshm is not compiled (a test run, say) — the console
 * then reports the coordinator as unavailable instead of crashing. */
export function appUpdater(): UpdaterControl {
  singleton ??= createUpdater({ hub: hubActivity() });
  return singleton;
}
