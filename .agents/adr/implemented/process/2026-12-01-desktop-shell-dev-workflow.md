# ADR: The desktop shell is an isolated sub-package whose Rust build output lives outside the repository and whose release build runs only in CI

Status: implemented — the isolated desktop sub-package, shared external Rust target and CI-only release build are standing practice

Date: 2026-12-01
Depends on: `architecture/2026-12-08-nsh-shell-and-runtime-ownership.md`, `architecture/2026-12-08-single-process-factory-runtime.md`

## Problem



## Decision

The desktop application is one sub-package at `apps/desktop`: Native Shell TSX, `nsh.json`, `nsh.lock` and the linked Rust nshm crates under `ext/`. The repository root is not a Cargo workspace. `apps/desktop/nsh.json` owns the complete native dependency set, including `agents-hub-nshm`, `factory-exec` and `mindcore-nshm`.

Development exports `CARGO_TARGET_DIR` to a shared directory outside every checkout, beside the worktree root, so the main checkout and linked worktrees reuse one Cargo target and serialize through Cargo's lock. The path is not a relative `apps/desktop/.cargo/config.toml` value. JavaScript dependencies use pnpm's global content-addressable store.

Release packaging, signing, notarization, archiving and updater-artifact production run only in tag-only CI workflows. Developer machines use headless checks and tests; no developer produces or holds a release signing key. TypeScript-only changes do not build Rust. Removing a worktree removes its local NSH output, while the shared external target remains available to other checkouts.

## Alternatives considered



## Consequences

Sharing the target removes multi-GB per-worktree Rust copies at the cost of lock contention and occasional cold rebuilds after `cargo clean`. Toolchain changes invalidate shared artifacts; the owning toolchain manifests remain the authority.

IDEs that do not inherit `CARGO_TARGET_DIR` can still create a local `target/`. Shared-target configuration and editor integration remain developer-environment responsibilities.

The packaged single-Mach-O and clean-PATH LaunchServices cold-start proof is owned by the separate external E2E workflow, not by a local build claim.
