/**
 * The production supervised run: one dsh child per request, launched only from inside the bound
 * managed home with the guard's allowlisted environment and the P11 process-tree supervision.
 */
import { factoryContextEnv, type FactoryRuntimeContext } from "@mstar-factory/node";
import { awaitCarrierReceipt, type CarrierLaunch } from "../factory-carrier.ts";
import {
  acceptCarrierReady,
  acceptClosedReceipt,
  admissionExpired,
  readClosedReceiptFile,
  READINESS_WAIT_MS,
} from "../factory-mcp/readiness.ts";
import { carrierEnv, guardedEnv } from "./guard.ts";
import type { ManagedHome } from "./managed-home.ts";
import { collectTree, isAborted, launchTree, OUTPUT_LIMIT_BYTES, type TreeChild } from "./process.ts";
import { redact } from "./redact.ts";
import { containedDestinations } from "./snapshot.ts";

export interface RunnerTarget {
  readonly home: ManagedHome;
  readonly executable: string;
  /** The owned Node interpreter the dsh entrypoint runs under. */
  readonly node: string;
}

export interface RunRequest {
  readonly args: readonly string[];
  /** Written in full, then stdin is closed; absent means stdin is ignored. */
  readonly stdin?: string;
  readonly deadlineMs: number;
  /** Defaults to `OUTPUT_LIMIT_BYTES`. */
  readonly stdoutLimitBytes?: number;
  /** Defaults to 1 MiB; truncation is not a failure. */
  readonly stderrLimitBytes?: number;
  /** Explicit extra keys, merged over `guardedEnv`. */
  readonly env?: Readonly<Record<string, string>>;
  /** Trusted factory tenancy, applied last so no `env` key can replace it. */
  readonly factoryContext?: FactoryRuntimeContext;
  /** The attempt this launch must prove before its task input is written. */
  readonly carrier?: CarrierLaunch;
  /**
   * The carrier readiness bound in milliseconds: a finite positive number, defaulting to the
   * carrier's own 15 s budget. A non-positive or non-finite value is refused as `INVALID_REQUEST`
   * before any spawn, because the deadline is measured from launch entry and cannot be zero.
   */
  readonly readinessWaitMs?: number;
  /**
   * Test seam: runs immediately after the final receipt read and before the invalidation resample,
   * so a test can force a deadline crossing or a closed publication inside that read.
   */
  readonly admissionProbe?: () => void;
  /**
   * Test seam: runs after `readJson` has returned the raw closed-marker value and before the
   * post-read deadline evaluation, so a test can make that step the slow one and observe the
   * resample after it. It is not inside the filesystem read itself.
   */
  readonly closedReadProbe?: () => void;
}

export type RunnerCode =
  | "INVALID_REQUEST"
  | "LAUNCH_FAILED"
  | "STDIN_FAILED"
  | "TIMEOUT"
  | "CANCELLED"
  | "EXIT_NONZERO"
  | "BAD_OUTPUT"
  | "EXECUTABLE_MISSING"
  | "CARRIER_UNAVAILABLE"
  | "DESCENDANTS_ALIVE"
  | "HOME_CHANGED";

export type RunOutcome =
  | { readonly ok: true; readonly stdout: string; readonly stderr: string; readonly stdinWritten?: number }
  | {
      readonly ok: false;
      readonly code: RunnerCode;
      readonly message: string;
      readonly stdout: string;
      readonly stderr: string;
      readonly descendants: "alive" | "unverified" | undefined;
      /** Bytes submitted to the child's stdin by this run: zero whenever the handoff was withheld. */
      readonly stdinWritten?: number;
    };

export interface DshRunner {
  run(request: RunRequest, cancel?: AbortSignal): Promise<RunOutcome>;
}

/** The stderr bound: failure diagnostics only, so truncation is expected and never a failure. */
const STDERR_LIMIT_BYTES = 1024 * 1024;

function failure(
  code: RunnerCode,
  message: string,
  stdout: string,
  stderr: string,
  descendants: "alive" | "unverified" | undefined,
  stdinWritten?: number,
): RunOutcome {
  return {
    ok: false,
    code,
    message: `${code}: ${message}`,
    stdout,
    stderr,
    descendants,
    ...(stdinWritten === undefined ? {} : { stdinWritten }),
  };
}

/** Spawn-time limits feed spawn deadlines and byte comparisons, so they must be finite and non-negative. */
function invalidLimit(request: RunRequest): string | undefined {
  const limits: readonly (readonly [string, number])[] = [
    ["deadlineMs", request.deadlineMs],
    ["stdoutLimitBytes", request.stdoutLimitBytes ?? OUTPUT_LIMIT_BYTES],
    ["stderrLimitBytes", request.stderrLimitBytes ?? STDERR_LIMIT_BYTES],
  ];
  for (const [name, value] of limits) {
    if (!Number.isFinite(value) || value < 0) return `${name} must be a finite non-negative number`;
  }
  return undefined;
}

