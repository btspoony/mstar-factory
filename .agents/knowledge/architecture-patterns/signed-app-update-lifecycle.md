---
module: apps/desktop updater and GitHub release workflow
date: 2026-12-10
last_updated: 2026-12-25
problem_type: architecture_pattern
category: architecture-patterns
severity: medium
status: current; pre-cutover Hub runtime lock and hub.port/hub.pid heuristic Historical / Retired
applies_when:
  - a signed whole-application updater replaces a single-Mach-O application bundle
  - release publication and local state ownership cross process and filesystem boundaries
  - rollback recovery must distinguish the installed target from a previous or foreign bundle
plan_id: 36-signed-app-updater
tags:
  - updater
  - release
  - rollback
  - single-mach-o
  - signing
  - ownership
  - draft-release
  - evidence
related_components:
  - apps/desktop/ext/updater-native/src/lib.rs
  - apps/desktop/ext/updater-native/src/coordinator.rs
  - apps/desktop/src/updater.ts
  - apps/desktop/src/single-process-hub.ts
  - packages/hub/src/release-lock.json
  - apps/desktop/nsh.json
  - apps/desktop/nsh.lock
  - .github/workflows/release.yml
---

# Signed whole-app updates need one release identity and explicit recovery ownership

## Context

A whole-application updater is not only a download and replace operation. In this repository the
macOS `.app` is one Mach-O binary and bundles no Node, dsh, or `hc`: external Harnesses are installed
and versioned by the user outside the app bundle and discovered at runtime through `agents-hub`
(`PathEnrichment` discovery, independent of the LaunchServices `PATH`). The updater owns the app
bundle and its rollback helper while the release workflow publishes signed assets. Those boundaries
can agree in source and still drift in an installed fleet when state paths, bundle identity or
publication order are left implicit.

