---
module: packages/hub/src/dsh
date: 2026-12-04
problem_type: architecture_pattern
category: architecture-patterns
severity: high
applies_when:
  - a factory-owned profile plug-in drives a pinned provider service and reports the outcome on a process stream
  - a supervisor branches on a child's stdout lines and exit code instead of on a library result
  - a replaced fixture file must reach homes the guard already approved
  - a test must prove behaviour against the real pinned packages without a launcher, live account or network
plan_id: 15-a27-signin-profile-protocol
tags:
  - dsh
  - console-profile
  - sign-in
  - stdout-protocol
  - exit-codes
  - fixture-upgrade
  - pinned-composition
related_components:
  - packages/hub/src/dsh/profiles/factory-console-signin/index.js
  - packages/hub/src/dsh/profiles/factory-console-signin/package.json
  - packages/hub/src/dsh/materialize-console.mjs
  - packages/hub/src/dsh/contract.ts
  - packages/hub/src/dsh/signin-plugin.test.ts
  - packages/hub/src/dsh/signin-pinned.test.ts
  - packages/hub/src/dsh/snapshot.test.ts
---

# Console sign-in: one pinned protocol at both ends, one fail-closed fixture upgrade

## Context

The console profile is a five-row, loopback-only dsh composition (`credentials`, `authorization`, `webserver`, `deepseek-account`, `factory-console-signin`) with no turn-capable row. Its only product code is a short-lived Cordis plug-in that starts one account sign-in attempt, relays dsh's `AccountUpdate` stream on stdout and asks dsh to exit with a code naming the attempt's terminal phase. dsh alone owns the credential store, PKCE and the callback listener; the plug-in imports no `@deepseek-ai/*` package and reaches dsh only through `ctx.deepseekAccount`, `ctx.webServer` and `ctx.appExit`.

Three boundaries carry the risk, and each fails silently:

- **Service contract.** The account service is a pinned pre-release. `startSignIn` returns the initial snapshot without waiting for a browser, a `watch` subscription ending never cancels the login, and `SignInAttemptId` is a run-time UUID behind a compile-time brand.
- **Stream and exit ownership.** The plug-in's stdout is a protocol channel and its exit code is the outcome. dsh supplies neither distinction by itself: `SIGTERM` exits 0 and `SIGINT` exits 130, so a supervisor's graceful stop is indistinguishable from success.
- **Fixture publication.** The guard materializes the plug-in into an approved managed home and refuses any destination whose bytes it does not recognise. That is what turns a replaced factory fixture into a conflict on every existing home instead of an upgrade.

Tracked references for the composition are `.agents/adr/proposed/architecture/2026-12-01-onboarding-foreman-account-sign-in.md` (decision, plus the pinned-behaviour notes that refine it), `packages/hub/src/dsh/pin.ts` (`DSH_PIN`, the version every statement below holds for) and the fixture files named in `related_components`.

## Guidance

1. **Reach the provider only through injected services, and export the transport.** Declare `export const name`, `export const inject = ['deepseekAccount', 'webServer']`, `export function apply(ctx)` and one `internals = { stdin, stdout, stderr }` object. Tests replace those three streams and call `apply` directly, so the protocol is exercised without a child process, launcher or profile directory.
2. **Derive the callback origin, never format it.** Call `ctx.webServer.getOrigin()` inside `apply`: Cordis admits a dependent only after the providing fiber is active, so the OS-assigned port exists by then. A hand-built `http://127.0.0.1:<port>` string is a second source of truth for the loopback rule.
3. **One update per line, verbatim.** Write `JSON.stringify(update)` plus `\n` and add no field; `authorizeUrl`, `expiresAt` and `errorCode` stay dsh's own values. Keep diagnostics on stderr behind one fixed prefix so stdout carries protocol lines only.
4. **Parse stdin as LF frames and never dispatch a partial tail.** Buffer chunks, split on `\n`, strip one trailing `\r`, and discard the residual buffer at end-of-stream. `node:readline` emits the unterminated remainder as a final line, which turns a truncated `start` into a started attempt and a half-written `cancel` into an unknown command.
5. **Claim the exit before any I/O, and flush before exiting.** A finish path that sets its claimed flag first, aborts the subscription, stops stdin, awaits the last stdout write callback and only then calls `ctx.appExit` cannot be overwritten by a concurrent terminal update. The write-callback await is mandatory: a forced exit discards a pending pipe write, so the supervisor would read a truncated frame.
6. **Keep stream end, stdin EOF and an unknown line separate.** A `watch` stream ending without a terminal phase exits 5. Stdin EOF with a known attempt id calls `cancelSignIn` and lets the resulting `cancelled` update decide the code. Stdin EOF with no attempt exits 5. Any other trigger line exits 5. Collapsing them hides which side of the channel failed.
7. **Compare attempt identity before claiming success.** Exit 0 only for a `succeeded` update whose `state.attempt.id` equals the id `startSignIn` returned; a `succeeded` update for another attempt is exit 5. That comparison is the only guard against a late update from an earlier attempt.
8. **Upgrade a factory-owned fixture by exact predecessor identity.** Keep a per-path map of superseded digests beside the fixture. A destination that hashes to a listed predecessor is rewritten atomically; a destination that differs by one byte and is not listed still refuses with `PROFILE_DESTINATION_CONFLICT`, as does any extra or non-file entry. A version-only change to a generated document is upgraded by comparing against the pinned form of each earlier fixture release. Widening the refusal is not an upgrade.
9. **Compose the real pinned packages in memory for the proof test.** Mount `LocalCredentialProvider` with both its document `path` and its `dshHome` inside one temporary directory, `AuthorizationService`, `WebServer` on `127.0.0.1:0`, `DeepSeekAccount` against a loopback mock platform with `allowLoopbackHttp: true`, then the real plug-in, recording `appExit` through `ctx.extend`. No launcher, child process or live provider participates; every stdout frame is parsed back into an `AccountUpdate` and asserted token-free.
10. **Tie the fixture to the active pin.** Resolve each mounted package's own `package.json` and assert its `version` equals `DSH_PIN.version`. A pin bump that forgets the fixture then fails in the fixture rather than in production.

