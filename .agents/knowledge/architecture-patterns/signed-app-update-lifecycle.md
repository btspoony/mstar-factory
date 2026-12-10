---
module: apps/desktop updater, packages/hub release lock, GitHub release workflow
date: 2026-12-10
problem_type: architecture_pattern
category: architecture-patterns
severity: medium
applies_when:
  - a signed whole-application updater coordinates a separately installed runtime owner
  - release publication and runtime reconciliation cross multiple artifacts
  - rollback recovery must distinguish the installed target from a previous or foreign bundle
plan_id: 36-signed-app-updater
tags:
  - updater
  - release
  - rollback
  - version-lock
  - signing
  - ownership
  - draft-release
  - evidence
related_components:
  - apps/desktop/ext/updater-native
  - apps/desktop/src/updater.ts
  - packages/hub/src/release-lock.ts
  - .github/workflows/release.yml
---

# Signed whole-app updates need one release identity and explicit recovery ownership

## Context

A whole-application updater is not only a download and replace operation. In this repository the
application carries the release lock and rollback helper, while the Hub owns the Node/dsh installer
and the release workflow publishes signed assets. Those boundaries can agree in source and still
drift in an installed fleet when state paths, bundle identity or publication order are left
implicit.

## Guidance

1. **Gate one release identity before packaging.** The tag, application manifest and embedded
   release lock must name the same application version. A package-only check cannot protect a tag
   workflow that publishes independently.
2. **Fail closed on the Hub association.** A missing control directory is not proof that no Hub is
   running. Resolve the same selected state directory as the Hub and refuse preparation when that
   association cannot be inspected. An existing readable directory without control files is the
   explicit no-Hub case.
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
8. **Keep runtime delivery boundaries visible.** Replacing the `.app` does not update an independently
   installed Hub's source or lock. If in-app Hub delivery is owned by another issue, record that
   residual instead of implying the whole-app archive closed it.

## Why This Matters

The expensive failures are cross-boundary: an update skips deferral because it reads the wrong Hub
directory; a restored app keeps showing a stale pending rollback; a foreign copy cancels the owning
app's helper; an older release moves `latest` backward; or a valid signature from the wrong key
publishes an update clients reject. Each is invisible to a single-module test and cheap to prevent
with an explicit ownership or identity gate.

## When to Apply

- Adding or reviewing a signed updater, release workflow or runtime lock.
- A pending update can outlive the process that created it.
- Multiple bundles, state directories or release tags can exist at once.
- A test report is used to support a release or rollback acceptance claim.

## Examples

### Before

```text
missing hub.port + missing hub.pid -> no Hub -> prepare
completeUpdate(target mismatch) -> retry settlement forever
cancelUpdate(any non-target bundle) -> stop helper and delete backup
create public release -> upload assets -> move latest
verify manifest with keys/update.pub -> publish
```

### After

```text
selected Hub directory missing/unreadable -> HUB_STATE_UNVERIFIED
running bundle == target -> complete
running bundle == recorded previous -> withdraw interrupted install
running bundle == third/foreign -> operator refusal, no cancellation
create draft -> upload/verify assets -> re-check published set -> publish
verify manifest with nsh.json updater.publicKey -> publish
```
