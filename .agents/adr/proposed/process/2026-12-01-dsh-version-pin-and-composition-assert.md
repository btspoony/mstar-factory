# ADR: Pinning the dsh version and asserting the composition tree, once per profile

Status: proposed — awaiting Phase 0 confirmation that `--dump-config` is stable across runs on the pinned version and that both snapshots can be generated from one script
Depends on: proposed/architecture/2026-12-01-foreman-dsh-embedding-channel.md
Date: 2026-12-01

## Problem

dsh is on an rc line: `0.2.2-rc.5` is installed while research read a `0.2.3-alpha.3` checkout, the repository carries nineteen upgrade guides, and its SDK states it may change before the first stable release. The factory's L3 boundary (`proposed/architecture/2026-12-01-foreman-no-shell-boundary.md`) is expressed entirely as profile patch rows (`disabled:` / `config:`) in a composition tree whose override order is bundle patch → profile `cordis.patch.yml` → home patch → `--patch`. One upstream row rename turns "physically absent" into "physically present" with no change on the factory side, and the regression test would run only after the boundary had already moved.

The embedding decision made one snapshot insufficient. The two foreman profiles do not share a tool baseline: `headless` adds no tool rows to base; `sdk-app` adds eighteen, among them `tool-plugin-manager` (re-enabled), `tool-schedule`, `tool-cordis`, `tool-ask-user` and `mcp-manager`. A single snapshot cannot cover both, and asserting one leaves the other channel's boundary unchecked.

## Proposal

Pin the exact dsh version and assert **one snapshot per foreman profile**, before any turn.

- The factory reads `dsh --version`, compares it to the pinned string, then runs `dsh --profile <foreman-profile> --patch <foreman.yml> --dump-config` and compares the normalized output against that profile's stored snapshot. `--dump-config` and `--patch` are launcher-level capabilities and are available identically on both channels.
- The `headless` snapshot asserts: every row named in L3 layer 1 is absent; `agent-preset-registry` is enabled (`--session-id` adoption depends on it, as do `sessionPersistence` and `sessionQuery`); `credentials`, `authorization` and `deepseek-account` are **re-enabled** (`disabled: false`), the state the foreman headless profile patch sets.
- The `sdk` snapshot asserts the same base plus every `sdk-app` addition closed: `tool-plugin-manager`, `tool-cordis`, `tool-schedule`, `tool-document`, `present`, `tool-ask-user`, `action-cards`, `creation-recommendations`, `plugin-recommendations`, `office-kit`, `skill-office`, `workspace-dependencies`, `cordis-host-runner`, `mcp-manager`.
- The foreman SDK profile's base is the `sdk` bundle with each addition closed row by row. It is **not** `sdk-minimal`: that bundle's default is "fewest tools, most power" — exactly one persistent shell under a `danger-full-access` policy that lets it modify any path available to the process, the opposite of L3.
- A mismatch refuses every turn on that channel and raises `ESCALATE_ALARM`; the router demotes to the other dsh channel, then to `deterministic`. The alarm names the offending row.
- Normalization (whitespace, key ordering) is part of the snapshot procedure, so a formatting-only upstream change does not read as a boundary change. An upgrade is one deliberate change that re-pins the version and regenerates both snapshots; the review artifact is the two snapshot diffs.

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
- Both snapshots are regenerated in the same change that re-pins the version, by one script against one pinned binary, and the review artifact is the two diffs.
- `--dump-config` is stable across two runs of one version for both profiles (Phase 0 must-test); if it is not, the comparison falls back to semantic `(row id, disabled, name)` triples and the ADR is updated in place.
- On the pinned version, a single `disabled: true` row is shown to close each of `tool-plugin-manager`, `tool-cordis` and `tool-schedule` in `--dump-config`, and a `sdk` turn still answers.
- Discipline carrier: the start assertion is a mechanism; keeping the pin and the snapshots current is a process discipline, carried by the scheduled re-pin whose only review artifact is the snapshot diff.

## Risks

- Two snapshots double the maintenance surface of every upgrade. Mitigated by generating both from one script.
- Pinning blocks dsh security fixes. Mitigated by a scheduled re-pin.
- `--dump-config` stability is unverified; the semantic-triple fallback is the hedge.
- Measured facts are local to macOS arm64 on the pinned version; Windows sandbox ACL differences and the `pwsh` twin rows are not evaluated.
