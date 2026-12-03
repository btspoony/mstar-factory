# ADR: ADR planning runs a four-layer gap pass before any new record is filed

Status: proposed — decided; the pass is a planning discipline with no tooling, and its first run on the next ADR round is the evidence that it pays
Date: 2026-12-02

## Problem

Every record in this tree was found the same way: a PRD clause named a mechanism, the dependency did not provide it, a record was filed. That pass is keyed on a clause that asks for something the dependency lacks; a clause that names a mechanism, or a table that stores one, reads as coverage and decides nothing — and twice it did. Seven records leaned on `factory_intent_log` as their audit trail before `proposed/architecture/2026-12-02-work-order-dispatch-reliability.md` decided who advances a pending intent after a crash. Two PRD §6.3 properties, Sticky Session Repair and Fresh-Context Relay, had no record at all until `proposed/architecture/2026-12-02-cell-session-continuity.md`, because the PRD stated them as names of mechanisms and the clause-by-clause pass read a name as coverage.

Cross-harness orchestration — what a factory does when its foreman lives in one harness and its cells in others — has four questions, and they surface in a fixed order: how the model learns that it runs inside an orchestrator and can summon other agents (capability injection); how a message from one agent reaches another (inter-agent communication); how global state survives a crash (state and fault tolerance); how history and cached context survive a change of model or session (context handoff). A planning pass that follows PRD clauses asks none of the four by name, so a layer is covered only by accident.

A missing layer is paid for twice: an implementation lands before its decision does, and the record filed afterwards is a ratification; and a later contributor cannot tell an intentionally empty layer from an unnoticed one.

The PRD states properties in the names of mechanisms no dependency provides — the record set is where the factory's own mechanism is decided — and every boundary no dependency enforces is a factory discipline. A gap pass is such a discipline: no tool can run it, because whether a record decides a layer is a judgement about its Problem, not a keyword.

## Proposal

Before any new record is filed, an ADR planning round runs a four-layer pass and records it as a four-row table in the round's plan — layer, home record, verdict, action — ahead of the candidate list.

Per layer, three questions:

1. **Does the layer exist here?** A layer can be legitimately absent, and the absence is then a decision: a record when something was weighed, or a one-line reason in the table when nothing was (cells never address each other; collaboration is deferred to PR merge).
2. **Is there a home record?** A record is a layer's home when its Problem states that layer's question and its Proposal answers it. Being cited is not being a home: seven records leaned on the intent log and none was its home.
3. **If there is no home, which is it — a deliberate absence or a gap?** A deliberate absence is written down as a decision. A gap becomes a candidate and goes through the admission test like any other.

A decision that spans two layers gets one home and a cross-reference from the other row; the table never forces a split.

The pass has no tooling. Its output is the table, and the table is what the dispatcher checks before the round's records are accepted for filing.

## Alternatives considered

- **Reactive planning from PRD clauses only (the practice so far).** Costs nothing. But it acts only on a clause that asks for a mechanism the dependency lacks, and reads a mechanism name or a table as coverage: context handoff had no record while two PRD clauses assumed it, and the state layer had seven citing records and no home. A sentence such as "after a restart reconcile only this factory's resources" reads as coverage and decides nothing. Lost.
- **A full architecture-review gate before every iteration.** A review seat reads the whole tree and rules on gaps. But the tree is small enough that the four questions take minutes in the planning round; the gate would be paid on every iteration, including those that touch one record; and it moves the judgement to after the records are drafted instead of before they are filed. Lost.
- **No checklist: rely on the admission test alone.** One fewer planning artefact. But the admission test judges a candidate that already exists — is it a decision among real alternatives, is its rationale unreconstructable, does it outlive the change — and has no question that asks what is missing; a record nobody wrote is never tested. The two are complements, not substitutes: the pass produces candidates, the test admits them. Lost.
- **Automate the pass as a lint rule over the tree.** A check that cannot be skipped. But layer membership is a statement about what a record decides; a keyword classifier would be maintained to match the tree and would pass on a tree whose home record decides nothing. Lost; the judgement stays with the planning seat.

## Acceptance criteria

- Every ADR planning round's plan carries the four-row table before its candidate list; a round that files a record without the table is returned to the author (discipline: the dispatching project-manager's check — no tool enforces it).
- Each row ends in exactly one of: a home record named by path; a candidate filed; a deliberate absence with its record or its reason. No row ends blank.
- A layer judged absent names the decision that makes it absent.
- A record cited by other records is not counted as a home unless its Problem states the layer's question.

## Risks

- The pass is a discipline and leaves no trace when skipped. Borne by the table being a named plan artefact the dispatcher looks for.
- Four layers can become four pigeonholes; a cross-layer decision gets one home and a cross-reference rather than a forced split.
- One more planning step per round. Accepted against the cost of a layer found after its implementation.
