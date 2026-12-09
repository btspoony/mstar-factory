/**
 * The Hub-owned sign-in attempt. One console runtime per attempt is driven over the P15 trigger and
 * `AccountUpdate` lines; dsh keeps the credential store, the expiry and its own attempt id, while the
 * Hub keeps the caller's attempt id, cancellation escalation and reclaim of the child tree.
 */
import { spawn } from "node:child_process";
import { assertDsh, guardedEnv, type DshTarget, type GuardReport } from "./dsh/guard.ts";
import {
  collectTree,
  launchTree,
  OUTPUT_LIMIT_BYTES,
  terminateAndReclaim,
  type Collected,
  type TreeChild,
  type TreeGoneOptions,
  type TreeState,
} from "./dsh/process.ts";
import {
  containedDestinations,
  HomeOpenError,
  openHome,
  TargetInvalidError,
  verifyHomePath,
  type HomeHandle,
  type HomeIdentity,
} from "./dsh/snapshot.ts";

/** The Hub's reclaim backstop for one attempt; dsh's own `attemptTimeoutMs` expires at 600 000 ms. */
export const SIGNIN_DEADLINE_MS = 660_000;
/** How long a cancelled attempt may take to end before the Hub kills its tree. */
export const SIGNIN_CANCEL_GRACE_MS = 5_000;

const ATTEMPT_ID = /^[A-Za-z0-9_-]{8,64}$/;
/** The pinned dsh mints `randomUUID()`; anything else is refused before it reaches a trigger line. */
const DSH_ATTEMPT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The desktop mints the attempt id; this rule is the only shape the Hub accepts on the wire. */
export function isAttemptId(value: unknown): value is string {
  return typeof value === "string" && ATTEMPT_ID.test(value);
}

/** The platform opener for one URL: array arguments and no shell, so nothing re-parses the URL. */
export function openerCommand(platform: string): { command: string; args: string[] } {
  if (platform === "darwin") return { command: "/usr/bin/open", args: [] };
  if (platform === "win32") return { command: "rundll32", args: ["url.dll,FileProtocolHandler"] };
  return { command: "xdg-open", args: [] };
}

