/**
 * The single pin carrier (A-11). The guard, the snapshots and the Phase 0 procedure all read the
 * version from here; nothing else in the Hub may hard-code it.
 */
export const DSH_PIN = {
  version: "0.2.3-alpha.3",
  nodeRange: "^24.22.3 || >=26.13.1",
} as const;

/** The guard's profile ids; each one has its own snapshot. */
export const PROFILE_IDS = ["headless", "sdk", "console"] as const;

export type ProfileId = (typeof PROFILE_IDS)[number];

export interface DshTarget {
  /** Absolute path to `<prefix>/node_modules/@deepseek-ai/dsh/lib/bin.js`. */
  readonly executable: string;
  /** Absolute path to the Node interpreter; defaults to `process.execPath`. */
  readonly node?: string;
  /** Absolute path to an isolated, already created `DSH_HOME`. Never `~/.dsh`. */
  readonly dshHome: string;
}

/** `run` is the process seam: `run(stage, args) → stdout`. Production uses `execFile` with the minimal environment. */
export type RunDsh = (stage: "version" | "dump", args: readonly string[]) => Promise<string>;
