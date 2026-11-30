import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { err, ok, type Result } from "../domain/index.js";

/** A-14: what the per-worktree install actually did; `ran: false` means no lockfile was present. */
export interface SetupEvidence {
  readonly ran: boolean;
  readonly exitCode: number | null;
}

/** An isolated pnpm store and cache make `--offline` hermetic to the caller. */
export interface ProvisionOptions {
  readonly storeDir?: string;
  readonly cacheDir?: string;
  /**
   * Fault injection for the residue recovery test only: when it returns a message, the install
   * reports that failure without running pnpm. Nothing in production sets it.
   */
  readonly injectFailure?: (worktreePath: string) => string | undefined;
}

/** `Promise.withResolvers` is es2024; the package targets es2023. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/**
 * `--offline` resolves through the pnpm store *and* its metadata cache, so a caller isolating
 * either one has to isolate both or the install reads the host's.
 */
function installEnv(options: ProvisionOptions): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (options.storeDir !== undefined) env["pnpm_config_store_dir"] = options.storeDir;
  if (options.cacheDir !== undefined) {
    env["pnpm_config_cache_dir"] = options.cacheDir;
    env["npm_config_cache"] = options.cacheDir;
  }
  return env;
}

/** A-14: the cell's agent stage is only entered after this returns `ok`; a failure is never absorbed. */
export function provision(
  worktreePath: string,
  options: ProvisionOptions = {},
): Promise<Result<SetupEvidence>> {
  if (!existsSync(join(worktreePath, "pnpm-lock.yaml"))) {
    return Promise.resolve(ok({ ran: false, exitCode: null }));
  }
  const injected = options.injectFailure?.(worktreePath);
  if (injected !== undefined) {
    return Promise.resolve(
      err("LANDING_FAILED", "dependency installation failed", {
        reason: "setup_failed",
        exitCode: null,
        stderr: injected,
      }),
    );
  }
  const { promise, resolve: settle } = deferred<Result<SetupEvidence>>();
  execFile(
    "pnpm",
    ["install", "--offline", "--frozen-lockfile"],
    {
      cwd: worktreePath,
      maxBuffer: 16 * 1024 * 1024,
      env: installEnv(options),
    },
    (error, _stdout, stderr) => {
      const exitCode = error === null ? 0 : typeof error.code === "number" ? error.code : null;
      if (error === null) {
        settle(ok({ ran: true, exitCode }));
        return;
      }
      settle(
        err("LANDING_FAILED", "dependency installation failed", {
          reason: "setup_failed",
          exitCode,
          stderr: stderr.trim(),
        }),
      );
    },
  );
  return promise;
}
