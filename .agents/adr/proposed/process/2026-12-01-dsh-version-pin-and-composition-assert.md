# ADR: Pinning the dsh version and asserting the composition tree, once per profile

Status: proposed — awaiting Phase 0 confirmation that `--dump-config` is stable across runs on the pinned version and that all three snapshots can be generated from one script; the pin tracks the `0.2.3-alpha` line today and moves to the newest `0.2.3` rc at the first release
Depends on: proposed/architecture/2026-12-01-foreman-dsh-embedding-channel.md
Date: 2026-12-01

## Problem

dsh is on a pre-release line: research read a `0.2.3-alpha.3` checkout while `0.2.2-rc.5` was installed, the development baseline is now the `0.2.3-alpha` line, the repository carries nineteen upgrade guides, and its SDK states it may change before the first stable release. The factory's L3 boundary (`proposed/architecture/2026-12-01-foreman-no-shell-boundary.md`) is expressed entirely as profile patch rows (`disabled:` / `config:`) in a composition tree whose override order is bundle patch → profile `cordis.patch.yml` → home patch → `--patch`. One upstream row rename turns "physically absent" into "physically present" with no change on the factory side, and the regression test would run only after the boundary had already moved.

The embedding decision made one snapshot insufficient. The two foreman profiles do not share a tool baseline: `headless` adds no tool rows to base; `sdk-app` adds eighteen, among them `tool-plugin-manager` (re-enabled), `tool-schedule`, `tool-cordis`, `tool-ask-user` and `mcp-manager`. A single snapshot cannot cover both, and asserting one leaves the other channel's boundary unchecked. The sign-in decision (`proposed/architecture/2026-12-01-onboarding-foreman-account-sign-in.md`) adds a third profile that shares neither: it composes five rows, none of which runs a turn, and its `webServer` callback attachment is the one surface that already changed between two adjacent dsh versions.

## Proposal

Pin the exact dsh version and assert **one snapshot per profile** — the two foreman profiles and the sign-in profile — before any turn and before any sign-in.

The pinned dsh is the one the application installs: onboarding installs it into the application's data directory (`DSH_HOME`), the lock travels with the app version, and an app update that changes the lock re-installs through the same path (`proposed/architecture/2026-12-01-app-distribution-and-update.md`). A dsh the user installed under `~/.dsh` is never read. The assertions run twice — once by onboarding right after the install, before the first turn, and once by the Hub at every start — and both refuse every turn on a mismatch.

- The factory reads `dsh --version`, compares it to the pinned string, then runs `dsh --profile <foreman-profile> --patch <foreman.yml> --dump-config` and compares the normalized output against that profile's stored snapshot. `--dump-config` and `--patch` are launcher-level capabilities and are available identically on both channels. The Hub runs the same check on the sign-in profile before it spawns a sign-in.
- The `headless` snapshot asserts: every row named in L3 layer 1 is absent; `agent-preset-registry` is enabled (`--session-id` adoption depends on it, as do `sessionPersistence` and `sessionQuery`); `credentials`, `authorization` and `deepseek-account` are **re-enabled** (`disabled: false`), the state the foreman headless profile patch sets.
- The `sdk` snapshot asserts the same base plus every `sdk-app` addition closed: `tool-plugin-manager`, `tool-cordis`, `tool-schedule`, `tool-document`, `present`, `tool-ask-user`, `action-cards`, `creation-recommendations`, `plugin-recommendations`, `office-kit`, `skill-office`, `workspace-dependencies`, `cordis-host-runner`, `mcp-manager`.
- The sign-in snapshot asserts exactly five enabled rows — `credentials`, `authorization`, `webserver` (a loopback literal host), `deepseek-account` and the factory sign-in plug-in — and nothing that runs a turn. The service interfaces the console's sign-in entry depends on are thereby in the assertion's range: the `credentials`, `authorization` and `deepseekAccount` services, the `webServer` service, and the callback attachment the account service uses on it (`webserver/request` waterfall with an exact `Host` match on `0.2.3-alpha.3`). The attachment itself is fixed by the version pin rather than by the snapshot, which is why the sign-in entry is disabled whenever the pin or the snapshot fails.
- **Version policy.** Development tracks the `0.2.3-alpha` line and pins the exact alpha (`0.2.3-alpha.3` today). The first release pins the newest `0.2.3` rc; that alpha → rc move is one deliberate change that re-pins the version and re-evidences all three snapshots from one script, the `sdk-app` closure list above being the alpha.3 composition and remaining applicable. `0.2.2-rc.5` is not a target.
- **Lock carrier.** The app version maps to one dsh version; the mapping is the single place a re-pin is written, and the installer, the start assertion and the snapshot script all read it.
- The foreman SDK profile's base is the `sdk` bundle with each addition closed row by row. It is **not** `sdk-minimal`: that bundle's default is "fewest tools, most power" — exactly one persistent shell under a `danger-full-access` policy that lets it modify any path available to the process, the opposite of L3.
- A mismatch refuses every turn on that channel and raises `ESCALATE_ALARM`; the router demotes to the other dsh channel, then to `deterministic`. A mismatch on the sign-in profile disables the sign-in entry and leaves every turn route untouched. The alarm names the offending row.
- Normalization (whitespace, key ordering) is part of the snapshot procedure, so a formatting-only upstream change does not read as a boundary change. An upgrade is one deliberate change that re-pins the version and regenerates all three snapshots; the review artifact is the three snapshot diffs.

