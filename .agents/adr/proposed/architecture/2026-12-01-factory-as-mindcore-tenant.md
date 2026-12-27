# ADR: One factory, one tenant: the Mindcore physical boundary

Status: proposed — revised for v0.4: `mindcore-nshm` now provides real multi-process Hub and Factory Minds; one factory remains one tenant, with serial Hub convergence and direct upstream access for concurrent `hc` terminals.
Date: 2026-12-01
Related: [Attention Hub and multi-process Mindcore](../../implemented/architecture/2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md), [Mindcore delivery as an nshm](../../implemented/architecture/2026-12-08-mindcore-delivery-as-an-nshm.md), [cross-factory knowledge reference](../feature/2026-12-01-cross-factory-knowledge-reference.md)

## v0.4 Direction Update (2026-12-27)

The physical isolation boundary remains one authoritative Mindcore tenant per Factory. The earlier single-process/single-owner constraint is superseded by the delivered multi-process access model.

- **Desktop Hub and Factory Minds:** `mindcore-nshm` links in-process and opens a Hub Mind under `${dataDir}/hub/mind/` and a Factory Mind under `${dataDir}/factories/<id>/mind/`. Both stay inside the existing `${dataDir}` filesystem grant.
- **Serial Hub convergence:** the Hub owns principal grants/revocations and serial `review`, `absorb`, `ingestStep` and cross-Mind `adopt`. The console exposes candidate review and read-only adoption preview with explicit per-item confirmation.
- **Concurrent `hc` terminals:** upstream pure-Rust `mindcore-mcp` over stdio or `mindcore-cli` opens the same multi-process-safe store directly for least-privilege `recall`, `knowledge_read` and `capture`. Desktop restart does not terminate those terminals' memory access.
- **No socket or daemon:** the access paths introduce zero Unix sockets, zero background daemons and zero local TCP/HTTP ports.
- **Manifest ownership:** `apps/desktop/nsh.json` and `apps/desktop/nsh.lock` own the native dependency version. The tenant path convention and runtime behavior are described here without copying a version literal.

The original per-tenant directory and export analysis remains the lineage. Statements below that describe Mindcore as a future port or an unwired tenant are historical; the v0.4 runtime has the real nshm adapter.

## Problem

In Mindcore's end state both the bare Git Knowledge repository and the SQLite authority database are per tenant, never per Mind. A tenant is the physical isolation and backup boundary; a Mind is a logical row and collection. The PRD's "1 Factory = 1 Mind + `mind/specs.git`" states a per-Mind repository that the dependency does not provide.

Directory copy, backup and cross-factory sharing depend on where the boundary sits. Get it wrong and "copy the directory to migrate" splits one factory's memory across two stores, or two factories share one store and cannot be migrated apart.

The earlier design also assumed one process owned the store. That would block concurrent `hc orche`/`pm` terminals from reading shared project memory unless Factory introduced a socket or daemon. Multi-process-safe embedded access removes that constraint without removing the tenant boundary.

## Proposal

One factory is one tenant containing one primary Factory Mind. `tenant_id = factory_id`; the logical Mind identity remains `mind_id = "factory:<factory_id>"`. The desktop additionally owns a Hub Mind for cross-factory attention and serial convergence.

The Factory Mind directory is `${dataDir}/factories/<factory_id>/mind/tenants/<factory_id>/{authority.sqlite3, knowledge.git}` with the normal WAL/SHM siblings while open. The binding opens the SQLite file by path, and the knowledge layer creates the bare repository when the first document lands. The Hub Mind uses the corresponding `${dataDir}/hub/mind/` root.

**Export happens only after the factory is dormant and checkpointed.** In the single-process application, sleep drains turns, closes external Harness sessions with reclamation proof, checkpoints and marks the factory `sleeping`; it does not exit the shared shell. An export command must observe that runtime state, no active cells, no open Factory brain session and a checkpoint receipt. It must not infer dormancy from process exit, the Pet, the screen or an agent's relay.

**One writer per file.** Mindcore's store layer provides multi-process coordination, but Factory still refuses two tenant directories that resolve to the same canonical path or `(device, inode)`. The Hub is the serial administrator for principal and convergence operations; concurrent terminal callers use least-privilege recall/read/capture rather than administrator writes.

**Model reasoning stays external.** Mindcore's host-supplied `Reasoner` routes through `agents-hub`; Mindcore opens no direct Harness child and reads no provider credential. A memory outage degrades recall/capture, not orders, gates or approvals.

**Revision compatibility is explicit.** A store carries its applied schema revisions. Export/open refuses an unknown newer store rather than dropping memory to make an upgrade work; the dependency and lock manifests own the nshm revision.

## Alternatives considered

- **Many factories share one tenant, one Mind each.** Cross-factory reference is cheap, but directory-level isolation and "copy the directory to migrate" are lost, and every factory shares one authority database. Rejected.
- **One bare repository per Mind.** Mindcore's own record rejects it because objects are no longer shared and shared Knowledge would be copied into every Mind. Not a Factory choice.
- **Export while running.** WAL siblings are live and the stores have no joint consistency point. Rejected; export requires observed dormancy and checkpoint evidence.
- **A Factory-owned socket or daemon for terminal access.** Would keep one process as the only store caller. Rejected because upstream multi-process-safe embedded access already provides the required coordination without another lifecycle or listener.
- **Let concurrent terminals perform administrator convergence.** Avoids a Hub round trip. Rejected because principal, review/absorb and cross-Mind adoption require serial authority and provenance; terminals keep least-privilege recall/read/capture.
- **Keep Mindcore as the Factory business store.** One store to operate. Rejected because memory migrations would become production-line migrations and Mindcore has no order/gate/approval semantics.

## Acceptance criteria

- Copying a dormant factory's Mind directory to another machine with a compatible nshm opens it without a version mismatch or memory loss.
- Two factories never open the same canonical authority file; a second path resolving to the first's path or `(device, inode)` is refused.
- The Hub Mind and each Factory Mind use separate roots under `${dataDir}` and survive application restart with their records intact.
- Export is refused unless the factory is observed `sleeping`, has no active cells, no open Factory brain session and a checkpoint receipt.
- Concurrent `hc` terminals can recall/read/capture through upstream stdio/CLI access while the desktop restarts, with zero socket, daemon or TCP listener.
- Principal changes, review/absorb, ingestion and adoption remain serial Hub operations; terminal callers receive no administrator grant.
- Cross-factory adoption shows a read-only preview and writes only after explicit owner confirmation, preserving source provenance.
- Mindcore reasoning routes through `agents-hub`, spawns no direct Harness child and reads no provider credential.
- A Mindcore failure leaves order, gate and approval operations working.

## Risks

- SQLite and Knowledge writes have no joint transaction. A crash between them can leave facts and documents inconsistent. Owner-confirmed, gate-written documents and re-reading both stores bound the recovery window.
- Migration needs a compatible nshm revision. Export/open refuse mismatches rather than silently downgrading or dropping memory.
- Multi-process coordination is only as correct as the upstream store and caller grants. The Hub keeps administrator operations serial, and terminals use least-privilege capabilities.
- A live copy is not a valid export. The dormancy/checkpoint gate is a Factory discipline carried by observed state and command refusal, not by a filesystem guarantee.
- Cross-factory copies can go stale. Adoption anchors show source and revision, and re-adoption remains explicit.
- A Hub outage can pause administrator convergence even while terminal recall continues. That is preferable to giving every terminal serial write authority.
