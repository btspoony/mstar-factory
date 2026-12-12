# ADR: The shell is a Native Shell Rust application; the Hub CLI owns its pinned Node runtime

Status: proposed — decided; merged PRs #50–#52 delivered parts of it and the acceptance criteria below are not all met. Delivered: PR #50 replaced the Tauri host with a Native Shell application (`apps/desktop/nsh.json`, `docs/research/native-shell-host.md`) — a readiness console and tray, an accessory activation policy that hides the Dock icon, 10 min 47 s of windowless residency, a declared but unmounted overlay window kind, and a package holding one Mach-O and no Node, dsh or `hc` payload; PR #51 gave the Hub CLI an owned Node runtime — one exact build (`24.23.0`) installed under the Hub state directory and checksum-verified before execution, dsh launched as `<installed node> <DSH_HOME>/…/lib/bin.js`, and the PATH probe deleted (`packages/hub/src/node-runtime.ts`); PR #52 added the version lock `0.1.0 → Node 24.23.0 / dsh 0.2.3-alpha.3` (`packages/hub/src/release-lock.json`) and the signed whole-application updater with differential patches and a failed-start rollback (`apps/desktop/ext/updater-native/`). Remaining: the pet overlay and its hotkey, accessibility and resident-size criteria (`I-000296`); the external-first desktop verification path (`I-000301`) — the console still reports the owned Node as host-pending and sign-in as not migrated (`apps/desktop/src/readiness.ts`), so app-owned desktop onboarding is historical rather than remaining work, while the Hub CLI clean-machine proof used loopback fixtures; a live signed install, notarization, Gatekeeper assessment and update download; and a per-platform download-size record. The evidence is local fixtures and loopback providers, so no live release or production turn is claimed, and the Problem below states the stakes as they stood before PR #50
Date: 2026-12-08
Desktop scope: historical, superseded by [external-first onboarding](../../implemented/architecture/2026-12-12-external-first-foreman-onboarding.md). The desktop reuses external Node and DSH through its bounded native probe; it does not install them or prohibit discovery. The application-owned runtime and no-probe statements below are retained only for the Hub CLI path and are not desktop requirements. The Native Shell choice and Hub CLI evidence stand.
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

**Hub CLI runtime ownership (retained).** The Hub CLI downloads one exact Node build into its owned state directory, beside the dsh home, and verifies the checksum published with that build before first use. The desktop does not use this installation model; external-first onboarding governs its runtime discovery.

**Hub CLI interpreter isolation (retained; desktop discovery superseded).** The Hub CLI never probes the user's environment for a Node and never reuses one: dsh's native modules are built against the ABI of the Node that installed them, so the managed tree requires its owned interpreter. The Hub CLI launches dsh as `<installed node> <DSH_HOME>/…/lib/bin.js`, bypassing its shebang, under an allowlisted environment and bounded stdio. This no-probe rule does not apply to the desktop's bounded external-tool check.

**Historical desktop update proposal (superseded by external-first onboarding).** The former version lock mapped an application version to `(node, dsh)`. It remains useful history for the Hub CLI's pinned runtime, not a desktop installation or update requirement. Any Hub CLI re-install through that path preserves `.credentials.yaml`.

**Updates are the shell's own signed whole-application manifest**, with differential patches against the previous archive and a rollback when a new build fails to start. Because the application no longer carries Node, a whole-application update is small by construction.

**Carried forward for the Hub CLI path.** The Hub CLI installs dsh at the exact pinned version, and its `LICENSE` and `THIRD_PARTY_NOTICES.md` are copied beside the installed tree. `hc` stays the user's own core, shared with herdr-app, with a minimum version of `0.1.22` asserted at every start and no `hc update` call site anywhere. The Hub CLI process path never reads a provider key; desktop onboarding follows external-first instead.

## Alternatives considered

