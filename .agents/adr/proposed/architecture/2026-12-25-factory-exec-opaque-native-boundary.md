# ADR: `factory-exec`, an opaque native boundary for repository mounts, worktrees and `hc` workers

Status: proposed — the five-point filesystem-boundary request is owner-approved and the 2026-12-25 spike passed on a scratch core, but the module, its tests and its `apps/desktop/nsh.json` dependency entry are not built
Date: 2026-12-25
Depends on: `proposed/architecture/2026-12-01-hc-session-isolation-model.md` (A-8), `proposed/architecture/2026-12-01-repo-mount-exclusivity.md` (A-24), `proposed/feature/2026-12-01-charter-location-and-ignore-mechanism.md`, `proposed/architecture/2026-12-12-foreman-dsh-hc-boundary.md`
Related: `proposed/architecture/2026-12-25-mstar-intent-v1-cross-engine-dispatch.md` — the receiver whose `dispatch` intent reaches a worktree or a worker only through this module

## Problem

The factory has to touch three things outside its own sandbox: the owner's local Git repository, the locked worktrees it creates beside that repository, and the owner's `hc` core. None of them is reachable from the application's script runtime. `apps/desktop/nsh.json` locks `capabilities.fs` to `${dataDir}`, and a mounted repository with its `../<repo>.worktrees/factory/` anchor lives outside it. NSH exposes neither `node:child_process` nor a synchronous `node:fs` to script (`apps/desktop/src/nsh-shims/node-fs.ts` throws `NSH_FS_SYNC_UNAVAILABLE`), so script cannot run `git` or `hc` at all.

Without a decision the gap gets closed one of two wrong ways. Widening the script `fs` roots to the owner's repositories breaks the `${dataDir}` sandbox for every other line of script. Granting script a general `exec(cmd, args)` puts an arbitrary shell behind one call, which `proposed/architecture/2026-12-01-foreman-no-shell-boundary.md` (A-10) and the no-second-supervisor rule of `proposed/architecture/2026-12-12-foreman-dsh-hc-boundary.md` exist to prevent. Meanwhile the version-gated `hc` write surface (`terminal.run`/`send`/`kill`) is still pending, so a Foreman `dispatch` intent has no way to become a worker.

## Proposal

A new opaque native module, `apps/desktop/ext/factory-exec`, in the pattern of `mstar-store` and `updater-native`: pure Rust, statically linked into the single Mach-O, executed off the main thread, addressed only through opaque handles (`repoHandle`, `worktreeHandle`, `workerAddr`) and a closed set of constant error codes. `.agents/AGENTS.md` admits a new native filesystem module only on a five-point request; the Owner approved this one, and the five points are the record below.

**1. Production consumer.** `apps/desktop/src/single-process-hub.ts` and the worker orchestration loop it mounts in the single-process Native Shell application (`dev.42ch.mstar-factory`): mount the local Git repository the owner selects, manage the A-24 isolated worktrees, write the gitignored `.mstar/runtime/charter.md` into a worktree, and run, observe and reclaim isolated workers through `hc`.

**2. Why `fs/promises` and the existing modules cannot serve it.** `apps/desktop/nsh.json` locks `capabilities.fs` to `${dataDir}`, and the repository and its `../<repo>.worktrees/factory/` anchor are outside it, so opening the script `fs` roots to them breaks the sandbox. NSH exposes no `node:child_process` and no synchronous `node:fs` to script, so script cannot call `git` or `hc`. The existing native modules each own one locked duty: `mstar-store` is SQLite only, `updater-native` applies updates under `${dataDir}/updates` only, and `agents-hub-nshm` is the external brain runtime only, which `proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md` locks out of workers, Git and SQLite.

**3. Security and error contract.**

