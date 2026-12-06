# ADR: Worktree dependency provisioning — per-worktree install, fail-closed setup

Status: proposed — the per-worktree offline install and the fail-closed setup are built, but the APFS-clone seed of `node_modules`, `.worktreeinclude` and `copy_files` are not, so the clone timing is unmeasured on the target repositories
Date: 2026-12-01

## Problem

The PRD's `shared_directories` symlinks `node_modules`, `.pnpm-store` and `.venv` from the main worktree into each cell worktree, and appends `|| true` to setup commands so an install failure cannot stop the line. Both choices defeat "anti-fake-green" before the audit runs.

pnpm requires each worktree to own its `node_modules`; a symlink resolves workspace packages back to the main worktree, so a green gate proves code the cell did not build. Python's venv is documented as not movable or copyable. Orca's own documentation warns that shared directories mean "edits affect the shared source", and concurrent cells writing `node_modules/.vite` collide. `|| true` turns a non-zero setup exit into a silent success, so the agent stage starts on a worktree that was never provisioned. The PRD states "isolated per cell" as if the host provided it; it does not — the boundary is the factory's.

## Proposal

- Every worktree installs its own dependencies. On macOS the `node_modules` is seeded by an APFS clone (`cp -c`) of the main worktree's copy, then brought up to date with `pnpm install --offline --frozen-lockfile`; other platforms run `pnpm install --offline --frozen-lockfile` directly against the shared content-addressable store (hard links, seconds when warm).
- `.venv` is always rebuilt in the worktree, never cloned or linked.
- `shared_directories` symlink sharing is removed. A symlink is permitted only for a directory confirmed to be a pure cache with no workspace-package resolution inside it; the default is an empty list.
- `|| true` is removed. Setup is fail-closed: a non-zero exit from any setup step ends the cell as `CELL_SETUP_FAILED` and the agent stage is never entered.
- `copy_files` is limited to gitignored paths, reads its list from `.worktreeinclude`, and is filtered by `cell_kind` so a cell only receives the ignored files its kind needs.
- The fail-closed rule is carried by the provisioner's exit-code handling and recorded in the cell's setup evidence; the gate refuses a cell whose setup evidence is absent.

## Alternatives considered

- **Whole-directory symlink from the main worktree (the PRD's current text).** Cheapest in disk and time. Rejected because it resolves workspace packages to the main worktree, so the gate is green on code the cell did not build, and the fake-green risk is pushed onto the audit that was supposed to catch it.
- **pnpm `virtualStoreType: global`.** Each worktree keeps its own `node_modules` with shared content underneath; a real saving with no fake-green. Rejected because it requires the target repository to change `pnpm-workspace.yaml`, and the factory does not own the mounted repositories' configuration.
- **Keep `|| true` and let the gate notice a broken install.** Rejected because a broken install often still runs: the tests that pass are the ones that do not touch the missing dependency, and the gate has no way to tell that from a real pass.

## Acceptance criteria

- `realpath <worktree>/node_modules/<any workspace package>` resolves inside the worktree, not the main checkout.
- Two cells running a dev server concurrently never write the same `node_modules/.vite`.
- A failed install never reaches the agent stage: the cell ends as `CELL_SETUP_FAILED` and no agent process is spawned.
- `shared_directories` defaults to empty; `copy_files` entries outside gitignored paths or not listed in `.worktreeinclude` are refused.

## Risks

- Disk and time per cell on large trees. APFS clone is instant on macOS; `pnpm install` from a warm store is seconds; other platforms pay the full install cost per cell. Accepted as the price of a gate that means what it says.
- `--offline` fails when the store lacks a package the lockfile names; that surfaces as `CELL_SETUP_FAILED`, which is the correct outcome — the cell does not run on a partial install.
- Repositories with no `.worktreeinclude` copy nothing; cells that depended on an unlisted ignored file fail at setup or at first run, which is visible rather than silent.
