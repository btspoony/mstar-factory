# ADR: Let users prepare Foreman externally and verify it from the desktop

Status: implemented — bounded native shell-first discovery, single release lock, official query-only DSH plugin, and the desktop onboarding console are delivered and proved by a packaged LaunchServices cold launch and deterministic fixture visual-e2e.
Date: 2026-12-12
Scope: Desktop first use and recovery, not the Hub CLI or the Factory process topology.
Related: [Start first use as guided checks and tie quit versus hide to setup completion](2026-12-13-guided-onboarding-startup-and-window-lifecycle.md) supersedes startup trigger, inline presentation (`工厂引擎` selection), opt-in absent-only dedicated profile creation under existing `${dataDir}`, owner-approved click-only clipboard write, Settings boundary and close behavior only; external installation, bounded native probe, release lock, zero clipboard/credential reads and independent account proof stand unchanged.

## Problem

A user may already have a working Node and DSH installation. Replacing it can break other projects. Installing a second runtime inside the app also makes Factory responsible for distribution, updates, integrity and cleanup. Neither choice proves that a cold desktop launch can reach the right DSH profile. A terminal can resolve a different executable, workspace or account.

## Decision

The desktop reuses the user's external Node and DSH. One environment check automatically inspects the user's default shell environment **first**, including `PATH` entries configured by version managers such as nvm, without asking the user to trigger a second search. The user remains responsible for installing or changing tools, configuring the dedicated Foreman profile and authorizing through DSH. Factory displays read-only guidance when setup or recovery is needed and never executes commands, opens Terminal or initiates browser login.

### Bounded native probe

A cold macOS desktop app launched through LaunchServices (`PPID=1`) receives a minimal `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`), and existing NSH TypeScript capabilities withhold `process.execute`, `network`, `process.env` and `homeDir`. `fs/promises` is scoped to `${dataDir}` and cannot establish what a fresh shell selects, while `mstar-store` and `updater-native` own unrelated trust boundaries.

The desktop ships one small Rust extension, `apps/desktop/ext/runtime-probe`, strictly for onboarding and rechecks. TypeScript requests one of three fixed checks (`node`, `dsh`, `account`) with stage-prefixed correlation tokens (`n`/`d`/`a`) and opaque handles, while Rust owns `data_dir` capture (`Registry::setup`), shell discovery, executable validation, bounded child processes, process-group teardown and sanitized responses. The native boundary accepts no caller-selected command, argument list, path, environment, URL or script, and exposes no general filesystem or process operation. `apps/desktop/nsh.json` keeps its TypeScript capability ceiling unchanged.

### Default-shell discovery

Rust resolves the OS user's default shell via `getpwuid_r` (supported macOS `/bin/zsh` and `/bin/bash`) and starts a fresh background login/interactive shell in a neutral temporary directory with a cleared ambient environment and no Terminal window. A randomized nonce frames `/usr/bin/printenv PATH` output; startup chatter outside the frame is ignored and malformed framing fails closed. Both `node` and `dsh` resolve in validated `PATH` order in one pass, consulting fixed trusted standard directories only after a conclusive `PATH` miss for an absent tool. Never skip a selected incompatible or unsafe first candidate. Verified version or composition mismatches classify as **incompatible**, exhaustive absence as **missing**, and unsupported shells, failed/ambiguous startup, timeouts, unsafe paths or unreadable version output as **unverified**.

### Runtime binding, effective composition and brain verification

Selected `node`, `dsh`, and resolved shim/shebang interpreters are bound by canonical path, device, inode, size and mtime to one cycle-scoped 32-hex `runtimeId` held only in native memory and revalidated on every use. `packages/hub/src/release-lock.json` is the single machine-readable lock for `node` (`24.23.0`), `nodeRange` (`^24.22.3 || >=26.13.1`) and `dsh` (`0.3.0-rc.1`).

