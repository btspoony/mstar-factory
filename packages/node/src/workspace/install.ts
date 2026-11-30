import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { err, ok, type Result } from "../domain/index.js";

/** A-14: what the per-worktree install actually did; `ran: false` means no lockfile was present. */
export interface SetupEvidence {
  readonly ran: boolean;
  readonly exitCode: number | null;
}

/** A-14: the cell's agent stage is only entered after this returns `ok`; a failure is never absorbed. */
export function provision(worktreePath: string): Promise<Result<SetupEvidence>> {
  if (!existsSync(join(worktreePath, "pnpm-lock.yaml"))) {
    return Promise.resolve(ok({ ran: false, exitCode: null }));
  }
  return new Promise((settle) => {
    execFile(
      "pnpm",
      ["install", "--offline", "--frozen-lockfile"],
      { cwd: worktreePath, maxBuffer: 16 * 1024 * 1024 },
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
  });
}