- Paths are canonicalized and fenced in Rust. `factoryId` and `cellId` are single segments matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` (no `..`, `/`, `\` or NUL); the worktree anchor `<parent>/<repo>.worktrees/factory/<factoryId>/<cellId>` is derived from the `repoHandle`, never assembled from caller strings; a path that resolves outside the anchor, or through an escaping symlink, is refused with `PATH_OUTSIDE_ANCHOR`.
- Script passes opaque handles only, `repo_<16hex>` and `wt_<16hex>`. The module has no general `exec`, runs no `sh -c`, and offers no arbitrary file read or write.
- Errors are a closed set of seventeen constant codes: `INVALID_INPUT`, `REPO_NOT_ATTACHED`, `REPO_INVALID`, `GITIGNORE_MISSING_MSTAR`, `PATH_OUTSIDE_ANCHOR`, `WORKTREE_NOT_OWNED`, `WORKTREE_EXISTS`, `WORKTREE_REMOVE_FAILED`, `HC_NOT_INSTALLED`, `HC_VERSION_UNSUPPORTED`, `HC_UNAVAILABLE`, `LABEL_INVALID`, `LABEL_MISMATCH`, `WORKER_PROFILE_UNSUPPORTED`, `WORKER_NOT_FOUND`, `IO_FAILED`, `OUTPUT_TRUNCATED`. A code never carries a host path, a PID or raw stderr.
- Labels are the closed seven-key label set — `factory_id`, `order_id`, `cell_id`, `dispatch_id`, `session_role`, `attempt_no`, `owner_app` — written atomically in the `terminal.run` call, with `owner_app` injected by Rust as `"mstar-factory"`. Every `herdr.`-prefixed or unknown key is refused with `LABEL_INVALID` in Rust before `hc` is called, because the `hc` release measured on 2026-12-25 accepts such keys.
- `send`, `read` and `kill` re-read the live labels of the target terminal (`hc get <addr> --json`) and compare them with the factory, cell and dispatch the caller expects; a mismatch is `LABEL_MISMATCH`, and nothing is sent or killed.
- Zero credential reads: the module reads, injects and logs no provider credential; each external Harness authenticates in its own store.
- Output is bounded — status 256 KiB, diff summary 64 KiB, read 64 KiB, send 64 KiB, `lines` clamped to `0..=500` — and a bound hit is reported as `OUTPUT_TRUNCATED`, never as a complete result.
- Pure Rust, statically linked: one Mach-O, bundling no Node, no `git` and no `hc`.

**4. Test plan.**

- Rust unit tests: single-segment validation, out-of-anchor and symlink refusal, seven-label acceptance with `herdr.*` and unknown-key refusal, the profile whitelist, version comparison, redacted error codes and output truncation.
- Temporary-Git-repository integration tests (`TempDir`): `attachRepo`, refusal to create a worktree in a repository that does not ignore `.mstar/`, the lock and the `(dev, ino, birthtimeMs)` identity on `createWorktree`, status and diff summary, and `removeWorktree` refusing a mismatched identity or branch and otherwise removing cleanly.
- Scratch-core `hc` integration tests, compiled only under `#[cfg(test)]`, with `HC_SOCKET` pointed at a short `/tmp/.../core.sock`: all seven labels present at creation, `list`/`read`/`send`, `LABEL_MISMATCH` refusing a kill, and the parent and child process tree gone after a kill.
- A TypeScript contract test, `apps/desktop/src/factory-exec.test.ts`, that `SingleProcessHub` keeps the intent-before-effect persistence order and surfaces alarms.

**5. Why it is not redundant with an existing path or module.** `mstar-store` (SQLite), `updater-native` (updates) and `agents-hub-nshm` (external brain) are orthogonal in duty; none of them opens a repository, a worktree or a worker terminal. `packages/node/src/workspace/worktree.ts` already carries the A-24 worktree semantics this module mirrors — the identity triple, the lock, the `removeOwned` order — but it drives `git` through Node `child_process` and synchronous `fs`, so it cannot run in the Native Shell application; `factory-exec` is the desktop's privileged host for the same semantics, not a second definition of them. `apps/desktop/ext/runtime-probe` is retired and stays deleted.

**Interface.** Repository: `attachRepo(repoPath)` canonicalizes the path, checks that `git -C <canon> rev-parse --show-toplevel` equals it, that `.git` is present and that `.mstar/runtime/charter.md` is ignored (`git check-ignore -q`, else `GITIGNORE_MISSING_MSTAR`), and returns the `repoHandle` with `displayName`, `defaultBranch`, `ignoresMstar` and `headCommit`; `rehydrateRepos(entries)` re-verifies each entry after a restart and marks a missing or invalid one stale without blocking startup; `verifyRepo(repoHandle)` and `detachRepo(repoHandle)` close the set. Worktree: `createWorktree`, `openWorktree`, `worktreeStatus`, `worktreeHead`, `diffSummary`, `removeWorktree`. Worker: `probeHcVersion`, `runWorker`, `sendToWorker`, `listWorkers`, `readWorker`, `killWorker`.

