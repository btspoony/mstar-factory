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

The two sides disagree whenever the value is not one shared absolute path, but
not in the same way. When the variable is unset, the Hub falls back to
`<its cwd>/.mstar/hub` (the `??` default in `packages/hub/src/dev.ts`); when it
is set but relative, the Hub uses that value as given — no fallback — and
resolves it against its own cwd, so the Hub starts. An explicitly empty value
is not a fallback either: `openLeaseDb("")` calls `mkdirSync("")`, which throws
`ENOENT`, so the Hub does not start at all. The desktop reads all three the
same way, as unconfigured: it refuses to resolve the value against its own
working directory, which is no contract for a GUI process (A-28). With the
variable unset or relative the Hub still runs and serves probes, so the window
shows "未配置" while the Hub is up; with an empty value the Hub is down too.
Recovery is the export above: one absolute directory, identical for the Hub and
the desktop.

## Commands

| Command | What it does |
|---------|--------------|
| `pnpm dev:desktop` (repo root) | `tauri dev`: opens the window with the Vite dev server |
| `pnpm dev:frontend` | Vite dev server only (port 1420, fixed) |
| `pnpm build` | `vite build` → `dist/` (used by `beforeBuildCommand`) |
| `pnpm typecheck` | `tsc --noEmit` |
| `pnpm test` | vitest |
| `cargo build --manifest-path src-tauri/Cargo.toml` | Build the Rust shell (run from this directory, so `rust-toolchain.toml` applies) |
