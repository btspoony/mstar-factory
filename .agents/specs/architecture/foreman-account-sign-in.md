# Architecture: Foreman account sign-in

## Scope

Covers the factory-owned account sign-in vertical slice: the five-row dsh console profile and plug-in protocol, the Hub's supervised single-attempt bridge, and the desktop sign-in, cancellation and manual retry/re-sign-in lifecycle removed with the native-shell cutover and owned by I-000301. It excludes production Foreman turns, automatic credential-rejection recovery, desktop distribution and live provider/account operations.

The decision record (still `proposed`) is in `.agents/adr/proposed/architecture/2026-12-01-onboarding-foreman-account-sign-in.md`. Managed-runtime installation, home identity and process supervision are specified in `managed-dsh-runtime.md`.

## Current state

> **Superseded desktop custody (I-000293; re-homing owned by I-000301).** The Tauri shell,
> `TokenCell`, `apps/desktop/src/signin.ts`/`main.ts`/`status.ts` and the desktop IPC commands were
> removed with the native-shell cutover. The Hub profile, bridge, routes, event and shutdown
> contracts below remain current. Sign-in re-homing is owned by I-000301; the removed desktop
> bearer custody is not a current contract.

- The `factory-console` profile composes exactly five enabled rows: `credentials`, `authorization`, loopback `webserver`, `deepseek-account` and `factory-console-signin`. It mounts no agent, tool, persistence, sandbox or turn-capable row.
- The factory plug-in reads LF-terminated `start` and `cancel <dshAttemptId>` triggers, calls dsh's `startSignIn`/`cancelSignIn`, and writes each `AccountUpdate` as one JSON line. Partial trailing frames are not dispatched. Unknown input exits 5 after claiming the failure and flushing already-enqueued stdout. Exit codes distinguish success, cancellation, expiry, failure and protocol end.
- The callback listener is loopback-only, accepts only `GET /oauth/callback`, compares `Host` with the registered origin, requires exactly one `state` and `code`, and compares state with `timingSafeEqual`. The PKCE verifier remains inside dsh.
- The Hub owns at most one active attempt. It validates the supplied attempt id, asserts the managed home before side effects, supervises one dsh process tree, relays ordered events and reclaims the tree on every terminal path.
- The Hub pins the approved home descriptor for the service lifetime. A construction-time identity refusal is `HOME_CHANGED`; an unpinned resource-open failure is `LAUNCH_FAILED` and is never retried against a potentially reused device/inode. Listener startup failure releases the pin.
- The sign-in collector retains no raw child output: stdout is counted and parsed through EOF, including decoder flush, while stderr is discarded. Final reclaim state alone gates admission and shutdown; historical survivor evidence affects only the terminal verdict.
- Cancellation is idempotent per attempt. The Hub cancels through the protocol, then escalates to `SIGKILL` after the grace period; `committing` is allowed to finish. Cancellation before the first update aborts the launch directly. The Hub opens only an HTTPS `authorizeUrl`, once per attempt.
- `POST /signin`, `POST /signin/cancel` and `GET /signin` use the existing Origin/bearer gate. `SIGNIN_BUSY` returns the active attempt for adoption. `signin.attempt` is summary-only and carries attempt id, status, display URL, expiry, error code and the closed reason enum.
- Hub shutdown stops the sign-in service after in-flight requests settle and before WebSocket clients close. While the listener is closing, every request answers `503 SHUTTING_DOWN`. A close refused with `HUB_PENDING_LANDINGS` happens before `signin.stop()` and leaves the service available; only a failed `signin.stop()` leaves the service stopped, and a still-serving Hub then answers `GET /signin` with `200 { available: false, reason: "SHUTTING_DOWN", attempt }` so a reload still restores the last attempt. A completed graceful or forced close leaves no sign-in child alive; if final reclaim is unverified, close fails with `SIGNIN_TREE_UNRECLAIMED` and retains the attempt slot until the Hub restarts.

## Invariants

- dsh alone reads and writes the credential store and performs PKCE/callback exchange; the Hub and desktop never import dsh credential packages or open the credential file.
- No token-shaped value enters Hub environment, state, logs, bus frames, desktop TypeScript state or invoked arguments.
- The console profile remains exact-five, loopback-only and no-turn.
- Success requires a `succeeded` update and clean child exit; file presence, `SIGTERM`, forced stdio close or surviving descendants never imply success.
- A stale event or snapshot cannot complete, cancel or replace a newer attempt.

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
- Desktop sign-in re-homing is owned by I-000301; this page keeps the current Hub contracts and does not prescribe desktop bearer custody.
- A change to Hub-side credential custody or the removed desktop token flow updates the ADR when the decision itself changes; routine implementation drift updates this spec without creating a second ADR.
