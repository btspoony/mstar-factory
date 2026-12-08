# Architecture: Foreman account sign-in

## Scope

Covers the factory-owned account sign-in vertical slice: the five-row dsh console profile and plug-in protocol, the Hub's supervised single-attempt bridge, and the desktop sign-in, cancellation and manual retry/re-sign-in lifecycle removed with the native-shell cutover and owned by I-000301. It excludes production Foreman turns, automatic credential-rejection recovery, desktop distribution and live provider/account operations.

The decision record (still `proposed`) is in `.agents/adr/proposed/architecture/2026-12-01-onboarding-foreman-account-sign-in.md`. Managed-runtime installation, home identity and process supervision are specified in `managed-dsh-runtime.md`.

## Current state

> **Superseded desktop custody (I-000293; re-homing owned by I-000301).** The Tauri shell,
> `TokenCell`, `apps/desktop/src/signin.ts`/`main.ts`/`status.ts` and the desktop IPC commands were
> removed with the native-shell cutover. The Hub profile, bridge, routes, event and shutdown
> contracts below remain current; desktop sign-in and token custody return with I-000301.

- The `factory-console` profile composes exactly five enabled rows: `credentials`, `authorization`, loopback `webserver`, `deepseek-account` and `factory-console-signin`. It mounts no agent, tool, persistence, sandbox or turn-capable row.
- The factory plug-in reads LF-terminated `start` and `cancel <dshAttemptId>` triggers, calls dsh's `startSignIn`/`cancelSignIn`, and writes each `AccountUpdate` as one JSON line. Partial trailing frames are not dispatched. Unknown input exits 5 after claiming the failure and flushing already-enqueued stdout. Exit codes distinguish success, cancellation, expiry, failure and protocol end.
- The callback listener is loopback-only, accepts only `GET /oauth/callback`, compares `Host` with the registered origin, requires exactly one `state` and `code`, and compares state with `timingSafeEqual`. The PKCE verifier remains inside dsh.
- The Hub owns at most one active attempt. The desktop mints the attempt id; the Hub validates it, asserts the managed home before side effects, supervises one dsh process tree, relays ordered events and reclaims the tree on every terminal path.
- The Hub pins the approved home descriptor for the service lifetime. A construction-time identity refusal is `HOME_CHANGED`; an unpinned resource-open failure is `LAUNCH_FAILED` and is never retried against a potentially reused device/inode. Listener startup failure releases the pin.
- The sign-in collector retains no raw child output: stdout is counted and parsed through EOF, including decoder flush, while stderr is discarded. Final reclaim state alone gates admission and shutdown; historical survivor evidence affects only the terminal verdict.
- Cancellation is idempotent per attempt. The Hub cancels through the protocol, then escalates to `SIGKILL` after the grace period; `committing` is allowed to finish. Cancellation before the first update aborts the launch directly. The Hub opens only an HTTPS `authorizeUrl`, once per attempt, and the desktop never opens a URL.
- `POST /signin`, `POST /signin/cancel` and `GET /signin` use the existing Origin/bearer gate. `SIGNIN_BUSY` returns the active attempt for adoption. `signin.attempt` is summary-only and carries attempt id, status, display URL, expiry, error code and the closed reason enum.
- Rust owns the Hub bearer in `TokenCell`; `hub.rs` is the only request path that attaches it. The three sign-in commands take no token, credential path or URL. Rust projects and validates response fields before they cross IPC.
- The desktop card reduces `signin.attempt` events, ignores foreign ids and lower-rank same-attempt transitions, buffers foreign events during busy adoption, and permits retry from every terminal state. `authorizeUrl` is display-only text.
- Start ownership is explicit: a requested id is pending until the Hub confirms the started or adopted attempt. Cancel intent belongs to that start request, targets only the confirmed active attempt, coalesces repeats for the in-flight target and retains one current deferred target.
- Refresh is fenced while a manual start is unresolved. Restore requires a live subscription generation; readiness means the WebSocket is attached, not merely that the invoke returned. Restore flights and event buffers are generation-owned, so a replaced stream cannot replay stale events over the replacement snapshot.
- Window close and app exit cancel the live recorded attempt under one five-second deadline covering flight acquisition, start settlement, reconciliation and cancellation. Timeout clears the shutdown decision so the hook's own close/exit does not restart the wait. Unreachable Hub or expired wait still closes; dsh expiry and the Hub deadline are the backstop.
- Hub shutdown stops the sign-in service after in-flight requests settle and before WebSocket clients close. While the listener is closing, every request answers `503 SHUTTING_DOWN`. A close refused with `HUB_PENDING_LANDINGS` happens before `signin.stop()` and leaves the service available; only a failed `signin.stop()` leaves the service stopped, and a still-serving Hub then answers `GET /signin` with `200 { available: false, reason: "SHUTTING_DOWN", attempt }` so a reload still restores the last attempt. A completed graceful or forced close leaves no sign-in child alive; if final reclaim is unverified, close fails with `SIGNIN_TREE_UNRECLAIMED` and retains the attempt slot until the Hub restarts.

## Invariants

- dsh alone reads and writes the credential store and performs PKCE/callback exchange; the Hub and desktop never import dsh credential packages or open the credential file.
- No token-shaped value enters Hub environment, state, logs, bus frames, desktop TypeScript state or invoked arguments.
- The console profile remains exact-five, loopback-only and no-turn.
- Success requires a `succeeded` update and clean child exit; file presence, `SIGTERM`, forced stdio close or surviving descendants never imply success.
- A stale event or snapshot cannot complete, cancel or replace a newer attempt.
- Closing the desktop cancels rather than detaches from the live recorded attempt, subject to the explicit timeout/backstop rule.
- A successful subscription invoke means the WebSocket is attached — attachment readiness — but not that it stays live for the restore; a snapshot is authoritative only with a live generation and generation-scoped event handoff.
- IPC responses contain only contract fields with valid scalar/enum types.

## Where it lives

- `packages/hub/src/dsh/profiles/factory-console-signin/`
- `packages/hub/src/dsh/materialize-console.mjs`, `snapshot.ts`, `process.ts`, `guard.ts`
- `packages/hub/src/signin.ts`, `server.ts`, `serve.ts`, `bus.ts`, `ws.ts`
- removed by I-000293 (desktop sign-in and IPC); re-homing stays with I-000301
- `.agents/knowledge/architecture-patterns/foreman-console-signin-profile.md`
- `.agents/knowledge/architecture-patterns/hub-signin-bridge-lifecycle.md`
- `.agents/knowledge/architecture-patterns/desktop-signin-lifecycle-handoff.md`

## Change obligations

- A protocol, callback, profile-row or exit-code change updates this spec and the plug-in/profile knowledge in the same change.
- A managed-home identity, assertion, spawn, collection, cancellation, opener, event or shutdown change updates this spec and the Hub bridge knowledge in the same change.
- A desktop sign-in, IPC or token-custody change is owned by I-000301; this page keeps only the current Hub contracts.
- A change to Hub-side credential custody or the removed desktop token flow updates the ADR when the decision itself changes; routine implementation drift updates this spec without creating a second ADR.
