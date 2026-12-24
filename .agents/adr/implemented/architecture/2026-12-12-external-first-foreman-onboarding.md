# ADR: Let users prepare Foreman externally and verify it from the desktop

Status: implemented — external Harness reuse, `agents-hub-nshm` built-in pure-Rust discovery, zero-credential hosting and independent readiness verification are the standing desktop onboarding rules; the legacy dsh-specific `runtime-probe` checks and profile/composition pins are retired by the external brain cutover.
Date: 2026-12-12
Scope: Desktop first use and recovery, not the Factory process topology beyond its external brain boundary.
Superseded in part by: proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md
Related: [Start first use as guided checks and tie quit versus hide to setup completion](2026-12-13-guided-onboarding-startup-and-window-lifecycle.md) governs startup trigger, inline presentation (`工厂引擎` selection), click-only clipboard write, Settings boundary and close behavior; [Use agents-hub as the external brain runtime inside single-process NSH](../../proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md) governs the `agents-hub` brain runtime and retirement of the DSH compatibility layer.

## Problem

A user may already have one or more external Harness installations working and authorized for other projects. Replacing them can break those projects. Bundling or bootstrapping a private Node or Harness runtime inside the app makes Factory responsible for distribution, updates, integrity and cleanup. A cold macOS desktop launch through LaunchServices also receives a minimal `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`), so an app that only reads its ambient environment misses Harnesses installed in package-manager directories.

Onboarding still has to prove that the app can reach a usable external Harness and that the user has authorized it in that Harness, without Factory ever holding, reading, mapping or persisting model-provider credentials, and without granting the renderer general shell execution.

## Decision

The desktop reuses the user's external Harness installations and runs the Foreman brain through `agents-hub-nshm` inside the single-process Native Shell. Factory never installs a Harness, bootstraps a managed Node runtime or creates a dedicated Factory Harness profile. The user installs or updates a Harness and authorizes it in that Harness itself. Factory displays read-only guidance when setup or recovery is needed and never executes commands, opens Terminal or initiates browser login on the user's behalf.

### Discovery through `agents-hub-nshm`, not a native probe extension

External Harness discovery runs in-process through `agents-hub-nshm`, not through `apps/desktop/ext/runtime-probe`. That native probe extension — together with its fixed `node`/`dsh`/`account` check tokens, its 32-hex `runtimeId` inode/device binding, its nonce-framed shell scraping and its `dependencies["runtime-probe"]` entry in `apps/desktop/nsh.json` — is retired by the [external brain runtime ADR](../../proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md).

Discovery relies on the built-in pure-Rust `PathEnrichment` path, which does not depend on LaunchServices `PATH` or shell startup files:

- Default `discover()` → `discover_default()` → `Discovery::run()` already invokes `PathEnrichment::detect(&env.home, &env.env)`, covering `/opt/homebrew/{bin,sbin}`, `/usr/local/{bin,sbin}`, `~/.local/bin`, `~/bin`, `~/.cargo/bin`, `~/.npm-global/bin`, `~/.bun/bin`, `~/.kimi-code/bin`, `~/.asdf/shims`, `~/.local/share/mise/shims`, `VOLTA_HOME/bin`, the fnm default alias, `NVM_DIR` node bin, pnpm and `~/.yarn/bin`.
- `discover({ loginShell: true })` is **not** a hard prerequisite for Homebrew or nvm discovery. Upstream `Discovery::run_with_login_shell` runs against a temporary `StagingDir` HOME and does not execute `~/.zshrc`.
- Optional `extraDirs` and `loginShell` (covering Nix profiles and `/etc/paths.d` entries outside the built-in set) plus `probeForBinding` / `inspectProfileBinding` (for multi-binding Harnesses whose `acp` binding is not auto-probed) are layered from the upstream PR #76 minor API line only when a concrete discovery or binding need requires them. That line's NSHM-side changes are additive and non-breaking; exact package versions are owned by `apps/desktop/package.json` and `apps/desktop/nsh.json` and the upstream manifests, never by this record.

TypeScript `process.execute` and `network` capabilities stay ungranted in `apps/desktop/nsh.json`; discovery runs inside the linked native `agents-hub-nshm` module rather than through JS shell execution.

### Binding, brain and account verification