## Alternatives considered

- **Track latest rc, rely on regression tests.** Conflicts with the nature of a security boundary: the test runs after the boundary has already moved. Rejected.
- **Vendor the bundle.** Highest cost; freezes bug fixes and security fixes too. Rejected.
- **One snapshot, taken on `headless`, reused for `sdk`.** Cheaper to maintain, but the SDK base carries eighteen rows the headless snapshot has never seen. Rejected.
- **`sdk-minimal` as the foreman base** (fewest tools out of the box). Its persistent shell plus `danger-full-access` default is the inverse of L3, and it would have to be dismantled before use. Rejected in favour of `sdk` plus row-by-row closure, whose tool roster shares base with headless so one script can generate both snapshots.
- **Byte comparison without normalization.** Rejected as the primary form; kept only as the Phase 0 measurement that shows whether normalization is needed.

## Acceptance criteria

- Replacing the dsh binary with any version other than the pinned one prevents every dsh turn and raises exactly one alarm.
- When one profile fails its assertion, that channel's turn classes are served by the other dsh channel (per-turn `sdk` processes when `headless` is the failing one) or by `deterministic`, and the failing channel starts no process.
- Removing one `disabled: true` line from either foreman profile patch prevents that channel's turns and names the row in the alarm; the other channel keeps serving until its own snapshot is checked.
- All three snapshots are regenerated in the same change that re-pins the version, by one script against one pinned binary, and the review artifact is the three diffs; the alpha → rc re-pin is one such change.
- `--dump-config` is stable across two runs of one version for all three profiles (Phase 0 must-test); if it is not, the comparison falls back to semantic `(row id, disabled, name)` triples and the ADR is updated in place.
- `dsh --profile factory-console --dump-config` on the pinned version lists exactly the five sign-in rows, each enabled, with the `webserver` host a loopback literal; a sixth row or a disabled one fails the assertion, the console disables the sign-in entry, and no sign-in process starts.
- On the pinned version, a single `disabled: true` row is shown to close each of `tool-plugin-manager`, `tool-cordis` and `tool-schedule` in `--dump-config`, and a `sdk` turn still answers.
- Discipline carrier: the start assertion is a mechanism; keeping the pin and the snapshots current is a process discipline, carried by the scheduled re-pin whose only review artifact is the snapshot diff.

## Risks

- Three snapshots triple the maintenance surface of every upgrade. Mitigated by generating all three from one script.
- Pinning blocks dsh security fixes. Mitigated by a scheduled re-pin.
- `--dump-config` stability is unverified; the semantic-triple fallback is the hedge.
- Measured facts are local to macOS arm64 on the pinned version; Windows sandbox ACL differences and the `pwsh` twin rows are not evaluated.
- The pre-release line may move the `webServer` callback attachment again before rc — it already changed from `0.2.2-rc.5` (`webServer.register`) to `0.2.3-alpha.3` (`webserver/request` waterfall). The sign-in plug-in declares `engines.dsh` as the pinned version, so dsh refuses to import it on any other version: the failure is a disabled sign-in entry, never a half-working callback.
