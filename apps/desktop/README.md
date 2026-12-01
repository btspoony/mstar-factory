# apps/desktop

Tauri 2 desktop shell (`@mstar-factory/desktop`): one window reporting Hub
reachability and the environment probe. Rust reads `hub.token` and performs two
loopback GETs; the page is plain TypeScript served by Vite.

## Shared cargo target directory (A-29)

The Rust build must land in one shared target directory outside every checkout —
`<parent of the repository>/mstar-factory.target/` — so the main checkout and
every linked worktree share one build cache and no `target/` lands inside a
worktree. The repository root `.envrc` exports `CARGO_TARGET_DIR` accordingly.

### With direnv (recommended)

```sh
cd <repository root>   # the main checkout or any linked worktree
direnv allow           # once per worktree; .envrc then exports CARGO_TARGET_DIR
```

### Without direnv

```sh
git_common="$(git rev-parse --path-format=absolute --git-common-dir)"
export CARGO_TARGET_DIR="$(dirname "$(dirname "${git_common}")")/mstar-factory.target"
```

`pnpm dev` in this package refuses to start while `CARGO_TARGET_DIR` is unset.
`apps/desktop/.cargo/config.toml` is deliberately not used: a `target-dir` there
resolves relative to the config file's directory and would land in a different
place inside each worktree.

## Commands

| Command | What it does |
|---------|--------------|
| `pnpm dev:desktop` (repo root) | `tauri dev`: opens the window with the Vite dev server |
| `pnpm dev:frontend` | Vite dev server only (port 1420, fixed) |
| `pnpm build` | `vite build` → `dist/` (used by `beforeBuildCommand`) |
| `pnpm typecheck` | `tsc --noEmit` |
| `pnpm test` | vitest |
| `cargo build --manifest-path src-tauri/Cargo.toml` | Build the Rust shell (run from this directory, so `rust-toolchain.toml` applies) |
