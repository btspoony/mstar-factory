# ADR: The desktop shell is an isolated sub-package whose Rust build output lives outside the repository and whose release build runs only in CI

Status: proposed — decided ahead of the first `apps/desktop` commit; promotion waits on the first two parallel worktree builds that share one target directory and on the first CI release build
Date: 2026-12-01
Depends on: `proposed/architecture/2026-12-01-pet-shell-technology.md` (A-26)

## Problem

A-26 chose Tauri 2: a Rust shell around a TypeScript front-end. A Rust build writes its output to a `target/` directory — cargo's documented default is "a directory named target located at the root of the workspace" (https://doc.rust-lang.org/cargo/reference/config.html, `build.target-dir`) — and a Tauri application pulls in the webview bindings, the window machinery and every plugin, so that directory grows to several GB on the first build and keeps growing as dependencies change.

The repository is worked through git worktrees: A-24 (`proposed/architecture/2026-12-01-repo-mount-exclusivity.md`) mounts every factory's cell as its own worktree under `../<repo>.worktrees/`, and the harness keeps its control root in the main checkout. If the Tauri project sits at the repository root as the cargo workspace, every worktree is a full Rust project, and every worktree pays its own multi-GB `target/` and its own cold compile. On a machine with a handful of worktrees that is the largest thing on the disk and the slowest thing a new worktree does — a hidden cost the PRD does not carry, and one nobody sees until the disk is full.

Without a decision the first Tauri commit decides it by default, and moving a cargo workspace out of a repository root later touches every path and every CI job that grew around it.

## Proposal

- **The shell lives in one sub-package.** `apps/desktop` holds the Tauri application: `src-tauri/` with its own `Cargo.toml` as a self-contained cargo workspace, the TypeScript front-end, and only the Rust code of the shell itself — window management, the Hub token read, and the few commands the front-end invokes. No business logic is written in Rust; the Hub and the nodes are TypeScript. The repository root is not a cargo workspace, so nothing at the root discovers or builds Rust.
- **Build output goes outside the repository and is shared.** `CARGO_TARGET_DIR` is exported by the development environment the repository ships (an `.envrc` for direnv, or the shell setup the README names) to one fixed path outside every checkout — a sibling of the worktree root, `<parent of the worktree root>/<repo>.target/`, on the same level as `<repo>.worktrees/` — so that the main checkout and every worktree under `<repo>.worktrees/` resolve the same directory. It is not written as a relative path inside `apps/desktop/.cargo/config.toml`: a relative path there resolves against the configuration file's directory and lands somewhere different in each linked worktree. Every worktree that builds the shell writes to that one directory. Cargo serialises access itself: a second cargo that needs the lock blocks until the first releases it (`acquire_package_cache_lock` "May block if another process holds a lock", rust-lang/cargo `src/util/cache_lock.rs:13-16`), so two worktrees never write the same artifact at once.
- **Release builds run only in CI.** `cargo tauri build` — and the updater artifacts and `.sig` it produces under `TAURI_SIGNING_PRIVATE_KEY` (`proposed/architecture/2026-12-01-app-distribution-and-update.md`) — is a CI job. No developer machine produces an installer; developers receive the pre-built shell and update artifacts from CI.
- **Everyday worktrees carry no Rust build.** Hub, node, adapter and documentation work needs no Rust toolchain: those worktrees contain `apps/desktop` as source files and never run cargo, so they produce no `target/` anywhere. Only a change to the shell itself runs cargo, and it runs against the shared directory.
- **JavaScript dependencies share one store.** The repository's package manager is pnpm, whose store is global and content-addressable — "If you depend on different versions of the dependency, only the files that differ are added to the store" (https://pnpm.io/motivation) — and worktrees link into it; no per-worktree store is configured.
- **Worktree roots follow the harness convention and leave nothing behind.** Worktrees live under `../<repo>.worktrees/` (A-24). `git worktree remove` deletes the checkout and leaves no build product: the only product a shell change produces is the shared `<repo>.target/`, which is not inside the worktree and is not deleted with it.

## Alternatives considered

- **A separate repository for the shell.** Clean isolation by construction: no worktree of the main repository ever carries Rust. Lost because the shell's TypeScript front-end and the Hub share types (the bus frames of `proposed/architecture/2026-12-01-local-gateway-topology.md`), and a second repository turns every contract change into a cross-repository release. The sub-package gives the same build isolation without the repository boundary.
- **Leave it as advice, record nothing.** The cheapest. Lost because the default is the problem: a Tauri project created at the repository root becomes the cargo workspace, and the next contributor who runs `cargo tauri dev` in a worktree recreates a multi-GB `target/` with no record saying why not to.
- **A `target/` per worktree.** No shared lock, no cross-worktree cache invalidation, and every worktree can hold a different toolchain without interference. Lost on the disk and time it costs: each worktree compiles the whole dependency graph from cold and keeps its own copy of the output, which is the cost this record exists to remove.
- **Electron, to avoid a Rust build altogether.** Already rejected in `proposed/architecture/2026-12-01-pet-shell-technology.md` for engine size and multi-process memory; the build-output cost is borne here instead.

## Acceptance criteria

- A newly created worktree on which only Hub, node, adapter or documentation work is done contains no `target/` directory and has not started cargo (no cargo process, no `.rustc_info.json` anywhere under the worktree).
- Two worktrees running `cargo build --manifest-path apps/desktop/src-tauri/Cargo.toml` at the same time both write to the same `CARGO_TARGET_DIR`, and the second waits for cargo's lock rather than building into a private directory.
- After `git worktree remove <path>`, no file under the removed path survives and nothing was written inside the main checkout by the shell build; `du` of the removed path fails because the path is gone.
- CI produces, from one job, the pre-built shell per target platform and the updater artifact with its `.sig`; no developer machine holds `TAURI_SIGNING_PRIVATE_KEY`.

## Risks

- **Lock contention on the shared target.** Two shell builds serialize; the second waits. Borne by cargo's own lock, and shell changes are rare compared with Hub work.
- **Different toolchains across worktrees.** A worktree pinned to a different Rust toolchain than its neighbour invalidates the shared artifacts and forces a rebuild for both. Mitigated by one `rust-toolchain.toml` in `apps/desktop` that every worktree carries; a toolchain bump is one deliberate change.
- **IDEs may ignore `CARGO_TARGET_DIR`.** An IDE that does not inherit the exported variable writes its own `target/` inside the worktree. Mitigated by the repository's editor settings naming the same directory, and by the acceptance criterion that catches a stray `target/`.
- **Artifacts from removed worktrees accumulate in the shared directory.** Crates are keyed by source path, so a worktree's artifacts outlive it. Borne by an occasional `cargo clean` of `<repo>.target/`; the cost is one cold build, paid once per machine rather than once per worktree.
