# ADR: Factory process lifecycle when the Hub crashes

Status: rejected — a factory node is a task inside the application's process, so it cannot outlive the Hub and there is nothing to reconnect, fence or re-adopt; the standalone mode this record defines has no Hub-less process left to run in
Date: 2026-12-01
Superseded by: proposed/architecture/2026-12-08-single-process-factory-runtime.md
Depends on: proposed/architecture/2026-12-01-slot-and-port-lease-carrier.md, proposed/architecture/2026-12-01-factory-sleep-semantics.md

## Problem

The PRD's iron rule (§2.1) is that a single `mstar-factory-node --dir …` must run on its own, so a node has to be able to outlive the Hub. A surviving node, though, still holds slots and port slices, and a restarted Hub that has forgotten them grants the same resources twice. The standalone promise has the mirror problem: with no arbiter there is nothing to allocate a port slice, count a slot or register a repository, so the PRD's own CLI form is untestable as written. The PRD states "keep-alive" as a Hub property (§1.2) but defines neither what the Hub keeps alive nor what a node does when the Hub is gone — a property written as if the process model provided it.

Two facts make this harder than "node survives". A restarted Hub cannot trust a node's word about what it holds: deterministic state comes only from a protocol or a process exit code, never from a relay. And nothing in Node, git or the OS refuses a stale holder's side effects — fencing is the factory's own discipline.

## Proposal

**Survive.** Nodes start with `detached: true`, each in its own process group and session; the Hub's exit takes no node with it. A factory sleeps only on explicit request after drain → checkpoint → exit (`proposed/architecture/2026-12-01-factory-sleep-semantics.md`), so a live node always has at least one active cell or one standing subscription worth keeping.

**Stop dispatching, keep running.** When lease renewal fails — the IPC channel to the Hub is gone and a reconnect to the fixed-path socket has not succeeded — the node stops dispatching new cells. New work orders queue with reason `waiting_hub`. Running cells finish under their own `max_cell_minutes` timeout; the node does not kill them, because their processes are not the Hub's.

**Reconnect with fencing.** On Hub restart the node reconnects over its fixed-path Unix socket and presents `{factory_id, pid, leases: [{lease_id, epoch}]}`. The Hub reads `hub-state.sqlite` (`proposed/architecture/2026-12-01-slot-and-port-lease-carrier.md`), keeps every lease whose pid is alive and whose epoch matches, lets the rest expire by TTL, and answers with the surviving set. From then on each grant carries a new, strictly higher epoch. Before any side effect a lease protects — binding a port, creating a worktree, starting a cell process — the node checks its epoch against the one the Hub last confirmed and refuses the action on mismatch; the refusal is logged with both epochs.

**Standalone mode.** `mstar-factory-node --dir <factory>` with no Hub reachable after one bounded reconnect attempt runs unmanaged:

- *Port slice* — the factory's default slice from `factory.toml` is used; each port is probed before bind and the actually bound port is written back as the preview URL, exactly as under a Hub.
- *Slots* — no global cap applies; the node honours only its own `max_local_concurrent_cells` and treats it as the whole machine.
- *Mount registration* — no registry exists; the repository is treated as this node's alone. Branch namespace and worktree lock still apply (`proposed/architecture/2026-12-01-repo-mount-exclusivity.md`), since neither needs a Hub.
- Every grant in this mode writes a `unmanaged` log line naming the resource, so no reader mistakes the run for an arbitrated one.

A node that later reaches a Hub re-registers through the same reconnect path; its standalone grants enter the lease table at the current epoch.

## Alternatives considered

- **Node and Hub share a process group and die together; the Hub restarts everything and runs intent reconciliation.** Simplest: no reconnect, no fencing, one process tree. It gives up the iron rule and with it the multi-factory fault isolation the rule is the fallback for. Rejected — the user kept the rule as a hard constraint.
- **Re-adopt by pid alone.** A recycled pid makes a dead lease look alive and hands a new process the old one's slots. The epoch costs one integer per lease and removes the case. Rejected.
- **Standalone mode refuses to start without a Hub.** Keeps arbitration exact and removes the degrade path entirely, but makes `--dir` useless for debugging one factory and reintroduces the Hub as a single point. Rejected.
- **Standalone mode treats ports and slots as unbounded.** Would let a debugging session starve the machine and collide with a Hub-managed park on the same ports. Rejected for the default slice plus probe and the factory's own cap.

## Acceptance criteria

- Kill the Hub: running cells finish, no new cell is dispatched once renewal has failed and none at all after the lease TTL; restart the Hub: the node is re-adopted with its leases intact and no slot or port is granted twice.
- A node started with `--dir` and no Hub binds its default slice (probe plus post-bind check) and logs `unmanaged` on every grant.
- A side effect attempted with a stale epoch is refused by the node's own provisioner, and the refusal line records both epochs. *(Discipline: fencing — no dependency enforces it; the node's provisioner is the carrier.)*
- The Hub's recovery decision reads only the lease table and process liveness by pid: the test suite includes a node that reports a lease the table does not hold and shows the Hub ignoring it.
- A node that reconnects after a standalone period appears in `hub-state.sqlite` with its prior grants at the current epoch.

## Risks

- Surviving nodes with stale leases hold resources for up to the TTL; the TTL is a `hub.toml` constant and the fencing above bounds what a stale holder can do with them.
- Reconnect and fencing are extra code in every node; the fixed socket path must be unlinked before rebind or the node cannot reconnect at all.
- Two standalone nodes mounting the same repository get no cross-warning about overlapping paths; the namespace and worktree lock prevent structural collisions, not semantic ones.
- A node cut off from the Hub keeps running cells alive with no supervisor beyond `max_cell_minutes`; that is the price of the survival rule.
