# apps/desktop

Placeholder shell. The Tauri desktop shell lands in a later iteration; this directory
currently holds no application code.

## Rust build output (A-29)

The development environment used to build the shell is expected to export
`CARGO_TARGET_DIR` to `<parent of the worktree root>/<repo>.target/` — a sibling of
`<repo>.worktrees/`, so the main checkout and every linked worktree share one cargo
target directory. This repository does not ship that setup yet; until it does, A-29 in
`.agents/adr/proposed/process/2026-12-01-desktop-shell-dev-workflow.md` is the authority
and each environment must provide the export itself.

`apps/desktop/.cargo/config.toml` is **not** used: a `target-dir` written there resolves
relative to the config file's directory and would land in a different place inside each
worktree.
