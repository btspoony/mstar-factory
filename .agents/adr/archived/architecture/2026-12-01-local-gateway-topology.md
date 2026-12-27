# ADR: Local gateway topology

Status: implemented — the Hub now terminates the authenticated event bus and the Rust shell uses header-based token transport; browser token transport remains deferred
Archived: 2026-12-08 — the console and the pet read the bus inside the application's own process, so there is no listener, no bearer and no origin allowlist left to protect
Date: 2026-12-01
Superseded by: implemented/architecture/2026-12-08-single-process-factory-runtime.md
Depends on: proposed/architecture/2026-12-01-factory-sleep-semantics.md, rejected/architecture/2026-12-01-hub-node-runtime-distribution.md

## Problem

The PRD has the Hub reverse-proxy WebSocket to each factory subprocess (`/ws/factories/:factoryId/stage`, `/ws/hub/summary`). That requires a discoverable endpoint per node and ties every window's connection to the node's lifecycle — and under explicit sleep (`proposed/architecture/2026-12-01-factory-sleep-semantics.md`) a sleeping factory is an exited process, so a proxied stream dies on every sleep. After a Hub restart the proxy must find each node again; the PRD writes that discovery as if the node model provided it, and it provides nothing.

Separately, `ws://127.0.0.1:4270` has no authentication definition, and the browser does not supply one: Chrome 142's Local Network Access permission covers "fetch() API, subresource loading, and subframe navigation", but "WebSockets ... connections to the local network are not yet gated on the LNA permission" — any public web page can open a connection to the local gateway. The browser `WebSocket` constructor is `new WebSocket(url)` or `new WebSocket(url, protocols)`; it cannot carry a custom header. Without a decision the factory would ship an open local endpoint before a single feature lands on it.

## Decision

The Hub terminates the event bus. It fans existing bus events out on `/ws/factories/:id/stage` and `/ws/hub/summary` with one per-Hub sequence envelope. No factory node opens a TCP port, and the Hub does not reverse-proxy WebSocket connections to node endpoints.

The Hub binds `127.0.0.1:4270`; an occupied port is a named startup error. Every start generates a random bearer, writes `hub.token` at mode `0600` under the explicit absolute `MSTAR_HUB_STATE_DIR`, and publishes it only after the listener binds. Publication uses a fresh private file renamed over `hub.token`, so a descriptor opened on an older permissive file cannot read the new bearer.

Every mutating HTTP request and both WebSocket upgrades require the bearer. A request that carries an `Origin` must also carry one of the allowlisted origins; an absent `Origin` is a non-browser client (the shell or the CLI) and passes that step. The Rust shell reads the token on its own side and sends `Authorization: Bearer` on HTTP and on the WebSocket upgrade; the webview never receives the token. The CLI reads the same token file and never accepts a token argument. Browser-originated sub-path or first-frame token transport is not implemented in this iteration.

The shell owns one socket task per webview window, bound to a generation and a per-label document epoch. Navigation and native destruction retire the old generation; a stale epoch is refused before work is created. The WebSocket handshake has a five-second bound and surfaces `hub.disconnected` on expiry. There is no automatic reconnect; a user refresh may subscribe again.

## Alternatives considered

- **WebSocket reverse proxy to node endpoints (PRD as written).** Each node listens on a fixed-path Unix socket and the Hub runs a client per factory. Costs: an endpoint registry plus restart discovery in the Hub; a stream that drops whenever a factory sleeps or crashes; and a WS client and a WS server in the Hub instead of one server. Rejected.
- **Expose request–response HTTP from each node and proxy it.** Same discovery problem as the WS proxy, and configuration lives on disk where the Hub can read it directly. Rejected for Hub-served HTTP.
- **Loopback only, no token (the `hc` model).** Leaves the port open to any web page the user visits while Chrome's LNA gap stands. Rejected.
- **Dynamic port as the secret.** A port is scannable, and CSP cannot pin it. Rejected for the fixed port plus a token file.
- **Token in a custom header only.** The shell can set the header, but a future browser client cannot. Header transport is implemented now; browser sub-path/first-frame transport remains a separate deferred decision rather than an unimplemented promise.
- **Hub holds provider credentials and injects them per factory (PRD §5.3).** Makes the gateway a secret broker and any gateway bug a key leak. Rejected by the credential decision in `rejected/architecture/2026-12-01-hub-node-runtime-distribution.md`.

## Consequences

- A leaked `hub.token` controls the local gateway until the Hub restarts. Mode `0600`, fresh-inode rotation, exact Origin checks, raw-byte leak tests, and Rust-only custody reduce exposure; they do not make the token harmless.
- Browser-originated token transport, automatic reconnect, sleep-time cached summaries, and full A-21 node proxy behavior are not implemented. They remain explicit non-goals of this iteration.
- WebSocket backpressure is checked after each write, and close-to-termination is bounded so a silent peer cannot hold shutdown open. A peer that crosses the bound receives no further frame.
- The Hub caches no model-provider key in this boundary. Token leakage is control of the park's local surface, not direct access to provider credentials.
- Actual Tauri navigation/destruction scheduling remains a platform assumption evidenced at the registry boundary. Windows ACL and process behavior are not proven by POSIX mode bits.
