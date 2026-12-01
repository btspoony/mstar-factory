/**
 * Process-tree supervision. The only module under `src/dsh/` that spawns: every child the guard or
 * Phase 0 starts leads its own group on POSIX (or is killed as a tree on Windows), so a descendant
 * cannot outlive the stage it belongs to.
 */
import { execFileSync, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";

export type TreeState = "gone" | "alive" | "unverified";

export interface TreeExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

/** Platform and IO seams; production uses the process defaults. */
export interface TreeSeams {
  readonly platform?: NodeJS.Platform;
  readonly kill?: (pid: number, signal: NodeJS.Signals | 0) => true;
  readonly taskkill?: (args: readonly string[]) => void;
}

export interface TreeOptions extends TreeSeams {
  readonly env?: NodeJS.ProcessEnv;
  readonly deadlineMs: number;
  /** The SDK smoke writes JSON-RPC to the child; without this the child's stdin is closed. */
  readonly stdin?: boolean;
}

export interface TreeChild {
  readonly pid: number;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly stdin: Writable | null;
  readonly exited: Promise<TreeExit>;
  /** Set by the deadline timer; the caller reports `TIMEOUT` only from this flag. */
  readonly deadline: { readonly expired: boolean };
  readonly spawnError: NodeJS.ErrnoException | undefined;
  terminate(signal?: NodeJS.Signals): void;
}

function codeOf(error: unknown): unknown {
  return error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
}

/**
 * Spawns one child as a process-tree leader. The deadline terminates the whole tree with `SIGKILL`
 * and the returned `exited` promise settles when the child's stdio closes.
 */
export function launchTree(command: string, args: readonly string[], options: TreeOptions): TreeChild {
  const platform = options.platform ?? process.platform;
  const child = spawn(command, [...args], {
    env: options.env,
    stdio: [options.stdin === true ? "pipe" : "ignore", "pipe", "pipe"],
    detached: platform !== "win32",
  });
  const deadline = { expired: false };
  let spawnError: NodeJS.ErrnoException | undefined;
  let settled = false;
  const exited = new Promise<TreeExit>((resolve) => {
    const settle = (exit: TreeExit): void => {
      if (settled) return;
      settled = true;
      resolve(exit);
    };
    child.on("error", (error) => {
      spawnError = error as NodeJS.ErrnoException;
      settle({ code: null, signal: null });
    });
    child.on("close", (code, signal) => settle({ code, signal }));
  });

  const tree: TreeChild = {
    pid: child.pid ?? 0,
    stdout: child.stdout as Readable,
    stderr: child.stderr as Readable,
    stdin: child.stdin,
    exited,
    deadline,
    get spawnError() {
      return spawnError;
    },
    terminate: (signal = "SIGKILL") => terminateTree(tree, signal, options),
  };

  if (child.pid !== undefined) {
    const timer = setTimeout(() => {
      deadline.expired = true;
      terminateTree(tree, "SIGKILL", options);
    }, options.deadlineMs);
    // The caller awaits `exited`; the timer must not hold the process open past the stage.
    timer.unref();
    void exited.then(() => clearTimeout(timer));
  }
  return tree;
}

/**
 * Terminates the whole tree: a POSIX group signal (`ESRCH` means already gone), or an awaited,
 * bounded `taskkill /T /F` on Windows where the leader is the only verifiable pid.
 */
export function terminateTree(child: TreeChild, signal: NodeJS.Signals = "SIGKILL", seams: TreeSeams = {}): void {
  // pid 0 means no process started; signalling it would reach this process's own group.
  if (child.pid <= 0) return;
  const platform = seams.platform ?? process.platform;
  if (platform === "win32") {
    const taskkill =
      seams.taskkill ??
      ((args: readonly string[]): void => {
        try {
          execFileSync("taskkill", [...args], { timeout: 10_000, stdio: "ignore" });
        } catch {
          // A taskkill failure means the tree is already gone or no longer ours.
        }
      });
    taskkill(["/PID", String(child.pid), "/T", "/F"]);
    return;
  }
  const kill = seams.kill ?? process.kill;
  try {
    kill(-child.pid, signal);
  } catch (error) {
    if (codeOf(error) === "ESRCH") return;
    // A group signal can be refused while the leader is still ours; fall back to the leader.
    try {
      kill(child.pid, signal);
    } catch {
      // Already gone.
    }
  }
}

/** `ESRCH` from the group (or the Windows leader) is the only proof of `gone`. */
export function treeState(pgid: number, seams: TreeSeams = {}): TreeState {
  if (pgid <= 0) return "gone";
  const platform = seams.platform ?? process.platform;
  const kill = seams.kill ?? process.kill;
  try {
    kill(platform === "win32" ? pgid : -pgid, 0);
    return "alive";
  } catch (error) {
    return codeOf(error) === "ESRCH" ? "gone" : "unverified";
  }
}

export interface TreeGoneOptions extends TreeSeams {
  readonly timeoutMs?: number;
  readonly pollMs?: number;
}

/** Polls for at most `timeoutMs`; a group that stays `alive` is reported, never assumed gone. */
export async function awaitTreeGone(pgid: number, options: TreeGoneOptions = {}): Promise<TreeState> {
  const deadline = Date.now() + (options.timeoutMs ?? 2_000);
  const pollMs = options.pollMs ?? 50;
  for (;;) {
    const state = treeState(pgid, options);
    if (state !== "alive" || Date.now() >= deadline) return state;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

export interface ExitWait {
  readonly exitMs: number;
  readonly killMs: number;
}

export interface ExitResult extends TreeExit {
  readonly escalated: boolean;
}

/** Within `ms`: the exit, or `undefined` when it did not settle in time. Never rejects. */
function withinExit(exited: Promise<TreeExit>, ms: number): Promise<TreeExit | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    timer.unref();
    void exited.then((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

/**
 * The bounded wait-then-escalate: wait `exitMs` for an exit, then `SIGKILL` the tree and wait at most
 * `killMs` more. A child that outlives both is reported with a null exit and `escalated: true`.
 */
export async function awaitExit(child: TreeChild, wait: ExitWait, seams: TreeSeams = {}): Promise<ExitResult> {
  const first = await withinExit(child.exited, wait.exitMs);
  if (first !== undefined) return { ...first, escalated: false };
  terminateTree(child, "SIGKILL", seams);
  const second = await withinExit(child.exited, wait.killMs);
  if (second !== undefined) return { ...second, escalated: true };
  return { code: null, signal: null, escalated: true };
}
