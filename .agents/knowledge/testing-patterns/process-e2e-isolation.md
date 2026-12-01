---
module: tests/e2e/fixtures/process.ts
date: 2026-12-01
problem_type: testing_pattern
category: testing-patterns
severity: medium
applies_when:
  - a test spawns a real child process
  - teardown must prove pipe closure and bounded lifetime
  - a negative case depends on a path not existing
plan_id: 09-gateway-trust-transport
tags:
  - e2e
  - process
  - teardown
  - ownership
  - node
last_updated: 2026-12-01
related_components:
  - tests/e2e/fixtures/process.ts
  - tests/e2e/cli-auth.e2e.ts
---

# Process-level e2e: isolate every ambient input

Status: active · Source: iter-2 plan 07 + iter-3 plan 09 (e2e verification)

## Problem

An e2e test that spawns real processes inherits the developer's environment. Git writes can land in the developer's repository, a chunked log can yield a truncated port, and a teardown that only sends `SIGTERM` can hang forever. Each of these produced a real defect on plan 07; each has a small, boring fix.

## Pattern

1. **Temp roots own their cleanup.** Create the root inside the fixture; if setup fails halfway, remove it there. The caller cannot clean a handle it never received.
2. **Clear the full git local env set**, not a hand-picked list. Use `git rev-parse --local-env-vars` (15 names on git 2.55) so `GIT_DIR`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY` and friends cannot redirect a fixture write into the caller's repository. A decoy test (an outer object dir that must stay empty) proves it.
3. **Teardown escalates.** Stop → wait a bounded grace → `SIGKILL` → reap → report. A test that only waits can hang the worker; a test that only kills can hide a graceful-drain regression.
4. **Parse complete tokens.** A ready line read from a chunked stream must match the whole field (`:(\d+)\D` on a dedicated buffer), never a prefix.
5. **Restore env by deletion.** `process.env.X = undefined` stores the string `"undefined"`; use `delete` when the key was absent.
6. **Spell expected values independently.** A test that imports the production naming helper self-validates a shared drift; assert the literal strings the contract states.
7. **Own the child before branching on its PID.** `spawn()` can return a `ChildProcess` without a PID and report failure through a later `error` event. Install the error owner immediately; otherwise the fixture rejects generically and the child error escapes to the worker.
8. **Only `close` proves pipe drain.** An exit or signal code says the process ended, not that stdout/stderr closed. Keep one bounded close-based reaper for deadlines and teardown, re-read status after the stop grace, count only delivered kill signals, and never let a later signal error reject the close lifecycle.
9. **Make negative paths private.** A missing-interpreter regression must create its own empty temporary directory and point inside it; a fixed path under the shared temp root can become a different test because another process created that file.

## Verification

Each item was proved red→green on plan 07: leaked roots listed, a decoy object dir filled, a teardown still pending after 3 s, a truncated port `43`, and a lock-name drift that a substring assertion accepted. Plan 09 added red→green cases for no-PID spawn failure, exit during stop grace with delayed pipe close, undelivered kill accounting, rejected close promises, and repeated signal errors.

## Limits

- Process-level only; no GUI. Window rendering stays with the shell plan.
- `SIGKILL` grace at the server's drain bound risks killing a Hub that was about to finish; keep the grace above the observed drain time.
- A process that creates a new session can escape process-group supervision; bound the wait and fail closed on incomplete output rather than claiming the escaped descendant was reaped.
