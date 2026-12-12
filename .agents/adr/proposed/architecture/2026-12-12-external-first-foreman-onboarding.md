# ADR: Let users prepare Foreman externally and verify it from the desktop

Status: proposed — the interaction is selected; a bounded check through existing desktop capabilities has not been demonstrated.
Date: 2026-12-12
Scope: Desktop first use and recovery, not the Hub CLI or the Factory process topology.

## Problem

A user may already have a working Node and DSH installation. Replacing it can break other projects. Installing a second runtime inside the app also makes Factory responsible for distribution, updates, integrity and cleanup. Neither choice proves that a cold desktop launch can reach the right DSH profile. A terminal can resolve a different executable, workspace or account.

## Proposal

The desktop will check for a compatible external environment first. It will describe missing or incompatible tools only when it can establish that diagnosis. On request it will explain how to check the tools in Terminal and prepare a compatible version alongside an existing installation. The user will open Terminal, change the environment and authorize through DSH independently. The desktop will not install, upgrade, execute pasted commands or take custody of an account grant.

A successful check must come from an existing supported interface, within a deadline, for this attempt and the intended Foreman workspace, profile and DSH home. Compatibility must cover the actual Node runtime and the release's DSH version and composition. A working personal profile cannot substitute. A path, process, cached result, credential file or user acknowledgment is not proof. If the host cannot obtain fresh evidence, the desktop will show **unverified** and stop. A new native capability, background service or private transport would require a separate decision.

DSH will own credentials and model access. Factory will retain work orders, approvals and acceptance. The [onboarding reference](../../../../design-system/onboarding/README.md) separates environment readiness, account confirmation and completion. Completion grants no authority to start a conversation or dispatch work.

This narrows the desktop parts of [runtime ownership](2026-12-08-nsh-shell-and-runtime-ownership.md), [single-process Factory](2026-12-08-single-process-factory-runtime.md) and [account sign-in](2026-12-01-onboarding-foreman-account-sign-in.md). The earlier CLI and sign-in experiments are evidence about their own environments only.

## Alternatives considered

- **Ship or install a private runtime.** More reproducible, but duplicates working tools and adds a privileged download, launch and recovery path to the app.
- **Accept a shell check or saved success.** Easy to explain but can report readiness for the wrong runtime or an expired account.
- **Add a launcher or resident helper.** Could bridge environment differences, but broadens host authority and creates another lifecycle to supervise before the need for it is proven.

## Acceptance criteria

- A cold launch outside the user's shell distinguishes a verified compatible environment from a missing, mismatched or unverifiable one. An inaccessible environment never counts as a missing installation by default.
- Returning from external setup initiates a fresh check. Cancellation, timeouts, stale replies and profile changes cannot produce success. An expired account leads back to DSH, not a credential prompt in Factory.
- Existing tools and personal profiles remain intact. No credentials, raw authorization URLs or command output appear in the UI, logs or evidence.

## Risks

External setup adds a context switch and may require manual version management. Some hosts may not support a trustworthy check at all. That blocks a verified onboarding experience on those hosts; the acceptable failure is an explicit explanation, not wider permissions or a simulated success.