## Why This Matters

The supervisor's contract with the plug-in is `phase` plus exit code, and nothing else in the stream is contractual. Because a signal death also reports 0, any exit path that claims 0 without its own `succeeded` update would make a killed process look like a signed-in account; because the supervisor branches on the last frame's phase, a plug-in that reconstructed or filtered a frame would make it decide on data dsh never emitted. The distinct non-zero codes (2 cancelled, 3 expired, 4 failed, 5 stream end or unknown line) give the supervisor a cause without parsing provider text, and one failed service call exits 1 instead of stalling the stdin cleanup chain.

An approved home is long-lived, so a replaced fixture that merely refuses bricks `hub dsh assert` on every machine already upgraded past the old release — yet the natural shortcut, comparing less and overwriting more, deletes the only check that stops a hand-edited or foreign file from being overwritten inside the directory the guard owns. Exact predecessor digests keep both properties: the factory's own earlier bytes upgrade, everything else refuses.

For the proof test, mounting a mock account service proves nothing about the pinned pre-release API, and a live provider cannot be a development gate. Real pinned packages in one in-memory container, a temp home and a loopback mock platform are the only shape that proves both, and an explicitly pinned package-version assertion is what keeps that proof attached to the active pin.

## When to Apply

- Adding or changing a plug-in in the factory console profile, or any profile plug-in a supervisor reads.
- Changing trigger lines, stdout framing, exit codes or diagnostics in such a plug-in.
- Adding a factory-owned file to a materialized profile, or replacing one that already exists on approved homes.
- Extending the pinned composition fixture, or bumping the dsh pin.
- Writing a component test for a plug-in that receives its services from the host.

## Examples

### Before — readline relay, exit decided after diagnostics

```js
const rl = readline.createInterface({ input: internals.stdin });
rl.on("line", (line) => handle(line));   // a trailing partial frame is dispatched as a line
...
const finish = async (code) => {
  await diagnostic("exiting");            // a succeeded update can win this await
  internals.stdout.write(`${JSON.stringify(update)}\n`);
  ctx.appExit(code);
};
```

Two failures: the unterminated tail becomes a command, and the exit code is chosen before the claim exists, so a concurrent `succeeded` terminal can replace exit 5.

### After — LF frames, claimed exit, flushed write

```js
const onData = (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) !== -1) {
    let frame = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (frame.endsWith("\r")) frame = frame.slice(0, -1);
    enqueue(() => handleFrame(frame));
  }
};

const finish = async (code, message) => {
  if (finished) return;
  finished = true;                 // claimed before any await
  controller?.abort();
  stopStdin();
  if (message !== undefined) await diagnostic(message);
  await writes;                    // the last line reaches the pipe first
  ctx.appExit(code);
};
```

The end-of-stream handler clears the buffer instead of dispatching it, so a partial final frame is never a command.

### Before — a replaced fixture collides on every approved home

```js
if (!current.equals(wanted)) refuse("PROFILE_DESTINATION_CONFLICT", `${to} already exists with different content`);
```

### After — exact predecessor digests, unchanged refusal for everything else

```js
const SIGNIN_SUPERSEDED = new Map([
  ["index.js", new Set(["<sha256 of the previous fixture>"])],
]);
...
const known = superseded.get(relative);
if (known === undefined || !known.has(digest(current))) {
  refuse("PROFILE_DESTINATION_CONFLICT", `${to} already exists with different content`);
}
writeAtomic(to, wanted);
```

The map is explicit: one entry per replaced fixture path, whose digest set lists every predecessor of that path. A foreign or hand-edited file matches no digest and still refuses.

## Limits

- The plug-in protocol, the pinned composition, the callback matrix and the profile contract are the proven scope. The Hub bridge (HTTP commands, event, supervised spawn, opener, reclaim) and the desktop card are not, so no end-to-end sign-in exists yet.
- No live account, real browser, provider call or clean-machine run is evidence for this composition.
- The pinned packages are exact `devDependencies` of the hub because the fixture mounts them; a runtime import from hub code would contradict the rule that the Hub imports no dsh package.
- The pinned composition keeps one real-timer wait: the `expired` journey needs the account service's own attempt ceiling, so the fixture uses a small ceiling rather than fake time.
- Open low residuals are limits, not solved claims: I-000167 (the phase waiter does not settle when `appExit` precedes any stdout update), I-000169 (EOF-cancel and natural stream-end tests assert order but do not hold the final write under backpressure), I-000173 (`syncTree` forwards its parent's name-scoped skip/owned sets through recursion; unreachable with the current flat fixtures). Tracking: plan-linked issues in the harness issue store; evidence in `{HARNESS_DIR}/sdd/15-a27-signin-profile-protocol/review/qc-consolidated.md`.

## Edit history

| Time (ISO-8601) | Seat | Model | Iteration | Scope |
| --- | --- | --- | --- | --- |
| 2026-12-04T01:15:56Z | writing-specialist | opencode-go/deepseek-v4.1-flash | iter-5 / 15-a27-signin-profile-protocol | initial capture: plug-in protocol, framing and exit ownership, predecessor fixture upgrade, pinned composition isolation |