**Status: current single-process updater; the earlier Hub runtime lock and `hub.port`/`hub.pid` heuristic are Historical / Retired (deleted).** After the single-process NSH cutover (PR #108/#109/#112), the retired standalone Node Hub and its dsh/Node runtime lock are deleted. The current `updater-native` (`apps/desktop/ext/updater-native/src/lib.rs`, `src/coordinator.rs`) embeds `packages/hub/src/release-lock.json`, which now carries only `{ "appVersion": "0.1.0" }`; it resolves the application data directory and app bundle (`nsh_core::data_dir()`, `bundle_of(current_exe)`), validates the single-key release lock (`RELEASE_LOCK_INVALID` on malformed/unknown keys), and receives the in-process Hub's active-work count from `apps/desktop/src/updater.ts` (`hub: hubActivity()`). `.github/workflows/release.yml` checks that the release tag, `apps/desktop/nsh.json` `version` and `packages/hub/src/release-lock.json` `appVersion` agree. `apps/desktop/src/updater.ts` holds no filesystem grant, surfaces the release lock, forwards native `prepareUpdate` / `beginInstall` / `completeUpdate` / `cancelUpdate` answers, and drains/resumes the in-process Hub around the install. The identity, single-flight, draft-publication, and recovery-ownership lessons below stand on their own.

## Guidance

1. **Gate one release identity before packaging.** `.github/workflows/release.yml` requires the
   release tag, `apps/desktop/nsh.json` `version` and `packages/hub/src/release-lock.json`
   `appVersion` to agree, while `updater-native` embeds that same `release-lock.json` (now only
   `{ "appVersion": "0.1.0" }`) and `apps/desktop/src/updater.ts` surfaces it as the build's release
   lock. The desktop manifest (`apps/desktop/nsh.json`) and the single-key app lock
   (`packages/hub/src/release-lock.json`), matched to the release tag, are the release version
   source; the former `node`/`dsh` fields in the lock are retired and deleted with the standalone
   Node Hub. A package-only check cannot protect a tag workflow that publishes independently.
2. **Fail closed on the active state owner.** A missing control directory is not proof that no
   process is writing state. In the current single-process NSH runtime there is no separate Hub
   daemon and no `hub.port`/`hub.pid` control files (that pre-cutover heuristic is retired and
   deleted). `updater-native` resolves the exact application data directory and bundle, refuses with
   named codes (`UPDATE_UNAVAILABLE` outside an app bundle or without a data directory,
   `PENDING_APP_MISMATCH` when another bundle owns a pending attempt, `UPDATE_IN_PROGRESS` while a
   rollback helper or unsettled health file exists, `TARGET_REQUIRED` for an empty target), and
   receives the in-process Hub's active-work count from `hubActivity().activeWork()`: a positive
   count answers `{ status: "deferred", code: "HUB_ACTIVE_WORK" }` before touching the app or state
   directory. `apps/desktop/src/updater.ts` holds no filesystem grant; only a `prepared` answer
   drains the in-process Hub (`hub.drain()`, closing open `agents-hub` sessions cleanly), then
   `beginInstall()` runs immediately before `installAndRestart()`, and a failed begin or install
   resumes the Hub and withdraws the attempt (`cancelUpdate()`). When inspection of the active state
   owner fails, refuse preparation with an explicit unverified-state refusal rather than assuming
   the update is safe to stage.
3. **Classify bundle identity before recovery.** A pending marker owns one app path and records the
   previous and target version/build. Only the target may settle. Only the exact recorded previous
   bundle may withdraw an interrupted install. A third bundle at the same path and a foreign path
   are operator states; neither may begin, cancel or delete the owner's rollback protection.
4. **Keep recovery single-flight.** Guard settlement and withdrawal before the first await. Stale
   presentation guards do not prevent two native mutations from sharing staged files or removing
   the same backup.
5. **Publish through a draft.** Verify the manifest against the client-trusted key, upload every
   archive/patch/manifest/signature, then publish. Serialize publication across tags, exclude drafts
   from predecessor and monotonicity selection, and re-check the published set before moving
   `latest`.
6. **Scope secrets to the step that uses them.** Dependency install and tests run before a signing
   keychain is unlocked. Job-wide secret environment variables make supply-chain scripts part of
   the signing trust boundary.
7. **State the evidence boundary.** A producer-side fixture can prove manifest framing, signature,
   archive hash and patch metadata. It does not prove the NSH client verifier, HTTPS transport or a
   real signed install. Keep those as explicit operator gaps rather than folding them into a
   passing claim.
8. **Keep runtime delivery boundaries visible and keep the bundle lean.** Replacing the `.app`
   updates only the single Mach-O application binary and its embedded NSH native modules (`mstar-store`,
   `updater-native` and linked `agents-hub-nshm`). It never installs, updates, or bundles Node, dsh, `hc`, or a
   user's external Harness CLI. Do not close an updater ticket by implying external Harness versions
   or user credential state were migrated by the archive: external Harness availability and binding
   compatibility remain a separate `agents-hub` discovery/probe concern surfaced in onboarding.

## Why This Matters

The expensive failures are cross-boundary: an update stages over live state because it inspected the
wrong state directory; a restored app keeps showing a stale pending rollback; a foreign copy cancels
the owning app's helper; an older release moves `latest` backward; or a valid signature from the
wrong key publishes an update clients reject. Each is invisible to a single-module test and cheap to
prevent with an explicit ownership or identity gate.

## When to Apply

- Adding or reviewing a signed updater or release workflow.
- A pending update can outlive the process that created it.
- Multiple bundles, state directories or release tags can exist at once.
- A test report is used to support a release or rollback acceptance claim.

## Examples

### Before (Historical / Retired)

```text
missing hub.port + missing hub.pid (legacy multi-process heuristic) -> assume idle -> prepare
completeUpdate(target mismatch) -> retry settlement forever
cancelUpdate(any non-target bundle) -> stop helper and delete backup
create public release -> upload assets -> move latest
verify manifest with keys/update.pub -> publish
```

The `hub.port`/`hub.pid` heuristic and the `node`/`dsh` fields of `release-lock.json` are Historical / Retired and deleted; the current runtime has no separate Hub process or control files.

### After (Current single-process runtime)

```text
in-process Hub activeWork() > 0 -> HUB_ACTIVE_WORK (defer prepare, leave Hub running)
no data dir or app outside a bundle -> UPDATE_UNAVAILABLE (refuse prepare)
pending marker belongs to another bundle -> PENDING_APP_MISMATCH (operator refusal, no cancellation)
prepared -> hub.drain() -> beginInstall() -> installAndRestart()
begin/install fails -> cancelUpdate() and resume the in-process Hub
completeUpdate(target mismatch) -> refuse settlement
running bundle == recorded previous -> withdraw interrupted install
running bundle == third/foreign -> operator refusal, no cancellation
create draft -> upload/verify assets -> re-check published set -> publish
verify manifest with nsh.json updater.publicKey -> publish
# external Harnesses stay outside the .app: no bundled Node, dsh, or hc; discover via agents-hub
```
