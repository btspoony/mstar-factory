# ADR: Where mstar-inspector sits on the line

Status: proposed — the push, PR and `SHIPPED` steps are decided; only the state machine edge is built, and it re-checks `evidence.source` only, accepting `ShipEvidence` `{ source: "github-api", prUrl, mergedAt, mergedBy }` or `{ source: "human-confirmation", prUrl, transcriptRef }`. Nothing re-reads the PR's merge state, nothing verifies a hotline transcript, and the acceptance criterion that refuses `SHIPPED` without a `merged: true` API result or an explicit human confirmation is therefore not enforced; the deterministic push and PR steps, the patrol and the hotline record are unbuilt, and inspector must be deployed and installed on each target repository before the gate is real. The single-process NSH cutover landed with PR #108/#109/#112 (`mstar-store` sole application SQLite writer, `agents-hub-nshm` in-process, Rust crates `updater-native` and `mstar-store`, generic `intent-log.ts` landed); the retired standalone Node Hub and `factory-mcp` carrier are deleted.
Date: 2026-12-01
Depends on: proposed/architecture/2026-12-01-task-leader-git-write-and-commit-ownership.md

## Cutover status

**Landed with PR #108/#109/#112:** the single-process NSH runtime with `mstar-store` as sole application SQLite writer, `agents-hub-nshm` linked in-process, `updater-native` and `mstar-store` as the application's Rust nshm crates, the pure-domain Hub core mounted by `apps/desktop/src/single-process-hub.ts`, and the generic `packages/node/src/workspace/intent-log.ts` intent primitive. The retired standalone Node Hub, its HTTP/WS gateway, DSH compatibility layer and `factory-mcp` stdio carrier are deleted.

**Still pending:** the deterministic `push_branch` / `open_pr` steps, the `SHIPPED` patrol, the hotline fallback record, and enforcement that refuses `SHIPPED` without a `merged: true` GitHub API result or an explicit human confirmation. Those steps run through Factory's controlled in-process entry points over `mstar-store` (no standalone Hub process) when implemented; inspector deployment remains an operator prerequisite.

## Problem

mstar-inspector's only production entry is the GitHub webhook — an already-open PR ("There is no other review entry point", mstar-inspector `README.md`). What exists today is the chain PR → inspector → check run `mstar-inspector review` → harness `reviewed-bot`. The PRD stops at a "PR-Ready local branch", forbids the Task Leader from merging (§4.3), and says nothing about who pushes or opens the PR; `SHIPPED` has no trigger, and `auto_prune_after_ship_hours` hangs on it. The PRD's own diagram draws an "independent external gatekeeper" that the line, as written, never reaches — the gate is written as if a local branch could arrive at a webhook.

Two constraints shape the fix. `SHIPPED` is deterministic state, so it may come only from a protocol — the GitHub API's answer — or from an explicit human act, never from the foreman's reading of a page. And "a cell cannot push" is not something Codex, OMP or OpenCode enforce: it is credential isolation, the factory's own discipline.

## Proposal

**Deterministic push and PR after `READY_TO_SHIP`.** Once the gate has passed and the deterministic commit step has run (`proposed/architecture/2026-12-01-task-leader-git-write-and-commit-ownership.md`), the factory's own code — not the foreman model, not a cell — runs two steps: `push_branch` pushes the worktree branch to `origin`, and `open_pr` opens the pull request with the charter's summary as body. Both steps carry the factory process pid in the log and run in the single-process NSH runtime through Factory-controlled entry points, not through the retired standalone Node Hub.

**inspector reviews the PR; the human merges.** The webhook fires inspector; the harness `reviewed-bot` criterion applies unchanged — check `mstar-inspector review` = `success` on the current head and no blocking finding. `merge_human_gate: "always"` is unchanged: only a human merges.

**`SHIPPED` by patrol.** A deterministic patrol turn — no model reasoning, the deterministic channel of `rejected/architecture/2026-12-01-foreman-dsh-embedding-channel.md` — reads the PR through the GitHub API with a read-only credential held at park level. When the response says `merged: true`, the factory's state machine writes `SHIPPED` and `ship_evidence: { pr_url, merged_at, merged_by }` into the charter. The `auto_prune` clock starts only here.

**Hotline fallback.** When the patrol cannot read GitHub — no credential, or API failures past a bound — the human confirms the merge in the hotline and the foreman records `SHIPPED` with the PR URL already in the charter. A confirmation is a human message; the transcript is the evidence.

**Credentials stay outside cells.** The push credential is available only to the factory's deterministic step (a factory-scoped git credential helper or `GH_TOKEN` in the factory process environment, scrubbed from every cell environment). The read credential is available only to the patrol. No cell process — Task Leader or Prototyper — sees either.

## Alternatives considered

- **Run the inspector runner locally as a pre-check.** Produces no check run, so it never satisfies `reviewed-bot`; and the runner is an in-container entry depending on `@mstar-harness/engine` and `@oh-my-pi/pi-coding-agent`, which the factory would have to host. Rejected.
- **No inspector; human merge only.** Drops the independent external gatekeeper the PRD's diagram promises and leaves the human as the only reviewer. Rejected.
- **The Task Leader pushes and opens the PR.** Requires push and `gh` credentials inside the cell — the opposite of the no-merge boundary's external gate; Codex `workspace-write` keeps `.git` read-only, and OMP / OpenCode have no OS sandbox at all. Rejected.
- **The human pushes and opens the PR.** Adds a manual step to every order on the path to an autonomous line. The human keeps the merge, which is where the PRD puts them. Rejected.
- **`SHIPPED` by human confirmation only.** A manual step per order, and the prune clock waits on someone remembering. Rejected for patrol-primary with the human as fallback.
- **`SHIPPED` written from the foreman's reading of the PR page.** Screen text is not a protocol; a "merged" that the model inferred would start the prune clock on an open PR. Rejected — the state machine refuses `SHIPPED` without an API result or a human confirmation.

## Acceptance criteria

- No cell process holds push or `gh` credentials: the cell environment snapshot in the evidence directory contains no `GH_TOKEN` / `GITHUB_TOKEN` and no credential-helper configuration, and the `push_branch` / `open_pr` log lines carry the factory process pid, never a cell pid. *(Discipline: credential isolation — no host enforces it; the factory's environment scrubbing is the carrier.)*
- `WorkOrderCharter.ship_evidence` carries `pr_url`, `merged_at` and `merged_by`.
- The `auto_prune` clock starts only after `SHIPPED`.
- The state machine refuses `SHIPPED` on any input other than a GitHub API response with `merged: true` or an explicit human hotline confirmation: a test in which the foreman message says "merged" without either leaves the order in its prior state. *(Deterministic state from a protocol or a human act only.)*
- A push targeting `main` is refused by the remote: the repository's branch protection is configured so `factory/*` is pushable and `main` is not, and the acceptance run shows the refusal. *(Discipline: external gate — remote branch protection, the one layer a cell cannot reach.)*

## Risks

- Requires inspector deployed and installed on the target repository as a GitHub App; inspector's live GitHub behaviour is self-described as unverified in its own README. A scratch-repository end-to-end run is a Phase 0 must-test.
- Observing PR state needs a GitHub read credential at park level. It is a git credential, orthogonal to model-provider credentials, and lives outside cells and outside the Hub's model-key surface.
- The deterministic push step holds a write credential; a bug in it could push anywhere the token allows. Remote branch protection is the backstop, which is why it is an acceptance criterion rather than a note.
- Hotline fallback makes the transcript part of the audit chain; a `SHIPPED` recorded this way is only as durable as the transcript, which is why the patrol is primary.