**Worktree lifecycle.** `createWorktree({ repoHandle, factoryId, cellId, baseRef?, charterText? })` runs the ignore check first and only then writes `.mstar/runtime/charter.md`; it adds the worktree locked, `git worktree add --lock --reason "mstar-factory:<factoryId>/<cellId>"`, on branch `factory/<factoryId>/<cellId>`, and captures the identity `(dev, ino, birthtimeMs)`. A failed create never deletes residue it cannot prove is its own. `openWorktree` re-attaches after a restart and checks the recorded identity and the branch. `worktreeStatus` returns bounded `porcelainV2`, `worktreeHead` returns the current HEAD commit for the base-HEAD check of A-13, and `diffSummary` returns bounded `statText`. `removeWorktree({ worktreeHandle, expectIdentity })` follows one order — identity, registration, branch, `git worktree unlock`, `git worktree remove --force --force`, re-stat absent — never deletes the branch and never runs a global `git worktree prune`.

**`hc` worker control plane.** `probeHcVersion()` fails closed: `hc` must be installed (`HC_NOT_INSTALLED`), at or above the minimum version, and its schema must carry `terminal.run`, `terminal.list`, `terminal.read`, `terminal.send` and `terminal.kill` (`HC_VERSION_UNSUPPORTED`); the minimum is owned by the `factory-exec` probe and the desktop manifest/configuration, never by this record. `runWorker({ worktreeHandle, workerProfile, task, labels, name?, parentAddress?, keep? })` derives the working directory from the `worktreeHandle` only, accepts a `workerProfile` from the closed whitelist `codex | claude | opencode | dsh | pi | omp` (`WORKER_PROFILE_UNSUPPORTED` otherwise), and invokes `hc run -- <program> <arg> ...` as a multi-argument argv array, never a single string, because `hc run` wraps a single-string command in `sh -c`. `sendToWorker({ address, expectedFactoryId, expectedDispatchId, text, onlyIfStatus? })`, `listWorkers({ factoryId, includeFinished? })`, `readWorker({ address, expectedFactoryId, lines? })` and `killWorker({ address, expectedFactoryId, expectedCellId, expectedDispatchId })` complete the surface; a worker that no longer exists is `WORKER_NOT_FOUND`. Production never sets `HC_SESSION` or `HC_SOCKET` (A-8); the short `HC_SOCKET` exists only in the Rust `#[cfg(test)]` integration tests.