/** Opens `url` and settles at spawn: the browser is not this process's child to wait for. */
export function platformOpenUrl(url: string, spawner: typeof spawn = spawn): Promise<void> {
  const { command, args } = openerCommand(process.platform);
  return new Promise((resolve, reject) => {
    const child = spawner(command, [...args, url], { shell: false, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => resolve());
  });
}

/** Only an HTTPS authorize URL may reach a platform opener; anything else is not dispatched. */
function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

const PHASES = ["initializing", "waiting-browser", "exchanging", "committing", "succeeded", "cancelled", "expired", "failed"] as const;
type Phase = (typeof PHASES)[number];

const TERMINAL = ["succeeded", "cancelled", "expired", "failed"];
const ERROR_CODES = ["no-response", "network", "protocol", "expired", "storage"];

export type SigninStatus = "starting" | "awaiting_browser" | "cancelling" | "succeeded" | "cancelled" | "expired" | "failed";

export type SigninReason =
  | "ASSERT_FAILED"
  | "LAUNCH_FAILED"
  | "EXECUTABLE_MISSING"
  | "HOME_CHANGED"
  | "TIMEOUT"
  | "BAD_FRAME"
  | "BAD_OUTPUT"
  | "ABNORMAL_EXIT"
  | "DESCENDANTS_ALIVE"
  | "STDIN_FAILED"
  | "BROWSER_OPEN_FAILED"
  | "SIGNIN_TREE_UNRECLAIMED";

export type SigninErrorCode = "no-response" | "network" | "protocol" | "expired" | "storage";

export interface SigninAttempt {
  readonly attemptId: string;
  readonly status: SigninStatus;
  readonly authorizeUrl?: string;
  readonly expiresAt?: number;
  readonly errorCode?: SigninErrorCode;
  readonly reason?: SigninReason;
}

/** The managed runtime `serveMain` hands over: the executable and the home it is confined to. */
export interface SigninRuntime {
  readonly executable: string;
  /** The owned Node interpreter both the guard and the dsh child run under. */
  readonly node: string;
  readonly dshHome: HomeIdentity;
}

export interface SigninDeps extends SigninRuntime {
  readonly assert?: typeof assertDsh;
  readonly launch?: typeof launchTree;
  /** Test seam for the one-shot collection; production is `collectSignin`. */
  readonly collect?: typeof collectSignin;
  /** Test seam for the home descriptor; production is `openHome`. */
  readonly open?: (approved: HomeIdentity) => HomeHandle;
  /** Called with the `authorizeUrl` of the first `waiting-browser` update, once per attempt. */
  readonly openUrl?: (url: string) => Promise<void>;
  /** Timestamp seam; also bounds the cancel grace, so a test can make escalation immediate. */
  readonly now?: () => number;
  /** Test seam: production uses `SIGNIN_CANCEL_GRACE_MS`. */
  readonly cancelGraceMs?: number;
  /** Test seam: bounds the failure path's reclaim of a still-live tree. */
  readonly treeGone?: TreeGoneOptions;
  readonly emit?: (attempt: SigninAttempt) => void;
  /** Test seam: sees the retained attempt after each accepted line; production omits it. */
  readonly inspect?: (retained: Readonly<Record<string, unknown>>) => void;
}

export type SigninStart =
  | { readonly ok: true; readonly attempt: SigninAttempt }
  | {
      readonly ok: false;
      readonly code: "BAD_REQUEST" | "SIGNIN_BUSY" | "SHUTTING_DOWN";
      readonly attempt?: SigninAttempt;
    };

export type SigninCancel =
  | { readonly ok: true; readonly attempt: SigninAttempt }
  | { readonly ok: false; readonly code: "BAD_REQUEST" | "SIGNIN_NOT_ACTIVE" | "SHUTTING_DOWN" };

export interface SigninService {
  start(attemptId: string): SigninStart;
  cancel(attemptId: string): SigninCancel;
  /** The latest attempt, terminal included, so a reloaded page can restore the card. */
  current(): SigninAttempt | null;
  /** True once a shutdown began: every command refuses and the read surface reports unavailable. */
  isStopped(): boolean;
  stop(force?: boolean): Promise<void>;
}

/** One in-flight attempt: everything the run, a cancel and the shutdown share. */
interface Active {
  readonly attemptId: string;
  readonly signal: AbortController;
  done: Promise<void>;
  child?: TreeChild;
  dshId?: string;
  phase?: Phase;
  phaseIndex: number;
  cancelled: boolean;
  committing: boolean;
  opened: boolean;
  /** The opener for this attempt has not settled yet; it owns the first `awaiting_browser`. */
  opening: boolean;
  authorizeUrl?: string;
  expiresAt?: number;
  errorCode?: SigninErrorCode;
  reason?: SigninReason;
  buffer: string;
  /** A protocol failure already decided the outcome; no further line may change it. */
  frame?: SigninReason;
  grace?: NodeJS.Timeout;
}

function statusFor(phase: Phase): SigninStatus {
  if (phase === "initializing") return "starting";
  if (phase === "waiting-browser" || phase === "exchanging" || phase === "committing") return "awaiting_browser";
  return phase;
}

function same(left: SigninAttempt | null, right: SigninAttempt): boolean {
  return (
    left !== null &&
    left.attemptId === right.attemptId &&
    left.status === right.status &&
    left.authorizeUrl === right.authorizeUrl &&
    left.expiresAt === right.expiresAt &&
    left.errorCode === right.errorCode &&
    left.reason === right.reason
  );
}

/**
 * Active fields that are handles or transient buffers, never retained attempt data: the abort
 * controller, the supervised child (audited by its environment and frames), the run's completion
 * promise, the cancel grace timer, and the raw stdout tail that holds only a split frame.
 */
const NON_DATA_FIELDS: Readonly<Record<string, true>> = {
  signal: true,
  child: true,
  done: true,
  grace: true,
  buffer: true,
};

/**
 * The audit read of the retained attempt: every own enumerable data field of `Active`, so a field
 * added there reaches the audit without an entry in this helper. Absent optional fields are omitted.
 */
export function retainedOf(a: object): Readonly<Record<string, unknown>> {
  const retained: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(a)) {
    if (NON_DATA_FIELDS[key] === true || value === undefined) continue;
    retained[key] = value;
  }
  return retained;
}