- **Tauri 2, as the rejected shell record chose.** A system webview per window, transparency under `macOSPrivateApi`, a hand-written `ns_window()` bridge for a non-activating panel, whole-window click-through. Lost on the measured cost of a webview for a window that is on screen all day, and on a private-API dependency whose failure mode is a redesign.
- **Electron.** Already lost twice, on engine size and multi-process memory for a resident window.
- **Bundle Node in the application as a sidecar, as the rejected distribution record chose.** Keeps one reproducible runtime with no onboarding download. Lost on weight: the installer carries a runtime it does not need at install time and re-downloads it on every update; and the shell has no first-class sidecar setting, so it would also need a post-package copy into the bundle and a second signing pass.
- **Probe the user's environment and reuse a Node that satisfies dsh's engines window.** Rejected for the Hub CLI's managed runtime because dsh's native modules bind to the ABI of the Node that installed them: the Factory would own a dependency tree whose interpreter it does not control, and the next system upgrade could break it silently. The desktop's selected approach is environment discovery for external reuse, but only the bounded native probe's validation can prove compatibility; this does not reintroduce the earlier uncontrolled probe.
- **Drop Node by dropping dsh.** Not available. dsh is the foreman's model channel, and its runtime is supervised by an implemented record.
- **Two Native Shell applications, one for the pet and one for the console.** Two processes for one product, when the pet's state lives in the same bus the console reads.

## Acceptance criteria

- The packaged application contains no Node binary, no dsh file and no `hc` binary; its download size per platform is measured on the first build and recorded.
- Historical desktop acceptance criterion, superseded by external-first onboarding: a clean machine previously had to finish onboarding with one app-installed Node and pinned dsh. This is no longer a desktop gate; the Hub CLI still uses its owned interpreter for its managed dsh path.
- For the Hub CLI's owned download, a checksum mismatch refuses the install with a named error before the binary is executed.
- Historical desktop no-`PATH` criterion, superseded: the desktop now discovers and validates the user's external Node through its bounded native probe. The Hub CLI still resolves its own managed runtime without a desktop `PATH` probe.
- Historical desktop update criterion, superseded: application updates no longer own a desktop Node/DSH installation. A Hub CLI re-install through the same managed path must leave `.credentials.yaml` present and unchanged.
- For the Hub CLI's managed install, `DSH_HOME` contains dsh's `LICENSE` and `THIRD_PARTY_NOTICES.md` beside the installed tree.
- No application code path invokes `hc update`: a repository-wide search finds no `hc update`, no `HERDR_RELEASES_URL` and no `--from`.
- The pet window's resident size is measured and recorded; the Dock icon is hidden; the hotkey summons the pet from any application; VoiceOver reads the pet's accessible name; a reduce-motion setting is honoured.
- A hidden pet window is still running after ten minutes.
- The overlay window, its click-through, the tray entry and the global shortcut are declared in the application's capabilities; an undeclared one fails the build or the first use rather than working by accident.

## Risks

- **The shell is pre-1.0 and single-vendor.** It publishes a compatibility promise enforced from a separate repository, but the promise starts at the first release recorded as compatible and `main` APIs may still move. Borne by pinning the shell version the application is written for, and by keeping the compact opaque window as the recorded answer if transparency ever breaks — the same fallback the rejected record kept, now for a different reason.
- **Its performance and size figures are the vendor's own.** The pet's resident size and the packaged download size in the acceptance criteria are this project's measurements, not the vendor's.
- **macOS 14 becomes the floor.** A local developer tool can accept that; it is still a constraint change from the shell it replaces.
- **Linux and Wayland are unverified.** The global shortcut is routed through the desktop portal, where the keystroke is a preference the user may have to confirm or rebind, and always-on-top on Wayland is a compositor decision.
- **A Hub CLI-owned Node in the user's data directory sits outside the application's signature envelope.** Borne by the Hub CLI downloading and verifying it itself, with the checksum refusal above. The desktop instead reuses the user's external Node and checks the selected executable through its bounded native probe; it neither downloads Node nor inherits the Hub CLI mitigation.
- **The front-end moves from the DOM to the shell's own component model.** The design-parity harness is built on DOM fixtures and must be re-established; its contract survives, its mechanism does not.
- **The application's script runtime is not Node.** The domain code reaches for `node:sqlite`, `child_process`, `process`, `fs` and `Buffer`, none of which exist there. An import the bundler cannot resolve fails the build naming the file that imports it, so a missed call site surfaces at build time rather than at run time — but every one of them is a Rust module to write.
- **Runtime setup needs the network** for the Hub CLI's Node download and dsh install, and for external authorization. The desktop does not promise an offline first run either, but tool installation and authorization are user-owned under external-first onboarding.