Brain and readiness checks run through a thin TypeScript adapter over `agents-hub` rather than a single `DshBrainAdapter` or a dsh composition assertion. A check resolves the selected external Harness and its compatible binding (using `probeFor` and, when adopted, `probeForBinding` / `inspectProfileBinding`), opens an `agents-hub` session or runs a bounded non-billing connectivity probe, and closes it with `ReclaimProof` evidence (`tree_exit == Gone`). No `--dump-config` snapshot comparison, SHA-256 pin on a Factory DSH plugin (`@mstar-factory/dsh-brain-check`) or four-row Cordis composition gate is part of verification.

Outcomes keep the three failure classes: an absent Harness after exhaustive built-in discovery classifies as **missing**; a found Harness or binding that cannot drive an `agents-hub` session classifies as **incompatible**; a timeout, ambiguous result or failed probe classifies as **unverified** and routes to recovery guidance, never to an installation claim. Cached profiles, saved grants, terminal output and credential-file inspection never count as proof of account readiness; Factory only observes `agents-hub` session/probe results.

The external Harness owns its credentials and model access; Factory retains tickets, approvals and acceptance in its own ledger. The [onboarding reference](../../../../design-system/onboarding/README.md) and the [guided startup and window lifecycle record](2026-12-13-guided-onboarding-startup-and-window-lifecycle.md) govern the guided journey (`environment → account → complete`), inline `工厂引擎` selection, click-only command copy, close behavior and post-setup Settings boundary, while this record's external-first and zero-credential trust constraints remain authoritative and onboarding completion alone still leaves `conversationReady: false` and `dispatchReady: false`.

This narrows the desktop parts of [runtime ownership](../../proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md) and [single-process Factory](../../proposed/architecture/2026-12-08-single-process-factory-runtime.md), and aligns with [Use agents-hub as the external brain runtime inside single-process NSH](../../proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md), which supersedes the former [account sign-in record](../../proposed/architecture/2026-12-01-onboarding-foreman-account-sign-in.md).

## Alternatives considered

- **Ship or install a private Node or Harness runtime.** More reproducible, but duplicates working tools, reintroduces the owned Node bootstrap and version lock that the cutover retires, and adds a privileged download, launch and recovery path to the app.
- **Give TypeScript generic NSH shell execution for discovery.** Granting `process.execute` to the interface is broader than running discovery inside `agents-hub-nshm`, and contradicts the standing `process`/`network` permission ceiling.
- **Keep a dedicated Factory DSH profile, plugin digest and `--dump-config` composition assertion.** Gives a fixed composition on one Harness, but forces per-Harness profile surgery, blocks Harness bindings that cannot mount Factory's plugin or MCP server, and breaks on upstream composition row renames.
- **Require login-shell startup (`loginShell: true`) before any discovery can succeed.** Rejected as an unnecessary gate: built-in pure-Rust `PathEnrichment` already covers Homebrew, nvm, Volta, fnm, mise, asdf and other standard locations without sourcing user startup files. `loginShell` and `extraDirs` remain optional extensions for Nix and `/etc/paths.d`.
- **Require an external checker or a resident Node Hub launcher.** Adds installation, trust, gateway and lifecycle management to a workflow intended to reuse working external Harnesses.

## Consequences

- **External setup ownership and zero credentials:** Users install external Harnesses and authorize them in their own account flows. Factory holds no API keys, cookies or credential files and cannot auto-heal a missing Harness login; rechecking after an external change runs a fresh discovery and probe cycle.
- **Cold-launch verification boundary:** An `.app` cold-launched from Finder / Dock through LaunchServices must discover Harnesses in Homebrew, nvm, npm-global and `~/.local/bin` locations via built-in `PathEnrichment`. Downstream CI proves the adapter boundary with a thin TypeScript adapter fake and `hub.registerAcpAgent()` pointed at a trusted local stdio ACP mock script, without a global `@deepseek-ai/dsh` install or Node-lease tests. Authenticated live-provider sessions, cross-machine installed `.app` distribution E2E and non-macOS platforms remain outside local CI proof. Earlier local packaged proof of the legacy `runtime-probe` extension (minimal-`PATH` shell discovery and negative controls) is historical evidence for the retired mechanism, not proof for the `agents-hub-nshm` path.
- **Smaller native audit surface:** Retiring `apps/desktop/ext/runtime-probe` removes a bespoke native child-process and shell-scraping boundary. Native privilege concentrates in linked NSH module crates (`agents-hub-nshm`, `mstar-store`), which remain subject to audit on capability or boundary changes.
- **Lifecycle and session hygiene:** Every verification session that opens a Harness process must close with `ReclaimProof` (`tree_exit == Gone`); a leaked brain child is a verification failure, never silently adopted as worker supervision.