export function createRunner(target: RunnerTarget): DshRunner {
  const node = target.node;
  return {
    run: async (request, cancel) => {
      const { home } = target;
      // The operator's cancel outranks every launch refusal, including a changed home.
      if (isAborted(cancel)) return failure("CANCELLED", "the run was cancelled before it started", "", "", undefined);
      // The readiness bound is launch-relative, so a non-positive wait could only expire before the
      // first check: it is a caller error, refused before any spawn rather than a silent refusal.
      const wait = request.readinessWaitMs;
      if (wait !== undefined && (!Number.isFinite(wait) || wait <= 0)) {
        return failure("INVALID_REQUEST", "readinessWaitMs must be a finite positive number", "", "", undefined);
      }
      // The one launch-relative admission bound is anchored here, before any home check, spawn, or
      // collector work: setup time is spent from the same budget, and the handoff rechecks it.
      const admissionDeadline = performance.now() + (wait ?? READINESS_WAIT_MS);
      try {
        home.verify();
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return failure("HOME_CHANGED", redact(detail), "", "", undefined);
      }
      const contained = containedDestinations(home.identity.path, target.executable);
      if (!contained.ok) {
        return failure(
          "HOME_CHANGED",
          `${contained.path} resolves outside the managed home ${home.identity.path}`,
          "",
          "",
          undefined,
        );
      }
      const invalid = invalidLimit(request);
      if (invalid !== undefined) return failure("INVALID_REQUEST", invalid, "", "", undefined);
      const stdoutLimit = request.stdoutLimitBytes ?? OUTPUT_LIMIT_BYTES;
      let child: TreeChild;
      try {
        child = launchTree(node, [target.executable, ...request.args], {
          env: {
            ...guardedEnv(home.identity.path),
            ...request.env,
            ...(request.carrier === undefined ? {} : carrierEnv(request.carrier)),
            ...(request.factoryContext === undefined ? {} : factoryContextEnv(request.factoryContext)),
          },
          deadlineMs: request.deadlineMs,
          stdin: request.stdin !== undefined || request.carrier !== undefined,
          ...(cancel === undefined ? {} : { signal: cancel }),
        });
      } catch (error) {
        // A cancel that lands before spawn is a cancellation, not a launch refusal.
        if (cancel?.aborted === true) return failure("CANCELLED", "the run was cancelled before it started", "", "", undefined);
        // A synchronous spawn refusal never produced a tree, so it also never registered a listener.
        const missing = error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
        const detail = error instanceof Error ? error.message : String(error);
        return failure(missing ? "EXECUTABLE_MISSING" : "LAUNCH_FAILED", redact(detail), "", "", undefined);
      }

      const collectedPromise = collectTree(child, {
        stdoutBytes: stdoutLimit,
        stderrBytes: request.stderrLimitBytes ?? STDERR_LIMIT_BYTES,
        stderrMode: "tail",
      });

      // The task input waits behind the attempt's dual proof: the server's health receipt alone is
      // not admission, so no prompt or stdin write may reach dsh before the plugin acknowledged the
      // registered generation. A missing tree ends the wait early. The deadline anchored at launch
      // entry is handed to the wait and to the pre-input recheck: neither starts a second window.
      let carrierReady = true;
      // A verdict the post-link landing proof admitted past the bound already spent the deadline:
      // the handoff may recheck its proofs and the terminal conditions, never that same bound.
      let proofAdmitted = false;
      let exited = false;
      if (request.carrier !== undefined) {
        void child.exited.then(
          () => {
            exited = true;
          },
          () => {
            exited = true;
          },
        );
        const verdict = await awaitCarrierReceipt({
          readyDir: request.carrier.readyDir,
          expected: request.carrier.expected,
          ...(request.readinessWaitMs === undefined ? {} : { timeoutMs: request.readinessWaitMs }),
          ...(cancel === undefined ? {} : { signal: cancel }),
          deadline: admissionDeadline,
          stop: () => exited,
        });
        carrierReady = verdict.ok;
        proofAdmitted = verdict.ok && verdict.admittedAfterDeadline === true;
        if (!carrierReady) child.terminate("SIGKILL");
      }

      // The admission checks repeat immediately before the input, against the same launch-relative
      // deadline: a cancel, a dead tree, a crossed deadline, or a closed receipt that landed after
      // the read must not be outrun by the task input. `acceptCarrierReady` is the last read, so the
      // terminal conditions are resampled after it rather than only before it. A proof-admitted
      // verdict already satisfied that deadline, so only its proofs and terminal conditions hold.
      if (carrierReady && request.carrier !== undefined) {
        const carrier = request.carrier;
        const blocked = (): boolean =>
          cancel?.aborted === true ||
          exited ||
          (!proofAdmitted && admissionExpired(admissionDeadline));
        carrierReady = false;
        if (!blocked()) {
          // The final receipt read. Everything that can invalidate it is resampled immediately
          // after, so a deadline crossing or a closed marker published inside this read refuses.
          const accepted = acceptCarrierReady(carrier.readyDir, carrier.expected).ok;
          request.admissionProbe?.();
          // The probe sits inside the read: the raw file is read, the probe runs, then the value is
          // evaluated, so a slow probe is exactly a slow closed-marker read.
          const closedRaw = readClosedReceiptFile(carrier.readyDir, request.closedReadProbe);
          const closed = acceptClosedReceipt(closedRaw, carrier.expected).ok;
          // The deadline is resampled once more after the closed-marker read itself: reading that
          // file costs time, and the bound must hold after it too.
          carrierReady = accepted && !blocked() && !closed && !blocked();
        }
        if (!carrierReady) child.terminate("SIGKILL");
      }

      // Success requires the supplied stdin written in full and closed: a child that exits early
      // leaves a short write behind, and its clean exit code must not hide that. The count of bytes
      // submitted to the child is recorded, so "no input" is observed rather than inferred.
      let stdinWritten = 0;
      const stdinDone = new Promise<boolean>((resolve) => {
        // A cancel observed here still owns the tree: the task input is never written after it.
        if (!carrierReady || cancel?.aborted === true) {
          resolve(true);
          return;
        }
        if (request.stdin === undefined || child.stdin === null) {
          // A readiness-only launch has no task input; EOF is the whole input.
          child.stdin?.end();
          resolve(true);
          return;
        }
        const stdin = child.stdin;
        let settled = false;
        const settle = (ok: boolean): void => {
          if (settled) return;
          settled = true;
          resolve(ok);
        };
        stdin.once("finish", () => settle(true));
        stdin.once("error", () => settle(false));
        stdin.once("close", () => settle(false));
        stdinWritten = Buffer.byteLength(request.stdin);
        stdin.end(request.stdin);
      });

      const [collected, stdinOk] = await Promise.all([collectedPromise, stdinDone]);

      const stdout = collected.stdout;
      const stderr = collected.stderr;
      // A group that outlived its leader stays reported even when the reclaim killed it.
      const survivors = collected.descendantsBeforeReclaim !== "gone" ? collected.descendantsBeforeReclaim : collected.descendants;
      const descendants = survivors === "gone" ? undefined : survivors;
      const tail = stderr.trim();
      const cause =
        collected.exit.signal !== null
          ? `signal ${collected.exit.signal}`
          : collected.exit.code !== 0
            ? `exit ${String(collected.exit.code)}`
            : undefined;
      const exitDetail = cause === undefined ? undefined : tail.length === 0 ? cause : `${cause}: ${redact(tail)}`;

      // Precedence is deliberate: the operator's cancel outranks every verdict (a survivor stays in
      // `descendants`), then an unproven carrier (no input was written), then the deadline and the
      // child's own failure, then the stdin write.
      if (child.aborted) return failure("CANCELLED", "the run was cancelled", stdout, stderr, descendants, stdinWritten);
      if (!carrierReady) {
        return failure(
          "CARRIER_UNAVAILABLE",
          "the factory carrier did not prove its exact tool generation before the task input",
          stdout,
          stderr,
          descendants,
          stdinWritten,
        );
      }
      if (collected.stdoutOversized) {
        return failure("BAD_OUTPUT", `output exceeded the ${stdoutLimit} byte bound`, stdout, stderr, descendants, stdinWritten);
      }
      if (child.spawnError !== undefined) {
        const detail = redact(child.spawnError.message);
        if (child.spawnError.code === "ENOENT") {
          return failure("EXECUTABLE_MISSING", detail, stdout, stderr, descendants, stdinWritten);
        }
        return failure("EXIT_NONZERO", detail, stdout, stderr, descendants, stdinWritten);
      }
      if (child.deadline.expired) {
        return failure(
          "TIMEOUT",
          `the run did not finish within ${request.deadlineMs} ms`,
          stdout,
          stderr,
          descendants,
          stdinWritten,
        );
      }
      // An observed survivor outranks the leader's own exit code, but never hides its diagnostic.
      if (descendants !== undefined) {
        const detail = `a descendant outlived the run (${descendants})`;
        return failure(
          "DESCENDANTS_ALIVE",
          exitDetail === undefined ? detail : `${detail}; ${exitDetail}`,
          stdout,
          stderr,
          descendants,
          stdinWritten,
        );
      }
      if (exitDetail !== undefined) {
        return failure("EXIT_NONZERO", exitDetail, stdout, stderr, descendants, stdinWritten);
      }
      // A close that needed the bound may have discarded trailing output: never approve the prefix.
      if (collected.forced) return failure("BAD_OUTPUT", "output closed before EOF", stdout, stderr, descendants, stdinWritten);
      if (!stdinOk) {
        return failure("STDIN_FAILED", "the child closed stdin before it was written in full", stdout, stderr, descendants, stdinWritten);
      }
      return { ok: true, stdout, stderr, ...(request.stdin === undefined ? {} : { stdinWritten }) };
    },
  };
}
