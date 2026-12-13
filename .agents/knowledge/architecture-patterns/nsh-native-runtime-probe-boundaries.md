---
module: apps/desktop/ext/runtime-probe, apps/desktop/src/host-proof
date: 2026-12-13
last_updated: 2026-12-14
problem_type: architecture_pattern
category: architecture-patterns
severity: high
applies_when:
  - A native NSH extension resolves app-owned paths or spawns external runtimes from worker threads
  - A desktop capability probe must fail closed under a cold LaunchServices environment without widening TypeScript grants
  - A host check validates an external CLI's effective configuration, version pin, and single-shot process isolation
plan_id: 53-nsh-runtime-proof
tags:
  - nsh
  - runtime-probe
  - rust
  - cold-launch
  - process-group
  - version-lock
  - fail-closed
related_components:
  - apps/desktop/ext/runtime-probe/src/lib.rs
  - apps/desktop/src/host-proof.ts
  - apps/desktop/src/host-proof-adapter.ts
  - apps/desktop/src/node-check.ts
  - apps/desktop/src/node-check-controller.ts
  - apps/desktop/probes/host-proof/evaluate.ts
  - packages/hub/src/release-lock.json
  - packages/hub/src/dsh/profiles/factory-official-plugin/index.js
---

# NSH native runtime probe: thread-bound dataDir, single-join roots, and fail-closed observation

## Context

A cold macOS desktop application launched by LaunchServices (`PPID=1`) inherits only a minimal system `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`) and holds no TypeScript `process.execute`, `network`, or `homeDir` grants. To verify external Node and DSH runtimes without expanding renderer capabilities, a native NSH Rust extension (`apps/desktop/ext/runtime-probe`) runs fixed discovery, composition, and one-shot account probes. Subtle integration failures arise across three boundaries: NSH engine thread-local context, native filesystem root construction, and bounded subprocess observation.

## Guidance

1. **Capture `nsh_core::data_dir()` inside `Registry::setup`, never only on a worker thread.**
   `nsh_core::data_dir()` reads thread-local NSH engine context. Offloaded module tasks (`off_thread`) do not run on the engine thread and observe `None` if they query it lazily. Register a `registry.setup(...)` hook at native-module initialization to snapshot `nsh_core::data_dir()` into module state (`DATA_DIR`), then consult the live context first and fall back to the setup capture. Never accept a data-directory path from TypeScript.

2. **Join the dedicated subdirectory in exactly one place and surface native refusal codes.**
   Store the raw application data root on `Options::foreman_root` (from `Options::production_with_data_dir()`), and let `foreman_target()` append `"foreman"` once when resolving `<dataDir>/foreman/{dsh-home,workspace,profiles/factory-brain}`. Joining `"foreman"` both when capturing options and when building the target silently looks up `<dataDir>/foreman/foreman`. Return distinct allowlisted refusal codes (`DATA_DIR_UNAVAILABLE`, `FOREMAN_TARGET_MISSING`, `FOREMAN_TARGET_UNSAFE`, `nodeVersionCode`) through sanitized diagnostics rather than collapsing failures into generic unavailability.

3. **Never swallow version-probe failures or timeouts into `found` with a `null` version.**
   Running `<node> --version` after PATH discovery can time out, be cancelled, exit non-zero, or emit empty/malformed text. Propagate every child execution error from `node_version()` as a native failure (`TIMEOUT`, `STOPPED_BY_USER`, `RUNTIME_UNAVAILABLE`) and attach an explicit `nodeVersionCode` (`VERSION_EMPTY`, `VERSION_MALFORMED`) when output is unreadable. The TypeScript adapter must reject a missing or unparseable version as `unverified / MALFORMED_RESPONSE`, never `missing` or `verified`.

4. **Bound the entire subprocess attempt with non-blocking `poll` reads and unconditional group teardown.**
   Avoid blocking stdout reader threads joined after `child.wait()`: a background descendant spawned by a user shell startup file can inherit stdout and hang `join()` indefinitely even after the shell exits. Set `O_NONBLOCK` on stdout, read under one attempt deadline via `poll()`, stop as soon as the randomized nonce frame closes, detach the PID under the active-check mutex before reaping, and send `TERM` → bounded grace → `KILL` + reap to the owned process group on every exit path (normal, timeout, cancel, or replacement). Revalidate canonical executables and interpreter targets by device, inode, size, and mtime on every reuse of `runtimeId`.

