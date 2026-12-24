---
module: apps/desktop updater and GitHub release workflow
date: 2026-12-10
last_updated: 2026-12-24
problem_type: architecture_pattern
category: architecture-patterns
severity: medium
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
  - apps/desktop/ext/updater-native
  - apps/desktop/src/updater.ts
  - apps/desktop/nsh.json
  - apps/desktop/package.json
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
publication order are left implicit. Earlier revisions of this note coordinated a separately
installed Node Hub and its dsh/Node runtime lock. Retiring that Hub and its Node/DSH lock authority is
the post-cutover target under the pending `agents-hub` cutover: until that cutover migrates them, the
shipped `updater-native` (`apps/desktop/ext/updater-native/src/coordinator.rs`) embeds
`packages/hub/src/release-lock.json`, resolves the managed Hub state directory and enforces
Hub-state checks (`hub.port`/`hub.pid`), while `.github/workflows/release.yml` checks that lock's
`appVersion` against the release tag. `apps/desktop/src/updater.ts` only surfaces the release lock
and forwards native `prepareUpdate` refusals; it holds no filesystem grant and resolves no Hub
state. The identity, single-flight, draft-publication, and recovery-ownership lessons below stand on
their own.

## Guidance

1. **Gate one release identity before packaging.** Today (until the post-cutover updater migration
   lands) `.github/workflows/release.yml` requires the release tag, `apps/desktop/nsh.json` `version`
   and `packages/hub/src/release-lock.json` `appVersion` to agree, while `updater-native` embeds that
   same `release-lock.json` (`appVersion`, `node`, `dsh`) and `apps/desktop/src/updater.ts` surfaces
   it as the build's release lock. Post-cutover target: once the Node/DSH lock retires with the Hub
   cutover, the application manifests (`apps/desktop/package.json` and `apps/desktop/nsh.json`) are
   the release version source with no second hand-maintained runtime lock. Either way, a package-only
   check cannot protect a tag workflow that publishes independently.
2. **Fail closed on the active state owner.** A missing control directory is not proof that no
   process is writing state. Today — until the cutover migrates the updater — `updater-native`
   (`apps/desktop/ext/updater-native/src/coordinator.rs`) resolves the managed Hub state directory and
   enforces Hub-state checks via `hub.port`/`hub.pid`, while `apps/desktop/src/updater.ts` holds no
   filesystem grant and only forwards the native `prepareUpdate` refusal: treat only a readable
   directory without control files as the explicit no-Hub case, and refuse preparation with an
   explicit unverified-state refusal when that association cannot be verified. Post-cutover target
   (once the single-process NSH runtime has no separate Hub daemon to associate with via
   `hub.port`/`hub.pid`): resolve the exact selected application state directory and verify the
   running bundle identity and in-process Factory write/activity state before preparing an update.
   In both regimes, when inspection of the active state owner fails, refuse preparation with an
   explicit unverified-state refusal rather than assuming the update is safe to stage.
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
   updates only the single Mach-O application binary and its embedded NSH native modules (such as
   `mstar-store` and `agents-hub-nshm`). It never installs, updates, or bundles Node, dsh, `hc`, or a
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

### Before

```text
missing hub.port + missing hub.pid (legacy multi-process heuristic) -> assume idle -> prepare
completeUpdate(target mismatch) -> retry settlement forever
cancelUpdate(any non-target bundle) -> stop helper and delete backup
create public release -> upload assets -> move latest
verify manifest with keys/update.pub -> publish
```

### After

```text
selected state dir uninspectable or active writer unverified -> STATE_UNVERIFIED (refuse prepare)
running bundle == target -> complete
running bundle == recorded previous -> withdraw interrupted install
running bundle == third/foreign -> operator refusal, no cancellation
create draft -> upload/verify assets -> re-check published set -> publish
verify manifest with nsh.json updater.publicKey -> publish
# external Harnesses stay outside the .app: no bundled Node, dsh, or hc; discover via agents-hub
```
