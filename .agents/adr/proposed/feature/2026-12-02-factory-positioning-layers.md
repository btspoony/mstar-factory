# ADR: The factory is positioned as a third layer — not a harness, not only an orchestrator

Status: proposed — decided; PRD §1 has not yet been rewritten in these terms
Date: 2026-12-02

## Problem

PRD §1 positions the factory by a feature list against orchestration tooling, and the list leaves two real differences: a foreman with its own brain, and a deterministic gate. Read in the orchestrator's vocabulary, every other difference looks like a missing orchestrator feature — no worker-to-worker channel, no mailbox — rather than a different way of accepting work. The records already decided those "missing" features away: the foreman mounts no subagent or shell tool (`proposed/architecture/2026-12-01-foreman-no-shell-boundary.md`, A-10); cells never address each other and path conflicts are deferred to PR merge (`proposed/architecture/2026-12-01-repo-mount-exclusivity.md`, A-24); the commit belongs to the gate (`proposed/architecture/2026-12-01-task-leader-git-write-and-commit-ownership.md`, A-13); and push, PR and `SHIPPED` are deterministic steps (`proposed/process/2026-12-01-inspector-position-in-pipeline.md`, A-17). A vocabulary that promises the opposite of the records is a vocabulary someone will implement.

The PRD also states the factory's acceptance model — output is accepted by the gate — in the vocabulary of a class of tool whose acceptance model is the end of a conversation. An orchestrator's coordinator finishes when the conversation finishes; the factory finishes when a process exits zero. Deterministic state comes only from a protocol message or an exit code, and that is the line between the two.

## Proposal

PRD §1 is rewritten with three layers, one sentence each, and the factory named as the third.

1. **Harness** — the execution environment around one model: its tool chains, prompt formatting and agent loop. A harness may serve several model providers and still be one harness; every model in it shares one tool set. The three CLI hosts (OMP, OpenCode, Codex) and dsh are harnesses.
2. **Orchestrator** — the cross-harness collaboration layer. It sits above several harnesses that know nothing of each other, injects the ability to summon other agents, carries messages between them, keeps global state across their crashes, and hands context over when the model or the harness changes. Orca sits here; T3 Code is named here as well, on its description as a cross-harness orchestration tool.
3. **Factory** — a production line with its own brain. It is not a harness: it runs no model itself. It is not only an orchestrator, and differs from one in three stated ways. The foreman lives inside one harness (dsh), not above all of them. Cells run in other harnesses and never talk to each other — collaboration is deferred to PR merge. And output is accepted by a deterministic gate, never by the end of a conversation. Its unit is a work order with a charter and a repair budget, not a conversation.

The rewrite changes terms, not mechanism: every sentence above is already a decision in the records cited in Problem. What changes is the comparison frame in PRD §1 and its precedent section, which name the factory against Orca as an orchestrator-layer reference and stop describing the factory in orchestrator vocabulary (worker, mailbox, coordinator relay).

## Alternatives considered

- **Keep PRD §1 as written: a feature list against orchestrator tooling.** No rewrite. But the frame stays the orchestrator's, so the two real differences read as features among features and the rest reads as gaps; a reader carrying that frame expects a mailbox the records reject. Lost.
- **Call the factory a harness.** It ships a dsh profile and drives `hc` terminals, so the name is available. But it executes no model: the foreman's brain is dsh's, the cells' models belong to three other harnesses, and what the factory owns is the line — charter, budget, gate, commit. Lost: the name hides the one thing the factory is.
- **Call the factory an orchestrator and adopt that vocabulary throughout.** A vocabulary consistent with the tooling it is compared against. But it commits the PRD to mechanisms the records refuse — no subagent tool (A-10), no cell-to-cell channel (A-24), one charter per cell — and it cannot say that the foreman lives in a harness rather than above the harnesses. Lost.
- **Two layers only, with the factory as a special orchestrator.** One fewer term. But "special" is where the three differences go to die: it leaves "accepted by a gate, not a conversation" as an implementation detail and puts the foreman above the harnesses it actually runs inside. Lost.

## Acceptance criteria

- PRD §1 defines harness, orchestrator and factory in that order, one sentence each, and places the factory as the third layer.
- PRD §1 states the three differences between the factory and an orchestrator: the foreman inside one harness; cells that never talk to each other; gate acceptance, not conversation end.
- PRD §1 and its precedent section name Orca as the surveyed orchestrator-layer reference and T3 Code by name only — unsurveyed, with no mechanism described; no unsurveyed tool is described by mechanism.
- No sentence in PRD §1 contradicts A-10, A-24, A-13 or A-17 (discipline: the product-manager's revision review of PRD §1 against this record — the carrier is the review, not a tool).

## Risks

- T3 Code's placement rests on its description as a cross-harness orchestration tool; it has not been surveyed and is not in the competitor matrix. The positioning holds on Orca alone, so nothing in the decision depends on it.
- The three terms are English and the PRD is Chinese; the layer names stay in English as terms of art, as the PRD already does for harness and orchestrator.
- A positioning is not a mechanism: this record changes no code path, and a PRD §1 that drifts from it is caught only by the revision review named above.
