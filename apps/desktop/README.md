# apps/desktop

Placeholder shell. The Tauri desktop shell lands in a later iteration; this directory
currently holds no application code.

## Rust build output (A-29)

`CARGO_TARGET_DIR` is exported by the development environment to
`<parent of the worktree root>/<repo>.target/` — a sibling of `<repo>.worktrees/`, so
the main checkout and every linked worktree share one cargo target directory.

`apps/desktop/.cargo/config.toml` is **not** used: a `target-dir` written there resolves
relative to the config file's directory and would land in a different place inside each
worktree.
