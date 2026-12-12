# ADR: Let users prepare Foreman externally and verify it from the desktop

Status: proposed — shell-first discovery is selected; a packaged cold launch has not yet proved the complete DSH verification path.
Date: 2026-12-12
Scope: Desktop first use and recovery, not the Hub CLI or the Factory process topology.

## Problem

A user may already have a working Node and DSH installation. Replacing it can break other projects. Installing a second runtime inside the app also makes Factory responsible for distribution, updates, integrity and cleanup. Neither choice proves that a cold desktop launch can reach the right DSH profile. A terminal can resolve a different executable, workspace or account.

## Proposal

The desktop will reuse the user's external Node and DSH. One environment check automatically looks in the user's default shell environment **first**, including PATH entries set by version managers such as nvm. It does not ask the user to initiate a second search. The user remains responsible for installing or changing tools, configuring Foreman and authorizing through DSH. Factory can display instructions but will not execute them, open Terminal or initiate login.

### Why a native probe

A packaged macOS app launched outside a developer terminal had a minimal PATH. Its existing NSH process and network calls were denied. This established a limit of the host interface, not that Node or DSH was missing. `fs/promises` is limited to the app data directory and cannot establish what a new shell would select. The store and signed updater do not own external runtime discovery.

Ship one small Rust extension, `runtime-probe`, inside the NSH app. It serves desktop onboarding and rechecks only. TypeScript requests a fixed Node, DSH or account check, correlates attempts and evaluates compatibility and workflow. Rust owns shell discovery, executable validation, bounded child processes, cancellation and response filtering. The interface accepts no caller-selected command, argument list, path, environment, URL or script. It exposes no general filesystem or process operation. Keep the existing NSH filesystem roots and process, environment and network grants unchanged. These grants constrain the UI, not the native code; the extension needs its own input and lifetime controls.

### What the default shell means

Use the OS user's default shell, initially zsh and bash on macOS. Start a fresh background login/interactive shell in a neutral directory, not in a user project. Explain that checking loads shell startup files. This is not a terminal emulator: an open tab's temporary `nvm use`, a project-local selection or a different terminal profile may resolve differently. Do not silently switch shells when one is unsupported.

Use a fixed query to obtain only the search path needed for discovery. Keep it inside the extension. Resolve both executables in PATH order in the same pass. Only a conclusive miss for a tool permits checking fixed trusted standard locations for that tool. Never skip the selected executable to find a compatible version elsewhere. A verified version or composition mismatch is **incompatible**. A completed search with no candidate is **missing**. Failed or ambiguous startup, prompts, unsafe candidates, unsupported shells, timeouts and malformed results are **unverified**, never evidence of absence.

### What counts as proof

PATH supplies candidates, not trust or readiness. Validate the resolved executables before running fixed checks with a restricted child environment. Bind the selected Node, DSH entrypoint and actual interpreter behind any shim or shebang to one opaque runtime identity for this verification cycle. Verify that identity again before use. A changed or unprovable target requires a new environment check, not a silent substitution.

Require the release-compatible DSH version and effective Foreman tool composition, a dedicated workspace and isolated `DSH_HOME`, never a personal profile. Account verification is a separate user action. Only a supported, fresh DSH response for the same runtime and target can confirm access. Saved authorization, a cached profile returned on failure, version output, credential files and user acknowledgment do not qualify. If DSH cannot provide the evidence, stop at **unverified** even when discovery succeeds.

DSH alone handles credentials, including invalidating rejected authorization in its dedicated environment, and owns model access. Factory retains work orders, approvals and acceptance. The [onboarding reference](../../../../design-system/onboarding/README.md) separates environment readiness, account confirmation and completion. Completion grants no authority to start a conversation or dispatch work.

This narrows the desktop parts of [runtime ownership](2026-12-08-nsh-shell-and-runtime-ownership.md), [single-process Factory](2026-12-08-single-process-factory-runtime.md) and [account sign-in](2026-12-01-onboarding-foreman-account-sign-in.md). The earlier CLI and sign-in experiments are evidence about their own environments only.

## Alternatives considered

- **Ship or install a private runtime.** More reproducible, but duplicates working tools and adds a privileged download, launch and recovery path to the app.
- **Use TypeScript with generic NSH execution.** The existing grants cannot run these checks. Giving the UI a shell executable is broader than allowing a fixed set of native operations.
- **Scan conventional locations first, then ask the user to search the terminal.** This can select a system Node ahead of the user's preferred version and adds an unnecessary step.
- **Require an external checker or a resident launcher.** Adds installation, trust and lifecycle management to a workflow intended to reuse working tools.

## Acceptance criteria

- A locally packaged app launched cold through Finder or LaunchServices without an inherited developer PATH discovers a version-manager selection ahead of competing installations, with one action and no Terminal window. Cover zsh and bash, reversed precedence, conclusive absence, startup failure and timeout.
- Demonstrate the actual interpreter, effective Foreman composition and supported account-check route on the same isolated target. A real unauthenticated response can establish reachability, not successful authorization. Fixtures or an unrelated host response cannot prove this route.
- Rechecking after external setup starts fresh. Stop and timeout bound the probe's own children without taking over a user's login. Changed targets, late replies and cached profiles cannot complete a check.
- Reject arbitrary command and path inputs. Verify unchanged UI grants. No credentials, raw authorization URLs, personal paths, environment dumps or command output appear in the UI, logs or evidence.

## Risks

Shell startup files execute user code and may prompt, emit unrelated output or have side effects. A neutral working directory, framed result, bounded streams and a deadline limit exposure but do not make startup side-effect-free. The probe must not edit user configuration or install tools. Hosts without trustworthy startup or fresh DSH evidence remain unverified; neither wider permissions nor a simulated pass is an acceptable fallback.