DSH verification checks the dedicated `<dataDir>/foreman/{dsh-home,workspace,profiles/factory-brain}` isolation boundary, locked versions, the SHA-256 digest of the official Factory DSH plugin (`@mstar-factory/dsh-brain-check`), and `<node> <dsh> --profile factory-brain --dump-config` so home-level `$DSH_HOME/cordis.patch.yml` overrides cannot silently mount extra rows. Account verification runs through an injectable `BrainVerifier` seam (`apps/desktop/src/brain-check.ts`) with `DshBrainAdapter` (`apps/desktop/src/dsh-brain.ts`) as the single shipped adapter. Each user-triggered account check starts one fresh DSH process executing exactly one `getProfile()` call with `prefetched: false`; cached profiles, saved grants, terminal output and credential-file inspection never pass.

DSH alone handles credentials and owns model access; Factory retains tickets, approvals and acceptance. The [onboarding reference](../../../../design-system/onboarding/README.md) and the [guided startup and window lifecycle record](2026-12-13-guided-onboarding-startup-and-window-lifecycle.md) govern the `r2` guided journey (`environment → account → complete`), inline `工厂引擎` selection, opt-in absent-only profile creation, click-only command copy, close behavior and post-setup Settings boundary, while this record's external-first trust constraints remain authoritative and completion still hard-locks `conversationReady: false` and `dispatchReady: false`.

This narrows the desktop parts of [runtime ownership](../../proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md), [single-process Factory](../../proposed/architecture/2026-12-08-single-process-factory-runtime.md) and [account sign-in](../../proposed/architecture/2026-12-01-onboarding-foreman-account-sign-in.md), all of which remain `proposed` for their non-desktop scopes.

## Alternatives considered

- **Ship or install a private runtime.** More reproducible, but duplicates working tools and adds a privileged download, launch and recovery path to the app.
- **Use TypeScript with generic NSH execution.** The existing grants cannot run these checks. Giving the UI a shell executable is broader than allowing a fixed set of native operations.
- **Scan conventional locations first, then ask the user to search the terminal.** This can select a system Node ahead of the user's preferred version and adds an unnecessary step.
- **Require an external checker or a resident launcher.** Adds installation, trust and lifecycle management to a workflow intended to reuse working tools.

## Consequences

- **Startup execution and host-trust cost:** Shell startup files execute user code and can emit chatter, spawn background descendants or carry relative/group-writable `PATH` entries. Non-blocking `poll` reads under one deadline, nonce framing, unconditional process-group `TERM`→`KILL`→reap, owner-trusted `PATH` checks and fail-closed `unverified` classification bound this exposure without editing user configuration. Hosts whose default shell is unsupported or whose startup cannot produce a clean framed `PATH` remain `unverified`.
- **External setup ownership:** Users install Node, DSH and the dedicated `factory-brain` profile externally and authorize via DSH themselves. Factory cannot auto-heal missing profiles or stale grants; rechecking after external changes starts a fresh cycle.
- **Packaged cold-launch verification and explicit limits:** A locally packaged macOS probe (`dev.42ch.mstar-factory.hostproof`) launched cold under LaunchServices (`PPID=1`, minimal `PATH`) proved default-shell discovery (`node v24.23.0`, `dsh 0.3.0-rc.1`), effective four-row composition, official plugin digest matching, one-process/one-`getProfile` `unauthenticated` connectivity and all negative controls (denied fs/process/network/home, empty env, stale runtime, home-level composition override and user stop). Deterministic local `visual-e2e` verified all 13 native UI scenes and real-window layouts over fake `HostProof` fixtures. Authenticated live-provider sessions, cross-machine installed `.app` distribution E2E (`mstar-e2e`) and non-macOS platforms remain outside this local proof boundary.
- **Native audit surface:** Keeping TypeScript grants unchanged concentrates privilege in `apps/desktop/ext/runtime-probe`, which must be audited independently on any interface, path or child-execution change.
