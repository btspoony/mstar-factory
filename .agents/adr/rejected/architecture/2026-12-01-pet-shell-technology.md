# ADR: Tauri 2 is the shell for the pet and the console, accepting the `macOSPrivateApi` transparency dependency

Status: rejected — the shell moves to a Native Shell Rust application, whose overlay window, accessory policy and public transparency remove both the `macOSPrivateApi` dependency and the WebContent process this record accepted; the Tauri shell that was built is replaced, not migrated
Date: 2026-12-01
Superseded by: proposed/architecture/2026-12-08-nsh-shell-and-runtime-ownership.md

<!-- version-pin-exempt: observed-environment -->

## Problem

A resident floating window needs low memory, a global hotkey, always-on-top, transparency, click-through and cross-platform support. The PRD names none of the shell and offers "jump to herdr-app" as the pet's host. That states a property as if the dependency provided the mechanism: `herdr-app` is a Rust 2024 + GPUI native GPU-drawn application with a fixed component set (no canvas, no Lottie) — a windowed application, not a web shell — so "extend it" means writing QuickJS mods or Rust, and closing its window leaves no pet.

The candidates have different cost structures. Electron bundles its engine: 165–496 MB for `Electron Framework` across 20 applications measured on the development machine, and multi-process memory (Grok Bot: 825.8 MiB over 9 processes). Native AppKit is the lowest (Calendar 9.3, Clock 18.3, Notes 4.7 MiB in a background sample) but macOS only. Tauri's own small-window RSS is unmeasured.

Without a decision Phase 0 exit criterion 4 depends on an unselected shell, and the console — the client of the Hub's event bus (`archived/architecture/2026-12-01-local-gateway-topology.md`) — has no host.

## Proposal

Tauri 2: a Rust shell, a TypeScript front-end and the system webview. The pet and the console are windows of one Tauri application.

- **Window behaviour.** `alwaysOnTop`; `set_activation_policy(Accessory)` hides the Dock icon (`crates/tauri/src/app.rs`, `set_activation_policy`, default `Regular`); `backgroundThrottling` is set explicitly so a hidden pet is not throttled or unloaded after roughly five minutes. A non-activating panel is not a first-class API: the pet window goes through `ns_window()` (`crates/tauri/src/window/mod.rs`) to set the style mask, and on Linux the pet is a normal always-on-top window.
- **Transparency.** Accepted: transparent windows on macOS need `macOSPrivateApi`. This product is a local developer tool and is not distributed through the App Store. If App Store distribution is ever required, transparency is dropped in favour of a compact opaque window — the decision is made here so it is not re-argued then.
- **Hotkey and click-through.** The `global-shortcut` plugin registers the hotkey; no global event tap is used, so no Accessibility permission is asked. Click-through is whole-window only (`setIgnoreCursorEvents`); the design avoids large transparent regions — a compact window, with any expanded state in a separate window.
- **Independence from herdr-app.** The pet is its own process. The only herdr-app touch is the CLI call for "one-click takeover", `herdr-app do agent.focus --terminal <t>`; no QuickJS mod, no shared process.
- **Hub access.** The Hub token (`archived/architecture/2026-12-01-local-gateway-topology.md`) is read on the Rust side and attached there; the webview never holds it.
- **Node runtime.** The Node runtime the Hub and dsh need is bundled with the application as a Tauri sidecar; the shell never looks for a Node on the user's machine (`rejected/architecture/2026-12-01-app-distribution-and-update.md`).

## Alternatives considered

- **Swift / AppKit (`NSPanel` + `nonactivatingPanel`).** The lowest memory and the most correct panel semantics — a panel that does not activate its owning app is an AppKit primitive. Lost because it is macOS only and drops the Linux and Windows hosts the PRD names; the cost of Tauri is the `ns_window()` bridge.
- **Electron.** The most complete API: `setIgnoreMouseEvents` with `forward`, a documented `globalShortcut`, a `panel` window type. Lost on engine size and multi-process memory for a window that is on screen all day.
- **Extend herdr-app.** A QuickJS mod on a fixed component set, in a windowed application; closing the window ends the pet. Excluded.

## Acceptance criteria

- A spike window's RSS is measured and recorded; the Dock icon is hidden; the hotkey summons the pet from any application.
- The shell connects to the Hub (`archived/architecture/2026-12-01-local-gateway-topology.md`) with a token read on the Rust side; the TypeScript front-end never receives the token.
- VoiceOver reads the pet's accessible name; a "reduce motion" setting is honoured.
- A hidden pet window is still running after ten minutes (no `backgroundThrottling` suspension).
- Discipline: the token is a secret the shell must not leak to web content. Tauri does not enforce that; it is carried by the Rust-side read and the `connect-src` the Hub's origin whitelist allows (`archived/architecture/2026-12-01-local-gateway-topology.md`).

## Risks

- **Tauri small-window RSS is unmeasured** (Phase 0 must-test). The dock is one window (`proposed/feature/2026-12-01-pet-presentation-mode.md`), so the cost is bounded by one WebContent process — measured on the development machine at a 93.3 MiB mean (n = 9).
- **Wayland always-on-top and hotkey are unverified.**
- **`macOSPrivateApi` is a private API.** A future Tauri or macOS release may break it. Mitigation: the compact opaque fallback is the recorded answer, not a redesign.
- **The `Herdr.app` 432 MiB figure is PM-unverified**; the Electron and AppKit numbers are local measurements, not vendor figures.
- **An extra Node runtime travels with the installer.** The sidecar satisfies dsh's engines window (`^24.22.3 || >=26.13.1`) and must be signed with the app; its cost and ceiling are recorded in `rejected/architecture/2026-12-01-app-distribution-and-update.md`.
- **Development workflow.** The Rust build output of this shell is not kept inside a checkout; the constraints every worktree must follow are in `proposed/process/2026-12-01-desktop-shell-dev-workflow.md`.
