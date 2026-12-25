# ADR: The shell is a Native Shell Rust application with an in-process external brain runtime

Status: proposed — the Native Shell shell choice is decided and its windowless shell slice is delivered (merged PR #50); the single-process NSH cutover landed with PR #108/#109/#112: `agents-hub-nshm` is linked in-process with external user-owned Harnesses, the pure-domain Hub core is mounted in-process over `mstar-store`, the pet overlay shell (`PetDock.tsx`) and tray are delivered, and the former Hub CLI owned Node bootstrap, managed dsh install model, standalone Node Hub, gateway, DSH compatibility layer, `runtime-probe` and `factory-mcp` are retired and deleted. Packaging measurements, packaged cold-launch proof and some pet acceptance criteria below remain pending.
Date: 2026-12-08
Desktop scope: aligned with [external-first onboarding](../../implemented/architecture/2026-12-12-external-first-foreman-onboarding.md) — the desktop discovers user-installed external Harnesses through `agents-hub-nshm` built-in pure-Rust `PathEnrichment`, never bootstraps or downloads a Node/Harness runtime itself, and never touches Harness credentials.
Depends on: `proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md`, `proposed/architecture/2026-12-01-hc-session-isolation-model.md`
Supersedes: `rejected/architecture/2026-12-01-pet-shell-technology.md`, `rejected/architecture/2026-12-01-app-distribution-and-update.md`
Related: [Use agents-hub as the external brain runtime inside single-process NSH](../../proposed/architecture/2026-12-24-agents-hub-external-brain-runtime.md) — Owner-locked target for the external brain runtime

## Cutover status

**Landed with PR #108/#109/#112:** `apps/desktop/nsh.json` lists `updater-native`, `mstar-store` and `agents-hub-nshm`; `agents-hub-nshm` is linked in-process; the pure-domain Hub core (`packages/hub/src/{bus,store,external-brain-port,foreman-*}.ts`) is mounted by `apps/desktop/src/single-process-hub.ts` over `mstar-store` as sole application SQLite writer; the `overlay` pet window and `PetDock.tsx` worker are mounted by `apps/desktop/App.tsx` with a tray, global shortcut and start-at-login control; `macos.activationPolicy: "regular"` shows the Dock icon. The standalone Node Hub, owned Node bootstrap, `bin/hub`, HTTP/WS gateway, DSH compatibility layer (`packages/hub/src/dsh/`), `apps/desktop/ext/runtime-probe` and `factory-mcp` are retired and deleted.

**Still pending:** packaged single-Mach-O download-size and pet resident-size measurements, packaged `.app` LaunchServices cold-start verification of `PathEnrichment` discovery, ten-minute hidden-pet residency proof, and full VoiceOver/hotkey/reduce-motion native acceptance; Mindcore reasoning and the `hc` write surface remain pending.

## Problem

The product has to be light, in use and in development, and the earlier shape was heavy in three measurable ways.

**The installer carried a runtime it did not need at install time.** It shipped the shell, JavaScript for the Hub and a pinned Node sidecar, so every update re-downloaded a Node runtime even when only application code changed — a cost the rejected distribution record accepted as the price of one reproducible runtime. The sidecar also had to be signed with the application's identity or Gatekeeper refused the first launch. A later variant avoided bundling Node in the installer but kept an owned Node bootstrap that downloaded and verified an exact Node build into Hub state at runtime.

**The pet window is a webview.** One window is one WebContent process, measured on the development machine at a 93.3 MiB mean (n = 9), for a window that stays on screen all day. Transparency on macOS needed `macOSPrivateApi`, a private API a future release may break, and a non-activating panel needed a hand-written `ns_window()` bridge because it is not a first-class API. Click-through is whole-window only, so an expanded pet would need a second window.

**Development carried four toolchains.** A contributor built TypeScript for the Hub and the nodes, a Vite front-end, a shell host and a Node runtime to run any of it.

The earlier assumption that "dsh needs Node, so Factory must own or manage a Node runtime somewhere" locked the architecture to one pre-stable Harness and its native module ABI (`node-pty`, `sharp`, `koffi`, `sherpa-onnx`). That premise is retired by the `agents-hub` cutover: external Harnesses are **user-owned installations outside the `.app` bundle** (with whatever runtime they themselves require, managed by their own installers), and `agents-hub-nshm` provides a multi-driver NSHM module that links directly into the Native Shell Rust application. Factory bundles and bootstraps no Node, dsh or `hc` runtime of its own.

## Proposal

**The shell is a Native Shell application: TypeScript for the interface and pure domain logic, Rust for platform boundaries.** The pet and the console are windows of one application — one Mach-O binary, no system webview and no WebContent process per window. The interface and factory domain logic are written in the shell's own TypeScript; platform capabilities — the SQLite store (`mstar-store`), `agents-hub-nshm` external brain sessions, git and worktree operations, `hc` calls and Mindcore — live in native module crates of the application.

- The pet is an `overlay` window: transparent, pointer pass-through, never focused, above the Dock, on every workspace. Transparency is a documented public option rather than a private API, and the overlay kind is a first-class window kind rather than a hand-written style-mask bridge.
- Click-through is per-view: `pointerEvents: "box-none"` lets the pet's own views take clicks while its empty area passes them through, so an expanded state needs no second window.
- The Dock icon is shown: `apps/desktop/nsh.json` sets `macos.activationPolicy: "regular"`, consistent with the Factory Soft two-window shell requiring regular Dock activation and the tray. An earlier hidden-Dock/accessory activation draft is retired and superseded.
- The hotkey is a global shortcut registration that answers whether the system accepted it.
- The application keeps running with no windows open, offers a tray entry, and starts at login.
- macOS 14 is the floor.

**External brain runtime ownership (`agents-hub-nshm` in-process; no owned Node, no Hub CLI sidecar).**

- `apps/desktop` integrates `agents-hub-nshm` directly in-process (exact version owned by `apps/desktop/package.json` and `apps/desktop/nsh.json` and upstream manifests). It runs Foreman model turns and Mindcore reasoning (`pure_reasoning` / `structured_shot`) through multi-driver `agents-hub` sessions on user-installed external Harnesses.
- `packages/hub` pure-domain orchestration runs in-process in `apps/desktop` (mounted by `apps/desktop/src/single-process-hub.ts`) with `mstar-store` as sole SQLite writer (landed with PR #108/#109/#112). The owned Node runtime download/bootstrap, `packages/hub` DSH compatibility layer (`packages/hub/src/dsh/`), `bin/hub`, local HTTP/WS gateway and `apps/desktop/ext/runtime-probe` (with its former `nsh.json` dependency entry) are retired and deleted, along with the Node/dsh runtime pins in `release-lock.json` (now only `{ "appVersion": "0.1.0" }`). No Node download checksum flow or `DSH_HOME` license-copy step is part of this application.
- The macOS `.app` contains one Mach-O and bundles **no Node binary, no dsh tree and no `hc` binary**. `hc` stays the user's own external core shared with herdr-app (minimum supported version owned by the desktop manifest/configuration, asserted without any `hc update` call site anywhere).
- **Discovery without the retired and deleted `runtime-probe`:** built-in `discover()` → `Discovery::run()` runs pure-Rust `PathEnrichment::detect(&env.home, &env.env)` independent of LaunchServices `PATH`, covering `/opt/homebrew/{bin,sbin}`, `/usr/local/{bin,sbin}`, `~/.local/bin`, `~/bin`, `~/.cargo/bin`, `~/.npm-global/bin`, `~/.bun/bin`, `~/.kimi-code/bin`, `~/.asdf/shims`, `~/.local/share/mise/shims`, `VOLTA_HOME/bin`, the fnm default alias, `NVM_DIR` node bin, pnpm and `~/.yarn/bin`. `discover({ loginShell: true })` is not a hard prerequisite for Homebrew/nvm discovery; upstream `Discovery::run_with_login_shell` uses a temporary `StagingDir` HOME and does not execute `~/.zshrc`. Optional `extraDirs`/`loginShell` (for Nix and `/etc/paths.d`) and `probeForBinding`/`inspectProfileBinding` may be layered from the upstream PR #76 minor API line as needed (additive/non-breaking NSHM changes on that line).
- **Zero credentials and zero friction:** Factory never holds, reads or maps provider credentials; each external Harness manages its own auth. `agents-hub` sessions apply no Cordis patch, strip no built-in Harness tools and inject no custom plugin, and the retired and deleted `factory-mcp` is not part of the shell's runtime model. Brain sessions close with `ReclaimProof` (`tree_exit == Gone`).

**Updates are the shell's own signed whole-application manifest**, with differential patches against the previous archive and a rollback when a new build fails to start. Because the application bundles no Node, dsh or `hc` runtime, a whole-application update is small by construction.

**Permission and native-boundary ceiling.** `apps/desktop/nsh.json` keeps JS `process` and `network` capabilities ungranted (empty) and lists only `updater-native`, `mstar-store` and `agents-hub-nshm` (the retired and deleted `runtime-probe` dependency is absent). Any new native filesystem boundary requires explicit Owner approval before implementation.

## Alternatives considered

- **Tauri 2, as the rejected shell record chose.** A system webview per window, transparency under `macOSPrivateApi`, a hand-written `ns_window()` bridge for a non-activating panel, whole-window click-through. Lost on the measured cost of a webview for a window that is on screen all day, and on a private-API dependency whose failure mode is a redesign.
- **Electron.** Already lost on engine size and multi-process memory for a resident window.
- **Bundle Node in the application as a sidecar.** Keeps one reproducible runtime inside the bundle, but makes the installer carry and sign a heavy runtime on every update and violates the single-Mach-O constraint.
- **Keep an application-owned Node runtime downloaded into app state (former Hub CLI model) or a separate Node Hub process.** Avoids installer sidecars, but still requires network downloads, checksum verification, Node lease supervision and a Node runtime beside a non-Node shell. Lost now that `agents-hub-nshm` links in-process and external Harnesses own their own runtimes.
- **Scrape the user's login shell through the retired and deleted bespoke native probe (`runtime-probe`) to run a pinned dsh profile.** Coupled the desktop to dsh's Node ABI, Cordis composition pins and a custom Rust child-spawning surface. Lost to built-in pure-Rust `PathEnrichment` in `agents-hub-nshm` and multi-driver sessions.
- **Drop external Harness support and host models directly in the app.** Would force Factory to own provider credentials, model loops and tool implementations. Rejected by credential isolation and the external brain cutover.
- **Two Native Shell applications, one for the pet and one for the console.** Two processes for one product, when the pet's state lives in the same bus the console reads.

## Acceptance criteria

- The packaged macOS application contains exactly one Mach-O executable and contains no Node binary, no dsh file and no `hc` binary; its download size per platform is measured on the first build and recorded.
- `apps/desktop/nsh.json` grants no `process` or `network` JS capability (both remain ungranted/empty) and lists no `runtime-probe` dependency (the retired and deleted `runtime-probe` extension is absent; `nsh.json` lists only `updater-native`, `mstar-store` and `agents-hub-nshm`); TypeScript code makes no `child_process` or shell execution call.
- A packaged `.app` cold-launched from Finder / Dock via LaunchServices discovers user-installed Harnesses in Homebrew, nvm, npm-global and `~/.local/bin` locations through `agents-hub-nshm` built-in `PathEnrichment` without sourcing `~/.zshrc` or requiring `loginShell: true` (optional `extraDirs` configured where non-standard paths are supported).
- Brain turns run in-process through `agents-hub` drivers (Mindcore reasoning routing remains pending) with no `packages/hub` Node server, no `bin/hub`, no local HTTP/WS listener and no retired `factory-mcp` process; closing each session yields `ReclaimProof` with `tree_exit == Gone`.
- `mstar-store` is the only SQLite writer in the application, and the pure-domain Archive/Episode/alarm core from `packages/hub` passes its tests in-process.
- External Harness sessions apply no Cordis patch, disable no built-in Harness tools and load no Factory plugin; Factory/Desktop store and read no provider credential.
- No application code path invokes `hc update`: a repository-wide search finds no `hc update`, no `HERDR_RELEASES_URL` and no `--from`.
- The pet window's resident size is measured and recorded; the Dock icon is shown under `macos.activationPolicy: "regular"`; the hotkey summons the pet from any application; VoiceOver reads the pet's accessible name; a reduce-motion setting is honoured.
- A hidden pet window is still running after ten minutes.
- The overlay window, its click-through, the tray entry and the global shortcut are declared in the application's capabilities; an undeclared one fails the build or the first use rather than working by accident.

## Risks

- **The shell is pre-1.0 and single-vendor.** It publishes a compatibility promise enforced from a separate repository, but `main` APIs may move. Borne by pinning the NSH version in `apps/desktop/nsh.json` and the owning manifest, and by keeping the compact opaque window as the recorded fallback if transparency ever breaks.
- **Its performance and size figures are the vendor's own.** The pet's resident size and the packaged download size in the acceptance criteria are this project's measurements, not the vendor's.
- **macOS 14 becomes the floor.** A local developer tool can accept that; it is still a constraint change from the shell it replaces.
- **Linux and Wayland are unverified.** The global shortcut is routed through the desktop portal, where the keystroke is a preference the user may have to confirm or rebind, and always-on-top on Wayland is a compositor decision.
- **External Harnesses live outside the application's signature envelope and evolve independently.** A Harness update can move a binary, change its binding (`acp` vs others) or alter its CLI/ACP behavior. Borne by `agents-hub` multi-driver abstraction, built-in `PathEnrichment`, optional `probeForBinding` / `inspectProfileBinding` and `ReclaimProof` teardown checks; if cold-launch discovery under LaunchServices proves unstable on packaged builds, Batch 2 cutover halts and resolves it upstream rather than expanding `process`/`network` permissions or bundling Node.
- **The front-end moves from the DOM to the shell's own component model.** The design-parity harness is built on DOM fixtures and must be re-established; its contract survives, its mechanism does not.
- **The application's script runtime is not Node.** Domain code reaching for `node:sqlite`, `child_process`, `process`, `fs` or `Buffer` fails the bundler with a named file, surfacing a missed call site at build time; every legitimate platform need goes through an approved native module (`mstar-store`, `agents-hub-nshm`, `hc` adapter).
- **First-time Harness installation and sign-in require network and user action outside the app.** Factory does not promise an offline first run; both installation and authorization remain user-owned in the external Harness's own flow.
