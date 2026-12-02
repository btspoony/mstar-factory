/**
 * The production supervised run: one dsh child per request, launched only from inside the bound
 * managed home with the guard's allowlisted environment and the P11 process-tree supervision.
 */
import { guardedEnv } from "./guard.ts";
import type { ManagedHome } from "./managed-home.ts";
import { collectTree, launchTree, OUTPUT_LIMIT_BYTES, type TreeChild } from "./process.ts";
import { redact } from "./redact.ts";
import { containedDestinations } from "./snapshot.ts";

export interface RunnerTarget {
  readonly home: ManagedHome;
  readonly executable: string;
  /** Defaults to `process.execPath`. */
  readonly node?: string;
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
}

export type RunnerCode =
  | "TIMEOUT"
  | "CANCELLED"
  | "EXIT_NONZERO"
  | "BAD_OUTPUT"
  | "EXECUTABLE_MISSING"
  | "DESCENDANTS_ALIVE"
  | "HOME_CHANGED";

export type RunOutcome =
  | { readonly ok: true; readonly stdout: string; readonly stderr: string }
  | {
      readonly ok: false;
      readonly code: RunnerCode;
      readonly message: string;
      readonly stdout: string;
      readonly stderr: string;
      readonly descendants: "alive" | "unverified" | undefined;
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
): RunOutcome {
  return { ok: false, code, message: `${code}: ${message}`, stdout, stderr, descendants };
}

export function createRunner(target: RunnerTarget): DshRunner {
  const node = target.node ?? process.execPath;
  return {
    run: async (request, cancel) => {
      const { home } = target;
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
      let cancelled = false;
      let child: TreeChild | undefined;
      const onAbort = (): void => {
        cancelled = true;
        child?.terminate("SIGKILL");
      };
      cancel?.addEventListener("abort", onAbort, { once: true });
      if (cancel?.aborted === true) {
        cancel.removeEventListener("abort", onAbort);
        return failure("CANCELLED", "the run was cancelled before it started", "", "", undefined);
      }

      const stdoutLimit = request.stdoutLimitBytes ?? OUTPUT_LIMIT_BYTES;
      child = launchTree(node, [target.executable, ...request.args], {
        env: { ...guardedEnv(home.identity.path), ...request.env },
        deadlineMs: request.deadlineMs,
        stdin: request.stdin !== undefined,
      });
      // An abort that landed between the registration and the spawn still terminates the new tree.
      if (cancelled) child.terminate("SIGKILL");
      // A cancel that arrives after the exit is moot; the listener must not outlive the run.
      void child.exited.then(() => cancel?.removeEventListener("abort", onAbort));

      if (request.stdin !== undefined && child.stdin !== null) {
        // A child that exits without reading its stdin makes this write fail with EPIPE; the exit
        // mapping already reports that failure, so a write error must not escape as a rejection.
        child.stdin.on("error", () => undefined);
        child.stdin.end(request.stdin);
      }

      const collected = await collectTree(child, {
        stdoutBytes: stdoutLimit,
        stderrBytes: request.stderrLimitBytes ?? STDERR_LIMIT_BYTES,
        stderrMode: "tail",
      });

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

      if (cancelled) return failure("CANCELLED", "the run was cancelled", stdout, stderr, descendants);
      if (collected.stdoutOversized) return failure("BAD_OUTPUT", `output exceeded the ${stdoutLimit} byte bound`, stdout, stderr, descendants);
      if (child.spawnError !== undefined) {
        const detail = redact(child.spawnError.message);
        if (child.spawnError.code === "ENOENT") return failure("EXECUTABLE_MISSING", detail, stdout, stderr, descendants);
        return failure("EXIT_NONZERO", detail, stdout, stderr, descendants);
      }
      if (child.deadline.expired) {
        return failure("TIMEOUT", `the run did not finish within ${request.deadlineMs} ms`, stdout, stderr, descendants);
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
        );
      }
      if (exitDetail !== undefined) return failure("EXIT_NONZERO", exitDetail, stdout, stderr, descendants);
      // A close that needed the bound may have discarded trailing output: never approve the prefix.
      if (collected.forced) return failure("BAD_OUTPUT", "output closed before EOF", stdout, stderr, descendants);
      return { ok: true, stdout, stderr };
    },
  };
}
