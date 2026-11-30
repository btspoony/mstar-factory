# ADR: Local gateway topology

Status: proposed — the Hub-terminated bus and the token boundary are decided; no gateway exists, and the browser-client token transport is proven only when the pet shell first connects
Date: 2026-12-01
Depends on: proposed/architecture/2026-12-01-factory-sleep-semantics.md, proposed/architecture/2026-12-01-hub-node-runtime-distribution.md

## Problem

The PRD has the Hub reverse-proxy WebSocket to each factory subprocess (`/ws/factories/:factoryId/stage`, `/ws/hub/summary`). That requires a discoverable endpoint per node and ties every window's connection to the node's lifecycle — and under explicit sleep (`proposed/architecture/2026-12-01-factory-sleep-semantics.md`) a sleeping factory is an exited process, so a proxied stream dies on every sleep. After a Hub restart the proxy must find each node again; the PRD writes that discovery as if the node model provided it, and it provides nothing.

Separately, `ws://127.0.0.1:4270` has no authentication definition, and the browser does not supply one: Chrome 142's Local Network Access permission covers "fetch() API, subresource loading, and subframe navigation", but "WebSockets ... connections to the local network are not yet gated on the LNA permission" — any public web page can open a connection to the local gateway. The browser `WebSocket` constructor is `new WebSocket(url)` or `new WebSocket(url, protocols)`; it cannot carry a custom header. And the PRD puts "shared model-provider credentials" at the Hub (§5.3), so as written the one unauthenticated port on the machine fronts the one process holding every model key.

Without a decision Phase 0 ships an open local endpoint before a single feature lands on it. The token and the origin check are the factory's discipline: `127.0.0.0/8` is "Potentially Trustworthy" per the W3C Secure Contexts spec, so neither the OS nor the browser draws this boundary for us.

## Proposal

**The Hub terminates the event bus.** Nodes push stage events over IPC; the Hub fans them out on `/ws/factories/:id/stage` and `/ws/hub/summary`. Request–response HTTP is served by the Hub: configuration from disk (`hub.toml`, `factory.toml`), runtime data forwarded over IPC to a running node or served from the Hub's last cached summary for a sleeping one. A sleeping factory's stage stream stays open and serves its last cached summary.

**No reverse proxy.** No node process opens a TCP port. The only node-side listener is the fixed-path Unix socket used for Hub reconnect (`proposed/architecture/2026-12-01-node-lifecycle-without-hub.md`), which no browser can reach.

**Trust boundary.** The Hub binds `127.0.0.1:4270`; the port is fixed because CSP and configuration must know it in advance, and an occupied port is a named startup error, never a silent move. At every start the Hub generates a random token and writes it to `hub.token` with mode `0600`. Every WebSocket upgrade checks an `Origin` allowlist and the token; every mutating HTTP request requires the token.

**Token transport.** The desktop shell (`proposed/architecture/2026-12-01-pet-shell-technology.md`) reads `hub.token` on its Rust side and sends `Authorization` on HTTP and the token as the WebSocket subprotocol; the webview never sees the file. A browser-originated client that cannot set headers passes the token in the WebSocket URL sub-path or in the first frame, before any subscription; the Hub accepts both and sends nothing on a connection until the token has arrived. A token in a URL is a log line, so the Hub's access log redacts that path segment.

**No model keys behind the gateway.** The Hub holds no model-provider key (`proposed/architecture/2026-12-01-hub-node-runtime-distribution.md`): each CLI host manages its own credentials, and the foreman brain's credential source is dsh's `dsh account`. The only credential-adjacent data the gateway can read or write is the host-routing table — keyed `(factory_id, role)` with role ∈ {`foreman`, `prototyper`, `leader`} — which names hosts and never keys. The gateway is therefore not a path to a model key even when its token leaks: what leaks is the park's control surface, not its secrets.

## Alternatives considered

- **WebSocket reverse proxy to node endpoints (PRD as written).** Each node listens on a fixed-path Unix socket and the Hub runs a client per factory. Costs: an endpoint registry plus restart discovery in the Hub; a stream that drops whenever a factory sleeps or crashes; and a WS client and a WS server in the Hub instead of one server. Rejected.
- **Expose request–response HTTP from each node and proxy it.** Same discovery problem as the WS proxy, and configuration lives on disk where the Hub can read it directly. Rejected for Hub-served HTTP.
- **Loopback only, no token (the `hc` model).** Leaves the port open to any web page the user visits while Chrome's LNA gap stands. Rejected.
- **Dynamic port as the secret.** A port is scannable, and CSP cannot pin it. Rejected for the fixed port plus a token file.
- **Token in a custom header only.** The browser `WebSocket` constructor cannot set one, so the pet window could never connect. Rejected for the split: header for the shell, sub-path or first frame for browser-originated clients.
- **Hub holds provider credentials and injects them per factory (PRD §5.3).** Makes the gateway a secret broker and any gateway bug a key leak. Rejected by the credential decision in `proposed/architecture/2026-12-01-hub-node-runtime-distribution.md`.

## Acceptance criteria

- A sleeping factory's stage stream stays open and serves the last cached summary (with `proposed/architecture/2026-12-01-factory-sleep-semantics.md`).
- A WebSocket upgrade from a non-allowlisted `Origin`, or without the token, is refused before any frame is sent; a mutating HTTP request without the token is refused.
- No node process opens a TCP port: `lsof -iTCP -sTCP:LISTEN` on a running park lists only the Hub's 4270.
- `hub.token` is created with mode `0600` and regenerated at every Hub start; the Hub's access log never contains the token.
- No route, message schema or on-disk file owned by the Hub carries a provider-key field: the Hub's HTTP route schema and WebSocket message schema contain the strings `key`, `secret` and `api_key` nowhere except the gateway's own `hub.token`. *(Discipline: credential isolation — no dependency keeps keys out of the Hub; the Hub's spawn path and its schemas do.)*
- The host-routing table is keyed `(factory_id, role)` with role ∈ {`foreman`, `prototyper`, `leader`}, readable and writable through the Hub's config route, and the spawn-argument log shows host names passed to nodes and no key value.
- Port 4270 occupied → the Hub exits non-zero with a named error.

## Risks

- Browser-originated clients carry the token in the URL or the first frame, where page scripts can read it; the design assumes the desktop shell is the client and treats any browser client as a development convenience behind the same token.
- The browser LNA gap may close or widen; Safari and Firefox policy on local WebSocket is not evidenced. The token is the real boundary, not the browser.
- Terminating the bus in the Hub means the Hub caches summaries; memory grows with factories × retained events, bounded by a ring buffer whose size is a `hub.toml` constant.
- A leaked `hub.token` is control of the park's windows — not of model keys, because none are there — and is revoked only by restarting the Hub.
- Windows has no Unix sockets in Node's `net` model: the node-side reconnect listener becomes a named pipe there (`proposed/architecture/2026-12-01-node-lifecycle-without-hub.md`).