/** Writes one LF-terminated trigger frame; a child that already left rejects through its callback. */
function writeFrame(child: TreeChild, text: string): Promise<void> {
  const stdin = child.stdin;
  if (stdin === null) return Promise.reject(new Error("SIGNIN: the child exposes no stdin"));
  return new Promise((resolve, reject) => {
    stdin.write(text, (error) => {
      if (error === null || error === undefined) resolve();
      else reject(error);
    });
  });
}

function errorCodeOf(error: unknown): unknown {
  return error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
}

/**
 * An identity refusal is a `TargetInvalidError`, except `HomeOpenError`, which wraps an ordinary
 * descriptor-open failure on a home that still verified.
 */
function identityRefused(error: unknown): boolean {
  return error instanceof TargetInvalidError && !(error instanceof HomeOpenError);
}

function survivorsOf(collected: Collected): TreeState {
  return collected.descendantsBeforeReclaim !== "gone" ? collected.descendantsBeforeReclaim : collected.descendants;
}

/**
 * The sign-in one-shot: stdout is observed only, and neither stream is retained. The protocol is
 * line data, so a token-shaped field in a rejected frame or on stderr must not stay in Hub memory.
 */
export function collectSignin(child: TreeChild, observe: (text: string) => void): Promise<Collected> {
  return collectTree(
    child,
    { stdoutBytes: OUTPUT_LIMIT_BYTES, stdoutMode: "count", stderrBytes: 0 },
    { onStdout: observe },
  );
}

