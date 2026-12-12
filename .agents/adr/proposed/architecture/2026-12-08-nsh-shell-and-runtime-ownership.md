# ADR: The shell is a Native Shell Rust application, and the Node that dsh needs is installed by the application — never bundled, never probed

Status: proposed — decided; merged PRs #50–#52 delivered parts of it and the acceptance criteria below are not all met. Delivered: PR #50 replaced the Tauri host with a Native Shell application (`apps/desktop/nsh.json`, `docs/research/native-shell-host.md`) — a readiness console and tray, an accessory activation policy that hides the Dock icon, 10 min 47 s of windowless residency, a declared but unmounted overlay window kind, and a package holding one Mach-O and no Node, dsh or `hc` payload; PR #51 gave the Hub CLI an owned Node runtime — one exact build (`24.23.0`) installed under the Hub state directory and checksum-verified before execution, dsh launched as `<installed node> <DSH_HOME>/…/lib/bin.js`, and the PATH probe deleted (`packages/hub/src/node-runtime.ts`); PR #52 added the version lock `0.1.0 → Node 24.23.0 / dsh 0.2.3-alpha.3` (`packages/hub/src/release-lock.json`) and the signed whole-application updater with differential patches and a failed-start rollback (`apps/desktop/ext/updater-native/`). Remaining: the pet overlay and its hotkey, accessibility and resident-size criteria (`I-000296`); the application's own onboarding — the console reports the owned Node as host-pending and sign-in as not migrated (`apps/desktop/src/readiness.ts`), the owned-Node installer is Hub-side only, and the clean-machine proof ran on the Hub CLI against loopback fixtures rather than through the application (`I-000301`); a live signed install, notarization, Gatekeeper assessment and update download; and a per-platform download-size record. The evidence is local fixtures and loopback providers, so no live release or production turn is claimed, and the Problem below states the stakes as they stood before PR #50
Date: 2026-12-08
Desktop scope: [External-first onboarding](2026-12-12-external-first-foreman-onboarding.md) replaces application installation and the prohibition on checking existing tools below. One app-shipped NSH Rust extension may check the default shell's selection automatically before standard locations. This grants no generic shell or filesystem interface to TypeScript. The Native Shell choice and Hub CLI evidence stand.
Depends on: `implemented/process/2026-12-01-dsh-version-pin-and-composition-assert.md` (A-11), `implemented/architecture/2026-12-03-managed-dsh-runtime-supervision.md` (A-23), `proposed/architecture/2026-12-01-hc-session-isolation-model.md` (A-8), `proposed/architecture/2026-12-01-onboarding-foreman-account-sign-in.md` (A-27)
Supersedes: `rejected/architecture/2026-12-01-pet-shell-technology.md`, `rejected/architecture/2026-12-01-app-distribution-and-update.md`

## Problem

The product has to be light, in use and in development, and the current shape is heavy in three measurable ways.

**The installer carries a runtime it does not need at install time.** It ships the shell, the Hub's JavaScript and a pinned Node sidecar, so every update re-downloads a Node runtime even when only application code changed — a cost the distribution record accepted as the price of one reproducible runtime. The sidecar also has to be signed with the application's identity or Gatekeeper refuses the first launch.

**The pet window is a webview.** One window is one WebContent process, measured on the development machine at a 93.3 MiB mean (n = 9), for a window that stays on screen all day. Transparency on macOS needed `macOSPrivateApi`, a private API a future release may break, and a non-activating panel needed a hand-written `ns_window()` bridge because it is not a first-class API. Click-through is whole-window only, so an expanded pet would need a second window. The pet itself is still unbuilt, so its first acceptance item is a spike.

**Development carries four toolchains.** A contributor builds TypeScript for the Hub and the nodes, a Vite front-end, a Tauri Rust shell and a Node runtime to run any of it. One application with one build command and one language pair replaces the four.

dsh needs Node and that is not negotiable: it declares `engines.node` `^24.22.3 || >=26.13.1`, its `bin` is `lib/bin.js` behind a `#!/usr/bin/env node` shebang, and it runs only with its whole dependency tree — 96 top-level packages on the pinned checkout, including native modules such as `node-pty`, `sharp`, `koffi` and `sherpa-onnx`, measured at ≥ 1.4 GB. So Node cannot be removed. The question is only who owns it, and whether it travels inside the application.

## Proposal

**The shell is a Native Shell application: TypeScript for the interface and the domain, Rust where the platform is needed.** The pet and the console are windows of one application. The interface and the factory's domain logic are written in the shell's own TypeScript; what needs the platform — the state store, the supervision of dsh children, git and worktree operations, `hc` calls, Mindcore — lives in Rust module crates of the application. The application carries the shell's small script runtime and no system webview, so there is no WebContent process per window, which is where the weight was.

- The pet is an `overlay` window: transparent, pointer pass-through, never focused, above the Dock, on every workspace. Transparency is a documented public option rather than a private API, and the overlay kind is a first-class window kind rather than a hand-written style-mask bridge.
- Click-through is per-view: `pointerEvents: "box-none"` lets the pet's own views take clicks while its empty area passes them through, so an expanded state needs no second window.
- The Dock icon is hidden by the application's activation policy, declared in configuration rather than called from Rust.
- The hotkey is a global shortcut registration that answers whether the system accepted it.
- The application keeps running with no windows open, offers a tray entry, and starts at login.
- macOS 14 is the floor.

**Node is installed by the application, not carried by it.** Onboarding downloads one exact Node build into the application's data directory, beside the dsh home, and verifies the checksum published with that build before first use. The download is made by the application's own HTTP client rather than a browser, so no quarantine attribute is expected on the file; the acceptance criterion measures that rather than assuming it.

