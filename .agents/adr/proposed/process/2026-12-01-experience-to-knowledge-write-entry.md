# ADR: Debugging experience reaches Knowledge documents only through the public write entry, after the owner confirms

Status: proposed — awaiting Mindcore binding changes; the document write entry is proposed in Mindcore and unreleased through the TypeScript binding, so the factory's write path is fixed now and built when gap 4 lands; the writer it defers to is decided by `proposed/architecture/2026-12-08-mindcore-delivery-as-an-nshm.md`, whose Rust facade reaches the Knowledge write path the TypeScript binding does not.
Date: 2026-12-01
Depends on: rejected/architecture/2026-12-01-factory-mindcore-delivery-form.md (who performs the write), proposed/architecture/2026-12-01-factory-as-mindcore-tenant.md (where the document lives)

## Problem

Mindcore's end state forbids the channel the PRD assumes. Mindcore ADR `2026-11-27-dual-store-knowledge-boundary.md:36` rules that no internal conversion exists in either direction and that "no such channel will exist, and no provenance trailer will stand in for an author"; its alternative "An automatic Memory → Knowledge promotion flow" is "Rejected by the owner" (`:54`). Commit trailers are written by the gate and "a client will not be able to set historical or cross-document trailers from its own payload" (`2026-11-27-machine-owned-knowledge-writes.md:42`). The PRD's "distillation promotion channel that writes a Bare Git Spec atomically with a WorkOrder-ID trailer" states a property as if the dependency provided the mechanism; the dependency rejects it.

The same holds for the identifier. Canonical knowledge metadata is a closed list — `canonical_path`, `summary`, `kind`, `tags` (`crates/mindcore-knowledge/docs/grammar.md:94-101`); an unknown key is refused. A tag matches `[a-z0-9][a-z0-9._-]*` and is at most 32 bytes, so `WO-20261130-001` is not a valid tag. `WorkOrder-ID` can be neither a trailer nor a metadata key.

Without a decision the factory either never promotes local debugging experience into section-addressable Knowledge, or builds an external automation that writes documents under a machine identity — exactly what the Mindcore record forbids.

## Proposal

After the owner confirms, the factory submits a canonical-grammar document through the public write entry as an external caller, under the owner's principal. The author is the owner; the factory assembles the content and never the authorship. There is no internal promotion channel, no provenance trailer and no custom commit trailer.

`order_id` goes into `tags`, lower-cased (`wo-20261130-001`); the original `WO-…` text goes in the document body. A single-document write is atomic; multi-document writes are sequenced, not all-or-none (Mindcore ADR `2026-11-27-per-document-versioning.md`).

**The write capability is a Mindcore dependency.** Today the only write the TypeScript binding offers is `knowledgePut`, which reaches the SQLite row writer with "no format validation" (`2026-11-27-machine-owned-knowledge-writes.md:12`, `crates/mindcore-runtime/src/mind.rs:348`, `crates/mindcore-sqlite/src/knowledge.rs:1703`), not the controlled document gate that Mindcore has proposed (`machine-owned-knowledge-writes.md:20-28`; stage S4 of `2026-11-27-full-lifecycle-delivery-and-evaluation.md`), and `port.knowledge.*` is unreleased through the binding (`native-binding.md:19-21`). Until Mindcore lands the document write entry and exposes it to a Node host (gap 4 of `rejected/architecture/2026-12-01-factory-mindcore-delivery-form.md`), nothing is written to `knowledge.git`: `bounded_observation` records stay in SQLite as memory records through `capture` and `review`.

## Alternatives considered

- **Automatic promotion from Memory to Knowledge.** Rejected by Mindcore: "it produces prose no one authored, and any provenance trailer it writes describes a pipeline, not a decision" (`2026-11-27-dual-store-knowledge-boundary.md:54`).
- **Memory only, never promote.** Gives up section-addressable Knowledge and the input to any later L0/L1 review; the factory's accumulated debugging experience never becomes a quotable artifact. Viable, and it is in fact the interim state under this record — but as the permanent answer it loses the one thing a per-factory mind is for.
- **Write documents now through `knowledgePut` as `KnowledgeEntry` rows with the reserved `spec.` prefix.** Rejected: it bypasses the gate (no grammar validation, no section identity, no git history, no attribution), and after Mindcore's activation a `spec.` id held by a legacy row stays a dynamic row forever — a document can never be created under it (`machine-owned-knowledge-writes.md:36`, `:58`).
- **A `WorkOrder-ID` metadata key or commit trailer.** Rejected by Mindcore's grammar and gate: keys are a closed list (`metadata_unknown_key`), trailers are gate-written.

## Acceptance criteria

- A promoted document's author is the owner principal; `knowledge.git` history carries no trailer naming `order_id`.
- The document compiles under the canonical grammar with `tags: [<lower-cased order_id>]`; `metadata_unknown_key` never fires; the original `order_id` appears in the body.
- Every document write is preceded by an owner confirmation recorded in the intent log; the writer reads the intent log, not the agent's relay, to decide that confirmation happened.
- `bounded_observation` records stay in SQLite as memory records until the owner confirms; no document is written before gap 4 lands.
- Discipline: the document writer is one module, and a static check refuses any `knowledgePut` call site whose entry id carries the `spec.` prefix. The "owner-confirmed, gate-written" boundary is not enforced by Mindcore for a Node caller; it is carried by that single writer and that check.

## Risks

- **The document write entry is proposed, not built.** Its shape may move before it lands; the factory's writer sits behind one adapter and moves with it.
- **Human confirmation is a throughput bottleneck.** Mitigation: batch confirmations in the hotline's review use case.
- **The lower-cased tag is not the original `order_id`.** The body and the intent log carry both forms, so a reader can map one to the other.
