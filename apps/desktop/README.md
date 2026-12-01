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

## One shared absolute `MSTAR_HUB_STATE_DIR` (A-28)

The Hub and this shell read the token from the same place, so both processes
must see the **same absolute** `MSTAR_HUB_STATE_DIR`; the shell reads
`$MSTAR_HUB_STATE_DIR/hub.token`, beside the Hub's `hub-state.sqlite`:

```sh
export MSTAR_HUB_STATE_DIR="$HOME/.mstar/hub"   # absolute, for both processes
```

The Hub has no default. At every start it takes `MSTAR_HUB_STATE_DIR` as given
and refuses to run when the value is unset, empty, or not an absolute path:

```text
hub: HUB_STATE_DIR_INVALID: MSTAR_HUB_STATE_DIR must be an absolute path, got "..."
```

(exit 1, the same startup-error path as an occupied port). Before it opens the
lease DB it creates the directory `0700`, or tightens an existing one to `0700`.
It then generates a fresh 32-byte token and publishes
`$MSTAR_HUB_STATE_DIR/hub.token` only after the listener has bound: the file
mode is set to `0600` before any new byte lands, an existing permissive file
included, so a start that fails on an occupied port leaves a running Hub's token
exactly as it was. The startup line names the state directory and never the
token. Every mutating HTTP request — `POST /factories`,
`POST /factories/:id/cells`, `POST …/retry` — then needs
`Authorization: Bearer <token>`, and the read routes (`/health`, `/status`,
`/env`) stay open. Restarting the Hub is how a token is revoked.

The desktop reads the same file and refuses to guess a directory of its own.
While the variable is unset it shows "未配置" and no Hub is running; with one
absolute directory exported for both processes the token matches.

## Commands

| Command | What it does |
|---------|--------------|
| `pnpm dev:desktop` (repo root) | `tauri dev`: opens the window with the Vite dev server |
| `pnpm dev:frontend` | Vite dev server only (port 1420, fixed) |
| `pnpm build` | `vite build` → `dist/` (used by `beforeBuildCommand`) |
| `pnpm typecheck` | `tsc --noEmit` |
| `pnpm test` | vitest |
| `cargo build --manifest-path src-tauri/Cargo.toml` | Build the Rust shell (run from this directory, so `rust-toolchain.toml` applies) |