export function createSigninService(deps: SigninDeps): SigninService {
  const {
    executable,
    node,
    dshHome,
    assert = assertDsh,
    launch = launchTree,
    collect = collectSignin,
    open = openHome,
    openUrl = () => Promise.resolve(),
    now = Date.now,
    cancelGraceMs = SIGNIN_CANCEL_GRACE_MS,
    treeGone,
    emit,
    inspect,
  } = deps;

  let attempt: SigninAttempt | null = null;
  let active: Active | undefined;
  let stopped = false;
  // The descriptor pins the approved inode for the service's lifetime, so a directory re-created
  // at the same path can never inherit its device/inode. The construction outcome is final: a home
  // that could not be pinned is never re-opened, because a replacement could hand back a reused
  // device/inode and be accepted as the startup identity.
  let home: HomeHandle | undefined;
  let unpinned: SigninReason | undefined;
  try {
    home = open(dshHome);
  } catch (error) {
    unpinned = identityRefused(error) ? "HOME_CHANGED" : "LAUNCH_FAILED";
  }
  /** The last attempt whose tree outlived the bounded reclaim: its slot is never released. */
  let cleanupFailure: { readonly attemptId: string; readonly tree: TreeState } | undefined;

  /** Emits only a changed attempt: the bus keeps order, so a duplicate frame is noise. */
  const publish = (next: SigninAttempt): void => {
    if (same(attempt, next)) return;
    attempt = next;
    // A subscriber observes the service; its failure must never escape into the
    // collector's stdout listener, the run or a command's return.
    try {
      emit?.(next);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`hub: sign-in subscriber threw: ${detail}`);
    }
  };

  const attemptOf = (a: Active, status: SigninStatus, reason: SigninReason | undefined): SigninAttempt => ({
    attemptId: a.attemptId,
    status,
    ...(status === "awaiting_browser" && a.authorizeUrl !== undefined ? { authorizeUrl: a.authorizeUrl } : {}),
    ...(a.expiresAt === undefined ? {} : { expiresAt: a.expiresAt }),
    ...(status === "failed" && a.errorCode !== undefined ? { errorCode: a.errorCode } : {}),
    ...(reason === undefined ? {} : { reason }),
  });

  /** A cancel must not be undone by an update that was already in flight when it was requested. */
  const publishUpdate = (a: Active, status: SigninStatus): void => {
    const settled = a.cancelled && !TERMINAL.includes(status) ? "cancelling" : status;
    publish(attemptOf(a, settled, settled === "awaiting_browser" ? a.reason : undefined));
  };

  const badFrame = (a: Active): void => {
    if (a.frame !== undefined) return;
    a.frame = "BAD_FRAME";
    // The rejected path retains a fixed reason, never line content; the seam still sees the read.
    inspect?.(retainedOf(a));
    a.signal.abort();
  };

  /** Drops the pending escalation: a later phase owns the outcome and must not be killed. */
  const stopEscalation = (a: Active): void => {
    clearTimeout(a.grace);
    delete a.grace;
  };

  const owns = (a: Active): boolean =>
    active === a && a.frame === undefined && !(a.phase !== undefined && TERMINAL.includes(a.phase));

  /**
   * Escalates a cancel that the child did not answer: the launch signal kills the whole tree.
   * Committing and terminal phases close this window, including when the child's own verdict lands
   * while a cancel frame's write callback is still pending.
   */
  const arm = (a: Active): void => {
    if (a.grace !== undefined || a.committing || a.frame !== undefined) return;
    if (a.phase !== undefined && TERMINAL.includes(a.phase)) return;
    const until = now() + cancelGraceMs;
    a.grace = setTimeout(() => a.signal.abort(), Math.max(0, until - now()));
    a.grace.unref?.();
  };

  const readLine = (a: Active, line: string): void => {
    if (a.frame !== undefined) return;
    const decided = a.phase !== undefined && TERMINAL.includes(a.phase);
    let update: unknown;
    try {
      update = JSON.parse(line);
    } catch {
      return badFrame(a);
    }
    if (typeof update !== "object" || update === null) return badFrame(a);
    const record = update as { type?: unknown; state?: { attempt?: unknown } | null };
    if (record.type !== "snapshot" && record.type !== "credentials-changed") return badFrame(a);
    if (typeof record.state !== "object" || record.state === null || !("attempt" in record.state)) {
      return badFrame(a);
    }
    const view = record.state.attempt;
    // A present-null attempt carries no attempt for this update; only a missing
    // field or a changed id is a malformed frame.
    if (view === null) return;
    if (typeof view !== "object") return badFrame(a);
    const { id, phase, authorizeUrl, expiresAt, errorCode } = view as Record<string, unknown>;
    if (typeof id !== "string" || typeof phase !== "string") return badFrame(a);
    if (a.dshId === undefined) {
      // The id is written back as a trigger line on cancel: only the pinned UUID shape is retained.
      if (!DSH_ATTEMPT_ID.test(id)) return badFrame(a);
      a.dshId = id;
    } else if (a.dshId !== id) {
      return badFrame(a);
    }
    const index = PHASES.indexOf(phase as Phase);
    if (index === -1 || index < a.phaseIndex) return badFrame(a);
    // The first terminal phase is the candidate verdict, but validation continues through the
    // collection: only a repeat of that phase is tolerable, and a bad line still ends as BAD_FRAME.
    if (decided) {
      if (phase !== a.phase) return badFrame(a);
      return;
    }
    a.phaseIndex = index;
    a.phase = phase as Phase;
    a.committing = phase === "committing";
    // Once dsh commits (or decides), the Hub stops escalating: dsh's verdict is the outcome.
    if (a.committing) stopEscalation(a);
    // The opener and the card read only a `waiting-browser` frame's URL: a value another phase
    // carries is neither opened nor displayed, and the first frame without one clears an earlier
    // value. A non-waiting frame never touches the retained URL.
    if (a.phase === "waiting-browser") {
      if (typeof authorizeUrl === "string") a.authorizeUrl = authorizeUrl;
      else delete a.authorizeUrl;
    }
    if (typeof expiresAt === "number") a.expiresAt = expiresAt;
    if (typeof errorCode === "string" && ERROR_CODES.includes(errorCode)) a.errorCode = errorCode as SigninErrorCode;
    // The audit seam sees the update while it is being processed, before any terminal short-circuit.
    inspect?.(retainedOf(a));
    // A terminal update only records the outcome: the event follows the collection.
    if (TERMINAL.includes(a.phase)) {
      stopEscalation(a);
      return;
    }
    // A cancelled attempt causes no further external effect: its URL is never dispatched.
    if (a.phase === "waiting-browser" && a.authorizeUrl !== undefined && !a.opened && !a.cancelled) {
      const url = a.authorizeUrl;
      a.opened = true;
      a.opening = true;
      // The opener owns the first `awaiting_browser`: later phases must not publish it early, and a
      // settlement may repaint only the attempt that still owns this run in an awaiting phase.
      const settled = (repaint: () => void): void => {
        a.opening = false;
        if (!owns(a) || a.phase === undefined || statusFor(a.phase) !== "awaiting_browser") return;
        repaint();
      };
      if (isHttpsUrl(url)) {
        void openUrl(url).then(
          () => settled(() => publishUpdate(a, "awaiting_browser")),
          () =>
            settled(() => {
              a.reason = "BROWSER_OPEN_FAILED";
              publishUpdate(a, "awaiting_browser");
            }),
        );
      } else {
        // The single opener decision for this attempt is spent on a URL no platform opener may take.
        settled(() => {
          a.reason = "BROWSER_OPEN_FAILED";
          publishUpdate(a, "awaiting_browser");
        });
      }
      return;
    }
    // While the opener is pending, exchanging/committing must not publish `awaiting_browser`.
    if (a.opening) return;
    publishUpdate(a, statusFor(a.phase));
  };

  /** stdout is line-buffered; each complete line is parsed once, a split one is kept. */
  const consume = (a: Active, text: string): void => {
    a.buffer += text;
    let index = a.buffer.indexOf("\n");
    while (index !== -1) {
      const line = a.buffer.slice(0, index);
      a.buffer = a.buffer.slice(index + 1);
      readLine(a, line);
      index = a.buffer.indexOf("\n");
    }
  };

  /** The resolved terminal mapping: dsh's last phase plus how the tree actually exited. */
  const outcome = (a: Active, child: TreeChild, collected: Collected, survivors: TreeState): SigninAttempt => {
    // A failed spawn never produced a tree: its own error outranks a stdin write that also failed.
    if (child.spawnError !== undefined) {
      return {
        attemptId: a.attemptId,
        status: "failed",
        reason: child.spawnError.code === "ENOENT" ? "EXECUTABLE_MISSING" : "LAUNCH_FAILED",
      };
    }
    // A requested cancel that aborted the tree owns the verdict: a start-frame
    // write the same abort failed is a consequence, not the attempt's reason.
    if (
      a.frame === "STDIN_FAILED" &&
      collected.aborted &&
      (a.cancelled || a.phase === "cancelled")
    ) {
      return { attemptId: a.attemptId, status: "cancelled" };
    }
    if (a.frame !== undefined) return { attemptId: a.attemptId, status: "failed", reason: a.frame };
    if (a.phase === "succeeded") {
      if (survivors !== "gone") return { attemptId: a.attemptId, status: "failed", reason: "DESCENDANTS_ALIVE" };
      const clean =
        collected.exit.code === 0 &&
        collected.exit.signal === null &&
        !collected.aborted &&
        !child.deadline.expired &&
        collected.exitedObserved &&
        !collected.forced;
      return clean
        ? { attemptId: a.attemptId, status: "succeeded" }
        : { attemptId: a.attemptId, status: "failed", reason: "ABNORMAL_EXIT" };
    }
    if (a.phase === "cancelled" || a.phase === "expired") return { attemptId: a.attemptId, status: a.phase };
    if (a.phase === "failed") {
      return {
        attemptId: a.attemptId,
        status: "failed",
        ...(a.errorCode === undefined ? {} : { errorCode: a.errorCode }),
      };
    }
    if (child.deadline.expired) return { attemptId: a.attemptId, status: "failed", reason: "TIMEOUT" };
    if (collected.aborted) return { attemptId: a.attemptId, status: "cancelled" };
    return { attemptId: a.attemptId, status: "failed", reason: "BAD_OUTPUT" };
  };

  /** True when the pinned home still names the approved directory and confines the executable. */
  const homeHolds = (handle: HomeHandle): boolean => {
    try {
      verifyHomePath(handle.identity);
      return containedDestinations(handle.identity.path, executable).ok;
    } catch {
      return false;
    }
  };

  /**
   * Names why the approved home cannot be used. An identity refusal is HOME_CHANGED, while an
   * ordinary descriptor-open failure (EMFILE, EACCES) stays LAUNCH_FAILED; either verdict is the
   * one recorded at construction and is never re-decided against a re-created directory.
   */
  const homeFailure = (): SigninReason | undefined => {
    if (home === undefined) return unpinned;
    return homeHolds(home) ? undefined : "HOME_CHANGED";
  };

  const run = async (a: Active): Promise<void> => {
    try {
      // A cancel that landed before the scheduled run starts never reaches the guard.
      if (a.signal.signal.aborted) {
        publish({ attemptId: a.attemptId, status: "cancelled" });
        return;
      }
      // Before the first side-effecting assertion: a replaced home never runs the guard.
      const blocked = homeFailure();
      if (blocked !== undefined) {
        publish({ attemptId: a.attemptId, status: "failed", reason: blocked });
        return;
      }
      let report: GuardReport;
      try {
        report = await assert(
          { executable, node, dshHome: dshHome.path } satisfies DshTarget,
          { profiles: ["console"], signal: a.signal.signal },
        );
      } catch {
        report = { ok: false, version: null, profiles: [], violations: [] };
      }
      // A cancel owns the verdict: the guard reports its own abort as a CANCELLED violation.
      if (a.signal.signal.aborted) {
        publish({ attemptId: a.attemptId, status: "cancelled" });
        return;
      }
      if (!report.ok) {
        publish({ attemptId: a.attemptId, status: "failed", reason: "ASSERT_FAILED" });
        return;
      }
      // The guard's asynchronous stages are another hand-off: the identity must still hold.
      const blockedDuringGuard = homeFailure();
      if (blockedDuringGuard !== undefined) {
        publish({ attemptId: a.attemptId, status: "failed", reason: blockedDuringGuard });
        return;
      }

      let child: TreeChild;
      try {
        child = launch(node, [executable, "--profile", "factory-console"], {
          env: guardedEnv(dshHome.path),
          stdin: true,
          deadlineMs: SIGNIN_DEADLINE_MS,
          signal: a.signal.signal,
        });
      } catch (error) {
        if (a.signal.signal.aborted) {
          publish({ attemptId: a.attemptId, status: "cancelled" });
          return;
        }
        publish({
          attemptId: a.attemptId,
          status: "failed",
          reason: errorCodeOf(error) === "ENOENT" ? "EXECUTABLE_MISSING" : "LAUNCH_FAILED",
        });
        return;
      }

      a.child = child;
      // The observer is attached before the trigger is written: no line of the first update is lost.
      const collecting = collect(child, (text) => consume(a, text));
      try {
        await writeFrame(child, "start\n");
      } catch {
        // A protocol failure the reader already recorded is the verdict; the
        // write failure its abort caused must not overwrite it.
        if (a.frame === undefined) a.frame = "STDIN_FAILED";
        child.terminate();
      }
      const collected = await collecting;
      // History decides the business verdict; the final group check decides whether the slot may
      // be released. A survivor seen at leader exit that the reclaim then proves gone is not a
      // cleanup failure, and a final non-gone state always is.
      const survivors = survivorsOf(collected);
      const reclaimed = collected.descendants === "gone";
      if (!reclaimed) cleanupFailure = { attemptId: a.attemptId, tree: collected.descendants };
      let verdict = outcome(a, child, collected, survivors);
      // The stream is final at collection: a clean run with an unterminated trailing frame is not
      // a valid protocol stream. Timeout and forced-close classifications are already non-clean.
      if (a.frame === undefined && a.buffer.length > 0 && verdict.status === "succeeded") {
        verdict = { attemptId: a.attemptId, status: "failed", reason: "BAD_FRAME" };
      }
      publish(verdict);
    } catch {
      // A run that failed outside its own paths must not release its slot with a stranded
      // tree: stop the child and prove the group gone before the failed publication.
      a.signal.abort();
      const tree = a.child === undefined ? "gone" : await terminateAndReclaim(a.child, treeGone);
      if (tree !== "gone") {
        cleanupFailure = { attemptId: a.attemptId, tree };
        publish({ attemptId: a.attemptId, status: "failed", reason: "SIGNIN_TREE_UNRECLAIMED" });
        return;
      }
      publish({ attemptId: a.attemptId, status: "failed", reason: a.child === undefined ? "LAUNCH_FAILED" : "BAD_OUTPUT" });
    } finally {
      clearTimeout(a.grace);
      if (active === a && cleanupFailure?.attemptId !== a.attemptId) active = undefined;
    }
  };

  /**
   * The child is touched only after the cancel command returned; ownership is re-checked here, so a
   * committing or finished attempt that landed meanwhile is never escalated.
   */
  const escalate = (a: Active): void => {
    if (!owns(a) || a.committing) return;
    if (a.dshId === undefined || a.child === undefined) {
      // No dsh attempt id yet: the guard or the pre-start launch owns the child, so abort it directly.
      a.signal.abort();
      return;
    }
    // The grace starts with the command, not with the pipe: a stalled write cannot disable it.
    arm(a);
    void writeFrame(a.child, `cancel ${a.dshId}\n`).catch(() => {
      // The write may have failed because the attempt already moved on; never kill that verdict.
      if (owns(a) && !a.committing) a.signal.abort();
    });
  };

  const cancel = (attemptId: string): SigninCancel => {
    if (stopped) return { ok: false, code: "SHUTTING_DOWN" };
    if (!isAttemptId(attemptId)) return { ok: false, code: "BAD_REQUEST" };
    const a = active;
    if (a === undefined || a.attemptId !== attemptId) return { ok: false, code: "SIGNIN_NOT_ACTIVE" };
    // A decided attempt is only joined or awaited; a cancel must never repaint its terminal status.
    if (a.phase !== undefined && TERMINAL.includes(a.phase)) return { ok: false, code: "SIGNIN_NOT_ACTIVE" };
    if (a.cancelled) return { ok: true, attempt: attempt ?? attemptOf(a, "cancelling", undefined) };
    a.cancelled = true;
    publishUpdate(a, "cancelling");
    void Promise.resolve().then(() => escalate(a));
    return { ok: true, attempt: attempt as SigninAttempt };
  };

  return {
    start(attemptId: string): SigninStart {
      if (stopped) return { ok: false, code: "SHUTTING_DOWN" };
      if (!isAttemptId(attemptId)) return { ok: false, code: "BAD_REQUEST" };
      if (active !== undefined) {
        return { ok: false, code: "SIGNIN_BUSY", ...(attempt === null ? {} : { attempt }) };
      }
      const a: Active = {
        attemptId,
        signal: new AbortController(),
        done: Promise.resolve(),
        phaseIndex: -1,
        cancelled: false,
        committing: false,
        opened: false,
        opening: false,
        buffer: "",
      };
      active = a;
      const initial: SigninAttempt = { attemptId, status: "starting" };
      publish(initial);
      // The command returns before any assertion or spawn; the run keeps its attempt ownership.
      a.done = Promise.resolve().then(() => run(a));
      return { ok: true, attempt: initial };
    },
    cancel,
    current: () => attempt,
    isStopped: () => stopped,
    async stop(force = false): Promise<void> {
      const a = active;
      if (a !== undefined) {
        if (force) {
          stopEscalation(a);
          // The forced stop owns the verdict: a frame already buffered must not
          // dispatch its browser URL or repaint the attempt as active.
          a.cancelled = true;
          a.signal.abort();
        } else if (a.phase === undefined || !TERMINAL.includes(a.phase)) {
          // A decided attempt is only joined: cancelling it would repaint a terminal status.
          cancel(a.attemptId);
        }
      }
      stopped = true;
      try {
        if (a !== undefined) {
          await a.done;
          // A shutdown that cannot prove the tree is gone must not report a completed join.
          if (cleanupFailure !== undefined && cleanupFailure.attemptId === a.attemptId) {
            throw new Error(
              `SIGNIN_TREE_UNRECLAIMED: attempt ${a.attemptId} left a ${cleanupFailure.tree} tree after reclaim`,
            );
          }
        }
      } finally {
        home?.close();
      }
    },
  };
}