**The application never probes the user's environment for a Node and never reuses one.** dsh's native modules are built against the ABI of the Node that installed them, so a system Node that later moves would break a tree the factory owns; and a process launched from the Dock or a launcher does not inherit the login shell's `PATH`, so a version manager's shim is invisible to it. dsh is launched as `<installed node> <DSH_HOME>/…/lib/bin.js`, bypassing its shebang, under an allowlisted environment and bounded stdio — the launch contract the managed-runtime record already requires.

**The version lock maps an application version to `(node, dsh)`.** An update that changes neither touches neither, so an ordinary application update downloads the application and nothing else. An update that changes the dsh lock re-installs through the same path and preserves `.credentials.yaml`.

**Updates are the shell's own signed whole-application manifest**, with differential patches against the previous archive and a rollback when a new build fails to start. Because the application no longer carries Node, a whole-application update is small by construction.

**Carried forward unchanged.** dsh is installed at onboarding at the exact pinned version, and its `LICENSE` and `THIRD_PARTY_NOTICES.md` are copied beside the installed tree. `hc` stays the user's own core, shared with herdr-app, with a minimum version of `0.1.22` asserted at every start and no `hc update` call site anywhere. The application's code path that starts a process is still the only one, and it still never reads a provider key.

## Alternatives considered

- **Tauri 2, as the rejected shell record chose.** A system webview per window, transparency under `macOSPrivateApi`, a hand-written `ns_window()` bridge for a non-activating panel, whole-window click-through. Lost on the measured cost of a webview for a window that is on screen all day, and on a private-API dependency whose failure mode is a redesign.
- **Electron.** Already lost twice, on engine size and multi-process memory for a resident window.
- **Bundle Node in the application as a sidecar, as the rejected distribution record chose.** Keeps one reproducible runtime with no onboarding download. Lost on weight: the installer carries a runtime it does not need at install time and re-downloads it on every update; and the shell has no first-class sidecar setting, so it would also need a post-package copy into the bundle and a second signing pass.
- **Probe the user's environment and reuse a Node that satisfies dsh's engines window.** The least download on a machine that already has one. Lost because dsh's native modules bind to the ABI of the Node that installed them: the factory would own a dependency tree whose interpreter it does not control, and the next system upgrade would break it silently.
- **Drop Node by dropping dsh.** Not available. dsh is the foreman's model channel, and its runtime is supervised by an implemented record.
- **Two Native Shell applications, one for the pet and one for the console.** Two processes for one product, when the pet's state lives in the same bus the console reads.

## Acceptance criteria

- The packaged application contains no Node binary, no dsh file and no `hc` binary; its download size per platform is measured on the first build and recorded.
- A clean machine with no Node and no dsh finishes onboarding with one installed Node and one pinned dsh in the application's data directory, and a first headless foreman turn completes; the dsh process's interpreter is that installed Node, not a `PATH` lookup.
- The downloaded Node runs without a Gatekeeper prompt, and a checksum mismatch refuses the install with a named error before the binary is ever executed.
- With a system Node present at a version inside dsh's engines window, the application still installs and uses its own; no code path resolves a Node from `PATH`.
- An application update that does not change the lock leaves the installed Node and dsh untouched; one that changes the dsh lock re-installs through the same path with `.credentials.yaml` present and unchanged afterwards.
- `DSH_HOME` contains dsh's `LICENSE` and `THIRD_PARTY_NOTICES.md` beside the installed tree after onboarding.
- No application code path invokes `hc update`: a repository-wide search finds no `hc update`, no `HERDR_RELEASES_URL` and no `--from`.
- The pet window's resident size is measured and recorded; the Dock icon is hidden; the hotkey summons the pet from any application; VoiceOver reads the pet's accessible name; a reduce-motion setting is honoured.
- A hidden pet window is still running after ten minutes.
- The overlay window, its click-through, the tray entry and the global shortcut are declared in the application's capabilities; an undeclared one fails the build or the first use rather than working by accident.

## Risks

- **The shell is pre-1.0 and single-vendor.** It publishes a compatibility promise enforced from a separate repository, but the promise starts at the first release recorded as compatible and `main` APIs may still move. Borne by pinning the shell version the application is written for, and by keeping the compact opaque window as the recorded answer if transparency ever breaks — the same fallback the rejected record kept, now for a different reason.
- **Its performance and size figures are the vendor's own.** The pet's resident size and the packaged download size in the acceptance criteria are this project's measurements, not the vendor's.
- **macOS 14 becomes the floor.** A local developer tool can accept that; it is still a constraint change from the shell it replaces.
- **Linux and Wayland are unverified.** The global shortcut is routed through the desktop portal, where the keystroke is a preference the user may have to confirm or rebind, and always-on-top on Wayland is a compositor decision.
- **A Node in the user's data directory sits outside the application's signature envelope.** Borne by the application downloading and verifying it itself rather than asking the user to fetch it, and by the checksum refusal above.
- **The front-end moves from the DOM to the shell's own component model.** The design-parity harness is built on DOM fixtures and must be re-established; its contract survives, its mechanism does not.
- **The application's script runtime is not Node.** The domain code reaches for `node:sqlite`, `child_process`, `process`, `fs` and `Buffer`, none of which exist there. An import the bundler cannot resolve fails the build naming the file that imports it, so a missed call site surfaces at build time rather than at run time — but every one of them is a Rust module to write.
- **Onboarding needs the network** for the Node download, the dsh install and the sign-in. The installer carries no Node, so there is no offline first run: a machine that is offline at onboarding cannot finish it, and that limit is stated rather than promised away by an offline source.