**JS capabilities do not widen.** `apps/desktop/nsh.json` changes by one entry only, `dependencies["factory-exec"]`. Its `capabilities` block is byte-for-byte unchanged — `process` and `network` stay empty and `fs` stays `${dataDir}` — and no script API can set `HC_SESSION` or `HC_SOCKET`. The crate pins the same `nsh-core` dependency line as `mstar-store` and `updater-native` (`apps/desktop/ext/*/Cargo.toml`); the pending NSH upgrade (PR #117) is not adopted here.

Commit, push and PR creation are outside this record.

## Alternatives considered

- **Widen the script `fs` roots to the owner's repositories and add a `git` shim.** No new native code. Lost because it breaks the `${dataDir}` sandbox for every line of script, and NSH still exposes no `child_process`, so the shim cannot exist.
- **A general `exec(cmd, args)` native module that drives `git` and `hc` from script.** The smallest native surface and the most flexible. Lost because it is an arbitrary shell behind one call: every path rule, label rule and error code would be script discipline instead of Rust, and it reopens the supervisor and shell boundaries the factory closed.
- **Reuse `packages/node/src/workspace/worktree.ts` from the desktop.** One worktree implementation. Lost because it depends on Node `child_process` and synchronous `fs`; its semantics are mirrored, its code cannot run.
- **Let `agents-hub-nshm` run workers or touch Git.** No new module. Lost because the external brain runtime is locked to brain sessions; a session is the Foreman's context, not an isolation boundary, and it has no `hc` labels or takeover window.
- **Extend `mstar-store` or `updater-native`.** No new module entry. Lost because each is bound to one root (SQLite; `${dataDir}/updates`); either extension would make an existing module a second thing.
- **Talk to `hc` over `hc connect` OpenRPC instead of the CLI.** No dependency on CLI output shape. Kept as the fallback, not the decision: the 2026-12-25 spike showed the CLI writes all seven labels atomically and `hc kill` clears the process tree, so the simpler argv path is chosen and the pivot condition was not met.
- **Pass the worker command to `hc run` as one string.** A shorter call. Lost because `hc run` wraps a single-string command in an extra `sh -c`, adding a shell layer the whitelist exists to avoid.

## Acceptance criteria

- `apps/desktop/ext/factory-exec` builds as pure Rust and links statically into the single Mach-O; the application bundles no Node, `git` or `hc`.
- `apps/desktop/nsh.json` differs from its previous form by the single `dependencies["factory-exec"]` entry; its `capabilities` block is byte-identical, `process` and `network` stay empty, and no script path sets `HC_SESSION` or `HC_SOCKET`.
- The module exports no general `exec`, runs no `sh -c`, and offers no arbitrary file read or write; every path is derived in Rust from a handle and fenced to its anchor.
- A created worktree is locked with reason `mstar-factory:<factoryId>/<cellId>` on branch `factory/<factoryId>/<cellId>`, carries the `(dev, ino, birthtimeMs)` identity, and `.mstar/runtime/charter.md` passes `git check-ignore` inside it; a repository that does not ignore `.mstar/` yields `GITIGNORE_MISSING_MSTAR` and no worktree.
- `removeWorktree` with a mismatched identity or branch is refused and leaves the worktree intact; with a matching one it unlocks, removes and re-stats absent, and the branch still exists afterwards.
- A worker is created with the closed seven-key label set present in `hc get` immediately after creation; a `herdr.`-prefixed or unknown label key, and a `workerProfile` outside the whitelist, are refused before `hc` is called.
- `sendToWorker`, `readWorker` and `killWorker` compare the live `factory_id`, `cell_id` and `dispatch_id` labels with the caller's expectation; a mismatch is `LABEL_MISMATCH`, and nothing is sent or killed.
- Every failure is one of the seventeen constant codes and carries no host path, PID or stderr; `probeHcVersion` refuses an absent, too-old or schema-incomplete `hc` before any worker is created.
- Status, diff, read and send respect their bounds (256 KiB, 64 KiB, 64 KiB, 64 KiB; `lines` `0..=500`), and a bound hit returns `OUTPUT_TRUNCATED`.
- The Rust unit tests, the temporary-repository integration tests, the scratch-core `hc` tests under `#[cfg(test)]` with a short `HC_SOCKET`, and `apps/desktop/src/factory-exec.test.ts` pass.

## Risks

- **`hc` is a hard dependency.** Its version, socket and label behaviour sit on the dispatch path; the probe fails closed and the alarm path carries the outage. The minimum version is owned by the `factory-exec` probe and the desktop manifest/configuration, never by this record.
- **The `herdr.` prefix rule is the factory's, not the core's.** `hc` accepts such a label, so the Rust refusal and its test are the whole guard; a caller that bypassed `factory-exec` could write one.
- **A Unix socket path is length-limited.** A named `HC_SESSION` produces a path the operating system refuses, which is why the Rust integration tests use a short `HC_SOCKET`; production is unaffected because it sets neither.
- **A linked worktree's `.git` is not a commit barrier.** On a host whose Codex escalates through `auto_review`, a worker can commit; `worktreeHead` exists for the base-HEAD check of `proposed/architecture/2026-12-01-task-leader-git-write-and-commit-ownership.md` (A-13), which is what stops it.
- **`removeWorktree` is destructive.** It is bounded by three checks before the unlock — identity, registration and branch — and by never deleting a branch or pruning globally; a failed removal is `WORKTREE_REMOVE_FAILED` with the worktree left in place.
- **Canonicalization races a symlink swap.** Borne by re-canonicalizing at each call and refusing anything that resolves outside the anchor.
- **Bounded output can hide a tail.** `OUTPUT_TRUNCATED` names the loss so a caller never reads a truncated status or diff as complete.
