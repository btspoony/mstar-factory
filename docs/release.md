# Release

The desktop app ships as a signed whole application. `.github/workflows/release.yml` runs only
for `v<semver>` tag pushes; ad hoc packaging runs in `.github/workflows/macos.yml` on manual
dispatch and a daily schedule. Pull requests stay Ubuntu-only and never package, sign, notarize
or publish.

Each release uploads four assets to GitHub Releases:

| Asset | Purpose |
|-------|---------|
| `<Name>-<version>-macos-aarch64.tar.gz` (Apple Silicon) or `<Name>-<version>-macos-x86_64.tar.gz` (Intel) | the whole app after stapling, unpacked over the installed one |
| `<Name>-<version>-macos-aarch64.from-<previous>.patch` (or `macos-x86_64`) | zstd differential patch from the previous release |
| `latest.json` | the signed update manifest: version, notes, archive and delta URLs with SHA-256 and size |
| `latest.json.sig` | the manifest's detached Ed25519 signature |

The app reads `btspoony/mstar-factory` (`nsh.json` `updater.github`) and verifies `latest.json`
against `apps/desktop/keys/update.pub`. The manifest's `version` is the updater's identity: NSH's
`AppUpdate` exposes no build number, so a release that does not raise the semver version is not an
update.

## Secrets

Every secret below is required except the notarization pair, where one route must be configured.
The workflow fails before packaging when one is missing, and each secret is scoped to the steps
that consume it: the certificate to the import, the notarization pair to the profile setup, the
update key to manifest signing. Checkout, setup and `pnpm install` never inherit signing
material, so no dependency install script can read it. Dependencies are installed and the local
release tests run before the certificate is imported, so no install script or test runs beside an
unlocked signing key or keychain.

| Secret | Value |
|--------|-------|
| `MSTAR_UPDATE_SECRET` | the contents of `.mstar/secrets/update.secret`, the base64 Ed25519 secret key matching `apps/desktop/keys/update.pub` |
| `APPLE_CERTIFICATE_BASE64` | a base64 Developer ID Application certificate (`.p12`) |
| `APPLE_CERTIFICATE_PASSWORD` | the `.p12` password |
| `APPLE_SIGNING_IDENTITY` | the identity name, e.g. `Developer ID Application: Example (TEAMID)` |
| `APPLE_NOTARY_KEYCHAIN_PROFILE` | a notarytool keychain profile already provisioned on the runner (self-hosted only) |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | the alternative route: the workflow stores a temporary profile in the release keychain |

The update key pair is created with `nsh keygen` (NSH 0.9.0). Commit only the `.pub`; keep the
`.secret` offline and paste it into `MSTAR_UPDATE_SECRET`. Never print or copy the real secret:
`tests/release/update-manifest.test.ts` generates its own throwaway key.

## Tag flow

1. Raise `version` in `apps/desktop/nsh.json` and `appVersion` in
   `packages/hub/src/release-lock.json`; the tag, the manifest and the embedded lock must name the
   same version or the workflow stops before building. The signed app displays the lock it carries.
2. Commit, then push the tag: `git tag v0.2.0 && git push origin v0.2.0`.
3. The workflow checks the tag is semver and higher than the previous release; a tag at or below
   the previous version fails closed.
4. The job imports the certificate into a temporary keychain, packages the app, re-signs it with
   hardened runtime and a timestamp, notarizes it with `notarytool`, staples and validates the
   ticket, and requires `spctl` to accept it.
5. The stapled bundle is archived, the previous release's macOS archive of the same architecture
   is downloaded, and `nsh update-manifest` writes the patch and signs `latest.json`.
6. The generated manifest is verified against `apps/desktop/nsh.json` `updater.publicKey`, the key
   clients trust; if `apps/desktop/keys/update.pub` disagrees, the job fails before anything is
   published.
7. The release is staged as a draft, every asset in `release-assets/` is uploaded and checked
   against the draft's asset list, and only then is the draft published as latest. A tag whose
   release is already published is refused: clients may hold its signed manifest and old hashes,
   so its assets are never replaced. A failed run leaves a draft that a retry completes.
8. Publication is serialized across tags — one `release` concurrency group, never cancelled — and
   immediately before `latest` moves the workflow lists the published releases again and refuses
   when any of them is not older than this tag. Two version tags pushed together therefore cannot
   move the moving update URL backward: the older run stops with a named error and leaves its
   draft for the operator. Drafts are excluded from both that list and the patch-base lookup: an
   unpublished draft is not a release, cannot be a patch base and cannot own or block `latest`.

`nsh update-manifest` takes the current archives positionally and old ones through
`--previous`; `--notes` is a file path. `--base-url` pins the asset URLs to
`releases/download/<tag>` so a newer release cannot move them. The patch fallback is NSH's: an
app whose installed tree matches a delta's `base` downloads the patch; any mismatch or failure
falls back to the whole archive.

## Local check

The manifest and patch steps are proven without a network, a release or the real key:

```sh
pnpm exec vitest run tests/release
pnpm exec tsc --noEmit -p tests/release
```

The test needs `nsh 0.11.0` on `PATH` (PR CI's `release-gates` job pins `v0.11.0`, as the release
workflow does through `.github/actions/install-nsh`). It builds two tiny app
archives, generates a
test key, runs `nsh update-manifest` with `--previous`, and checks the manifest's id, version,
notes, archive URL/SHA-256/size, the delta's URL/SHA-256/size and the signature over the
`nsh-updater-manifest\0`-framed bytes.

PR CI's `release-gates` job runs both commands above, so a gate regression in `release.yml` fails the pull
request instead of the next tag push.

`tests/release/release-workflow.test.ts` executes the workflow's own gate scripts under bash with
stubbed `gh` and `security`: a failed release lookup fails the job instead of looking like a first
release, strict semver rejects empty and leading-zero prerelease identifiers, a stale release lock
stops the version gate, a higher draft is never the patch base, a manifest signed by another key
fails verification, publication creates a draft before uploading and refuses an already-published
tag, an older run cannot move `latest` backward once a newer release published while a higher
draft never blocks it, the fail-closed secret check refuses a missing secret, the signing secrets
stay out of the job environment, and cleanup removes the certificate and keychain even when import
never finished.

## Operator steps and limits

- A live GitHub Release, real notarization and a Developer ID identity are operator actions. This
  repository's development acceptance covers the workflow statically and the manifest/patch
  generation locally; it does not prove Apple's notarization verdict or a live download/install.
- A GitHub-hosted runner has no pre-provisioned notary profile, so set `APPLE_ID`,
  `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`. Set `APPLE_NOTARY_KEYCHAIN_PROFILE` only on a
  runner where `xcrun notarytool store-credentials` has already run.
- The first release has no previous asset: no patch is produced and the manifest carries no
  delta.
- A failed run leaves no temporary keychain, certificate or key file behind; the certificate and
  keychain paths are exported before import starts, and the final `always()` step removes them
  even when the import or the identity check fails.
- The workflow builds the runner's platform (`macos-aarch64` for Apple Silicon or `macos-x86_64`
  for Intel) and patches against the previous release's archive of that same platform.
- On Apple Silicon, the previous-release archive lookup falls back to the legacy `macos-arm64`
  asset name when no `macos-aarch64` archive is published; the downloaded archive is renamed to
  the `macos-aarch64` filename so `nsh update-manifest` still generates the delta. The manifest
  step fails with an explicit error when the previous release's assets cannot be listed or none
  of the patterns matches.
