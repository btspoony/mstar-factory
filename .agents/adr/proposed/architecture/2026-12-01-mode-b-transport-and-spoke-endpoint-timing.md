# ADR: Mode B transport and the factory SPOKE endpoint are deferred until `mstar-orchestrator` has a named consumer

Status: proposed — awaiting a named consumer; `remote_connect_url` leaves `factory.toml` now, and the endpoint is built only when `mstar-orchestrator` enters Prepare with one; the `factory has no Rust` premise it leans on is reversed by `proposed/architecture/2026-12-08-mindcore-delivery-as-an-nshm.md`, and what replaces it is that record's one-adapter boundary: the endpoint's host is a Mindcore serving host, and the factory holds no SPOKE client while the endpoint is deferred
Date: 2026-12-01
Depends on: proposed/architecture/2026-12-08-mindcore-delivery-as-an-nshm.md

## Problem

Mindcore's end state has no HTTP or WebSocket surface: "An HTTP API is not a delivery form" (Mindcore ADR `2026-11-25-three-delivery-forms.md:26`), "No HTTP surface exists" (`docs/serving.md:23`). The sidecar daemon serves over a Unix socket bound `0600` with a 4-byte big-endian length frame capped at 16 MiB (`docs/serving.md:78`, `:94-95`), and it composes `MindProviders::default()` (`crates/mindcore-daemon/src/serve.rs:1000`), so `tools.mindcore.deliberate` answers `reasoner_unavailable` (`docs/serving.md:113`). The SPOKE TypeScript client `@42ch/spoke-connect` speaks WebSocket or libp2p. The PRD's `remote_connect_url = "ws://127.0.0.1:4290/spoke"` is none of these — a property stated as if the dependency provided the mechanism.

Phase 2 exit criterion 3 — "expose a standard SPOKE Connect factory-node endpoint" for `mstar-orchestrator` — has no host to live in. Serving is Rust — `MindcoreServe::surface`, `ServeFaces`, a `RemoteIdentity` seed, an allowlist, peer keys and `connect_responder` on a multi-thread runtime (`docs/serving.md:139-186`) — and the factory is Rust too (`proposed/architecture/2026-12-08-mindcore-delivery-as-an-nshm.md`), so its language excludes nothing here any more. What still bounds it is that record's boundary: the application links one Mindcore adapter and imports no other Mindcore crate, so it will not assemble a serving host. The client of the endpoint is the reading peer, not the factory. Meanwhile `mstar-orchestrator` has no locked design and no timeline.

Without a decision Phase 2 either builds an endpoint nobody calls, or discovers at integration time that the transports do not interoperate.

## Proposal

Mode B and the factory SPOKE endpoint are deferred until `mstar-orchestrator` has a named consumer — a Prepare-phase plan that says which factory Mind it reads and over which SPOKE client. Until then every factory uses the embedded form only.

`remote_connect_url` leaves the `factory.toml` schema now; a factory config that carries the key is refused at validation. The PRD's §3 table header, "the external interface is 100% consistent with the SPOKE contract", is rewritten to "shared authorization rule and storage kernel; API surface differs by delivery form" — Mindcore states that what the three forms share is one admission rule and one kernel, not one API (`three-delivery-forms.md:22`; `README.md:45-47`).

**If the endpoint returns, its shape is fixed now.** The address is a libp2p multiaddr or `unix://<socket_path>`, never `ws://` or `http://`. Its host is a Mindcore serving host, never a JavaScript host and never factory code: the `mindcore-daemon` binary for `unix://`, or a Mindcore-delivered host that assembles `connect_responder` for a libp2p multiaddr (`docs/serving.md:163-171`). Which of the two is dictated by the named consumer's SPOKE client transport, not chosen by the factory. **For the libp2p shape the builder is Mindcore's:** the factory will not assemble it, because its one Mindcore adapter imports no serving crate, so a consumer that needs libp2p makes "a serving host that assembles `connect_responder`" a dependency filed against Mindcore at that time. Until one ships, the only shape available is `unix://` through `mindcore-daemon`, and only to a consumer that brings its own `UnixSocketTransport` client — `@42ch/spoke-connect` speaks WebSocket or libp2p, so a consumer carrying it cannot dial that shape. The daemon's missing providers are not a blocker for the factory on that path: the factory needs the endpoint to be read by a peer, not to deliberate.

## Alternatives considered

- **Build a libp2p `ConnectResponder` now.** Interoperates with `@42ch/spoke-connect` and the orchestrator, one endpoint for Phase 2 items 2 and 3. Lost because there is no consumer to verify against, because wire compatibility between the npm client and the pinned `spoke-connect 0.19.1` crate is unverified, and because it would build an endpoint before the consumer that would call it exists.
- **A Rust dialer to the daemon over `UnixSocketTransport`.** Reuses the daemon, and factory Rust is no longer excluded by language. Lost because it makes the factory a SPOKE client: this record decides the endpoint's host, and the client of that endpoint is the named consumer — which is also why `spoke-connect` and `UnixSocketTransport` stay out of factory code until the trigger.
- **Keep `ws://` and stand up an HTTP/WebSocket bridge in the factory.** Rejected: Mindcore rejects an HTTP API as a second operation surface with its own request types and admission (`three-delivery-forms.md:43`); a bridge is exactly that surface, moved into the factory.
- **Drop mode B permanently.** Viable, and simpler. Not chosen because `mstar-orchestrator` is a named sister product whose need to bring factory Minds under its management is real but unscheduled; deferral keeps the option at the cost of one config key removed now.

## Acceptance criteria

- The `factory.toml` schema has no `remote_connect_url`; a config carrying it is refused at validation, not ignored.
- The PRD §3 table header reads "shared authorization rule and storage kernel; API surface differs by delivery form".
- No factory code path opens a SPOKE Connect listener or dials a `mindcore-daemon` socket before the named-consumer trigger is met; a static check for `connect_responder`, `UnixSocketTransport` and `spoke-connect` in factory code finds nothing.
- If and when the endpoint is built: its address is a libp2p multiaddr or `unix://<path>`; a value with scheme `ws://` or `http://` is refused at validation; the host is a Mindcore serving host, not factory code; and a libp2p endpoint is built only once Mindcore delivers a host that assembles `connect_responder`; until then the only shape available is `unix://` through `mindcore-daemon`, and only for a consumer that brings a `UnixSocketTransport` client.
- Discipline: "deferred" is not enforced by any dependency; it is carried by the schema refusal and the static check above.

## Risks

- **Phase 2 exit criterion 3 stays unmet on paper.** The PRD §8 must be rewritten to say "deferred until a named consumer", not merely left in place.
- **The returning host is a new cost, and for libp2p it has no builder yet.** The host is a Mindcore serving host: serving is a separate surface the nshm does not export, so hosting it inside the application would mean importing Mindcore crates the one-adapter boundary forbids. `mindcore-daemon` covers `unix://`; a libp2p host is a Mindcore deliverable this record asks for and does not assign to the factory.
- **The factory holds no SPOKE client while the endpoint is deferred.** The client of the endpoint is the named consumer. The static check in the acceptance criteria keeps `connect_responder`, `UnixSocketTransport` and `spoke-connect` out of factory code only until the trigger, so it does not decide whether the factory ever becomes a SPOKE client; that question belongs to the plan that names the consumer, and this record decides the endpoint's host and the deferral.
- **Choosing the transport early risks wire incompatibility** between `@42ch/spoke-connect` and the pinned crate; deferral moves that verification to when a consumer can run it.