5. **Validate the effective composed runtime against one machine-readable lock and prove it cold.**
   Keep `packages/hub/src/release-lock.json` (`appVersion`, `node`, `nodeRange`, `dsh`) as the sole handwritten version and Node-range lock; compile it into Rust via `include_str!`, import it as static JSON in desktop TypeScript, and generate `packages/hub/src/dsh/profiles/factory-official-plugin/package.json` `engines.dsh` from it. Validate DSH composition via `<node> <dsh> --profile factory-brain --dump-config` (which folds `$DSH_HOME/cordis.patch.yml` overrides) plus the SHA-256 digest of the official plugin `index.js`, and require a fresh one-process, single-`getProfile` (`prefetched: false`) account check. Treat a packaged LaunchServices cold launch with conjunctive positive and negative controls (denied fs/process/network/home, empty env, stale runtime, home override, stop) as the capability gate; an unauthenticated reply proves route connectivity only.

6. **Report independent lone-Node version proof on `missing` without synthesizing `runtimeId`.**
   When `environmentCheck` finds `node` while `dsh` is absent, run the same bounded `run_child` `<node> --version` read under the same stop/generation guards and attach `nodeVersion` (version-shaped string or `null`) plus `nodeVersionCode` (`null | "VERSION_EMPTY" | "VERSION_NON_TEXT" | "VERSION_MALFORMED"`) to the existing `missing` JSON while keeping `runtimeId: null`—no new native method, privilege or profile write. In `host-proof-adapter.ts`, forward `nodeVersion` only when the same reply reports `tools.node === "found"` and the text is version-shaped; in `node-check.ts` and `node-check-controller.ts`, expose normalized `observedVersion` alongside optional `nodeFound`/`dshFound` while keeping `verifiedNode` pair-only, and gate the standalone Node tick exclusively through `nodeTickEvidence(snapshot)` (compatible validated `observedVersion` with either a verified pair or `status === "missing" && nodeFound === true`). Bare `found`, out-of-range, malformed, timed-out (`unverified`) or stopped results never tick Node, and the verified Node + DSH pair remains mandatory for `runtimeId`, DSH checks and account checks.

## Why This Matters

- Reading `nsh_core::data_dir()` off the engine thread fails only in the real packaged runtime while unit tests injecting custom `Options` stay green.
- Doubling a fixed subdirectory segment produces a valid-looking `FOREMAN_TARGET_MISSING` refusal whose real cause is invisible when native codes are stripped from probe summaries.
- Swallowing a timed-out or failed version read hides broken runtimes behind `found` / `null` or misclassifies observation failure as `missing`.
- Checking only `profiles/<name>/cordis.patch.yml` misses `$DSH_HOME/cordis.patch.yml`, which outranks per-profile layers and can load disallowed tools or prefetch account state.
- Ticking Node from `tools.node === "found"` alone or synthesizing a `runtimeId` when DSH is absent would tick an incompatible or unreadable Node and weaken the paired-runtime gate.

## When to Apply

- Adding or modifying an NSH native Rust module (`apps/desktop/ext/*`) that accesses `nsh_core::data_dir()` or runs background tasks.
- Spawning login/interactive shells or external CLI binaries with strict deadlines, output caps, and cancellation guarantees.
- Adding a consumer of `packages/hub/src/release-lock.json` or validating an isolated DSH profile composition.
- Defining or auditing a packaged cold-launch capability probe under a fixed `apps/desktop/nsh.json` ceiling.

## Examples

### Before

```rust
// Lazy call on an offloaded worker thread loses engine context,
// and pre-joining "foreman" doubles the segment when foreman_target() appends it again.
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

### After

```rust
static DATA_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

#[native_module("runtime-probe")]
fn native(registry: &mut Registry) {
    registry.setup(|| {
        if let Ok(mut slot) = DATA_DIR.lock() {
            *slot = nsh_core::data_dir();
        }
    });
    registry.module::<RuntimeProbe>();
}

// Store the raw data root once; foreman_target() appends "foreman" once.
fn production_with_data_dir() -> Self {
    let mut options = Self::production();
    let captured = DATA_DIR.lock().ok().and_then(|slot| slot.clone());
    options.foreman_root = nsh_core::data_dir().or(captured);
    options
}

// Propagate every child observation failure; classify unreadable text with an explicit code.
let output = run_child(...)?;
```
