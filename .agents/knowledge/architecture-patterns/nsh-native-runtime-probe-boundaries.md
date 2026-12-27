---
module: apps/desktop native NSH module boundary
date: 2026-12-13
last_updated: 2026-12-27
problem_type: architecture_pattern
category: architecture-patterns
severity: high
status: runtime-probe carrier retired and deleted; native-boundary guidance current
applies_when:
  - A native NSH extension resolves app-owned paths or spawns external processes from worker threads
  - A desktop capability probe must fail closed under a cold LaunchServices environment without widening TypeScript grants
  - A host check validates an external Harness's discovery, binding readiness, or subprocess reclamation
  - Extending factory-exec bounded subprocesses, PATH enrichment, multi-machine hc observation, or Herdr template/focus wrappers
plan_id: 53-nsh-runtime-proof
tags:
  - nsh
  - native-module
  - rust
  - cold-launch
  - path-enrichment
  - process-group
  - fail-closed
related_components:
  - apps/desktop/nsh.json
  - apps/desktop/nsh.lock
  - apps/desktop/ext/mstar-store/src/lib.rs
  - apps/desktop/ext/updater-native/src/lib.rs
  - apps/desktop/ext/factory-exec/src/lib.rs
  - apps/desktop/ext/factory-exec/src/herdr.rs
  - apps/desktop/src/agents-hub-engine.ts
  - apps/desktop/src/agents-hub-brain.ts
  - apps/desktop/src/single-process-hub.ts
---

# NSH native module boundaries: thread-bound dataDir, single-join roots, and fail-closed observation

**Status: active native-boundary guidance; the original `runtime-probe` carrier is Historical / Retired (deleted from the tree in the single-process NSH cutover, PR #108/#109/#112).**

## Context

A cold macOS desktop application launched by LaunchServices (`PPID=1`) inherits only a minimal system `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`). In the Native Shell (NSH) architecture, TypeScript holds no `process` or `network` grants in `apps/desktop/nsh.json`, and the application stays one Mach-O binary bundling no Node, dsh, or `hc`.

