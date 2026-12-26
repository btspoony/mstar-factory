# ADR: The shell is a Native Shell Rust application with an in-process external brain runtime

Status: implemented — the Native Shell application, in-process external Harness runtime and native platform boundaries are the standing architecture

Date: 2026-12-08
Desktop scope: aligned with [external-first onboarding](../../implemented/architecture/2026-12-12-external-first-foreman-onboarding.md) — the desktop discovers user-installed external Harnesses through `agents-hub-nshm` built-in pure-Rust `PathEnrichment`, never bootstraps or downloads a Node/Harness runtime itself, and never touches Harness credentials.
Depends on: `architecture/2026-12-24-agents-hub-external-brain-runtime.md`, `architecture/2026-12-01-hc-session-isolation-model.md`
Supersedes: `rejected/architecture/2026-12-01-pet-shell-technology.md`, `rejected/architecture/2026-12-01-app-distribution-and-update.md`
Related: [v0.3 Attention Hub and multi-process Mindcore](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) — v0.3 shell layout, unified `Xiao Xing` assistant/Pet persona, and 5-point FS boundary record for `mindcore-nshm`; [Use agents-hub as the external brain runtime inside single-process NSH](../../implemented/architecture/2026-12-24-agents-hub-external-brain-runtime.md) — external Harness session runtime inside single-process NSH

## Problem

The product has to be light, in use and in development, and the earlier shape was heavy in three measurable ways.

The installer carried a runtime it did not need at install time. It shipped the shell, JavaScript for the Hub and a pinned Node sidecar, so every update re-downloaded a Node runtime even when only application code changed — a cost the rejected distribution record accepted as the price of one reproducible runtime. The sidecar also had to be signed with the application's identity or Gatekeeper refused the first launch. A later variant avoided bundling Node in the installer but kept an owned Node bootstrap that downloaded and verified an exact Node build into Hub state at runtime.

The pet window is a webview. One window is one WebContent process, measured on the development machine at a 93.3 MiB mean (n = 9), for a window that stays on screen all day. Transparency on macOS needed `macOSPrivateApi`, a private API a future release may break, and a non-activating panel needed a hand-written `ns_window()` bridge because it is not a first-class API. Click-through is whole-window only, so an expanded pet would need a second window.

Development carried four toolchains. A contributor built TypeScript for the Hub and the nodes, a Vite front-end, a shell host and a Node runtime to run any of it.

The earlier assumption that "dsh needs Node, so Factory must own or manage a Node runtime somewhere" locked the architecture to one pre-stable Harness and its native module ABI (`node-pty`, `sharp`, `koffi`, `sherpa-onnx`). That premise is retired by the `agents-hub` cutover: external Harnesses are **user-owned installations outside the `.app` bundle** (with whatever runtime they themselves require, managed by their own installers), and `agents-hub-nshm` provides a multi-driver NSHM module that links directly into the Native Shell Rust application. Factory bundles and bootstraps no Node, dsh or `hc` runtime of its own.

## Decision

The shell is one Native Shell application: TypeScript owns the interface and pure domain logic, while Rust native modules own SQLite, external Harness sessions, repository/worktree operations and the external `hc` control plane. The pet and console are windows of that application, with no system webview or bundled Node, dsh or `hc` runtime. `apps/desktop/nsh.json` and `apps/desktop/nsh.lock` own dependency versions; `package.json#engines` and `pnpm-lock.yaml` own development runtime versions.

External Harness discovery and sessions run in-process through `agents-hub-nshm`. Default pure-Rust `PathEnrichment` covers standard package-manager directories without requiring a login shell; optional `extraDirs` and `loginShell` cover non-standard locations only when adopted. Each external Harness owns its credentials. Factory applies no Cordis patch, strips no built-in tools and injects no host plugin. Session teardown maps `ReclaimProofView` to `ExternalBrainReclaimProof`, normalizing `gone` and `zombies_only` to `gone`.

`mstar-store` is the sole application SQLite writer. `packages/hub` supplies pure-domain orchestration mounted by `apps/desktop/src/single-process-hub.ts`; `factory-exec` is the only repository/worktree/`hc` native boundary. JavaScript `process` and `network` capabilities remain ungranted, filesystem access remains scoped to `${dataDir}`, and `capabilities.openUrl` permits only click-triggered `http` and `https` URLs. The window ceiling remains two: one Hub/Canvas window and one non-activating Pet overlay. The app stays resident with no windows and exposes tray, global-shortcut and start-at-login controls.

## Alternatives considered

- **Tauri 2, as the rejected shell record chose.** A system webview per window, transparency under `macOSPrivateApi`, a hand-written `ns_window()` bridge for a non-activating panel, whole-window click-through. Lost on the measured cost of a webview for a window that is on screen all day, and on a private-API dependency whose failure mode is a redesign.
- **Electron.** Already lost on engine size and multi-process memory for a resident window.
- **Bundle Node in the application as a sidecar.** Keeps one reproducible runtime inside the bundle, but makes the installer carry and sign a heavy runtime on every update and violates the single-Mach-O constraint.
- **Keep an application-owned Node runtime downloaded into app state (former Hub CLI model) or a separate Node Hub process.** Avoids installer sidecars, but still requires network downloads, checksum verification, Node lease supervision and a Node runtime beside a non-Node shell. Lost now that `agents-hub-nshm` links in-process and external Harnesses own their own runtimes.
- **Scrape the user's login shell through the retired and deleted bespoke native probe (`runtime-probe`) to run a pinned dsh profile.** Coupled the desktop to dsh's Node ABI, Cordis composition pins and a custom Rust child-spawning surface. Lost to built-in pure-Rust `PathEnrichment` in `agents-hub-nshm` and multi-driver sessions.
- **Drop external Harness support and host models directly in the app.** Would force Factory to own provider credentials, model loops and tool implementations. Rejected by credential isolation and the external brain cutover.
- **Two Native Shell applications, one for the pet and one for the console.** Two processes for one product, when the pet's state lives in the same bus the console reads.

## Consequences

The single-Mach-O, no-webview shape removes the installer sidecar, per-window WebContent process and private transparency API. Native Shell remains a pre-stable, single-vendor platform; dependency compatibility is bounded by the desktop manifests and the thin native adapters.

External Harness installation, authentication and updates remain user-owned and can change CLI or ACP behavior independently. Multi-driver discovery, binding probes and reclamation proofs bound that risk; a packaged LaunchServices discovery failure is resolved upstream rather than by bundling Node or widening permissions.

Packaged single-Mach-O size, Pet residency, accessibility, hotkey and clean-PATH LaunchServices cold-start measurements remain external verification obligations. This record does not claim those measurements have passed.
