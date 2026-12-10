# ADR: The desktop shell is an isolated sub-package whose Rust build output lives outside the repository and whose release build runs only in CI

Status: proposed — decided; amended 2026-12-08 for the Native Shell application and rewritten 2026-12-10 to the delivered shape: merged PR #50 put a Native Shell application in `apps/desktop` (`nsh.json`, `nsh.lock`) whose only Rust crate today is the nshm `ext/updater-native`, so there is no `apps/desktop/Cargo.toml` and the Hub's services and the factory node's domain are not in the application yet (`I-000297`); merged PR #52 added the tag-only `.github/workflows/release.yml`, which signs, notarizes, archives and patches the whole application in CI. Promotion still waits on three things: the shared target directory, because the repository ships no `.envrc` and exports no `CARGO_TARGET_DIR`; two parallel worktree builds sharing one target directory, never measured; and the first actual CI release build — CI run `48496214314` is PR #52's `pull_request` CI run, and a pull request never enters the release workflow, so no live release has been performed
Date: 2026-12-01
Depends on: `proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md`, `proposed/architecture/2026-12-08-single-process-factory-runtime.md`

## Problem

The shell is a Rust application around a front-end. A Rust build writes its output to a `target/` directory — cargo's documented default is "a directory named target located at the root of the workspace" (https://doc.rust-lang.org/cargo/reference/config.html, `build.target-dir`) — and a desktop application pulls in the window machinery, the renderer bindings and every module it links, so that directory grows to several GB on the first build and keeps growing as dependencies change. With the Hub and the factory nodes in the same application, the dependency graph is larger than a shell's, not smaller.

The repository is worked through git worktrees: A-24 (`proposed/architecture/2026-12-01-repo-mount-exclusivity.md`) mounts every factory's cell as its own worktree under `../<repo>.worktrees/`, and the harness keeps its control root in the main checkout. If the Rust project sits at the repository root as the cargo workspace, every worktree is a full Rust project, and every worktree pays its own multi-GB `target/` and its own cold compile. On a machine with a handful of worktrees that is the largest thing on the disk and the slowest thing a new worktree does — a hidden cost the PRD does not carry, and one nobody sees until the disk is full.

Without a decision the first Rust commit decides it by default, and moving a cargo workspace out of a repository root later touches every path and every CI job that grew around it.

## Proposal

- **The application lives in one sub-package.** `apps/desktop` holds it: the Native Shell TSX application (`App.tsx`, `nsh.json`) and the Rust it links as nshm crates such as `ext/updater-native`, each with its own `Cargo.toml`. The repository root is not a cargo workspace, so nothing at the root discovers or builds Rust.
- **Build output goes outside the repository and is shared.** The development environment must export `CARGO_TARGET_DIR` to one fixed path outside every checkout — a sibling of the worktree root, `<parent of the worktree root>/<repo>.target/`, on the same level as `<repo>.worktrees/` — so that the main checkout and every worktree under `<repo>.worktrees/` resolve the same directory. The repository does not ship that environment yet. The path must not be written as a relative path inside `apps/desktop/.cargo/config.toml`: a relative path there resolves against the configuration file's directory and lands somewhere different in each linked worktree. Once configured, every worktree that builds a Rust nshm writes to that one directory and cargo serializes those builds.
- **Release builds run only in CI.** The packaging command — and the updater artifacts and signatures it produces under the release signing key — is a CI job. No developer machine produces an installer; developers receive the pre-built application and update artifacts from CI.
- **Worktrees that do not touch Rust carry no Rust build.** Adapter, documentation and harness work needs no Rust toolchain: those worktrees contain `apps/desktop` as source files and never run cargo or `nsh package`, so they produce no `target/` or `.nsh/` directory anywhere. A change to a linked Rust nshm runs cargo through the NSH build; it uses the shared directory only after the development environment exports `CARGO_TARGET_DIR`. A TypeScript-only Hub or node change runs the TypeScript toolchain and does not build Rust.
- **JavaScript dependencies share one store.** The repository's package manager is pnpm, whose store is global and content-addressable — "If you depend on different versions of the dependency, only the files that differ are added to the store" (https://pnpm.io/motivation) — and worktrees link into it; no per-worktree store is configured.
- **Worktree roots follow the harness convention and leave nothing behind.** Worktrees live under `../<repo>.worktrees/` (A-24). `git worktree remove` deletes the checkout and leaves no build product: once the shared Rust target is configured, its output lives outside the checkout at `<repo>.target/`; local NSH package output under `apps/desktop/.nsh/` remains inside the worktree and must be removed with it. Neither path is written into the main checkout by a linked worktree build.

