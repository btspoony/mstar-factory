import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { err, ok, type Result } from "../domain/index.js";

/** A-14: what the per-worktree install actually did; `ran: false` means no lockfile was present. */
export interface SetupEvidence {
  readonly ran: boolean;
  readonly exitCode: number | null;
}

/** A pnpm store that is not the host's makes `--offline` hermetic to the caller. */
export interface ProvisionOptions {
  readonly storeDir?: string;
}

/** `Promise.withResolvers` is es2024; the package targets es2023. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** A-14: the cell's agent stage is only entered after this returns `ok`; a failure is never absorbed. */
export function provision(
  worktreePath: string,
  options: ProvisionOptions = {},
): Promise<Result<SetupEvidence>> {
  if (!existsSync(join(worktreePath, "pnpm-lock.yaml"))) {
    return Promise.resolve(ok({ ran: false, exitCode: null }));
  }
  const { promise, resolve: settle } = deferred<Result<SetupEvidence>>();
  execFile(
    "pnpm",
    ["install", "--offline", "--frozen-lockfile"],
    {
      cwd: worktreePath,
      maxBuffer: 16 * 1024 * 1024,
      env: options.storeDir === undefined ? process.env : { ...process.env, pnpm_config_store_dir: options.storeDir },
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
