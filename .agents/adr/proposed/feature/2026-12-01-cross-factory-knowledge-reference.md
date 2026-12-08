# ADR: Cross-factory read-only knowledge reference uses `knowledge.adopt` copy semantics

Status: proposed — awaiting a named consumer; no Phase 2 user story yet names who reads another factory's Knowledge, and scheduling waits for one
Date: 2026-12-01
Depends on: proposed/architecture/2026-12-01-factory-as-mindcore-tenant.md (the tenant boundary this crosses), proposed/architecture/2026-12-01-mode-b-transport-and-spoke-endpoint-timing.md (the transport a cross-process read would need)

## Problem

In Mindcore, shared Knowledge is tenant-scoped and "no cross-tenant read will be implicit" (Mindcore ADR `2026-11-27-dual-store-knowledge-boundary.md:64`); an unadmitted caller receives the same not-found answer as for an absent document (`:84`). The grant vocabulary has no "Read-Only Grant" composite — a grant is a set of capabilities, and the `create` default set is one row with seven names (Mindcore ADR `2026-11-25-create-default-grant-set.md:16-18`).

The PRD's Phase 2 exit criterion 2 promises "controlled cross-factory read-only knowledge reference (SPOKE Read-Only Grant)" with no mechanism, stating a property as if the dependency provided it; the dependency provides neither an implicit cross-tenant read nor a composite read-only grant. Without a decision the feature is built as an implicit cross-tenant read — the exact thing Mindcore forbids — or dropped silently.

One substrate fact narrows the options: `knowledge.adopt` is served only where a host configures an adoption source (`docs/serving.md:105`, capability `spoke-knowledge-adoption`), it needs one live grant in the adopting Mind's space covering both `knowledge_write` and `knowledge_read` (`docs/migrating-from-tools-adopt.md:39-41`), and the nshm contract's construction surface takes only `storePath`, `callerId` and `journalDir`, so it configures no adoption source (`proposed/architecture/2026-12-08-mindcore-delivery-as-an-nshm.md`).

## Proposal

A cross-factory reference is a copy: the consuming factory adopts the document from a dedicated shared source collection through `knowledge.adopt`. The adopted copy carries an adoption anchor naming the source collection and revision, so a reader can trace where it came from.

The copy does not follow its source. When the source document gains a version, the adopted copy stays at the revision it was taken from until someone adopts again; re-adoption is an explicit command with an intent-log record, never an automatic job.

Scheduling follows demand: no implementation until a named consumer exists — a concrete Phase 2 user story that says which factory reads which other factory's Knowledge and why. Until then the feature is not on any plan.

## Alternatives considered

- **The publisher writes into the consumer tenant's `shared` area.** A true reference with one history, and it is how shared Knowledge is meant to work inside a tenant (`2026-11-27-dual-store-knowledge-boundary.md:41`). Lost because the publisher needs a write grant on the consumer's collection, so every consuming factory couples its tenant's `shared` area to a foreign writer, and the directory-level isolation of `proposed/architecture/2026-12-01-factory-as-mindcore-tenant.md` is weakened one grant at a time.
- **An implicit cross-tenant read.** Forbidden by Mindcore's record; not viable.
- **Phase 2 ships no cross-factory reference.** Genuinely viable, and it is what happens if no consumer is named. It lost only because the PRD names the capability as a Phase 2 exit criterion and this record has to say what shape it takes when it is built.

## Acceptance criteria

- No factory reads another tenant's `knowledge.git` without either an adoption record in its own tenant or an explicit grant in the target tenant; a static check finds no code path that opens a `knowledge.git` outside the factory's own `mind/tenants/<factory_id>/`.
- An adopted document records its source tenant, collection and revision in its adoption anchor.
- Revoking the source grant does not break already-adopted copies.
- No code path re-adopts or follows a source update without an explicit command; the command writes an intent-log record before it writes to `knowledge.git`.
- Discipline: "copy, never follow" is not enforced by Mindcore (an operator can adopt as often as they like); it is carried by the explicit-command rule and the intent log, not by the store.

## Risks

- **Copies go stale.** A consumer may act on a revision the source has superseded. Mitigation: the factory console surfaces the adoption anchor's source revision and age.
- **No substrate yet.** `knowledge.adopt` is served only where a host configures an adoption source (`docs/serving.md:105`, capability `spoke-knowledge-adoption`), and it needs one live grant in the adopting Mind's space covering both `knowledge_write` and `knowledge_read`; the Mindcore stages it depends on are proposed (`2026-11-27-full-lifecycle-delivery-and-evaluation.md`, S4 and S5). The nshm contract names the `knowledge.adopt` export (`proposed/architecture/2026-12-08-mindcore-delivery-as-an-nshm.md`), but its construction surface takes only `storePath`, `callerId` and `journalDir`, so the adoption source and that grant are not expressed there. When the consumer is named, the dependency is the export plus those two, and the gap is filed against the nshm contract rather than against the rejected delivery form.
- **Scheduling on demand means the feature may never ship.** Accepted: an endpoint and an adoption path with nobody to verify against cannot be accepted anyway.