## Alternatives considered

- **A separate repository for the application.** Clean isolation by construction: no worktree of the main repository ever carries Rust. Lost because the application's TSX interface and linked Rust nshm crates share one versioned release contract, and a second repository turns every contract change into a cross-repository release. The sub-package gives the same build isolation without the repository boundary; the future in-process Hub and factory nodes remain `I-000297`, not an existing shared Rust workspace.
- **Leave it as advice, record nothing.** The cheapest. Lost because the default is the problem: a Rust project created at the repository root becomes the cargo workspace, and the next contributor who builds it in a worktree recreates a multi-GB `target/` with no record saying why not to.
- **A `target/` per worktree.** No shared lock, no cross-worktree cache invalidation, and every worktree can hold a different toolchain without interference. Lost on the disk and time it costs: each worktree compiles the whole dependency graph from cold and keeps its own copy of the output, which is the cost this record exists to remove.
- **Electron, to avoid a Rust build altogether.** Already rejected in `proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md` for engine size and multi-process memory; the build-output cost is borne here instead.

## Consequences

- Build output sharing still needs the proof of two parallel worktree builds against one target directory; CI packaging exists, but no live release has run on it.

## Acceptance criteria

- A newly created worktree on which only adapter, documentation or harness work is done contains no `target/` directory and has not started cargo (no cargo process, no `.rustc_info.json` anywhere under the worktree).
- Two worktrees running `nsh package --target macos` from `apps/desktop` at the same time both write their Rust nshm build output to the same `CARGO_TARGET_DIR`, and the second waits for cargo's lock rather than building into a private directory.
- After `git worktree remove <path>`, no file under the removed path survives and nothing was written inside the main checkout by the application build; `du` of the removed path fails because the path is gone.
- CI produces, from one job, the pre-built application per target platform and the updater artifact with its signature; no developer machine holds the release signing key.

## Risks

- **Lock contention on the shared target.** Two application builds serialize; the second waits. Borne by cargo's own lock, and by the fact that most worktrees are not building Rust at all.
- **Different toolchains across worktrees.** A worktree pinned to a different Rust toolchain than its neighbour invalidates the shared artifacts and forces a rebuild for both. No shared `rust-toolchain.toml` exists yet; establishing one is part of the pending shared-target proof, and a toolchain bump is one deliberate change.
- **IDEs may ignore `CARGO_TARGET_DIR`.** An IDE that does not inherit the exported variable writes its own `target/` inside the worktree. The repository has no editor setting for this yet; the acceptance criterion catches a stray `target/`, and adding the setting belongs with the pending shared-target configuration.
- **Artifacts from removed worktrees accumulate in the shared directory.** Crates are keyed by source path, so a worktree's artifacts outlive it. Borne by an occasional `cargo clean` of `<repo>.target/`; the cost is one cold build, paid once per machine rather than once per worktree.
- **The shared directory becomes a contention point once configured.** Today only the linked Rust nshm can contend for it; the Hub and factory nodes remain TypeScript until `I-000297`. As future Rust modules land, more worktrees will build and contend more often. Borne by the same lock; a second build waits rather than duplicating several GB.