This lesson was originally learned in the retired and deleted `apps/desktop/ext/runtime-probe` Rust extension, which used to spawn a managed Node runtime and probe pinned dsh composition rows, `$DSH_HOME` patch overrides, and a dsh sign-in bridge. That native `runtime-probe` module and the self-managed Node/dsh runtime are Historical / Retired as active components after the `agents-hub` external brain cutover (PR #108/#109/#112): external Harness discovery and brain sessions now run through `agents-hub-nshm` linked inside the single-process NSH shell, the pure-domain Hub core is mounted in-process by `apps/desktop/src/single-process-hub.ts`, and `mstar-store` is the sole application SQLite writer. Current linked native modules are `mstar-store` (the SQLite binding) and `updater-native` (the whole-app update coordinator with the `hubActivity()` active-work gate); `agents-hub-nshm` is the linked external brain runtime. What survives from `runtime-probe` is not its dsh composition checking, but the native-boundary discipline below — how an NSH native module captures engine context, resolves app-owned directories, bounds child I/O, and refuses to turn observation failures into false positives. The same rules apply to any remaining or future native module (such as `mstar-store` and `updater-native`) and to the thin TypeScript adapter over `agents-hub`.

## Guidance

1. **Capture `nsh_core::data_dir()` inside `Registry::setup`, never only on a worker thread.**
   `nsh_core::data_dir()` reads thread-local NSH engine context. Offloaded module tasks (`off_thread`) do not run on the engine thread and observe `None` if they query it lazily. Register a `registry.setup(...)` hook at native-module initialization to snapshot `nsh_core::data_dir()` into module state (`DATA_DIR`), then consult the live context first and fall back to the setup capture. Never accept a data-directory path from TypeScript.

2. **Join a dedicated subdirectory in exactly one place and surface native refusal codes.**
   Keep the raw application data root as the single stored root value, and let one resolver append the dedicated subdirectory (for example `"foreman"`) exactly once. Pre-joining the subdirectory into options and appending it again in the resolver silently looks up `<dataDir>/foreman/foreman`. Return distinct allowlisted refusal codes (such as `DATA_DIR_UNAVAILABLE` or `TARGET_MISSING` / `TARGET_UNSAFE`) through sanitized diagnostics rather than collapsing distinct failures into generic unavailability. Letting native codes survive across the adapter boundary is what makes an operator or retry path able to tell a missing directory from an unsafe one.

3. **Never swallow probe failures or timeouts into `found` with empty proof.**
   Running an external CLI's `--version` — or probing an `agents-hub` binding — can time out, be cancelled, exit non-zero, or return malformed output. In a native subprocess helper, propagate child execution errors as explicit failures (`TIMEOUT`, `STOPPED_BY_USER`, `RUNTIME_UNAVAILABLE`) and classify unreadable output with a specific code (`VERSION_EMPTY`, `VERSION_MALFORMED`). In an `agents-hub` adapter, distinguish an absent Harness after exhaustive discovery (`missing`) from a found Harness or binding that fails to drive a session (`incompatible`), and keep timeouts or malformed probe responses fail-closed (`unverified` / malformed response), never `verified` and never `missing`.

4. **Bound child observation with non-blocking reads, and prefer `agents-hub` session reclamation over ad-hoc process management.**
   When native code must run a bounded child command, avoid blocking stdout reader threads joined after `child.wait()`: a background descendant spawned by a shell startup file can inherit stdout and hang `join()` indefinitely even after the shell exits. Set `O_NONBLOCK` on stdout, read under one attempt deadline via `poll()`, stop once the expected frame closes, and send `TERM` → bounded grace → `KILL` + reap to the owned process group on every exit path (normal, timeout, cancel, or replacement).
   For the external brain itself, do not rebuild custom process-group supervision in Factory code: open, drive, cancel, and close `agents-hub` sessions and require `close()` to return `ReclaimProof` with `tree_exit == Gone` on success, failure, cancellation, and timeout alike. A verification session that cannot prove its tree gone fails verification; it is never adopted as a worker process and never leaves Factory holding credentials for it.
   `factory-exec` applies the same bounded-child contract to every one-shot external command (`git`, `hc`, `mstar`, `herdr-app`): each bounded child runs in its own process group (`process_group(0)`), timeout/overflow paths snapshot ppid-chain descendants with `ps` before killing the direct child and SIGKILL the snapshot, and reader joins are bounded with a short grace. A descendant that calls `setsid` and outlives a wrapper that exits on its own becomes an orphan that process-group signalling cannot attribute; document that OS limit instead of claiming full tree reclamation. Long-lived children (`hc events`, `mstar view serve`) are not bounded one-shot calls: they live in static child tables and arm a parent-death watchdog (`OrphanReaper`, pipe-EOF driven) so an abnormal parent exit reaps them.

5. **Rely on built-in pure-Rust `PathEnrichment` for cold-launch discovery; treat login shell as optional.**
   `agents-hub-nshm` `discover()` resolves through `discover_default()` → `Discovery::run()`, which calls pure-Rust `PathEnrichment::detect(&env.home, &env.env)` by default — independent of the LaunchServices `PATH`. It already covers `/opt/homebrew/{bin,sbin}`, `/usr/local/{bin,sbin}`, `~/.local/bin`, `~/bin`, `~/.cargo/bin`, `~/.npm-global/bin`, `~/.bun/bin`, `~/.kimi-code/bin`, `~/.asdf/shims`, `~/.local/share/mise/shims`, `VOLTA_HOME/bin`, the fnm default alias, `NVM_DIR` node bin, pnpm, and `~/.yarn/bin`. Therefore `discover({ loginShell: true })` is not a hard prerequisite for Homebrew or nvm discovery. Even when invoked, upstream `Discovery::run_with_login_shell` runs against a temporary `StagingDir` HOME and does not execute the user's `~/.zshrc`.
   Non-standard install roots (Nix profiles, `/etc/paths.d` entries) and multi-binding Harnesses whose `acp` binding is not auto-probed are extension cases: optional `extraDirs` / `loginShell` and `probeForBinding` / `inspectProfileBinding` can be layered in on the additive NSHM API line (upstream PR #76 states that line's NSHM changes are additive and non-breaking) once adopted and confirmed. Version literals stay in the owning manifests (`apps/desktop/nsh.json`, `apps/desktop/nsh.lock`), never in prose or a hand-maintained Node/dsh release lock.
   `factory-exec` implements its own pure-Rust `build_enriched_path` over the same standard install dirs (Homebrew, `/usr/local`, `~/.local/bin`, `~/.bun/bin`, `~/.cargo/bin`, `~/.npm-global/bin`, `~/.yarn/bin`, nvm/fnm/volta/mise/asdf shims) and applies it to every external command; tests build fixture binaries in a temp directory and select them through a thread-local inherited-PATH / enriched-PATH override (plus a temp-HOME fixture for the pure path-builder test) rather than asserting host-installed tools, because `ubuntu-latest` CI installs none of `hc`, `mstar`, or `herdr-app`.

6. **Report partial observations honestly without synthesizing a verified brain identity.**
   When discovery observes a bare CLI or partial toolchain fact (for example a Node binary on `PATH` without a usable Harness binding), report the observed fact with explicit provenance and a nullable handle — never mint a `runtimeId`-style identity or mark a brain `verified` from a single CLI check. And when a brain check fails, propagate native or driver refusal codes instead of re-deriving composition or directory rules in TypeScript mirror logic.

7. **Preserve raw external labels, reject symlinked anchor ancestors, and migrate every consumer when a result union grows.**
   Read-only wrappers over external CLI JSON (`hc get`, `hc ls --all --json`) must return the tool's `labels` object as-is rather than filtering through a closed Factory-worker label allowlist: external sessions carry `herdr.space` / `herdr.tab` / `herdr.seen` / `where` topology metadata that Factory consumers need. Template directory readers must check every path component from `HOME` to the leaf directory with `symlink_metadata` (not only the final directory) and reject symlinked ancestors. When a native result union gains a new status variant (for example `timeout` next to `stale`), update every TypeScript consumer in the same change so a transient timeout retains persisted state instead of following the stale deletion branch.

8. **Map `agents-hub` refusal, usage, and steering facts one-to-one, and bound negative caches with a TTL.**
   `RefusalView` carries `promptDispatched` (true only after prompt bytes were sent); forward it only when the parsed refusal carries a boolean and never synthesize it. Map `UsageView` fields one-to-one with `null` for values the wire omitted: a missing token count or cost is not zero, and the trailing status frame is where turn usage arrives. `tool_call_update` carries `status` / `isError` / `exitCode` / `diff`; preserve falsy `false`, `0`, and `""` with nullish checks. `Session.resumeToken()` and `Session.steer()` are optional capabilities: read the token once under a guard and treat telemetry or token-getter failures as observability-only so a throwing getter cannot fail a turn. Cache unresolved address-to-factory lookups only with a short TTL, a bounded capacity, and a force-refresh path for pending readiness; a permanent negative entry misroutes events for a terminal that is registered or relabeled later.

## Why This Matters

- Reading `nsh_core::data_dir()` off the engine thread fails only in the real packaged runtime while unit tests injecting custom options stay green. This applies to every native NSH module, not just the retired `runtime-probe`.
- Doubling a fixed subdirectory segment produces a valid-looking `TARGET_MISSING` refusal whose real cause is invisible when native codes are stripped from probe summaries.
- Swallowing a timed-out or failed version or binding check hides broken Harnesses behind `found` / `null` or misclassifies observation failure as `missing`.
 - Historically, checking only a per-profile Cordis patch file missed `$DSH_HOME/cordis.patch.yml` and pinned patch-row names drifted silently. The deeper lesson is that internal plugin-graph composition is a brittle security boundary: with `agents-hub`, Factory enforces safety at deterministic sinks (single-writer SQLite, external merge gates, `hc` terminal isolation, and `ReclaimProof`) instead of inspecting a Harness's patch rows.
 - A closed-label filter or a non-active catch-all branch silently drops Herdr topology data or deletes persisted repo mounts on a transient timeout; an isolated-fixture test is also the only way a clean-PATH discovery check passes on CI hosts without host-installed tools.
- Gating external brain readiness on a custom Node version lock or on `loginShell: true` would break cold LaunchServices startup or exclude bindings (`native_sdk`, `pi-rpc`) without adding safety.

## When to Apply

- Adding or modifying any NSH native Rust module under `apps/desktop/ext/` that accesses `nsh_core::data_dir()` or runs background tasks.
- Writing the thin TypeScript adapter over `agents-hub-nshm` for cold-start discovery, `probeFor` binding checks, or session probes.
- Running a bounded native subprocess helper that must survive timeouts, cancellation, and leaked shell descendants.
- Auditing a packaged macOS `.app` cold-launch capability check under the fixed `apps/desktop/nsh.json` permission ceiling.

## Examples

### Before

```rust
// Lazy call on an offloaded worker thread loses engine context,
// and pre-joining "foreman" doubles the segment when the target resolver appends it again.
fn production_with_data_dir() -> Self {
    let mut options = Self::production();
    options.foreman_root = nsh_core::data_dir().map(|data| data.join("foreman"));
    options
}

// Swallowing non-timeout child errors turns broken version checks into found + null.
let output = match run_child(...) {
    Ok(output) => output,
    Err(failure) if failure.code == "TIMEOUT" => return Err(failure),
    Err(_) => return Ok(None),
};
```

```ts
// Retired pattern: gating Homebrew/nvm discovery on loginShell or a pinned dsh composition snapshot.
const env = await hub.discover({ loginShell: true }); // treated as mandatory, fails on shell init stalls
```

### After

```rust
static DATA_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

// Inside any native NSH module's registration hook (illustrative name):
#[native_module("app-native-boundary")]
fn native(registry: &mut Registry) {
    registry.setup(|| {
        if let Ok(mut slot) = DATA_DIR.lock() {
            *slot = nsh_core::data_dir();
        }
    });
    registry.module::<AppNativeBoundary>();
}

// Store the raw data root once; the subdirectory resolver appends "foreman" once.
fn production_with_data_dir() -> Self {
    let mut options = Self::production();
    let captured = DATA_DIR.lock().ok().and_then(|slot| slot.clone());
    options.root = nsh_core::data_dir().or(captured);
    options
}

// Propagate every child observation failure; classify unreadable text with an explicit code.
let output = run_child(...)?;
```

```ts
// Default discover() already runs pure-Rust PathEnrichment::detect; loginShell is optional for Nix/extraDirs.
const env = await hub.discover(options?.extraDirs ? { extraDirs: options.extraDirs } : undefined);
// Verify an opened agents-hub session on every exit path, and trust only ReclaimProof for reclamation.
const session = await hub.openSession(bindingContract);
try {
  return await runBoundedProbe(session, signal);
} finally {
  const proof = await session.close();
  if (proof?.tree_exit !== "Gone") throw new Error("BRAIN_RECLAIM_UNPROVEN");
}
```
