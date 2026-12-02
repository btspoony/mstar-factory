---
module: packages/hub/src/dsh
date: 2026-12-02
problem_type: architecture_pattern
category: architecture-patterns
severity: high
applies_when:
  - a long-lived application owns a tool home across restarts and reinstalls
  - a validation home and a production home share guard primitives but not lifetime policy
  - directory identity, ownership proof and atomic publication must survive path replacement
plan_id: 10-managed-dsh-home
tags:
  - dsh
  - managed-home
  - filesystem-identity
  - ownership
  - atomic-publication
  - portable-node
last_updated: 2026-12-02
related_components:
  - packages/hub/src/dsh/managed-home.ts
  - packages/hub/src/dsh/snapshot.ts
  - packages/hub/src/dsh/guard.ts
  - packages/hub/src/state-dir.ts
---

# Managed dsh home: preserve ownership evidence across every mutation

## Context

A composition guard can use a fresh isolated home for one assertion. A production runtime cannot: the home survives restarts, holds credentials and is mutated by an installer and a long-lived child. Treating the production home as a longer-lived guard home weakens both contracts. The managed home therefore keeps the guard's identity discipline while adding an explicit ownership state and a staging-based creation path.

## Guidance

1. **Separate validation and production lifetimes.** The guard refuses the real account home and every path beneath it, canonical `~/.dsh` and every path beneath it, and the filesystem root for validation, and takes a caller-supplied, already created `--dsh-home`. The managed production home is a distinct contract: `hub dsh home` resolves `MSTAR_DSH_HOME` (an explicit absolute path) into one of three ownership states, defined by the pair (populated entries, marker state) — `absent` (no directory), `empty` (an existing directory with no entries, whatever its marker state), and `marked` (a populated directory carrying a valid marker). It creates and marks an `absent` home through the pinned staging rename, adopts an `empty` directory by marking it, and opens a `marked` home. A populated directory without a valid marker is refused with `DSH_HOME_NOT_MANAGED`, and refusals otherwise span the whole `DSH_HOME_*` family: `DSH_HOME_INVALID`, `DSH_HOME_FORBIDDEN`, `DSH_HOME_ALIASES_STATE_DIR`, `DSH_HOME_SYMLINK`, `DSH_HOME_NOT_DIRECTORY`, plus the open-time `DSH_HOME_CHANGED` and `DSH_HOME_UNWRITABLE`. It then closes the pinned descriptor and prints the identity only after that release succeeds; a failed close is reported as `DSH_HOME_UNWRITABLE` with the held-descriptor residue and any open-path cleanup residue, never as success. It may live under the application data directory: the account home itself and its ancestors are refused, while ordinary account-home descendants, including a new application-data child, are allowed; the default dsh home and both its ancestors and descendants are refused. The guard's descendant refusal is validation-only: production may place the managed home at an ordinary account-home descendant, which the guard would refuse.
2. **Record identity and ownership together.** Resolution returns the canonical path, the directory device/inode when it exists, and one exact ownership observation: `absent`, `empty` or `marked`. Opening revalidates that same observation, so a `marked` observation whose marker is gone, changed or unrecognised, and an `empty` observation that now carries a marker or any entry, are ownership conflicts refused with `DSH_HOME_NOT_MANAGED`, not adoption evidence.
3. **Use filesystem identity for forbidden boundaries.** String equality is insufficient on case-folding filesystems that preserve caller spelling. Treat the two homes separately. The account home refuses identity and ancestors but allows ordinary descendants, so a new child of the account home stays allowed. The default dsh home refuses identity, ancestors and descendants. When the default home is absent, establish case folding through the existing account home before comparing the first relative segment to `.dsh`; never lowercase the whole path.
4. **Pin creation before publishing the name.** For an absent home, create a unique staging directory, open it to pin its inode, then rename it to the canonical path. Construct the approved identity from the pinned descriptor and final path, and verify the final path before chmod or marker work. A final-path `lstat` after `mkdir` cannot prove that this call created the directory.
5. **Open before mutating, then mutate the descriptor.** Verify the approved path, open it with `O_NOFOLLOW|O_DIRECTORY`, revalidate ownership, and use `fchmodSync(fd, 0o700)`. If `openSync` fails, recheck the binding: a changed path is the primitive's `HOME_CHANGED`, which the managed layer surfaces as `DSH_HOME_CHANGED`; a still-valid path is an ordinary I/O failure with its OS cause, surfaced as `DSH_HOME_UNWRITABLE`.
6. **Publish ownership proof atomically.** Write the fixed marker bytes to an operation-owned temporary file, then hard-link it to the final marker without replacing an existing entry. Cleanup only entries this call created. A hard stop can leave a temporary file; recovery is operator-owned and must never delete by name pattern.
7. **Keep failure classification and cleanup separate.** Preserve the primary `ManagedHomeError` code and message, attempt handle close and staging/temp cleanup independently, and attach cleanup failures plus remaining paths. Do not let a cleanup exception hide the original failure. Once the hard link succeeds, a temporary-file removal failure is residue on the successful handle (`ManagedHome.cleanup`) that the CLI reports with exit 0; only a failed write or link keeps `DSH_HOME_UNWRITABLE`/`DSH_HOME_NOT_MANAGED`.
8. **Bound ownership reads and test effect boundaries.** Check marker size before reading, read at most the fixed marker length, and inspect at most one directory entry when proving emptiness. Tests must inject every effect boundary they rely on; a broken guard must not reach a real materializer or the live account home.

## Why This Matters

Path spelling, inode identity, ownership state and descriptor lifetime are different facts. A check that preserves only one can accept a symlink replacement, re-adopt a directory after its marker disappears, misreport descriptor exhaustion as replacement, or leave a partial marker that blocks every later start. Portable Node has no `openat` or `RENAME_NOREPLACE`, so the remaining non-cooperative races must be named and bounded rather than hidden.

## When to Apply

- An application owns a tool home across restarts, installs or upgrades.
- A validator and a production runner share filesystem primitives but have different lifetime policies.
- A directory can be renamed, replaced, case-folded or modified between resolution and mutation.
- Ownership proof is published with a marker or another named artifact.

## Examples

### Before

```ts
mkdirSync(home, { recursive: true, mode: 0o700 });
chmodSync(home, 0o700);
writeFileSync(marker, MARKER, { flag: "wx", mode: 0o600 });
const identity = homeIdentity(home); // follows a replacement and loses creation evidence
```

### After

```ts
const resolution = resolveManagedHome(value, stateDir); // identity + ownership observation
if (!resolution.ok) throw new Error(resolution.message); // DSH_HOME_* refusal, before any mutation
const home = openManagedHome(resolution);              // pinned staging/existing fd + verified path
try {
  // installer and runner consume the same held identity
} finally {
  home.close();
}
```

The implementation still re-verifies pathname-based marker publication because portable Node lacks `openat`. A non-cooperative writer that races the pinned rename or replaces the path after the descriptor is open is outside the supported guarantee; cooperative application-owned writers use the same identity contract.
