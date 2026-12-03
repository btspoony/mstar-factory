# Architecture: Managed dsh runtime

## Scope

Covers the Hub's application-owned dsh home, exact-version installation, supervised process execution and the `hub serve` startup gate. Leaves out desktop packaging, account sign-in, provider routing and operational deployment.

## Current state

- The Hub owns a managed home under its application data root. Staging is prepared in a sibling directory, validated through a pinned directory descriptor, then published by atomic rename. The home identity is a marker published with a temporary file plus atomic hard link.
- Installation is pinned to one exact npm version and run with an isolated cache, an allowlisted environment, `--engine-strict`, a staging destination and a post-install version probe. A failed or unconfirmed install never replaces the active runtime; an unconfirmed staged writer is quarantined with `.mstar-unconfirmed-tree` and retained for recovery.
- The installer has one owner lease. Quarantine and owner markers are created exclusively (`wx`, `0600`); an existing entry is never truncated or followed. A stale lock produces `DSH_INSTALL_BUSY` with the lock path and safe recovery guidance rather than an automatic break.
- Runtime execution uses one `launchTree`/`collectTree` path. The runner passes an explicit interpreter and executable, an allowlisted environment, bounded stdout/stderr, a deadline, an abort signal and a process group. A pre-aborted signal is refused before mutation or spawn.
- Leader exit, tree exit, abort observation and cleanup are separate facts. Descendant survivors are sampled at leader exit and retained; `CANCELLED` and `TIMEOUT` take precedence over `DESCENDANTS_ALIVE` while the descendant evidence stays in the result. Forced stdio settlement closes owned stdin but is not reap proof.
- Startup in `hub serve` owns SIGINT/SIGTERM through runtime preparation and guard validation. The runtime preflight finishes before the lease DB opens, the listener binds or a token is published. Cancellation removes the validation home unless recovery evidence or `retainHome` forbids disposal, then exits through `HUB_STARTUP_CANCELLED`.
- Cleanup is primary-preserving: managed-home, installer and materializer residue are structured diagnostics beside the original refusal or cancellation. Destructive cleanup requires observed exit and post-reclaim quiescence; unconfirmed identity retains the home and reaches guard, serve and the CLI as recovery evidence.

## Invariants

- No install writes into an active runtime tree.
- No probe or signal targets an unparsable, foreign, stale, truncated or unconfirmed process record.
- No descendant outlives a cancelled or timed-out run without explicit survivor evidence.
- The listener is not bound and no token is published until runtime preparation and composition validation succeed.
- A cleanup, metadata close or backup failure never replaces the primary outcome.
- The shipped CLI graph remains strip-only compatible and exposes `hub serve`.

## Where it lives

- `packages/hub/src/dsh/installer.ts`, `snapshot.ts`, `process.ts`, `runner.ts`, `guard.ts`, `phase0.ts`, `materialize-console.mjs`
- `packages/hub/src/serve.ts`, `dev.ts`, `cli.ts`
- `tests/e2e/startup.e2e.ts`, `tests/e2e/shutdown.e2e.ts`, `tests/e2e/fixtures/process.ts`
- `.agents/knowledge/architecture-patterns/dsh-composition-guard-boundaries.md`
- `.agents/knowledge/architecture-patterns/exact-dsh-install-integrity.md`
- `.agents/knowledge/architecture-patterns/supervised-dsh-runtime-lifecycle.md`

## Change obligations

- A change to the managed-home identity, install pin, probe mapping, quarantine marker or owner lease updates this page and `exact-dsh-install-integrity.md` in the same change.
- A change to process settlement, cancelling/abort precedence, startup ordering or cleanup evidence updates this page and `supervised-dsh-runtime-lifecycle.md`.
- A change to the startup gate or CLI surface updates this page and the startup/shutdown e2e expectations.
