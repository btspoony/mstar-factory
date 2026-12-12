import { APP_RELEASE_LOCK } from "../release-lock.ts";

/**
 * The single pin carrier (A-11). The guard, the snapshots and the Phase 0 procedure all read the
 * version from here; `version` and `nodeRange` come from the application release lock, and nothing
 * else in the Hub may hard-code them.
 */
export const DSH_PIN = {
  version: APP_RELEASE_LOCK.dsh,
  nodeRange: APP_RELEASE_LOCK.nodeRange,
} as const;

/**
 * Evaluates the `^X.Y.Z` and `>=X.Y.Z` alternatives of `range` on the numeric tuple; any other
 * syntax is unsupported rather than silently ignored.
 */
export function satisfiesNodeRange(version: string, range: string = DSH_PIN.nodeRange): boolean {
  const tuple = parseTuple(version.replace(/^v/, ""));
  if (tuple === null) return false;
  for (const alternative of range.split("||").map((part) => part.trim())) {
    const caret = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(alternative);
    if (caret !== null) {
      const floor = tupleOf(caret);
      const ceiling = [floor[0] + 1, 0, 0] as const;
      if (compareTuples(tuple, floor) >= 0 && compareTuples(tuple, ceiling) < 0) return true;
      continue;
    }
    const atLeast = /^>=(\d+)\.(\d+)\.(\d+)$/.exec(alternative);
    if (atLeast !== null) {
      if (compareTuples(tuple, tupleOf(atLeast)) >= 0) return true;
      continue;
    }
    throw new Error(`NODE_RANGE_UNSUPPORTED: ${range}`);
  }
  return false;
}

type Tuple = readonly [number, number, number];

function parseTuple(version: string): Tuple | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match === null ? null : tupleOf(match);
}

function tupleOf(match: RegExpExecArray): Tuple {
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareTuples(left: Tuple, right: Tuple): number {
  for (let index = 0; index < 3; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** The guard's profile ids; each one has its own snapshot. */
export const PROFILE_IDS = ["headless", "sdk", "console"] as const;

export type ProfileId = (typeof PROFILE_IDS)[number];

export interface DshTarget {
  /** Absolute path to `<prefix>/node_modules/@deepseek-ai/dsh/lib/bin.js`. */
  readonly executable: string;
  /** Absolute path to the owned Node interpreter; never the ambient process. */
  readonly node: string;
  /** Absolute path to an isolated, already created `DSH_HOME`. Never `~/.dsh`. */
  readonly dshHome: string;
}

/** A finished stage: its output and, when a group outlived it, that disposition. */
export interface RunOutput {
  readonly stdout: string;
  readonly descendants?: "alive" | "unverified";
}

/** `run` is the process seam: `run(stage, args) → stdout`. Production uses `launchTree` with the minimal environment. */
export type RunDsh = (stage: "version" | "dump", args: readonly string[]) => Promise<string | RunOutput>;
