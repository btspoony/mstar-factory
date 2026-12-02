# ADR: Pinning the dsh version and asserting the composition tree, once per profile

Status: implemented — Phase 0 proved repeatable alpha.3 snapshots and the guard enforces the pinned composition before profile work
Depends on: proposed/architecture/2026-12-01-foreman-dsh-embedding-channel.md
Date: 2026-12-01

## Problem

dsh is on a pre-release line: research read a `0.2.3-alpha.3` checkout while `0.2.2-rc.5` was installed, the development baseline is now the `0.2.3-alpha` line, the repository carries nineteen upgrade guides, and its SDK states it may change before the first stable release. The factory's L3 boundary (`proposed/architecture/2026-12-01-foreman-no-shell-boundary.md`) is expressed entirely as profile patch rows (`disabled:` / `config:`) in a composition tree whose override order is bundle patch → profile `cordis.patch.yml` → home patch → `--patch`. One upstream row rename turns "physically absent" into "physically present" with no change on the factory side, and the regression test would run only after the boundary had already moved.

The embedding decision made one snapshot insufficient. The two foreman profiles do not share a tool baseline: `headless` adds no tool rows to base; `sdk-app` adds eighteen, among them `tool-plugin-manager` (re-enabled), `tool-schedule`, `tool-cordis`, `tool-ask-user` and `mcp-manager`. A single snapshot cannot cover both, and asserting one leaves the other channel's boundary unchecked. The sign-in decision (`proposed/architecture/2026-12-01-onboarding-foreman-account-sign-in.md`) adds a third profile that shares neither: it composes five rows, none of which runs a turn, and its `webServer` callback attachment is the one surface that already changed between two adjacent dsh versions.

## Decision

The repository pins the exact dsh version in `DSH_PIN.version` and stores one normalized snapshot per profile: `headless`, `sdk`, and `console`. Development pins `0.2.3-alpha.3`; a re-pin changes the pin and regenerates all snapshots in one reviewed change. The copied console fixture derives `engines.dsh` from the same pin, and the Node range is derived from `DSH_PIN.nodeRange`.

Phase 0 runs with an explicit executable and an isolated `DSH_HOME`. It checks the Node range and exact executable version before materializing fixtures, dumping profiles, or starting the SDK smoke. It writes a candidate generation under the evidence directory; only an explicit `--publish` after a `go: true` report replaces the committed `snapshots/` directory as one four-file transaction.

`hub dsh assert` and the guard API compare the selected executable's exact version, load and validate the committed generation, then dump and compare each requested profile. The headless snapshot keeps the L3 layer-1 rows absent and re-enables `agent-preset-registry`, `credentials`, `authorization`, and `deepseek-account`. The SDK snapshot closes the `sdk-app` additions row by row. The console snapshot requires exactly five enabled rows, including the loopback `webserver`, and no turn-capable row.

A mismatch returns a structured violation and starts no later profile or turn. The console home is approved by canonical path and directory identity, then opened and held for the whole run: the descriptor keeps the inode from being freed and reused, and the fixture copy runs in a child whose cwd is that directory and which re-opens `.` and refuses (`HOME_CHANGED`) unless it is the approved directory. The approved canonical path must keep resolving to that directory: a rename — even one that keeps the inode — and a replacement at the pathname are both `HOME_CHANGED`, checked when the handle is opened, in the child before any write, and again after the copy (the child verifies its bound inode and that the approved name still resolves to it). One owner lock (`.guard-materialize.lock`, exclusive create) serializes the copy — a concurrent run is `HOME_BUSY` — and the sync is idempotent: identical entries are left alone, while differing or unrelated destination content is refused as `PROFILE_DESTINATION_CONFLICT` and never deleted or overwritten. The current iteration ships the guard as a library plus CLI; Hub-start wiring, router demotion, onboarding installation, and the sign-in entry remain separate decisions.

## Alternatives considered

- **Track latest rc, rely on regression tests.** Conflicts with the nature of a security boundary: the test runs after the boundary has already moved. Rejected.
- **Vendor the bundle.** Highest cost; freezes bug fixes and security fixes too. Rejected.
- **One snapshot, taken on `headless`, reused for `sdk`.** Cheaper to maintain, but the SDK base carries eighteen rows the headless snapshot has never seen. Rejected.
- **`sdk-minimal` as the foreman base** (fewest tools out of the box). Its persistent shell plus `danger-full-access` default is the inverse of L3, and it would have to be dismantled before use. Rejected in favour of `sdk` plus row-by-row closure, whose tool roster shares base with headless so one script can generate both snapshots.
- **Byte comparison without normalization.** Rejected as the primary form; kept only as the Phase 0 measurement that shows whether normalization is needed.

## Consequences

- Three snapshots triple the maintenance surface of every upgrade. One Phase 0 script generates all of them, and publication validates the complete candidate with the guard's own schema and baseline rules before consuming it.
- Pinning blocks dsh security fixes until a deliberate re-pin. The pin, snapshots, fixture engine, and Node range move together; the snapshot diff is the review artifact.
- Phase 0 proved `--dump-config` repeatable on alpha.3, so the semantic-triple fallback was not needed. A future version that is not stable stops Phase 0 and requires an ADR update rather than a silent fallback.
- Measured behavior is local to macOS arm64 on the pinned version. Windows process-tree behavior is proven only by the `taskkill` argv seam, and live account/provider behavior remains unverified.
- Home isolation comes from the held root descriptor plus strict canonical-path equality, not from timestamps: no creation-time uniqueness is assumed, and a rename that keeps the inode is refused because the approved name no longer resolves to it. The held root and the child's bound cwd are verified, but every descendant component (`profiles`, `factory-console`, `signin`) is checked by name and then opened, created or renamed through that name: portable Node has no `openat`/`renameat`, so an external mutation between the check and the use can replace a descendant with a symlink and redirect that one write outside the home. Cooperating guard runs on one home are serialized by the owner lock, but the supported home is a fresh, per-run, isolated directory; a non-cooperating writer is outside the guarantee. Windows has no `O_DIRECTORY` or `O_NOFOLLOW`; there the descriptor comparison and the approved-name check carry the same root check.
- The pre-release line may move the `webServer` callback attachment again before rc. The console fixture's `engines.dsh` is pin-derived, so a mismatched plug-in is refused instead of half-working.
- The guard's output is shape-redacted, not a general confidentiality boundary. Values that match no documented shape, binary output, and secrets split across independent chunks remain outside the guarantee.
