import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeExecutable } from "../../packages/hub/src/dsh/installer.js";
import { openManagedHome, resolveManagedHome, type ManagedHome } from "../../packages/hub/src/dsh/managed-home.js";
import { awaitTreeGone, treeState, type TreeState } from "../../packages/hub/src/dsh/process.js";
import { createRunner } from "../../packages/hub/src/dsh/runner.js";
import { generateToken, tokenMatches } from "../../packages/hub/src/token.js";
import { authedRequest } from "./fixtures/http.js";
import { cleanupHubs, parseSupervisedSingle, parseSupervisedTree, readSinglePid, readToken, readTree, reclaimDetached, runCli, runServeToExit, SERVE_DRIVER, settleLeaderOnly, settleSupervisedTree, startHub, writeFakeRuntime, type Settlement, type SettlementPrior, type SupervisedTree } from "./fixtures/process.js";
import { makeRepo, type TempRepo } from "./fixtures/repo.js";

/** The token shape only: a captured output that matches it printed a bearer. */
const TOKEN_SHAPE = /[A-Za-z0-9_-]{43}/;

/**
 * The kill captured before any spy replaces it: launch-owned teardown must never ride on the
 * dispatch path a fault case mocks out.
 */
const directKill = process.kill.bind(process);

/** The proof budget for one launch-owned stop; every stand-in self-release is longer than this. */
const STOP_PROOF_MS = 2_000;

/** A stand-in program's finite lifetime: above the proof budget, below Vitest's 30s test timeout. */
const STAND_IN_SELF_RELEASE_MS = 20_000;

/**
 * The launch-to-absence bound for a spawn-only proof: half the self-release, so an identity-free
 * witness plus a proven disappearance cannot be credited to the timer that ends the stand-in.
 */
const PRE_RELEASE_PROOF_MS = STAND_IN_SELF_RELEASE_MS / 2;

/**
 * A stand-in member: ignores SIGTERM so only a real `SIGKILL` ends it, and releases itself after the
 * finite bound so even a stand-in whose identity never reaches the parent cannot outlive the test.
 */
const STAND_IN_MEMBER = `process.on('SIGTERM', () => undefined); setTimeout(() => process.exit(0), ${STAND_IN_SELF_RELEASE_MS}); setInterval(() => undefined, 1000)`;

/**
 * The member program, acknowledging readiness itself once its long-lived loop is already running:
 * the leader never publishes that witness on `spawn()`'s return, so a group whose member died
 * before the teardown boundary still has to satisfy a live-member premise.
 */
function standInMember(ready?: string): string {
  return ready === undefined
    ? STAND_IN_MEMBER
    : `${STAND_IN_MEMBER}; require("node:fs").writeFileSync(${JSON.stringify(ready)}, "ready\\n")`;
}

let temp: TempRepo | undefined;

afterEach(async (context) => {
  try {
    await cleanupHubs(context);
  } finally {
    await temp?.cleanup();
    temp = undefined;
  }
});

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

/** A marked managed home: the marker is what makes the directory adoptable by `serve`. */
async function managedHome(root: string, stateDir: string): Promise<ManagedHome> {
  const path = join(root, "dsh-home");
  mkdirSync(path);
  const resolved = resolveManagedHome(path, stateDir);
  if (!resolved.ok) throw new Error(resolved.message);
  return await openManagedHome(resolved);
}

/**
 * The leader and same-group child pids the hanging fake publishes once the child exists. Only this
 * run's nonce-bound pair satisfies the proof: the wait retries only within its bound and then
 * throws, so the caller's readiness failure retains that error.
 */
async function publishedPids(path: string, nonce: string): Promise<SupervisedTree> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    const tree = readTree(path, nonce);
    if (tree !== undefined) return tree;
    if (Date.now() >= deadline) throw new Error(`the fake runtime published no usable pids at ${path}`);
    await new Promise((settle) => setTimeout(settle, 20));
  }
}

/**
 * Observes both outcomes at once: the returned promise never rejects, so a run that fails before
 * readiness can never surface as an unhandled rejection while the wait is still pending.
 */
function settle<T>(
  run: Promise<T>,
): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }> {
  return run.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error }),
  );
}

/**
 * Waits for fake readiness; on failure, aborts and joins the supervised run before the original
 * readiness error escapes. The run's settlement is observed from the moment this helper starts, so
 * neither an early rejection nor an unsettled run can outlive the failure path, and the readiness
 * error is the one that escapes.
 */
async function awaitReadiness(
  run: Promise<unknown>,
  path: string,
  nonce: string,
  cancel?: AbortController,
): Promise<{ readonly leader: number; readonly child: number }> {
  const settled = settle(run);
  try {
    return await publishedPids(path, nonce);
  } catch (error) {
    cancel?.abort();
    await settled;
    throw error;
  }
}

/**
 * Bounded proof a plain pid left the process table. `treeState` probes a process group, so it would
 * report a non-leader child's pid as `gone` without ever touching that process.
 */
async function pidGone(pid: number, kill: (pid: number, signal: NodeJS.Signals | 0) => true = directKill): Promise<boolean> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      throw error;
    }
    if (Date.now() >= deadline) return false;
    await new Promise((settle) => setTimeout(settle, 20));
  }
}

/** One liveness sample of a plain pid: only `ESRCH` reads as gone, never as missing evidence. */
function pidAlive(pid: number, kill: (pid: number, signal: NodeJS.Signals | 0) => boolean = directKill): boolean {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/**
 * Actual pathname absence: only `ENOENT` is absent. A foreign, malformed or partial publication
 * still exists at the path, and any other lookup refusal is reported with its path and cause so the
 * premise collector records the real observation failure instead of reading it as "present".
 */
function pathAbsent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw new Error(`path ${path} could not be observed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/**
 * Samples every teardown-boundary premise by name: a predicate that does not hold, and an
 * observation that throws (including a non-`ENOENT` path refusal), are recorded as `<name>: <detail>`
 * and the remaining observations still run. The stop that follows is never skipped, and two
 * simultaneous failures both survive in the returned diagnostic.
 */
function samplePremises(premises: readonly (readonly [string, () => boolean])[]): Error | undefined {
  let failures: Error | undefined;
  for (const [name, read] of premises) {
    let detail: string | undefined;
    let cause: unknown;
    try {
      if (!read()) detail = "the predicate did not hold";
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
      cause = error;
    }
    if (detail !== undefined) {
      failures = mergeFailures(failures, new Error(`${name}: ${detail}`, { cause }));
    }
  }
  return failures;
}

/**
 * Live processes in one POSIX group, read from the host table: identity-free evidence that a
 * spawn-only premise holds a member besides the leader, so a leader-only group can never satisfy it.
 * A zombie row still carries the leader's PGID, so its state is part of the count.
 */
function groupMembers(pgid: number): number {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,pgid=,stat="], { encoding: "utf8" });
  return rows.split("\n").filter((row) => {
    const [, rowPgid, stat] = row.trim().split(/\s+/);
    return Number(rowPgid) === pgid && stat !== undefined && !stat.startsWith("Z");
  }).length;
}

/** Bounded wait for the regular file a hanging fake writes before it blocks. */
async function waitForFile(path: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const isFile = (): boolean => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  };
  while (!isFile()) {
    if (Date.now() >= deadline) throw new Error(`expected ${path} within ${timeoutMs} ms`);
    await new Promise((settle) => setTimeout(settle, 20));
  }
}

/**
 * Waits for this run's complete identity record, then sends the operator's signal. The captured
 * record is the one settlement uses, so readiness never opens on file existence and teardown never
 * depends on a second read of the marker.
 */
function signalOnce(pids: string, nonce: string, signal: NodeJS.Signals = "SIGINT") {
  let captured: SupervisedTree | undefined;
  return {
    onSpawn: async (child: ChildProcess): Promise<void> => {
      captured = await publishedPids(pids, nonce);
      child.kill(signal);
    },
    tree: (): SupervisedTree | undefined => captured,
  };
}

/**
 * The stand-in publisher: a sibling temp plus rename, so a reader never sees a partial record and a
 * truncated tail can never look like a complete identity.
 */
const PUBLISH_RECORD = String.raw`const publish = (target, text) => { const fs = require("node:fs"); const temp = target + "." + String(process.pid); fs.writeFileSync(temp, text); fs.renameSync(temp, target); };`;

/**
 * Waits for this run's complete single-pid record (a survivor), validated through the same bounded
 * reader as a pair: the record is never converted to a number on its own.
 */
async function publishedSingle(path: string, nonce: string): Promise<number> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    const pid = readSinglePid(path, nonce);
    if (pid !== undefined) return pid;
    if (Date.now() >= deadline) throw new Error(`the stand-in published no usable pid at ${path}`);
    await new Promise((settle) => setTimeout(settle, 20));
  }
}

/**
 * Settles the captured tree and returns a failure instead of throwing, so a test can keep the
 * primary error and report a cleanup failure beside it rather than in place of it. A bare leader pid
 * takes the leader-only variant.
 */
async function reclaimResult(tree: SupervisedTree | number, prior?: SettlementPrior): Promise<Error | undefined> {
  try {
    if (typeof tree === "number") await reclaimDetached(tree, undefined, prior);
    else await reclaimDetached(tree.leader, tree.child, prior);
    return undefined;
  } catch (cause) {
    return cause instanceof Error ? cause : new Error(String(cause));
  }
}

/**
 * Reclaims, then proves every owed pid gone through the same bounded observation. A failed reclaim,
 * a probe that throws and a pid that remained are all cleanup evidence returned together: no
 * secondary check may escape ahead of the primary failure it belongs beside.
 */
async function reclaimAndProve(tree: SupervisedTree | number, prior?: SettlementPrior): Promise<Error | undefined> {
  const failure = await reclaimResult(tree, prior);
  const problems: string[] = failure === undefined ? [] : [failure.message];
  for (const pid of typeof tree === "number" ? [tree] : [tree.leader, tree.child]) {
    const proof = await pidGone(pid).then(
      (gone) => (gone ? undefined : `${pid} remained after the reclaim`),
      (error: unknown) => `liveness probe for ${pid} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    if (proof !== undefined) problems.push(proof);
  }
  return problems.length === 0 ? undefined : new Error(problems.join("; "));
}

/**
 * The primary error stays the one that escapes, with its own cause: a cleanup failure is appended
 * as a diagnostic on the same error, never substituted for it and never silently dropped. A receipt
 * the primary already carried is copied across, so a second composition cannot lose it.
 */
function besidePrimary(primary: unknown, cleanup: Error | undefined): Error {
  if (cleanup === undefined) return primary instanceof Error ? primary : new Error(String(primary));
  if (primary === undefined) return cleanup;
  const message = `${primary instanceof Error ? primary.message : String(primary)}; cleanup: ${cleanup.message}`;
  return carryReceipt(new Error(message, { cause: primary instanceof Error ? primary.cause ?? primary : primary }), primary, cleanup);
}

/** Keeps an actual verification failure beside a teardown failure instead of letting either stand alone. */
function mergeFailures(verification: unknown, stop: Error | undefined): Error | undefined {
  const failures = [verification, stop]
    .filter((failure) => failure !== undefined)
    .map((failure) => (failure instanceof Error ? failure : new Error(String(failure))));
  if (failures.length === 0) return undefined;
  if (failures.length === 1) return failures[0];
  return carryReceipt(new Error(failures.map((failure) => failure.message).join("; "), { cause: failures[0] }), ...failures);
}

/**
 * The one tail for a launched stand-in: a clean pass throws nothing, a captured primary keeps its
 * text and cause with any failed verification and/or launch-owned stop composed beside it, and a
 * standalone teardown failure escapes only when no primary was captured.
 */
function standInTail(primary: unknown, verification: unknown, stop: Error | undefined): void {
  const secondary = mergeFailures(verification, stop);
  if (secondary !== undefined) throw besidePrimary(primary, secondary);
}

/**
 * The one tail for a raw stand-in: the launch-owned stop and the case's own settlement are both
 * cleanup, so both are composed beside the captured primary before any matcher can escape.
 */
function rawTail(primary: unknown, stop: Error | undefined, cleanup: Error | undefined): void {
  const secondary = mergeFailures(stop, cleanup);
  if (primary !== undefined) throw besidePrimary(primary, secondary);
  if (secondary !== undefined) throw secondary;
}

/**
 * The refused-stop caller's one escape, shared by the real caller and its regressions. A stop that
 * does not report the injected member-only diagnostic is a verification failure, so the shared tail
 * composes it beside the captured acquisition and whatever stop evidence exists. The composition is
 * rebuilt from those captured inputs, and the actual escape must match it in text, cause and receipt
 * identity: an absent or malformed escape becomes an explicit tail-mismatch diagnostic on that same
 * composition. Only a validated actual escape is returned, and the caller's inspection runs on it;
 * an inspection failure is appended to it, never substituted for it.
 */
function refusedStopEscape(
  primary: unknown,
  verification: unknown,
  stop: Error | undefined,
  expectedStop: string,
  options: { readonly inspect?: (escaped: Error) => void; readonly tail?: (primary: unknown, verification: unknown, stop: Error | undefined) => void } = {},
): Error {
  const missing =
    verification === undefined && stop?.message !== expectedStop
      ? new Error("the launch-owned stop reported no member-only diagnostic")
      : undefined;
  const captured = verification ?? missing;
  const composed = besidePrimary(primary, mergeFailures(captured, stop));
  let returned = true;
  let escaped: unknown;
  try {
    (options.tail ?? standInTail)(primary, captured, stop);
  } catch (cause) {
    returned = false;
    escaped = cause;
  }
  // The actual escape is the only thing returned; a reconstruction would hide a defective tail.
  const refusal =
    returned || !(escaped instanceof Error)
      ? `the shared tail ${returned ? "returned without escaping" : "escaped no Error"}`
      : escaped.message !== composed.message
        ? `the shared tail escaped "${escaped.message}" instead of the captured composition`
        : escaped.cause !== composed.cause
          ? "the shared tail dropped the primary cause"
          : custodyOf(escaped) !== custodyOf(composed)
            ? "the shared tail dropped the acquisition receipt"
            : undefined;
  if (refusal !== undefined) throw besidePrimary(composed, new Error(refusal));
  const actual = escaped as Error;
  try {
    options.inspect?.(actual);
  } catch (cause) {
    throw besidePrimary(actual, cause instanceof Error ? cause : new Error(String(cause)));
  }
  return actual;
}

/**
 * The refused-probe gate, shared by the real regression and its deterministic failed-verification
 * case. It runs after the independent premise, absence and clock proof, so nothing here can stand in
 * for that proof: only the exact injected member diagnostic is accepted, and only when that proof
 * passed. A failed verification or any additional/missing stop evidence escapes as the captured
 * primary with the actual stop evidence and the complete diagnostic beside it.
 */
function refusedProbeOutcome(
  primary: unknown,
  verification: Error | undefined,
  stop: Error | undefined,
  expectedStop: string,
): Error {
  const unexpected =
    verification !== undefined
      ? verification
      : stop?.message !== expectedStop
        ? new Error(`the launch-owned stop reported "${stop?.message ?? "nothing"}" instead of the injected member diagnostic`)
        : undefined;
  if (unexpected !== undefined) throw besidePrimary(primary, mergeFailures(unexpected, stop));
  return besidePrimary(primary, stop);
}

/**
 * Acquires this run's pair with custody from launch: on any acquisition failure the owned leader and
 * its PGID are settled before the marker error escapes, and a failed settlement is composed beside
 * that error rather than replacing it. No cleanup is skipped because `tree` never got assigned.
 *
 * This is the one dispatch owner for a failed acquisition: the actual `Settlement` travels on the
 * escaped error, so an outer tail re-enters with it as prior instead of opening a second group
 * budget. `undefined` custody means the premise failed before the leader was ever owned.
 */
async function publishedPidsOrSettle(path: string, nonce: string, leaderPid: number): Promise<SupervisedTree> {
  try {
    return await publishedPids(path, nonce);
  } catch (error) {
    const problems: string[] = [];
    let custody: Settlement | undefined;
    try {
      custody = await settleLeaderOnly(leaderPid, "the Hub exited without joining it");
      if (custody.disposition === "unconfirmed") problems.push(...custody.notes);
    } catch (cause) {
      problems.push(cause instanceof Error ? cause.message : String(cause));
    }
    const proof = await pidGone(leaderPid).then(
      (gone) => (gone ? undefined : `${leaderPid} remained after the reclaim`),
      (cause: unknown) => `liveness probe for ${leaderPid} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    if (proof !== undefined) problems.push(proof);
    const composed = besidePrimary(error, problems.length === 0 ? undefined : new Error(problems.join("; ")));
    throw Object.assign(composed, { custody });
  }
}

/** The receipt a failed acquisition already owns: it is reused, never rebuilt from error text. */
function custodyOf(primary: unknown): Settlement | undefined {
  return primary instanceof Error ? (primary as Error & { readonly custody?: Settlement }).custody : undefined;
}

/**
 * Copies a real receipt onto a composed error: the primary keeps its own text and cause, and the
 * `Settlement` it carries (or the first failure that carries one) stays inspectable on `custody`.
 */
function carryReceipt(target: Error, ...sources: readonly unknown[]): Error {
  if (custodyOf(target) !== undefined) return target;
  const custody = sources.map((source) => custodyOf(source)).find((settlement) => settlement !== undefined);
  return custody === undefined ? target : Object.assign(target, { custody });
}

/**
 * The one re-entry for an already captured proof: the captured pair when there is one, otherwise the
 * spawn-owned leader. A receipt from this attempt (`first`/`settled`) or the failed acquisition's
 * carried custody is reused, so re-entry never opens a second group budget.
 */
async function reentry(
  tree: SupervisedTree | undefined,
  leaderPid: number,
  receipt: Settlement | undefined,
  primary: unknown,
): Promise<Error | undefined> {
  return reclaimAndProve(tree ?? leaderPid, receipt ?? custodyOf(primary));
}

/**
 * The diagnostic stand-in shared by the clean and refusing runs: acquire the pair, raise the
 * diagnostic failure, re-enter through the shared helper and throw the composed error before the
 * primary-only matcher. A refused cleanup therefore escapes as the composed diagnostic instead of
 * as the assertion that documents the clean path.
 */
async function diagnosticPath(marker: string, nonce: string, leaderPid: number, diagnostic: Error): Promise<void> {
  let tree: SupervisedTree | undefined;
  let primary: unknown;
  try {
    tree = await publishedPidsOrSettle(marker, nonce, leaderPid);
    throw diagnostic;
  } catch (cause) {
    primary = cause;
  }
  const cleanup = await reentry(tree, leaderPid, undefined, primary);
  const composed = besidePrimary(primary, cleanup);
  // A failed acquisition or cleanup escapes with its original cause before the pass-path assertion:
  // an equality matcher must never replace the structured failure it was documenting.
  if (tree === undefined || cleanup !== undefined) throw composed;
  expect(composed.message).toBe(diagnostic.message);
}

/**
 * A detached stand-in leader and member. Custody (the member's pid under this run's own nonce) is
 * published before the pair, so teardown has a launch-owned member identity even when the
 * acquisition record carries a foreign nonce; both publications can be omitted to leave only the
 * spawn pid. A `ready` path is an identity-free witness the grouped member writes itself once its
 * long-lived loop runs, so a spawn-only proof never infers a live member from the leader's spawn
 * call. Both programs release themselves after a finite bound, so a stand-in whose identity never
 * arrives cannot outlive the failure path.
 */
function spawnStandIn(
  marker: string,
  recordNonce: string,
  custody: string,
  runNonce: string,
  options: { readonly custody?: "publish" | "omit"; readonly record?: "publish" | "omit"; readonly ready?: string } = {},
): number {
  const script = [
    'const { spawn } = require("node:child_process");',
    PUBLISH_RECORD,
    `const child = spawn(process.execPath, ["-e", ${JSON.stringify(standInMember(options.ready))}], { stdio: "ignore" });`,
    'process.on("SIGTERM", () => undefined);',
    `setTimeout(() => process.exit(0), ${STAND_IN_SELF_RELEASE_MS});`,
    ...(options.custody === "omit" ? [] : [`publish(${JSON.stringify(custody)}, ${JSON.stringify(`${runNonce} `)} + String(child.pid) + "\\n");`]),
    ...(options.record === "omit"
      ? []
      : [`publish(${JSON.stringify(marker)}, ${JSON.stringify(`${recordNonce} `)} + process.pid + " " + String(child.pid) + "\\n");`]),
    "setInterval(() => undefined, 1000);",
  ].join("\n");
  const leader = spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore" });
  const leaderPid = leader.pid;
  if (leaderPid === undefined) throw new Error("stand-in leader did not spawn");
  return leaderPid;
}

/**
 * Launch-owned bounded stop/join: signal the spawn-owned detached group directly (never a group
 * already proven gone), then prove group/leader absence. The known member pid is additional proof
 * only, and no custody record or settlement helper is consulted. The unmocked `directKill` keeps a
 * spy on the faulted dispatch path from keeping the stand-in alive; errors are returned, never thrown.
 * `probeMember` is the one seam a fault case may narrow to an observation failure: the group kill
 * and its absence proof stay real.
 */
async function stopStandIn(
  leaderPid: number,
  childPid?: number,
  options: { readonly probeMember?: (pid: number) => Promise<boolean> } = {},
): Promise<Error | undefined> {
  const problems: string[] = [];
  // Every group observation and dispatch is diagnostics-only: a refusal here never skips the
  // per-target proof below, so no caller has to guard this helper.
  let group: TreeState | undefined;
  try {
    if (treeState(leaderPid, { kill: directKill }) !== "gone") {
      try {
        directKill(-leaderPid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          try {
            directKill(leaderPid, "SIGKILL");
          } catch (cause) {
            problems.push(`leader ${leaderPid} could not be signalled: ${cause instanceof Error ? cause.message : String(cause)}`);
          }
        }
      }
    }
    group = await awaitTreeGone(leaderPid, { timeoutMs: STOP_PROOF_MS, kill: directKill });
  } catch (error) {
    problems.push(`group ${leaderPid} could not be observed or stopped: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (group !== "gone") problems.push(`group ${leaderPid} is ${group ?? "unobserved"} after the launch-owned stop`);
  const targets: readonly (readonly [number, string])[] =
    childPid === undefined ? [[leaderPid, "leader"]] : [[leaderPid, "leader"], [childPid, "member"]];
  for (const [pid, label] of targets) {
    const observe =
      label === "member" && options.probeMember !== undefined ? options.probeMember : (target: number) => pidGone(target, directKill);
    // Invocation and await share one catch: a probe that throws before returning its promise is the
    // same diagnostic as a rejected one, and never skips the next target's stop.
    let gone = true;
    try {
      gone = await observe(pid);
    } catch (error) {
      problems.push(`liveness probe for ${label} ${pid} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!gone) problems.push(`${label} ${pid} remained after the launch-owned stop`);
  }
  return problems.length === 0 ? undefined : new Error(problems.join("; "));
}

/**
 * Launch-owned stop for a member a raw case spawned outside the leader's group: there is no shared
 * group to signal, so the fixture signals the pid it has held since launch with the unmocked kill
 * and proves it gone. The finite self-release stays a backstop, never the join proof. A probe that
 * throws or rejects is a diagnostic on the returned error, never a rejection that skips the other
 * stop.
 */
async function stopDetachedMember(
  pid: number,
  probe: (pid: number) => Promise<boolean> = (target) => pidGone(target, directKill),
): Promise<Error | undefined> {
  const problems: string[] = [];
  try {
    directKill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      problems.push(`detached member ${pid} could not be signalled: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  let gone = true;
  try {
    gone = await probe(pid);
  } catch (error) {
    problems.push(`liveness probe for detached member ${pid} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!gone) problems.push(`detached member ${pid} remained after the launch-owned stop`);
  return problems.length === 0 ? undefined : new Error(problems.join("; "));
}

/**
 * The one cleanup path for a raw case's acquired children: the detached member the fixture has held
 * since its own spawn and the leader group it launched after. Each stop is attempted independently
 * and both diagnostics compose, so a refusal or a failed probe of one never skips the other.
 */
async function stopRawPair(
  memberPid: number,
  leaderPid: number | undefined,
  childPid?: number,
  probeMember?: (pid: number) => Promise<boolean>,
): Promise<Error | undefined> {
  // Each helper is total, so a failed member probe is already a diagnostic here and the leader stop
  // below always runs.
  const memberStop = await stopDetachedMember(memberPid, probeMember);
  const leaderStop = leaderPid === undefined ? undefined : await stopStandIn(leaderPid, childPid);
  return mergeFailures(memberStop, leaderStop);
}

/**
 * Failure-path containment for the entire stop and proof gate: the fixture-owned backup runs only
 * when that gate fails, preserving the original failure and any backup diagnostic. A passing proof
 * never runs the backup, so it cannot earn the proof under test.
 */
async function containFailure<T>(stop: () => Promise<T>, backup: () => Promise<Error | undefined>): Promise<T> {
  try {
    return await stop();
  } catch (cause) {
    const primary = cause instanceof Error ? cause : new Error(String(cause));
    let secondary: Error | undefined;
    try {
      secondary = await backup();
    } catch (failure) {
      secondary = failure instanceof Error ? failure : new Error(String(failure));
    }
    throw secondary === undefined
      ? primary
      : new Error(`${primary.message}; backup stop: ${secondary.message}`, { cause: primary });
  }
}

/** Stop only targets whose independent absence has not already been established. */
async function backupRawPair(
  memberPid: number,
  leaderPid: number | undefined,
  absence: { readonly member: boolean; readonly leader: boolean },
  stopMember = stopDetachedMember,
  stopLeader = stopStandIn,
): Promise<Error | undefined> {
  const memberStop = await settle(absence.member ? Promise.resolve(undefined) : stopMember(memberPid));
  const leaderStop = await settle(absence.leader || leaderPid === undefined ? Promise.resolve(undefined) : stopLeader(leaderPid));
  return mergeFailures(
    memberStop.ok ? memberStop.value : memberStop.error,
    leaderStop.ok ? leaderStop.value : leaderStop.error instanceof Error ? leaderStop.error : new Error(String(leaderStop.error)),
  );
}

/**
 * The one raw leader launch, used by both raw cases and the refused second-launch regression. Node
 * reports a refused spawn asynchronously, so the child's `error` is owned from the launch: the real
 * refusal (its code, syscall and path) is what escapes, never a fabricated undefined-pid error.
 */
function launchLeader(program: string, args: readonly string[]): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const child = spawn(program, args, { detached: true, stdio: "ignore" });
    // A pid is only assigned once the spawn was accepted; a refusal arrives on the same child.
    child.once("error", reject);
    if (child.pid !== undefined) resolve(child.pid);
  });
}

/** The children a raw case owns: the first detached member, the leader launched after it and the
 * member pid the case itself learned from the pair it acquired. */
interface PairCustody {
  readonly memberPid: number;
  readonly leaderPid: number | undefined;
  readonly childPid: number | undefined;
}

/** The fixture's first raw launch: the detached member, with its asynchronous spawn error owned
 * from the call so a refused first launch is the real refusal too. */
function launchMember(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", STAND_IN_MEMBER], { detached: true, stdio: "ignore" });
    child.unref();
    child.once("error", reject);
    if (child.pid !== undefined) resolve(child.pid);
  });
}

/** What the launch-in-custody boundary returns: the children it acquired, the first failure, the
 * stop diagnostic composed after it and any teardown-boundary premise failure. */
interface PairOutcome {
  readonly custody: PairCustody | undefined;
  readonly primary: unknown;
  readonly stop: Error | undefined;
  readonly premise: Error | undefined;
}

/**
 * The one raw launch-in-custody boundary, shared by both raw cases and the refused-second-launch
 * regression. It owns the first member's spawn and asynchronous refusal, opens custody immediately
 * after that spawn, launches the leader inside the same scope, samples the teardown-boundary
 * premise, then stops and proves every acquired child in `finally`. The first failure — a refused
 * first or second launch, the case's own body or the premise callback — comes back in the outcome
 * only after that stop, never as an escape that would replace it.
 */
async function launchPairInCustody(
  launch: (memberPid: number) => Promise<number>,
  body: (memberPid: number, leaderPid: number) => Promise<number | undefined>,
  premise?: (custody: PairCustody) => void,
): Promise<PairOutcome> {
  let custody: PairCustody | undefined;
  let primary: unknown;
  let stop: Error | undefined;
  let premiseFailure: Error | undefined;
  try {
    const memberPid = await launchMember();
    let leaderPid: number | undefined;
    let childPid: number | undefined;
    try {
      leaderPid = await launch(memberPid);
      childPid = await body(memberPid, leaderPid);
    } finally {
      custody = { memberPid, leaderPid, childPid };
    }
  } catch (cause) {
    primary = cause;
  } finally {
    if (custody !== undefined) {
      const acquired = custody;
      try {
        // Every premise is sampled at the teardown boundary, never as a reason to skip the stop;
        // a throwing premise is returned as evidence instead of escaping past this outcome.
        premise?.(acquired);
      } catch (cause) {
        premiseFailure = cause instanceof Error ? cause : new Error(String(cause));
      } finally {
        stop = await stopRawPair(acquired.memberPid, acquired.leaderPid, acquired.childPid);
      }
    }
  }
  return { custody, primary, stop, premise: premiseFailure };
}

/**
 * A private fake Node install: `npmCliPath` resolves inside `process.execPath`'s prefix, so running
 * the Hub with this binary makes the first install launch `FAKE_NPM_SCRIPT` instead of npm. A
 * hardlink keeps `realpath` inside the fake prefix and costs no copy; a cross-device copy is the
 * fallback.
 */
function fakeNpmInstall(root: string, nonce: string): { readonly node: string; readonly npmCli: string } {
  const node = join(root, "fake-node", "bin", "node");
  const npmCli = join(root, "fake-node", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  mkdirSync(dirname(node), { recursive: true });
  mkdirSync(dirname(npmCli), { recursive: true });
  try {
    linkSync(process.execPath, node);
  } catch {
    copyFileSync(process.execPath, node);
    chmodSync(node, 0o755);
  }
  writeFileSync(npmCli, fakeNpmScript(nonce));
  return { node, npmCli };
}

/**
 * The install stand-in: starts a same-group leader/child, publishes this run's nonce-bound
 * `<nonce> <leader> <child>` record atomically beside the staging root (`HOME` is the staging root,
 * so its parent is the managed home) where cancellation cannot remove it, and ignores SIGTERM so
 * only the supervisor's SIGKILL group termination ends it. It never contacts a registry.
 */
function fakeNpmScript(nonce: string): string {
  return [
    'const { spawn } = require("node:child_process");',
    'const { renameSync, writeFileSync } = require("node:fs");',
    'const { join } = require("node:path");',
    'const child = spawn(process.execPath, ["-e", "process.on(\'SIGTERM\', () => undefined); setInterval(() => undefined, 1000)"], { stdio: "ignore" });',
    'process.on("SIGTERM", () => undefined);',
    "const target = join(process.env.HOME, \"..\", \"fake-npm-pids\");",
    `const line = ${JSON.stringify(`${nonce} `)} + process.pid + " " + String(child.pid) + "\\n";`,
    "const temp = `${target}.${String(process.pid)}`;",
    "try { writeFileSync(temp, line); renameSync(temp, target); } catch {}",
    "setInterval(() => undefined, 1000);",
    "",
  ].join("\n");
}

describe("startup", () => {
  it("makes the state private, publishes after bind, and leaves a running hub's token alone", async () => {
    const repo = makeRepo();
    temp = repo;
    // What an earlier run may have left behind: a shared directory and a readable token file.
    mkdirSync(repo.stateDir);
    chmodSync(repo.stateDir, 0o777);
    const stale = "stale-token-from-an-earlier-run";
    writeFileSync(join(repo.stateDir, "hub.token"), `${stale}\n`, { mode: 0o644 });
    // A descriptor an earlier reader may still hold on the permissive file.
    const staleFd = openSync(join(repo.stateDir, "hub.token"), "r");

    const a = await startHub(repo.stateDir);

    expect(modeOf(repo.stateDir)).toBe(0o700);
    expect(modeOf(join(repo.stateDir, "hub.token"))).toBe(0o600);
    const published = readToken(repo.stateDir);
    expect(tokenMatches(a.token, `Bearer ${published}`)).toBe(true);
    expect(tokenMatches(a.token, `Bearer ${stale}`)).toBe(false);

    // Publication wrote a fresh inode: the stale descriptor keeps the old bytes and never
    // yields the live bearer, and no staging file survives the rename.
    const buffer = Buffer.alloc(64);
    const read = readSync(staleFd, buffer, 0, buffer.length, 0);
    const staleBytes = buffer.subarray(0, read).toString("utf8").trim();
    closeSync(staleFd);
    expect(tokenMatches(a.token, `Bearer ${staleBytes}`)).toBe(false);
    expect(tokenMatches(stale, `Bearer ${staleBytes}`)).toBe(true);
    expect(readdirSync(repo.stateDir).filter((entry) => entry.startsWith("hub.token.new-"))).toEqual([]);

    // A second start on the occupied port: it must exit without touching A's published token.
    const beforeB = readToken(repo.stateDir);
    const failure = await startHub(repo.stateDir, { port: a.port }).then(
      () => undefined,
      (cause: unknown) => cause as Error,
    );
    expect(failure?.message).toContain("HUB_PORT_OCCUPIED");
    expect(/hub: listening/.test(failure?.message ?? "")).toBe(false);

    expect(tokenMatches(readToken(repo.stateDir), `Bearer ${beforeB}`)).toBe(true);
    const created = await authedRequest(
      `http://127.0.0.1:${a.port}`,
      "POST",
      "/factories",
      beforeB,
      { name: "after-b" },
    );
    expect(created.status).toBe(201);

    // The leak check reads the raw capture (boolean only); the printed text keeps its evidence.
    expect(a.leaksBearer()).toBe(false);
    expect(a.output()).toContain("hub: listening");
    expect(TOKEN_SHAPE.test(failure?.message ?? "")).toBe(false);

    a.stop("SIGTERM");
    expect(await a.exited).toEqual({ code: 0, signal: null });
    // Shutdown-time text is covered by the same pair: raw check, sanitized print.
    expect(a.leaksBearer()).toBe(false);
    expect(a.output()).toContain("hub: listening");
  });

  it("keeps a bearer out of the message a failed start reports", async () => {
    // A token-shaped value reaches the child's own refusal diagnostic; the fixture must redact it
    // before that text can be formatted by an assertion or printed by cleanup.
    const injected = generateToken();

    const failure = await startHub(`relative/${injected}`).then(
      () => undefined,
      (cause: unknown) => cause as Error,
    );
    const message = failure?.message ?? "";

    // The diagnostic itself is preserved; only the bearer-shaped value is gone.
    expect(message).toContain("HUB_STATE_DIR_INVALID");
    expect(TOKEN_SHAPE.test(message)).toBe(false);
    expect(message.includes(injected)).toBe(false);
  });

  it("keeps an injected bearer out of the diagnostic a leaked hub prints", async (context) => {
    const repo = makeRepo();
    temp = repo;
    // The ready line echoes the state directory, so a bearer-shaped name is a real leak path.
    const injected = generateToken();
    const stateDir = join(repo.root, `state-${injected}`);
    mkdirSync(stateDir);

    const hub = await startHub(stateDir);
    // Premise: the raw capture really does hold the value being checked for.
    expect(hub.leaksBearer()).toBe(true);

    const printed: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
    try {
      // A stopped child is a leak: cleanup kills it and prints what it captured.
      process.kill(hub.pid, "SIGSTOP");
      await expect(cleanupHubs(context)).rejects.toThrow(/still running/);
    } finally {
      spy.mockRestore();
    }

    const log = printed.join("\n");
    // The cleanup diagnostic keeps its evidence and drops the bearer.
    expect(log).toContain("hub: listening");
    expect(TOKEN_SHAPE.test(log)).toBe(false);
    expect(log.includes(injected)).toBe(false);
  });

  it("refuses to start when the runtime guard fails, leaving no listener or state", async () => {
    const repo = makeRepo();
    temp = repo;
    mkdirSync(repo.stateDir);
    const stale = "stale-token-from-an-earlier-run";
    writeFileSync(join(repo.stateDir, "hub.token"), `${stale}\n`);
    // The home must be marked before it is populated; the fake runtime is a published install then.
    const home = await managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    writeFakeRuntime(dshHome, { dumpExit: 2, nonce: randomUUID() });
    // This test owns the port for the whole run: no other process can take it, so a startup that
    // reached the bind would refuse with HUB_PORT_OCCUPIED against it instead of binding quietly.
    const blocker = createServer();
    await new Promise<void>((ready) => blocker.listen(0, "127.0.0.1", ready));
    const { port } = blocker.address() as AddressInfo;
    try {
      // The observer records every `net.Server` listen attempt in the child before delegating.
      const preload = new URL("./fixtures/observe-listen.mjs", import.meta.url).href;
      const attempts = join(repo.root, "listen.log");
      const installed = join(repo.root, "listen.ready");
      // Proves the observer intercepts a real listen: an empty log is "no attempt", not "no wrapper".
      const control = join(repo.root, "listen-control.log");
      execFileSync(
        process.execPath,
        ["--import", preload, "-e", "require('node:net').createServer().listen(0, () => process.exit(0))"],
        {
          env: {
            ...process.env,
            MSTAR_OBSERVE_LISTEN_LOG: control,
            MSTAR_OBSERVE_LISTEN_READY: `${control}.ready`,
          },
          timeout: 5_000,
        },
      );
      expect(readFileSync(control, "utf8")).toBe("listen port 0\n");

      const result = await runServeToExit(repo.stateDir, {
        dshHome,
        port,
        env: {
          NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import ${preload}`].filter(Boolean).join(" "),
          MSTAR_OBSERVE_LISTEN_LOG: attempts,
          MSTAR_OBSERVE_LISTEN_READY: installed,
        },
      });

      // Step 5 fails on the fake's `--dump-config`: exit 1 before the lease DB, the token or a bind.
      expect(result.code).toBe(1);
      expect(result.signal).toBeNull();
      expect(result.output).toContain("hub: DSH_ASSERT_FAILED");
      // The observer was installed and saw no bind attempt, so the refusal preceded the bind.
      expect(readFileSync(installed, "utf8")).toBe("wrapped\n");
      expect(existsSync(attempts) ? readFileSync(attempts, "utf8") : "").toBe("");
      expect(readToken(repo.stateDir)).toBe(stale);
      expect(readdirSync(repo.stateDir)).toEqual(["hub.token"]);
      const homeEntries = readdirSync(dshHome);
      expect(homeEntries.filter((entry) => entry.startsWith(".staging-"))).toEqual([]);
      expect(homeEntries.filter((entry) => entry.startsWith("runtime.old-"))).toEqual([]);
      expect(result.leaksBearer).toBe(false);
    } finally {
      await new Promise<void>((settle) => blocker.close(() => settle()));
    }
  });

  it("times out and cancels a supervised run, leaving no process group", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = await managedHome(repo.root, repo.stateDir);
    try {
      const nonce = randomUUID();
      writeFakeRuntime(home.identity.path, { dumpExit: 0, nonce, hang: true });
      const runner = createRunner({ home, executable: runtimeExecutable(home), node: process.execPath });

      // The fake publishes both pids only after its same-group child exists, so the timeout starts
      // against a live leader+child pair and a leader-only kill is detected by the child probe.
      const timeoutPids = join(home.identity.path, "fake-pids-timeout");
      const started = Date.now();
      const timeoutRun = runner.run({
        args: ["--dump-config"],
        deadlineMs: 1_000,
        env: { FAKE_PID_FILE: timeoutPids },
      });
      const timedOutPids = await awaitReadiness(timeoutRun, timeoutPids, nonce);
      const timedOut = await timeoutRun;
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(timedOut.ok).toBe(false);
      if (timedOut.ok) return;
      expect(timedOut.code).toBe("TIMEOUT");
      // The collected stderr ties the captured pids to this run, not to a stale file.
      expect(timedOut.stderr).toContain(`${timedOutPids.leader} ${timedOutPids.child}`);
      expect(await awaitTreeGone(timedOutPids.leader, { timeoutMs: 2_000 })).toBe("gone");
      expect(await pidGone(timedOutPids.child)).toBe(true);

      // Cancellation is synchronized the same way: the abort lands only after the leader and its
      // same-group child are both observed, so a pre-spawn abort can no longer pass the proof.
      const cancelPidsPath = join(home.identity.path, "fake-pids-cancel");
      const controller = new AbortController();
      const cancelRun = runner.run(
        { args: ["--dump-config"], deadlineMs: 60_000, env: { FAKE_PID_FILE: cancelPidsPath } },
        controller.signal,
      );
      const cancelledPids = await awaitReadiness(cancelRun, cancelPidsPath, nonce, controller);
      controller.abort();
      const cancelled = await cancelRun;
      expect(cancelled.ok).toBe(false);
      if (cancelled.ok) return;
      expect(cancelled.code).toBe("CANCELLED");
      expect(cancelled.stderr).toContain(`${cancelledPids.leader} ${cancelledPids.child}`);
      expect(await awaitTreeGone(cancelledPids.leader, { timeoutMs: 2_000 })).toBe("gone");
      expect(await pidGone(cancelledPids.child)).toBe(true);
    } finally {
      home.close();
    }
  });

  it("settles the run when the fake's readiness never arrives", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = await managedHome(repo.root, repo.stateDir);
    try {
      const nonce = randomUUID();
      writeFakeRuntime(home.identity.path, { dumpExit: 0, nonce, hang: true });
      const runner = createRunner({ home, executable: runtimeExecutable(home), node: process.execPath });
      // A directory at the pid path makes the fake's publication fail permanently; the fake keeps
      // both processes alive, so only the helper's abort-and-join can settle the run.
      const brokenPids = join(home.identity.path, "fake-pids-broken");
      mkdirSync(brokenPids);
      const controller = new AbortController();
      const run = runner.run(
        { args: ["--dump-config"], deadlineMs: 60_000, env: { FAKE_PID_FILE: brokenPids } },
        controller.signal,
      );
      const order: string[] = [];
      const observed = settle(run).then((result) => {
        order.push("settled");
        return result;
      });

      const failure = await awaitReadiness(observed, brokenPids, nonce, controller).then(
        () => undefined,
        (error: unknown) => error,
      );
      order.push("rejected");

      // The original readiness failure escapes, and only after the supervised run settled.
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain("no usable pids");
      expect(order).toEqual(["settled", "rejected"]);

      const settledRun = await observed;
      if (!settledRun.ok) throw settledRun.error;
      const settled = settledRun.value;
      expect(settled.ok).toBe(false);
      if (settled.ok) return;
      expect(settled.code).toBe("CANCELLED");
      // The fake's stderr still carries the identity of the processes it started before settling.
      const settledTree = parseSupervisedTree(settled.stderr, nonce);
      expect(settledTree).toBeDefined();
      if (settledTree === undefined) return;
      expect(await awaitTreeGone(settledTree.leader, { timeoutMs: 2_000 })).toBe("gone");
      expect(await pidGone(settledTree.child)).toBe(true);

      // An immediately rejected run is owned from helper start: the readiness error stays the one
      // that escapes, and Node never sees an unhandled rejection while the wait is pending.
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      let early: unknown;
      try {
        const rejected = Promise.reject(new Error("early run rejection"));
        early = await awaitReadiness(rejected, brokenPids, nonce, new AbortController()).then(
          () => undefined,
          (error: unknown) => error,
        );
        // Let Node run its unhandled-rejection checkpoint before deciding.
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
      expect(early).toBeInstanceOf(Error);
      expect((early as Error).message).toContain("no usable pids");
      expect(unhandled).toEqual([]);
    } finally {
      home.close();
    }
  });

  it("cancels a hanging install probe through HUB_STARTUP_CANCELLED with no residue", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = await managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    const nonce = randomUUID();
    const executable = writeFakeRuntime(dshHome, { dumpExit: 0, nonce, versionHang: true });
    const pids = join(dirname(executable), "hung.pids");
    // A dedicated TMPDIR makes "no validation home" checkable without touching the worker's temp dir.
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    const readiness = signalOnce(pids, nonce);
    const result = await runServeToExit(repo.stateDir, {
      dshHome,
      port: 0,
      env: { TMPDIR: assertTmp },
      supervisedTree: readiness.tree,
      onSpawn: readiness.onSpawn,
    });

    expect(result.code).toBe(1);
    expect(result.signal).toBeNull();
    expect(result.output).toContain("hub: HUB_STARTUP_CANCELLED");
    expect(result.output).not.toContain("hub: listening");
    expect(result.leaksBearer).toBe(false);
    // The cancellation proof includes the Hub's own join, not fixture cleanup.
    expect(result.treeDisposition).toBe("joined");
    // Nothing reached the lease DB, the token or a listener.
    expect(readdirSync(repo.stateDir)).toEqual([]);
    expect(readdirSync(assertTmp)).toEqual([]);

    const entries = readdirSync(dshHome);
    expect(entries).toContain("runtime");
    expect(entries).not.toContain(".install.lock");
    // A confirmed-gone tree leaves no staging candidate. An unconfirmed one is quarantined,
    // retained and rendered as recovery; it is never reported as disposable cleanup.
    const recovery = result.output
      .split("\n")
      .filter((line) => line.startsWith("hub: recovery: "))
      .map((line) => line.slice("hub: recovery: ".length));
    const staging = entries.filter((entry) => entry.startsWith(".staging-"));
    if (recovery.length === 0) {
      expect(staging).toEqual([]);
    } else {
      for (const path of recovery) expect(existsSync(path)).toBe(true);
      expect(staging).toHaveLength(recovery.length);
    }

    // Readiness, postconditions and teardown all use the one validated pair captured here; the
    // `hung` sentinel published later is never a second source of identity.
    const probeTree = readiness.tree();
    expect(probeTree).toBeDefined();
    if (probeTree === undefined) return;
    expect(await awaitTreeGone(probeTree.leader, { timeoutMs: 2_000 })).toBe("gone");
    expect(await pidGone(probeTree.child)).toBe(true);
  });

  it("cancels a hanging guard through HUB_STARTUP_CANCELLED and removes the validation home", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = await managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    const nonce = randomUUID();
    // `--version` satisfies the install probe; the guard's console stage hangs on `--dump-config`.
    const executable = writeFakeRuntime(dshHome, { dumpExit: 0, nonce, hang: true });
    const pids = join(dirname(executable), "hung.pids");
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    const readiness = signalOnce(pids, nonce);
    const result = await runServeToExit(repo.stateDir, {
      dshHome,
      port: 0,
      env: { TMPDIR: assertTmp },
      supervisedTree: readiness.tree,
      onSpawn: readiness.onSpawn,
    });

    expect(result.code).toBe(1);
    expect(result.signal).toBeNull();
    expect(result.output).toContain("hub: HUB_STARTUP_CANCELLED");
    expect(result.output).not.toContain("hub: listening");
    expect(result.output).not.toContain("hub: DSH_ASSERT_FAILED");
    expect(result.leaksBearer).toBe(false);
    expect(result.treeDisposition).toBe("joined");
    expect(readdirSync(repo.stateDir)).toEqual([]);
    // The validation home is removed before the non-returning exit, even on cancellation.
    expect(readdirSync(assertTmp)).toEqual([]);
    const entries = readdirSync(dshHome);
    expect(entries).not.toContain(".install.lock");
    expect(entries.filter((entry) => entry.startsWith(".staging-"))).toEqual([]);

    // The same captured pair proves the guard's own join; no later sentinel read is required.
    const guardTree = readiness.tree();
    expect(guardTree).toBeDefined();
    if (guardTree === undefined) return;
    expect(await awaitTreeGone(guardTree.leader, { timeoutMs: 2_000 })).toBe("gone");
    expect(await pidGone(guardTree.child)).toBe(true);
  });

  it("cancels a first install's npm tree through HUB_STARTUP_CANCELLED", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = await managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    // No published runtime: this exercises the staging npm path, not an existing-runtime probe.
    const nonce = randomUUID();
    const { node } = fakeNpmInstall(repo.root, nonce);
    const pids = join(dshHome, "fake-npm-pids");
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    let npmTree: SupervisedTree | undefined;
    const result = await runServeToExit(repo.stateDir, {
      dshHome,
      port: 0,
      env: { TMPDIR: assertTmp },
      interpreter: node,
      supervisedTree: () => npmTree,
      onSpawn: async (child) => {
        // Readiness is this run's complete identity, not the existence of the file that carries it:
        // the fake npm publishes the bound pair atomically beside the staging root, where a failed
        // teardown can still identify the tree.
        npmTree = await publishedPids(pids, nonce);
        child.kill("SIGINT");
      },
    });

    expect(result.code).toBe(1);
    expect(result.signal).toBeNull();
    expect(result.output).toContain("hub: HUB_STARTUP_CANCELLED");
    expect(result.output).not.toContain("hub: listening");
    expect(result.output).not.toContain("hub: DSH_INSTALL_FAILED");
    expect(result.leaksBearer).toBe(false);
    expect(result.treeDisposition).toBe("joined");
    // Nothing reached the lease DB, the token or a listener; the validation home was never made.
    expect(readdirSync(repo.stateDir)).toEqual([]);
    expect(readdirSync(assertTmp)).toEqual([]);

    const entries = readdirSync(dshHome);
    expect(entries).not.toContain(".install.lock");
    // A confirmed-gone npm tree lets the installer remove its candidate. Any retained candidate is
    // quarantined and reported as recovery, never reported as disposable cleanup.
    const recovery = result.output
      .split("\n")
      .filter((line) => line.startsWith("hub: recovery: "))
      .map((line) => line.slice("hub: recovery: ".length));
    const staging = entries.filter((entry) => entry.startsWith(".staging-"));
    if (recovery.length === 0) {
      expect(staging).toEqual([]);
    } else {
      for (const path of recovery) {
        expect(existsSync(path)).toBe(true);
        expect(existsSync(join(path, ".mstar-unconfirmed-tree"))).toBe(true);
      }
      expect(staging).toHaveLength(recovery.length);
    }

    expect(npmTree).toBeDefined();
    if (npmTree === undefined) return;
    expect(await awaitTreeGone(npmTree.leader, { timeoutMs: 2_000 })).toBe("gone");
    expect(await pidGone(npmTree.child)).toBe(true);
  });

  it("signals and joins the supervised tree when the readiness marker fails to publish", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = await managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    const nonce = randomUUID();
    const executable = writeFakeRuntime(dshHome, { dumpExit: 0, nonce, hang: true });
    // A directory at the marker path makes the fake's readiness write fail while its tree stays alive.
    const marker = join(dirname(executable), "hung");
    mkdirSync(marker);
    // The run-bound identity is published before that sentinel, so the join is provable without it.
    const pids = join(dirname(executable), "hung.pids");
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    // The identity is validated from `hung.pids`, not from the sentinel that never publishes: the
    // readiness gate and the postcondition share that one captured pair.
    let tree: SupervisedTree | undefined;
    const failure = await runServeToExit(repo.stateDir, {
      dshHome,
      port: 0,
      env: { TMPDIR: assertTmp },
      supervisedTree: () => tree,
      onSpawn: async () => {
        // Identity first: the pair is validated before the readiness failure, so the join is
        // provable without the sentinel. The sentinel itself never publishes — it is a directory —
        // so the bounded wait below is this case's readiness error.
        tree = await publishedPids(pids, nonce);
        await waitForFile(marker, 1_000);
      },
    }).then(
      () => undefined,
      (cause: unknown) => cause as Error,
    );

    // The readiness error is still the one that escapes, after the Hub and its tree were joined.
    expect(failure?.message).toContain(marker);
    expect(failure?.message).not.toContain("killed directly");
    expect(readdirSync(repo.stateDir)).toEqual([]);
    expect(readdirSync(assertTmp)).toEqual([]);
    expect(readdirSync(dshHome)).not.toContain(".install.lock");
    expect(tree).toBeDefined();
    if (tree === undefined) return;
    expect(await awaitTreeGone(tree.leader, { timeoutMs: 2_000 })).toBe("gone");
    expect(await pidGone(tree.child)).toBe(true);
  });

  it("kills and joins a detached tree when the Hub is force-killed before readiness", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = await managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    const nonce = randomUUID();
    const executable = writeFakeRuntime(dshHome, { dumpExit: 0, nonce, hang: true });
    const pids = join(dirname(executable), "hung.pids");
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    let tree: SupervisedTree | undefined;
    const failure = await runServeToExit(repo.stateDir, {
      dshHome,
      port: 0,
      env: { TMPDIR: assertTmp },
      supervisedTree: () => tree,
      onSpawn: async (child) => {
        // The identity is captured before the Hub loses its chance to clean the tree up.
        tree = await publishedPids(pids, nonce);
        // Premise: the guard tree is live when the Hub loses its chance to cancel it.
        expect(() => process.kill(tree!.leader, 0)).not.toThrow();
        expect(() => process.kill(tree!.child, 0)).not.toThrow();
        child.kill("SIGKILL");
        throw new Error("readiness failed after the Hub was force-killed");
      },
    }).then(
      () => undefined,
      (cause: unknown) => cause as Error,
    );

    // Both the original readiness error and the fixture's direct-tree disposition survive.
    expect(failure?.message).toContain("readiness failed after the Hub was force-killed");
    expect(failure?.message).toContain("killed directly after the Hub failed to cancel");
    expect(await awaitTreeGone(tree!.leader, { timeoutMs: 2_000 })).toBe("gone");
    expect(await pidGone(tree!.child)).toBe(true);
    // The killed Hub never reached the lease DB or the token; its validation home dies with the temp root.
    expect(readdirSync(repo.stateDir)).toEqual([]);
  });

  it("kills and joins a detached install-probe tree when the Hub is force-killed", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = await managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    const nonce = randomUUID();
    const executable = writeFakeRuntime(dshHome, { dumpExit: 0, nonce, versionHang: true });
    const pids = join(dirname(executable), "hung.pids");
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    let tree: SupervisedTree | undefined;
    const failure = await runServeToExit(repo.stateDir, {
      dshHome,
      port: 0,
      env: { TMPDIR: assertTmp },
      supervisedTree: () => tree,
      onSpawn: async (child) => {
        // Captured before the Hub is taken out of the cleanup path, never read after the kill.
        tree = await publishedPids(pids, nonce);
        child.kill("SIGKILL");
        throw new Error("readiness failed after the Hub was force-killed during the install probe");
      },
    }).then(
      () => undefined,
      (cause: unknown) => cause as Error,
    );

    expect(failure?.message).toContain("force-killed during the install probe");
    expect(failure?.message).toContain("killed directly after the Hub failed to cancel");
    expect(await awaitTreeGone(tree!.leader, { timeoutMs: 2_000 })).toBe("gone");
    expect(await pidGone(tree!.child)).toBe(true);
    expect(readdirSync(repo.stateDir)).toEqual([]);
  });

  it("kills and joins a detached npm tree when the Hub is force-killed", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = await managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    const nonce = randomUUID();
    const { node } = fakeNpmInstall(repo.root, nonce);
    const pids = join(dshHome, "fake-npm-pids");
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    let tree: SupervisedTree | undefined;
    const failure = await runServeToExit(repo.stateDir, {
      dshHome,
      port: 0,
      env: { TMPDIR: assertTmp },
      interpreter: node,
      supervisedTree: () => tree,
      onSpawn: async (child) => {
        // Captured before the Hub is taken out of the cleanup path, never read after the kill.
        tree = await publishedPids(pids, nonce);
        child.kill("SIGKILL");
        throw new Error("readiness failed after the Hub was force-killed during the first install");
      },
    }).then(
      () => undefined,
      (cause: unknown) => cause as Error,
    );

    expect(failure?.message).toContain("force-killed during the first install");
    expect(failure?.message).toContain("killed directly after the Hub failed to cancel");
    expect(await awaitTreeGone(tree!.leader, { timeoutMs: 2_000 })).toBe("gone");
    expect(await pidGone(tree!.child)).toBe(true);
    expect(readdirSync(repo.stateDir)).toEqual([]);
  });

  it("preserves the readiness error when the pid marker is unreadable", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = await managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    const nonce = randomUUID();
    const executable = writeFakeRuntime(dshHome, { dumpExit: 0, nonce, hang: true });
    const marker = join(dirname(executable), "hung");
    // A directory at the pid path: the identity read fails instead of naming a tree.
    const unreadable = join(dirname(executable), "hung.pids");
    mkdirSync(unreadable);
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    const readiness = new Error("readiness failed with an unreadable pid marker");
    let tree: SupervisedTree | undefined;
    let failure: Error | undefined;
    let verification: unknown;
    try {
      failure = await runServeToExit(repo.stateDir, {
        dshHome,
        port: 0,
        env: { TMPDIR: assertTmp },
        supervisedTree: () => readTree(unreadable, nonce),
        onSpawn: async (child) => {
          // The fallback record is this run's own complete nonce-bound line at the sentinel. It is
          // validated and retained before the kill, so cleanup owns the tree from that moment.
          tree = await publishedPids(marker, nonce);
          child.kill("SIGKILL");
          throw readiness;
        },
      }).then(
        () => undefined,
        (cause: unknown) => cause as Error,
      );

      const message = failure?.message ?? "";
      expect(message).toContain("readiness failed with an unreadable pid marker");
      expect(message).toContain("identity unavailable");
      expect(message).toContain("disposition unconfirmed");
      // The original readiness error is preserved as the cause, not replaced by EISDIR.
      expect((failure as Error).cause).toBe(readiness);
      // No guessed reclaim: the tree is still live before this test reclaims it.
      expect(() => process.kill(tree!.leader, 0)).not.toThrow();
      expect(() => process.kill(tree!.child, 0)).not.toThrow();
    } catch (error) {
      verification = error;
    }
    // A failed reclaim and a failed proof are reported beside a failed assertion, never in place of
    // it and never dropped; `reclaimAndProve` composes them before anything is thrown. Without a
    // captured identity this test owns no pid, so cleanup stays with the (already dead) Hub.
    const cleanup = tree === undefined ? undefined : await reclaimAndProve(tree);
    if (verification !== undefined) throw besidePrimary(verification, cleanup);
    if (cleanup !== undefined) throw cleanup;
  });

  it("accepts only one complete run-bound record with two canonical bounded pids", () => {
    // A foreign nonce, a missing terminator, a truncated final token, a second record, a missing
    // field, a reserved selector, an equal pair, a non-canonical spelling, an out-of-range value and
    // this runner's own pid are all unavailable identities, never a destination for a probe or signal.
    const nonce = randomUUID();
    const shapes = [
      "",
      "  ",
      nonce,
      `${nonce} 2`,
      `${nonce} 2 3 4`,
      // No record terminator: a file cut off inside its last pid can still end in canonical bytes.
      `${nonce} 42 43`,
      `${nonce} 42 4`,
      `${nonce} 42 43\r\n`,
      ` ${nonce} 42 43\n`,
      `${nonce} 42 43\n `,
      `${nonce} 42 43\n${nonce} 44 45\n`,
      `${nonce} 0 3\n`,
      `${nonce} 2 0\n`,
      `${nonce} 1 3\n`,
      `${nonce} 2 1\n`,
      `${nonce} 2 2\n`,
      `${nonce} -2 3\n`,
      `${nonce} 2.0 3\n`,
      `${nonce} 02 3\n`,
      `${nonce} 2147483648 3\n`,
      `${nonce} 2 2147483648\n`,
      `${nonce} 2 nope\n`,
      `${nonce} 2 3junk\n`,
      `${randomUUID()} 42 43\n`,
      "42 43\n",
      `${nonce} ${String(process.pid)} 43\n`,
      `${nonce} 42 ${String(process.pid)}\n`,
    ];
    for (const text of shapes) expect(parseSupervisedTree(text, nonce)).toBeUndefined();
    expect(parseSupervisedTree(`${nonce} 42 43\n`, nonce)).toEqual({ leader: 42, child: 43 });
    expect(parseSupervisedTree(`${nonce} 2147483647 42\n`, nonce)).toEqual({ leader: 2_147_483_647, child: 42 });

    // The single-pid record obeys the same framing: no terminator, a second field or a foreign nonce
    // is unavailable, so a survivor is never read as a bare number.
    for (const text of [`${nonce} 42`, ` ${nonce} 42\n`, `${nonce} 42\n${nonce} 43\n`, `${nonce} 1\n`, `${randomUUID()} 42\n`]) {
      expect(parseSupervisedSingle(text, nonce)).toBeUndefined();
    }
    expect(parseSupervisedSingle(`${nonce} 42\n`, nonce)).toBe(42);
  });

  it("probes nothing for a truncated final token or a foreign nonce at the reader boundary", async () => {
    // Both shapes name this run's real pair; only the framing or the nonce is wrong. If the reader
    // accepted either, the settlement would probe and signal the tree — and the spy would see it.
    for (const shape of ["truncated", "foreign-nonce"] as const) {
      const repo = makeRepo();
      temp = repo;
      const home = await managedHome(repo.root, repo.stateDir);
      const dshHome = home.identity.path;
      home.close();
      const nonce = randomUUID();
      const executable = writeFakeRuntime(dshHome, { dumpExit: 0, nonce, hang: true });
      const pids = join(dirname(executable), "hung.pids");
      const invalid = join(dirname(executable), "invalid.pids");
      writeFileSync(invalid, `${nonce} 1 ${String(process.pid)}\n`);
      const assertTmp = join(repo.root, "assert-tmp");
      mkdirSync(assertTmp);

      const readiness = new Error(`readiness failed with a ${shape} pid marker`);
      const signals: number[] = [];
      const spy = vi.spyOn(process, "kill").mockImplementation(((target: number) => {
        signals.push(target);
        return true;
      }) as typeof process.kill);
      let failure: Error | undefined;
      let tree: SupervisedTree | undefined;
      let verification: unknown;
      let invalidContent = "";
      try {
        failure = await runServeToExit(repo.stateDir, {
          dshHome,
          port: 0,
          env: { TMPDIR: assertTmp },
          supervisedTree: () => readTree(invalid, nonce),
          onSpawn: async (child) => {
            // The usable fallback is validated and retained before the Hub loses custody; the
            // invalid marker is rewritten around that same pair, never around a bare number.
            tree = await publishedPids(pids, nonce);
            invalidContent =
              shape === "truncated"
                ? // No terminator and a final token cut short: valid-looking bytes, no record.
                  `${nonce} ${String(tree.leader)} ${String(tree.child).slice(0, -1)}`
                : `${randomUUID()} ${String(tree.leader)} ${String(tree.child)}\n`;
            writeFileSync(invalid, invalidContent);
            child.kill("SIGKILL");
            throw readiness;
          },
        }).then(
          () => undefined,
          (cause: unknown) => cause as Error,
        );
        // The readiness hook killed the Hub directly; the marker read is what the fixture owns here.
        const message = failure?.message ?? "";
        expect(message).toContain(`readiness failed with a ${shape} pid marker`);
        expect(message).toContain("identity unavailable");
        expect(message).toContain("disposition unconfirmed");
        expect(message).not.toContain("killed directly");
        expect((failure as Error).cause).toBe(readiness);
        // A rejected identity is never probed or signalled: the spy saw no liveness probe either,
        // and the tree captured above is what cleanup owns from here on.
        expect(signals).toEqual([]);
        expect(readFileSync(invalid, "utf8")).toBe(invalidContent);
      } catch (error) {
        verification = error;
      }
      // Restored before the reclaim: the invalid marker must never be the signal source, and this
      // cleanup is the fixture's own, reported beside a failed assertion when it fails.
      spy.mockRestore();
      const cleanup = tree === undefined ? undefined : await reclaimAndProve(tree);
      if (verification !== undefined) throw besidePrimary(verification, cleanup);
      if (cleanup !== undefined) throw cleanup;
      await repo.cleanup();
      temp = undefined;
    }
  });

  it("rejects a FIFO or symlinked pid marker without blocking", async () => {
    const repo = makeRepo();
    temp = repo;
    const nonce = randomUUID();
    const pids = join(repo.root, "fifo.pids");
    execFileSync("mkfifo", [pids]);
    // A read of a FIFO without a writer would block a whole-file read; the bounded, non-blocking
    // reader sees a non-regular entry and reports an unavailable identity immediately.
    expect(readTree(pids, nonce)).toBeUndefined();

    const real = join(repo.root, "real.pids");
    writeFileSync(real, `${nonce} 42 43\n`);
    const link = join(repo.root, "link.pids");
    symlinkSync(real, link);
    // A symlink is never followed: the identity of this run is a regular file at its own name.
    expect(readTree(link, nonce)).toBeUndefined();

    const oversized = join(repo.root, "oversized.pids");
    writeFileSync(oversized, `${nonce} 42 43\n${"x".repeat(512)}`);
    expect(readTree(oversized, nonce)).toBeUndefined();
  });

  it("reclaims the supervised tree when the Hub exits without joining it", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = await managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    const nonce = randomUUID();
    const executable = writeFakeRuntime(dshHome, { dumpExit: 0, nonce, hang: true });
    const pids = join(dirname(executable), "hung.pids");
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    let tree: SupervisedTree | undefined;
    const result = await runServeToExit(repo.stateDir, {
      dshHome,
      port: 0,
      env: { TMPDIR: assertTmp },
      supervisedTree: () => tree,
      onSpawn: async (child) => {
        // SIGKILL cannot be handled: the Hub exits ready-path with its detached tree still live.
        tree = await publishedPids(pids, nonce);
        child.kill("SIGKILL");
      },
    });

    // Cleanup is established, and the disposition says the Hub did not own it.
    expect(result.code).toBeNull();
    expect(result.signal).toBe("SIGKILL");
    expect(result.leaksBearer).toBe(false);
    expect(result.treeDisposition).toBe("reclaimed");
    expect(result.treeNotes.join("; ")).toContain("killed directly after the Hub exited without joining it");
    expect(tree).toBeDefined();
    if (tree === undefined) return;
    expect(await awaitTreeGone(tree.leader, { timeoutMs: 2_000 })).toBe("gone");
    expect(await pidGone(tree.child)).toBe(true);
  });

  it("reclaims a captured detached tree when a diagnostic assertion fails", async () => {
    const repo = makeRepo();
    temp = repo;
    const nonce = randomUUID();
    const marker = join(repo.root, "stand-in-pids");
    const custody = join(repo.root, "stand-in-member");
    // An untracked detached leader/member stands in for a startup tree a failed assertion would leak.
    const leaderPid = spawnStandIn(marker, nonce, custody, nonce);
    let childPid: number | undefined;
    let primary: unknown;
    let stop: Error | undefined;
    // Cleanup scope from the launch itself: a custody read that never succeeds cannot strand the group.
    try {
      childPid = await publishedSingle(custody, nonce);
      // The same routine the refusing case runs: here its cleanup succeeds, so the composed path is
      // never taken and the primary-only matcher runs.
      await diagnosticPath(marker, nonce, leaderPid, new Error("diagnostic assertion failed"));
    } catch (cause) {
      primary = cause;
    } finally {
      stop = await stopStandIn(leaderPid, childPid);
    }
    // A normal diagnostic must pass: anything thrown here is an unexpected failure, not a primary.
    standInTail(undefined, primary, stop);
    // The one cleanup owner proved both stand-in pids gone.
    expect(await awaitTreeGone(leaderPid, { timeoutMs: 2_000 })).toBe("gone");
    if (childPid !== undefined) expect(await pidGone(childPid)).toBe(true);
  });

  it("throws the composed diagnostic instead of an assertion when its cleanup refuses", async () => {
    const repo = makeRepo();
    temp = repo;
    const nonce = randomUUID();
    const marker = join(repo.root, "diagnostic-cleanup-pids");
    const custody = join(repo.root, "diagnostic-cleanup-member");
    const leaderPid = spawnStandIn(marker, nonce, custody, nonce);
    const diagnostic = new Error("diagnostic assertion failed");
    const realKill = process.kill.bind(process);
    const groupStrikes: number[] = [];
    let childPid: number | undefined;
    let spy: { mockRestore(): void } | undefined;
    let escaped: unknown;
    let verification: unknown;
    let stop: Error | undefined;
    // Cleanup scope from the launch, before spy setup: a failed custody publication still gets the stop.
    try {
      childPid = await publishedSingle(custody, nonce);
      // An accepted but undelivered group strike: the shared diagnostic's cleanup genuinely fails while
      // the group stays observable, so the composed error is the one that escapes.
      spy = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | 0) => {
        if (target === -leaderPid && signal === "SIGKILL") {
          groupStrikes.push(target);
          return true;
        }
        return realKill(target, signal ?? 0);
      }) as typeof process.kill);
      escaped = await diagnosticPath(marker, nonce, leaderPid, diagnostic).then(
        () => undefined,
        (cause: unknown) => cause,
      );
      // What the real routine escaped: the composed diagnostic, never the primary-only matcher.
      expect(escaped).toBeInstanceOf(Error);
      const composed = escaped as Error;
      expect(composed).not.toBe(diagnostic);
      expect(composed.cause).toBe(diagnostic);
      expect(composed.message).toContain(diagnostic.message);
      expect(composed.message).toContain("cleanup:");
      expect(composed.message).toContain("still running or unconfirmed");
      expect(composed.message).toContain("remained after the reclaim");
      // The routine's one shared re-entry spent this fixture's only group budget.
      expect(groupStrikes).toHaveLength(1);
      expect(treeState(leaderPid)).toBe("alive");
    } catch (cause) {
      verification = cause;
    } finally {
      try {
        // Launch-owned stop/join while the group dispatch is still intercepted: the fixture's teardown
        // never rides on the settlement implementation the case faults.
        stop = await stopStandIn(leaderPid, childPid);
      } finally {
        spy?.mockRestore();
      }
    }
    // The captured diagnostic survives a failed proof and/or teardown, composed beside it.
    standInTail(escaped, verification, stop);
    expect(await awaitTreeGone(leaderPid, { timeoutMs: 2_000 })).toBe("gone");
    if (childPid !== undefined) expect(await pidGone(childPid)).toBe(true);
  });

  it("stops a launched stand-in when its custody publication is omitted", async () => {
    const repo = makeRepo();
    temp = repo;
    const nonce = randomUUID();
    const marker = join(repo.root, "omitted-custody-pids");
    const custody = join(repo.root, "omitted-custody-member");
    // The member exists from launch, but the run-nonce custody record never reaches the parent.
    const launchAt = process.hrtime.bigint();
    const leaderPid = spawnStandIn(marker, nonce, custody, nonce, { custody: "omit" });
    // The valid pair is an independent observer only: it is never this stop's teardown identity.
    let observed: SupervisedTree | undefined;
    let memberAlive = false;
    let premise: Error | undefined;
    let primary: unknown;
    let verification: Error | undefined;
    let stop: Error | undefined;
    // Cleanup scope from the launch: the read that fails is inside it, not a precondition for it.
    try {
      observed = await publishedPids(marker, nonce);
      await publishedSingle(custody, nonce);
      throw new Error("the stand-in published custody it was told to omit");
    } catch (cause) {
      primary = cause;
    } finally {
      // Premise: the pair's member is still running at the teardown boundary, so the leader-only
      // stop below is what removes a live member rather than a group that only held the leader. A
      // refused liveness probe is captured, never allowed to skip the stop.
      if (observed !== undefined) {
        try {
          memberAlive = pidAlive(observed.child);
        } catch (cause) {
          premise = cause instanceof Error ? cause : new Error(String(cause));
        }
      }
      // Only the spawn-owned leader: a teardown that needs a member identity cannot pass this case.
      stop = await stopStandIn(leaderPid);
    }
    // Captured, not asserted: a failed premise or member proof is composed beside the primary first.
    try {
      expect(premise).toBeUndefined();
      expect(observed).toBeDefined();
      expect(memberAlive).toBe(true);
      // The exact single-record refusal: the spawn published a pair, never a custody record.
      expect((primary as Error).message).toBe(`the stand-in published no usable pid at ${custody}`);
      // Rescue never earns, or invents, the acquisition receipt this run never wrote.
      expect(custodyOf(primary)).toBeUndefined();
      const memberGone = observed === undefined ? false : await pidGone(observed.child);
      // Sampled after the last independent observation: the member's disappearance is inside the
      // bound, so the finite self-release can never be credited for removing it.
      const absenceMs = Number(process.hrtime.bigint() - launchAt) / 1e6;
      expect(memberGone).toBe(true);
      expect(absenceMs).toBeLessThan(PRE_RELEASE_PROOF_MS);
    } catch (cause) {
      verification = cause instanceof Error ? cause : new Error(String(cause));
    }
    standInTail(primary, mergeFailures(premise, verification), stop);
  });

  it("stops a spawned stand-in that published neither identity", async () => {
    const repo = makeRepo();
    temp = repo;
    const nonce = randomUUID();
    const marker = join(repo.root, "spawn-only-pids");
    const custody = join(repo.root, "spawn-only-member");
    const ready = join(repo.root, "spawn-only-ready");
    const launchAt = process.hrtime.bigint();
    // Neither record ever leaves the child: only the spawn-owned leader can name the teardown. The
    // witness is written by the grouped member itself once its long-lived loop runs, and carries no
    // pid and no nonce.
    const leaderPid = spawnStandIn(marker, nonce, custody, nonce, { custody: "omit", record: "omit", ready });
    let readySeen = false;
    let sampledAfterAcquisition = false;
    let premise: Error | undefined;
    let primary: unknown;
    let verification: Error | undefined;
    let stop: Error | undefined;
    try {
      // A member that never starts writes no witness, so a leader-only group can never satisfy it.
      await waitForFile(ready, STOP_PROOF_MS);
      readySeen = true;
    } catch (cause) {
      premise = cause instanceof Error ? cause : new Error(String(cause));
    }
    try {
      // The expected acquisition refusal is the captured primary for the composition below.
      await publishedPids(marker, nonce);
    } catch (cause) {
      primary = cause;
    } finally {
      // Every premise is sampled at the teardown boundary, after the acquisition wait: a member
      // that exited during that wait, or a late publication at either path, can no longer pass.
      // Each failure is recorded by name, and a refused observation skips neither the rest nor the
      // stop that follows them.
      sampledAfterAcquisition = primary !== undefined;
      premise = mergeFailures(
        premise,
        samplePremises([
          ["group liveness", () => treeState(leaderPid) === "alive"],
          // A second live, non-zombie process beside the leader: a leader-only group cannot satisfy it.
          ["non-zombie member", () => groupMembers(leaderPid) >= 2],
          // Neither identity path exists: only `ENOENT` counts, so a foreign, malformed or partial
          // publication, or any other lookup refusal, fails this premise with its own cause.
          [`marker path ${marker}`, () => pathAbsent(marker)],
          [`custody path ${custody}`, () => pathAbsent(custody)],
        ]),
      );
      stop = await stopStandIn(leaderPid);
    }
    // Captured, not asserted: the composed error escapes before any matcher can replace it.
    try {
      expect(premise).toBeUndefined();
      expect(readySeen).toBe(true);
      expect(sampledAfterAcquisition).toBe(true);
      expect((primary as Error).message).toBe(`the fake runtime published no usable pids at ${marker}`);
      expect(custodyOf(primary)).toBeUndefined();
      // The member lived only in the killed group: an `ESRCH` group sample and an empty member
      // count prove it went with the group. The clock is sampled after that last observation, so
      // the launch-to-absence bound covers the whole proof and never credits the self-release.
      const groupGone = await awaitTreeGone(leaderPid, { timeoutMs: STOP_PROOF_MS });
      const members = groupMembers(leaderPid);
      const absenceMs = Number(process.hrtime.bigint() - launchAt) / 1e6;
      expect(groupGone).toBe("gone");
      expect(members).toBe(0);
      expect(absenceMs).toBeLessThan(PRE_RELEASE_PROOF_MS);
    } catch (cause) {
      verification = cause instanceof Error ? cause : new Error(String(cause));
    }
    standInTail(primary, mergeFailures(premise, verification), stop);
  });

  it("reclaims a stand-in group when the readiness marker never publishes", async () => {
    const repo = makeRepo();
    temp = repo;
    const nonce = randomUUID();
    const marker = join(repo.root, "delayed-marker");
    const pids = join(repo.root, "stand-in-pids");
    const script = [
      'const { spawn } = require("node:child_process");',
      PUBLISH_RECORD,
      `const child = spawn(process.execPath, ["-e", ${JSON.stringify(STAND_IN_MEMBER)}], { stdio: "ignore" });`,
      'process.on("SIGTERM", () => undefined);',
      `setTimeout(() => process.exit(0), ${STAND_IN_SELF_RELEASE_MS});`,
      `publish(${JSON.stringify(pids)}, ${JSON.stringify(`${nonce} `)} + process.pid + " " + String(child.pid) + "\\n");`,
      "setInterval(() => undefined, 1000);",
    ].join("\n");
    const leader = spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore" });
    const leaderPid = leader.pid;
    if (leaderPid === undefined) throw new Error("stand-in leader did not spawn");
    const realKill = process.kill.bind(process);
    const calls: (readonly [number, NodeJS.Signals | 0])[] = [];
    let spy: { mockRestore(): void } | undefined;
    let tree: SupervisedTree | undefined;
    let first: Settlement | undefined;
    let primary: unknown;
    let stop: Error | undefined;
    try {
      spy = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | 0) => {
        calls.push([target, signal ?? 0]);
        return realKill(target, signal ?? 0);
      }) as typeof process.kill);
      // The readiness marker never appears: the bounded wait fails while the group is live.
      const failure = await waitForFile(marker, 400).then(
        () => undefined,
        (cause: unknown) => cause as Error,
      );
      expect(failure?.message).toContain("within 400 ms");
      // The pair is captured before the only dispatch of this proof, so the member is a known
      // identity rather than a guessed one.
      tree = await publishedPidsOrSettle(pids, nonce, leaderPid);
      const pair = tree;
      expect(() => process.kill(leaderPid, 0)).not.toThrow();
      expect(() => process.kill(pair.child, 0)).not.toThrow();

      // Leader-only settlement: the negative-leader group signal is the only dispatch it can make.
      first = await settleLeaderOnly(leaderPid, "the Hub exited without joining it");
      expect(first.disposition).toBe("reclaimed");
      expect(first.dispatched).toBe(true);
      expect(first.groupDispatched).toBe(true);
      // The group signal itself must have reaped the recorded member. A live child fails this
      // group-only proof even though the paired fallback below could still clean it up.
      expect(calls.filter(([target, signal]) => signal === "SIGKILL" && target === pair.child)).toEqual([]);
      expect(await pidGone(pair.child)).toBe(true);
    } catch (cause) {
      primary = cause;
    } finally {
      try {
        // Launch-owned containment, taken before the spy is released: a spy setup throw or a
        // settlement regression still gets the unmocked group stop.
        stop = await stopStandIn(leaderPid, tree?.child);
      } finally {
        spy?.mockRestore();
      }
    }
    // The shared re-entry keeps the same pair and the real receipt: a failed acquisition's own
    // receipt is reused instead of a fresh group budget, and every failure is composed first.
    let cleanup = await reentry(tree, leaderPid, first, primary);
    if (tree !== undefined) {
      const child = tree.child;
      const proof = await pidGone(child).then(
        (gone) => (gone ? undefined : new Error(`${child} survived the leader-only settlement`)),
        (error: unknown) => new Error(`liveness probe for ${child} failed: ${error instanceof Error ? error.message : String(error)}`),
      );
      if (proof !== undefined) cleanup = cleanup === undefined ? proof : new Error(`${cleanup.message}; ${proof.message}`);
    }
    rawTail(primary, stop, cleanup);
  });

  it("settles a live group with one group kill and no overlapping child kill", async () => {
    const repo = makeRepo();
    temp = repo;
    const nonce = randomUUID();
    const marker = join(repo.root, "settle-pids");
    const script = [
      'const { spawn } = require("node:child_process");',
      PUBLISH_RECORD,
      `const child = spawn(process.execPath, ["-e", ${JSON.stringify(STAND_IN_MEMBER)}], { stdio: "ignore" });`,
      'process.on("SIGTERM", () => undefined);',
      `setTimeout(() => process.exit(0), ${STAND_IN_SELF_RELEASE_MS});`,
      `publish(${JSON.stringify(marker)}, ${JSON.stringify(`${nonce} `)} + process.pid + " " + String(child.pid) + "\\n");`,
      "setInterval(() => undefined, 1000);",
    ].join("\n");
    const leader = spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore" });
    const leaderPid = leader.pid;
    if (leaderPid === undefined) throw new Error("stand-in leader did not spawn");
    const realKill = process.kill.bind(process);
    const calls: (readonly [number, NodeJS.Signals | 0])[] = [];
    let spy: { mockRestore(): void } | undefined;
    let tree: SupervisedTree | undefined;
    let settled: Settlement | undefined;
    let primary: unknown;
    let stop: Error | undefined;
    try {
      spy = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | 0) => {
        calls.push([target, signal ?? 0]);
        return realKill(target, signal ?? 0);
      }) as typeof process.kill);
      tree = await publishedPidsOrSettle(marker, nonce, leaderPid);
      settled = await settleSupervisedTree(tree, "the Hub exited without joining it");

      expect(settled.disposition).toBe("reclaimed");
      expect(settled.dispatched).toBe(true);
      expect(settled.groupDispatched).toBe(true);
      expect(settled.notes.join("; ")).toContain("killed directly after the Hub exited without joining it");
      // Exactly one dispatch, to the run-owned group: the child was in that group, so the fixture
      // never signals the same member twice in one settlement.
      expect(calls.filter(([, signal]) => signal === "SIGKILL")).toEqual([[-tree.leader, "SIGKILL"]]);
      expect(await awaitTreeGone(tree.leader, { timeoutMs: 2_000 })).toBe("gone");
      expect(await pidGone(tree.child)).toBe(true);
    } catch (cause) {
      primary = cause;
    } finally {
      try {
        // Launch-owned containment before the spy is released, so no setup or regression path leaks.
        stop = await stopStandIn(leaderPid, tree?.child);
      } finally {
        spy?.mockRestore();
      }
    }
    // The real first settlement is the fallback's prior, so a later reclaim knows the group kill
    // already happened and cannot be credited as a Hub join.
    const cleanup = tree === undefined ? undefined : await reclaimAndProve(tree, settled);
    rawTail(primary, stop, cleanup);
  });

  it("does not signal a tree whose group probe is unknown", async () => {
    const repo = makeRepo();
    temp = repo;
    const nonce = randomUUID();
    const marker = join(repo.root, "unknown-pids");
    const script = [
      'const { spawn } = require("node:child_process");',
      PUBLISH_RECORD,
      `const child = spawn(process.execPath, ["-e", ${JSON.stringify(STAND_IN_MEMBER)}], { stdio: "ignore" });`,
      'process.on("SIGTERM", () => undefined);',
      `setTimeout(() => process.exit(0), ${STAND_IN_SELF_RELEASE_MS});`,
      `publish(${JSON.stringify(marker)}, ${JSON.stringify(`${nonce} `)} + process.pid + " " + String(child.pid) + "\\n");`,
      "setInterval(() => undefined, 1000);",
    ].join("\n");
    const leader = spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore" });
    const leaderPid = leader.pid;
    if (leaderPid === undefined) throw new Error("stand-in leader did not spawn");
    const realKill = process.kill.bind(process);
    const dispatched: (readonly [number, NodeJS.Signals | 0])[] = [];
    let spy: { mockRestore(): void } | undefined;
    let tree: SupervisedTree | undefined;
    let primary: unknown;
    let settled: Settlement | undefined;
    let stop: Error | undefined;
    try {
      spy = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | 0) => {
        // A group probe that fails for any reason but ESRCH is missing evidence, not permission. Before
        // the pair is captured there is no group to model, so only the real probe runs.
        if (tree !== undefined && target === -tree.leader && (signal ?? 0) === 0) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
        dispatched.push([target, signal ?? 0]);
        return realKill(target, signal ?? 0);
      }) as typeof process.kill);
      tree = await publishedPidsOrSettle(marker, nonce, leaderPid);
      settled = await settleSupervisedTree(tree, "the Hub exited without joining it");
      expect(settled.disposition).toBe("unconfirmed");
      expect(settled.dispatched).toBe(false);
      expect(settled.notes.join("; ")).toContain("kill EPERM");
      expect(dispatched.filter(([, signal]) => signal === "SIGKILL")).toEqual([]);
      // Premise: the tree really was live, so the refusal to signal is the behavior under test.
      expect(() => process.kill(tree!.leader, 0)).not.toThrow();
    } catch (cause) {
      primary = cause;
    } finally {
      try {
        // The refused dispatch left the group live: the launch-owned stop is the real teardown.
        stop = await stopStandIn(leaderPid, tree?.child);
      } finally {
        spy?.mockRestore();
      }
    }
    // The cleanup runs with the real (dispatch-free) settlement as its prior and is composed beside
    // any failed assertion instead of escaping first.
    const cleanup = tree === undefined ? undefined : await reclaimAndProve(tree, settled);
    rawTail(primary, stop, cleanup);
  });

  it("never dispatches a second group kill after an earlier settlement already did", async () => {
    const repo = makeRepo();
    temp = repo;
    const nonce = randomUUID();
    const marker = join(repo.root, "prior-dispatch-pids");
    const script = [
      'const { spawn } = require("node:child_process");',
      PUBLISH_RECORD,
      `const child = spawn(process.execPath, ["-e", ${JSON.stringify(STAND_IN_MEMBER)}], { stdio: "ignore" });`,
      'process.on("SIGTERM", () => undefined);',
      `setTimeout(() => process.exit(0), ${STAND_IN_SELF_RELEASE_MS});`,
      `publish(${JSON.stringify(marker)}, ${JSON.stringify(`${nonce} `)} + process.pid + " " + String(child.pid) + "\\n");`,
      "setInterval(() => undefined, 1000);",
    ].join("\n");
    const leader = spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore" });
    const leaderPid = leader.pid;
    if (leaderPid === undefined) throw new Error("stand-in leader did not spawn");
    const realKill = process.kill.bind(process);
    const groupKills: number[] = [];
    let spy: { mockRestore(): void } | undefined;
    let tree: SupervisedTree | undefined;
    let primary: unknown;
    let first: Settlement | undefined;
    let stop: Error | undefined;
    // The swallow models the first settlement's accepted-but-undelivered group kill only; an
    // acquisition failure before it must still really settle the group this fixture owns.
    let swallowGroupKill = false;
    try {
      spy = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | 0) => {
        // The first attempt's group kill is accepted but the group survives it: the probe stays the
        // only source of truth, so the attempt reports `unconfirmed` and its dispatch.
        if (swallowGroupKill && target === -leaderPid && signal === "SIGKILL") {
          groupKills.push(target);
          return true;
        }
        return realKill(target, signal ?? 0);
      }) as typeof process.kill);
      tree = await publishedPidsOrSettle(marker, nonce, leaderPid);
      swallowGroupKill = true;
      first = await settleSupervisedTree(tree, "the Hub failed to cancel");
      expect(first.disposition).toBe("unconfirmed");
      expect(first.dispatched).toBe(true);
      expect(first.groupDispatched).toBe(true);
      // The fallback receives the actual first settlement: it waits instead of dispatching again,
      // and the first attempt's diagnostics survive into the composed outcome.
      const second = await settleSupervisedTree(tree, "the Hub exited without joining it", first);
      expect(second.disposition).toBe("unconfirmed");
      expect(second.notes.join("; ")).toContain(first.notes.join("; "));
      expect(second.notes.join("; ")).toContain("after a dispatched kill");
      expect(groupKills).toEqual([-leaderPid]);
    } catch (cause) {
      primary = cause;
    } finally {
      try {
        // The mocked dispatch never reached the tree, so the launch-owned stop is the real teardown.
        stop = await stopStandIn(leaderPid, tree?.child);
      } finally {
        spy?.mockRestore();
      }
    }
    // The mocked dispatch is not a prior signal: this cleanup must really dispatch, and its failure
    // is composed beside the launch-owned stop instead of escaping first.
    const cleanup = tree === undefined ? undefined : await reclaimAndProve(tree);
    rawTail(primary, stop, cleanup);
  });

  it("reports a fallback over a prior dispatch as reclaimed, never as a Hub join", async () => {
    const repo = makeRepo();
    temp = repo;
    const nonce = randomUUID();
    const marker = join(repo.root, "prior-reclaim-pids");
    const script = [
      'const { spawn } = require("node:child_process");',
      PUBLISH_RECORD,
      `const child = spawn(process.execPath, ["-e", ${JSON.stringify(STAND_IN_MEMBER)}], { stdio: "ignore" });`,
      'process.on("SIGTERM", () => undefined);',
      `setTimeout(() => process.exit(0), ${STAND_IN_SELF_RELEASE_MS});`,
      `publish(${JSON.stringify(marker)}, ${JSON.stringify(`${nonce} `)} + process.pid + " " + String(child.pid) + "\\n");`,
      "setInterval(() => undefined, 1000);",
    ].join("\n");
    const leader = spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore" });
    const leaderPid = leader.pid;
    if (leaderPid === undefined) throw new Error("stand-in leader did not spawn");
    const realKill = process.kill.bind(process);
    const groupKills: number[] = [];
    let spy: { mockRestore(): void } | undefined;
    let tree: SupervisedTree | undefined;
    let primary: unknown;
    let first: Settlement | undefined;
    let fallback: Settlement | undefined;
    let stop: Error | undefined;
    try {
      spy = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | 0) => {
        if (signal === "SIGKILL" && target < 0) groupKills.push(target);
        return realKill(target, signal ?? 0);
      }) as typeof process.kill);
      tree = await publishedPidsOrSettle(marker, nonce, leaderPid);
      first = await settleSupervisedTree(tree, "the Hub failed to cancel");
      expect(first.disposition).toBe("reclaimed");
      expect(first.dispatched).toBe(true);
      expect(first.groupDispatched).toBe(true);
      expect(first.notes.join("; ")).toContain("killed directly after the Hub failed to cancel");

      // The group is gone now; a fallback that knows the fixture already dispatched must report its
      // own reclaim, not credit the Hub with a join it never performed.
      fallback = await settleSupervisedTree(tree, "the Hub exited without joining it", first);
      expect(fallback.disposition).toBe("reclaimed");
      expect(fallback.dispatched).toBe(true);
      expect(fallback.groupDispatched).toBe(true);
      // Both attempts' notes survive: the fallback repeats the earlier dispatch and adds its own.
      expect(fallback.notes.join("; ")).toContain("killed directly after the Hub failed to cancel");
      expect(fallback.notes.join("; ")).toContain("killed directly after the Hub exited without joining it");
      expect(groupKills).toEqual([-leaderPid]);
    } catch (cause) {
      primary = cause;
    } finally {
      try {
        // Launch-owned containment before the spy is released: no setup or regression path can leak.
        stop = await stopStandIn(leaderPid, tree?.child);
      } finally {
        spy?.mockRestore();
      }
    }
    // The fixture's own cleanup runs with the actual fallback settlement (the real prior), and a
    // failure is composed beside the launch-owned stop instead of replacing either.
    const cleanup = tree === undefined ? undefined : await reclaimAndProve(tree, fallback ?? first);
    rawTail(primary, stop, cleanup);
  });

  it("reclaims a leaderless group instead of reporting it joined", async () => {
    const repo = makeRepo();
    temp = repo;
    const nonce = randomUUID();
    const marker = join(repo.root, "leaderless-pids");
    const survivorFile = join(repo.root, "leaderless-survivor");
    // The survivor publishes its own run-bound single-pid record through the same atomic shape, so
    // the test reads it as a validated identity instead of converting a file to a number.
    const survivorScript = [
      'const fs = require("node:fs");',
      `const temp = ${JSON.stringify(`${survivorFile}.tmp`)};`,
      `fs.writeFileSync(temp, ${JSON.stringify(`${nonce} `)} + String(process.pid) + "\\n");`,
      `fs.renameSync(temp, ${JSON.stringify(survivorFile)});`,
      'process.on("SIGTERM", () => undefined);',
      `setTimeout(() => process.exit(0), ${STAND_IN_SELF_RELEASE_MS});`,
      "setInterval(() => undefined, 1000);",
    ].join(" ");
    const script = [
      'const { spawn } = require("node:child_process");',
      PUBLISH_RECORD,
      // The survivor keeps the group alive after both recorded pids exit.
      `const survivor = spawn(process.execPath, ["-e", ${JSON.stringify(survivorScript)}], { stdio: "ignore" });`,
      'const child = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 50)"], { stdio: "ignore" });',
      `publish(${JSON.stringify(marker)}, ${JSON.stringify(`${nonce} `)} + process.pid + " " + String(child.pid) + "\\n");`,
      "setTimeout(() => process.exit(0), 120);",
      "",
    ].join("\n");
    const leader = spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore" });
    const leaderPid = leader.pid;
    if (leaderPid === undefined) throw new Error("stand-in leader did not spawn");
    const realKill = process.kill.bind(process);
    const calls: (readonly [number, NodeJS.Signals | 0])[] = [];
    let spy: { mockRestore(): void } | undefined;
    let survivor: number | undefined;
    let tree: SupervisedTree | undefined;
    let settled: Settlement | undefined;
    let failure: unknown;
    let stop: Error | undefined;
    try {
      spy = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | 0) => {
        calls.push([target, signal ?? 0]);
        return realKill(target, signal ?? 0);
      }) as typeof process.kill);
      tree = await publishedPidsOrSettle(marker, nonce, leaderPid);
      survivor = await publishedSingle(survivorFile, nonce);
      // Premise: both recorded pids are gone while their group still has the survivor in it.
      expect(await pidGone(tree.leader)).toBe(true);
      expect(await pidGone(tree.child)).toBe(true);
      expect(treeState(tree.leader)).toBe("alive");

      settled = await settleSupervisedTree(tree, "the Hub exited without joining it");
      expect(settled.disposition).toBe("reclaimed");
      expect(settled.dispatched).toBe(true);
      expect(settled.groupDispatched).toBe(true);
      expect(calls.filter(([, signal]) => signal === "SIGKILL")).toEqual([[-tree.leader, "SIGKILL"]]);
      expect(await pidGone(survivor)).toBe(true);
      expect(await awaitTreeGone(tree.leader, { timeoutMs: 2_000 })).toBe("gone");
    } catch (error) {
      failure = error;
    } finally {
      try {
        // Launch-owned containment before the spy is released: the survivor lives in the killed group.
        stop = await stopStandIn(leaderPid, tree?.child);
      } finally {
        spy?.mockRestore();
      }
    }
    // The shared re-entry runs on every path, including a failed survivor wait: the captured pair is
    // used with the actual settlement as prior, and only a premise that never acquired takes the
    // spawn-owned leader with the failed acquisition's own receipt.
    let cleanup = await reentry(tree, leaderPid, settled, failure);
    if (survivor !== undefined) {
      const proof = await pidGone(survivor).then(
        (gone) => (gone ? undefined : new Error(`${survivor} survived the group reclaim`)),
        (error: unknown) => new Error(`liveness probe for ${survivor} failed: ${error instanceof Error ? error.message : String(error)}`),
      );
      if (proof !== undefined) cleanup = cleanup === undefined ? proof : new Error(`${cleanup.message}; ${proof.message}`);
    }
    rawTail(failure, stop, cleanup);
  });

  async function memberOnlyScenario(repo: TempRepo, executable = process.execPath, premise?: (custody: PairCustody) => void) {
    const nonce = randomUUID();
    const marker = join(repo.root, "member-only-pids");
    // The member leads its own group, so the recorded leader's group can be gone while it lives.
    const scriptFor = (memberPid: number): string =>
      [
        PUBLISH_RECORD,
        `publish(${JSON.stringify(marker)}, ${JSON.stringify(`${nonce} `)} + process.pid + " " + ${JSON.stringify(String(memberPid))} + "\\n");`,
        "setTimeout(() => process.exit(0), 120);",
        "",
      ].join("\n");
    const realKill = process.kill.bind(process);
    const calls: (readonly [number, NodeJS.Signals | 0])[] = [];
    let spy: { mockRestore(): void } | undefined;
    let tree: SupervisedTree | undefined;
    let settled: Settlement | undefined;
    let outcome: PairOutcome;
    // Custody from the member's own spawn: the second launch and the spy setup run inside the
    // shared boundary, so a refused launch can never strand the member it already acquired.
    try {
      outcome = await launchPairInCustody(
        (memberPid) => launchLeader(executable, ["-e", scriptFor(memberPid)]),
        async (_memberPid, leaderPid) => {
          spy = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | 0) => {
            calls.push([target, signal ?? 0]);
            return realKill(target, signal ?? 0);
          }) as typeof process.kill);
          tree = await publishedPidsOrSettle(marker, nonce, leaderPid);
          // Premise: the recorded group is gone, its leader is gone, and the recorded member is live.
          expect(await pidGone(tree.leader)).toBe(true);
          expect(treeState(tree.leader)).toBe("gone");
          expect(() => process.kill(tree!.child, 0)).not.toThrow();

          settled = await settleSupervisedTree(tree, "the Hub exited without joining it");
          // The only signal was the direct member kill; no group kill was available or sent.
          expect(settled.disposition).toBe("reclaimed");
          expect(settled.dispatched).toBe(true);
          expect(settled.groupDispatched).toBe(false);
          expect(calls.filter(([, signal]) => signal === "SIGKILL")).toEqual([[tree.child, "SIGKILL"]]);
          expect(await pidGone(tree.child)).toBe(true);
          return tree.child;
        },
        premise,
      );
    } finally {
      spy?.mockRestore();
    }
    return { outcome, tree, settled };
  }

  it("reclaims a member-only dispatch instead of reporting a Hub join", async () => {
    const repo = makeRepo();
    temp = repo;
    const { outcome, tree, settled } = await memberOnlyScenario(repo);
    const cleanup = tree === undefined ? undefined : await reclaimAndProve(tree, settled);
    rawTail(outcome.primary, outcome.stop, cleanup);
  });

  async function unpublishedScenario(repo: TempRepo, executable = process.execPath, onPremise?: (custody: PairCustody) => void) {
    const nonce = randomUUID();
    const marker = join(repo.root, "unpublished-member-pids");
    // The member leads its own group and the leader never publishes a pair, so the failed
    // acquisition can only settle the leader's group; the shared boundary's launch handle is the
    // one owner that can still reach this member.
    const launchAt = process.hrtime.bigint();
    let memberLive = false;
    let premise: Error | undefined;
    // The leader launch and the refused acquisition both run inside the member's custody scope, so
    // a refused second launch still owes the member this boundary acquired first.
    const outcome = await launchPairInCustody(
      () =>
        launchLeader(executable, [
          "-e",
          `process.on("SIGTERM", () => undefined); setTimeout(() => process.exit(0), ${STAND_IN_SELF_RELEASE_MS}); setInterval(() => undefined, 1000);`,
        ]),
      async (_memberPid, leaderPid) => {
        // The acquisition fails on its own bounded wait and settles only the leader's group.
        await publishedPidsOrSettle(marker, nonce, leaderPid);
        return undefined;
      },
      // Premise at the teardown boundary, before the stop: a refused liveness probe is captured,
      // never allowed to skip either independent stop.
      (custody) => {
        premise = samplePremises([["member liveness", () => (memberLive = pidAlive(custody.memberPid))]]);
        onPremise?.(custody);
      },
    );
    return { outcome, premise, memberLive, launchAt };
  }

  it("joins a launch-owned detached member when the pair never publishes", async () => {
    const repo = makeRepo();
    temp = repo;
    const { outcome, premise, memberLive, launchAt } = await unpublishedScenario(repo);
    let inspection: Error | undefined;
    const memberPid = outcome.custody?.memberPid;
    // Captured, not asserted first: an unexpected setup or stop failure escapes beside the primary.
    try {
      expect(premise).toBeUndefined();
      expect(memberLive).toBe(true);
      expect((outcome.primary as Error).message).toContain("published no usable pids");
      expect(custodyOf(outcome.primary)).toBeDefined();
      const memberGone = memberPid === undefined ? false : await pidGone(memberPid);
      const leaderPid = outcome.custody?.leaderPid;
      const leaderGone = leaderPid === undefined ? "gone" : await awaitTreeGone(leaderPid, { timeoutMs: STOP_PROOF_MS });
      // Sampled after the last independent observation: the member was joined by the fixture's own
      // stop inside the bound, so its finite self-release can never be credited.
      const absenceMs = Number(process.hrtime.bigint() - launchAt) / 1e6;
      expect(memberGone).toBe(true);
      expect(leaderGone).toBe("gone");
      expect(absenceMs).toBeLessThan(PRE_RELEASE_PROOF_MS);
    } catch (cause) {
      inspection = cause instanceof Error ? cause : new Error(String(cause));
    }
    standInTail(outcome.primary, mergeFailures(outcome.premise, mergeFailures(premise, inspection)), outcome.stop);
  });

  it.each([
    ["member-only", memberOnlyScenario],
    ["unpublished", unpublishedScenario],
  ])("joins an acquired member when the %s second launch is refused", async (_label, scenario) => {
    const repo = makeRepo();
    temp = repo;
    const missing = join(repo.root, "missing-stand-in-runtime");
    // The boundary owns the member from its own spawn; the second launch below is a real refusal,
    // so the same scope owes a stop for the child it already acquired.
    const launchAt = process.hrtime.bigint();
    let memberLive = false;
    let premise: Error | undefined;
    let verification: Error | undefined;
    const { outcome } = await scenario(repo, missing, ({ memberPid }) => {
      premise = samplePremises([["member liveness", () => (memberLive = pidAlive(memberPid))]]);
    });
    try {
      expect(premise).toBeUndefined();
      expect(memberLive).toBe(true);
      expect(outcome.custody?.leaderPid).toBeUndefined();
      // The actual refusal, not a fabricated undefined-pid error: code, syscall and path survive.
      const refusal = outcome.primary as NodeJS.ErrnoException;
      expect(refusal.code).toBe("ENOENT");
      expect(refusal.path).toBe(missing);
      expect(refusal.syscall).toBe(`spawn ${missing}`);
      expect(outcome.stop).toBeUndefined();
      // The member the refused launch would have stranded is gone inside the pre-release bound, so
      // its finite self-release can never stand in for the stop.
      const memberPid = outcome.custody?.memberPid;
      const memberGone = memberPid === undefined ? false : await pidGone(memberPid);
      const absenceMs = Number(process.hrtime.bigint() - launchAt) / 1e6;
      expect(memberGone).toBe(true);
      expect(absenceMs).toBeLessThan(PRE_RELEASE_PROOF_MS);
    } catch (cause) {
      verification = cause instanceof Error ? cause : new Error(String(cause));
    }
    standInTail(outcome.primary, mergeFailures(outcome.premise, mergeFailures(premise, verification)), outcome.stop);
  });

  // The two refusal forms a probe adapter can produce for the declared promise-returning callback:
  // a throw before it returns anything, and a rejected promise.
  const probeRefusals: [string, () => Promise<boolean>][] = [
    [
      "synchronous throw",
      () => {
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      },
    ],
    ["rejected promise", () => Promise.reject(Object.assign(new Error("kill EPERM"), { code: "EPERM" }))],
  ];

  it.each(probeRefusals)("stops each acquired child when one probe refuses with a %s", async (_label, probe) => {
    const repo = makeRepo();
    temp = repo;
    // Two real detached children: the member the fixture owns from its own spawn, then a leader.
    const launchAt = process.hrtime.bigint();
    const member = spawn(process.execPath, ["-e", STAND_IN_MEMBER], { detached: true, stdio: "ignore" });
    member.unref();
    const memberPid = member.pid;
    if (memberPid === undefined) throw new Error("detached stand-in member did not spawn");
    let leaderPid: number | undefined;
    let live = false;
    let primary: unknown;
    let stop: Error | undefined;
    let verification: Error | undefined;
    try {
      leaderPid = await launchLeader(process.execPath, ["-e", STAND_IN_MEMBER]);
      live = pidAlive(memberPid) && pidAlive(leaderPid);
      throw new Error("captured primary beside a refused probe");
    } catch (cause) {
      primary = cause;
    }
    const expectedStop = `liveness probe for detached member ${memberPid} failed: kill EPERM`;
    const absence = { member: false, leader: false };
    const expected = await containFailure(
      async () => {
        try {
          stop = await stopRawPair(memberPid, leaderPid, undefined, probe);
        } catch (cause) {
          verification = cause instanceof Error ? cause : new Error(String(cause));
        }
        const memberObservation = await settle(pidGone(memberPid));
        const leaderObservation = await settle(
          leaderPid === undefined ? Promise.resolve("gone" as const) : awaitTreeGone(leaderPid, { timeoutMs: STOP_PROOF_MS }),
        );
        absence.member = memberObservation.ok && memberObservation.value;
        absence.leader = leaderObservation.ok && leaderObservation.value === "gone";
        const absenceMs = Number(process.hrtime.bigint() - launchAt) / 1e6;
        if (!memberObservation.ok) verification = mergeFailures(memberObservation.error, verification);
        if (!leaderObservation.ok) verification = mergeFailures(leaderObservation.error, verification);
        try {
          expect(live).toBe(true);
          if (memberObservation.ok) expect(memberObservation.value).toBe(true);
          if (leaderObservation.ok) expect(leaderObservation.value).toBe("gone");
          expect(absenceMs).toBeLessThan(PRE_RELEASE_PROOF_MS);
        } catch (cause) {
          verification = mergeFailures(verification, cause instanceof Error ? cause : new Error(String(cause)));
        }
        return refusedProbeOutcome(primary, verification, stop, expectedStop);
      },
      () => backupRawPair(memberPid, leaderPid, absence),
    );
    let escaped: unknown;
    try {
      standInTail(primary, undefined, stop);
    } catch (cause) {
      escaped = cause;
    }
    expect(escaped).toBeInstanceOf(Error);
    const composed = escaped as Error;
    expect(composed).not.toBe(stop);
    expect(composed.message).toBe(expected.message);
    // The escape keeps the primary beside the refused probe, never the probe alone.
    expect(composed.cause).toBe(primary);
    expect(composed.message).toContain("captured primary beside a refused probe");
    expect(composed.message).toContain(expectedStop);
  });

  it("does not signal a confirmed-gone member when failed-gate backup stops the leader", async () => {
    const memberPid = await launchMember();
    let leaderPid: number | undefined;
    let memberGone = false;
    let leaderGone = false;
    const calls: number[] = [];
    const primary = new Error("leader absence was not proven");
    try {
      leaderPid = await launchLeader(process.execPath, ["-e", STAND_IN_MEMBER]);
      const memberStop = await stopDetachedMember(memberPid);
      memberGone = await pidGone(memberPid);
      expect(memberStop).toBeUndefined();
      expect(memberGone).toBe(true);
      expect(pidAlive(leaderPid)).toBe(true);
      await expect(containFailure(
        async () => { throw primary; },
        () => backupRawPair(
          memberPid,
          leaderPid,
          { member: memberGone, leader: false },
          async (pid) => { calls.push(pid); return undefined; },
          async (pid) => { calls.push(-pid); return stopStandIn(pid); },
        ),
      )).rejects.toBe(primary);
      leaderGone = (await awaitTreeGone(leaderPid, { timeoutMs: STOP_PROOF_MS })) === "gone";
      expect(calls).toEqual([-leaderPid]);
      expect(leaderGone).toBe(true);
    } finally {
      if (!memberGone) await stopDetachedMember(memberPid);
      if (leaderPid !== undefined && !leaderGone) await stopStandIn(leaderPid);
    }
  });

  it("fails the refused-probe gate with the captured primary and the complete stop diagnostic", () => {
    const primary = new Error("captured primary beside a refused probe");
    const expectedStop = "liveness probe for detached member 11 failed: kill EPERM";
    const capture = (verification: Error | undefined, stop: Error | undefined): Error => {
      try {
        refusedProbeOutcome(primary, verification, stop, expectedStop);
      } catch (cause) {
        return cause as Error;
      }
      throw new Error("the refused-probe gate accepted an unproven stop");
    };
    // A failed independent proof is never admitted by the exact diagnostic it accompanies.
    const verification = new Error("independent member absence was not proven");
    const failedProof = capture(verification, new Error(expectedStop));
    expect(failedProof.cause).toBe(primary);
    expect(failedProof.message).toContain(primary.message);
    expect(failedProof.message).toContain(verification.message);
    expect(failedProof.message).toContain(expectedStop);
    // Additional stop evidence fails even when the injected diagnostic is only a prefix of it.
    const stop = new Error(`${expectedStop}; leader 11 remained after the launch-owned stop`);
    const extra = capture(undefined, stop);
    expect(extra.cause).toBe(primary);
    expect(extra.message).toContain(primary.message);
    expect(extra.message).toContain("instead of the injected member diagnostic");
    expect(extra.message).toContain(stop.message);
    // Missing stop evidence takes the same primary-preserving path.
    const missing = capture(undefined, undefined);
    expect(missing.cause).toBe(primary);
    expect(missing.message).toContain("instead of the injected member diagnostic");
  });

  it("keeps two simultaneous observation failures beside the acquisition and stop", () => {
    const repo = makeRepo();
    temp = repo;
    // A regular file stands in for an unsearchable parent: both identity lookups refuse with
    // ENOTDIR, deterministically and without relying on filesystem permissions.
    const file = join(repo.root, "not-a-directory");
    writeFileSync(file, "");
    const marker = join(file, "marker");
    const custody = join(file, "custody");
    const receipt: Settlement = {
      disposition: "unconfirmed",
      notes: ["supervised tree group 7 still running or unconfirmed; disposition unconfirmed"],
      dispatched: false,
      groupDispatched: false,
    };
    const acquisition = Object.assign(new Error(`the fake runtime published no usable pids at ${marker}`), {
      custody: receipt,
    });
    const stop = new Error("group 41 is alive after the launch-owned stop");
    // Both path observations refuse at the same boundary: neither may hide the other.
    const failures = samplePremises([
      [`marker path ${marker}`, () => pathAbsent(marker)],
      [`custody path ${custody}`, () => pathAbsent(custody)],
    ]);
    let escaped: unknown;
    try {
      standInTail(acquisition, failures, stop);
    } catch (cause) {
      escaped = cause;
    }
    expect(escaped).toBeInstanceOf(Error);
    const composed = escaped as Error;
    // Both named diagnostics, the acquisition and the actual stop evidence survive together, and
    // the failed observation never replaces the receipt the acquisition already carried.
    expect(composed.message).toContain(`marker path ${marker}: path ${marker} could not be observed: ENOTDIR`);
    expect(composed.message).toContain(`custody path ${custody}: path ${custody} could not be observed: ENOTDIR`);
    expect(composed.message).toContain(acquisition.message);
    expect(composed.message).toContain(stop.message);
    expect(composed.cause).toBe(acquisition);
    expect(custodyOf(composed)).toBe(receipt);
  });

  it("settles the owned leader when the stand-in never publishes a usable pair", async () => {
    const repo = makeRepo();
    temp = repo;
    const nonce = randomUUID();
    const foreignNonce = randomUUID();
    const marker = join(repo.root, "missing-pids");
    const custody = join(repo.root, "missing-member");
    // The record exists but carries a foreign nonce: no pair of this run is ever published, so
    // acquisition fails while the fixture already owns a live leader and its group.
    const leaderPid = spawnStandIn(marker, foreignNonce, custody, nonce);

    let childPid: number | undefined;
    let failure: Error | undefined;
    let verification: unknown;
    let stop: Error | undefined;
    // Cleanup scope from the launch: the member identity read is inside it, not a precondition.
    try {
      childPid = await publishedSingle(custody, nonce);
      // Synchronized on the controlled publisher, so the negative reader is invoked over a live
      // owned group instead of racing a record it may not have written yet. This bounded read is
      // only the liveness premise; the foreign pair is never this run's cleanup identity.
      await waitForFile(marker);
      const foreign = readTree(marker, foreignNonce);
      expect(foreign).toBeDefined();
      if (foreign === undefined) throw new Error("the stand-in published no readable foreign pair");
      expect(treeState(foreign.leader)).toBe("alive");
      expect(() => process.kill(foreign.child, 0)).not.toThrow();

      // Custody starts at launch: the marker failure escapes only after the owned group is settled.
      failure = await publishedPidsOrSettle(marker, nonce, leaderPid).then(
        () => undefined,
        (cause: unknown) => cause as Error,
      );
      expect(failure?.message).toContain("published no usable pids");
      // Cleanup was deterministic here, so the marker error is the whole diagnostic.
      expect(failure?.message).not.toContain("cleanup:");
      // The acquisition's own receipt is real: one leader-only settlement reclaimed the group.
      expect(custodyOf(failure)).toMatchObject({ disposition: "reclaimed", dispatched: true, groupDispatched: true });
      expect(await awaitTreeGone(leaderPid, { timeoutMs: 2_000 })).toBe("gone");
      expect(await pidGone(childPid)).toBe(true);
    } catch (cause) {
      verification = cause;
    } finally {
      // Launch-owned bounded stop/join, taken from spawn publications only: it runs even when the
      // proof above regressed and never counts as the acquisition's own cleanup.
      stop = await stopStandIn(leaderPid, childPid);
    }
    // The captured acquisition error keeps its text and cause beside any failed teardown.
    standInTail(failure, verification, stop);
  });

  it("does not open a second group budget after a failed acquisition strike", async () => {
    const repo = makeRepo();
    temp = repo;
    const nonce = randomUUID();
    const marker = join(repo.root, "acknowledged-pids");
    const custody = join(repo.root, "acknowledged-member");
    // A foreign nonce: this run can never acquire the pair, while its leader-owned group stays live.
    const leaderPid = spawnStandIn(marker, randomUUID(), custody, nonce);
    const realKill = process.kill.bind(process);
    const groupStrikes: number[] = [];
    let childPid: number | undefined;
    let spy: { mockRestore(): void } | undefined;
    let failure: Error | undefined;
    let verification: unknown;
    let stop: Error | undefined;
    // Cleanup scope from the launch, before spy setup: a failed member read still gets the stop.
    try {
      childPid = await publishedSingle(custody, nonce);
      // An acknowledged but undelivered group strike: the fixture pays for the one group signal while
      // the group stays observable through the whole bound, the exact shape of an unconfirmed dispatch.
      spy = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | 0) => {
        if (target === -leaderPid && signal === "SIGKILL") {
          groupStrikes.push(target);
          return true;
        }
        return realKill(target, signal ?? 0);
      }) as typeof process.kill);
      await waitForFile(marker);
      expect(treeState(leaderPid)).toBe("alive");

      failure = await publishedPidsOrSettle(marker, nonce, leaderPid).then(
        () => undefined,
        (cause: unknown) => cause as Error,
      );
      // The acquisition's own strike and its unconfirmed receipt survive on the escaped diagnostic,
      // so nothing downstream has to rebuild them from its text.
      const carried = custodyOf(failure);
      expect(carried).toMatchObject({ disposition: "unconfirmed", dispatched: true, groupDispatched: true });
      expect(failure?.message).toContain("published no usable pids");
      expect(failure?.message).toContain("still running or unconfirmed");
      expect(failure?.message).toContain("remained after the reclaim");
      // That group kill never reached the OS, so the group is still observable and the proof fails.
      expect(groupStrikes).toHaveLength(1);
      expect(treeState(leaderPid)).toBe("alive");

      // The actual shared re-entry, driven with the carried receipt while the group stays observable
      // and the strike counter is active: it waits on the spent budget instead of striking again.
      const denied = await reentry(undefined, leaderPid, undefined, failure);
      expect(denied).toBeDefined();
      // Dropping the carried prior at that shared handoff opens a second acknowledged dispatch here,
      // so the dispatch count is the first thing this re-entry proves.
      expect(groupStrikes).toHaveLength(1);
      expect(treeState(leaderPid)).toBe("alive");
      expect(denied?.message).toContain("still running after a dispatched kill");
      expect(denied?.message).toContain("remained after the reclaim");
      // The carried attempt's diagnostics stay at the head of the re-entry, never rewritten.
      expect(denied?.message?.startsWith(carried?.notes.join("; ") ?? "")).toBe(true);
      expect(carried?.notes).toContain(`supervised tree group ${leaderPid} still running or unconfirmed; disposition unconfirmed`);
    } catch (cause) {
      verification = cause;
    } finally {
      try {
        // Launch-owned stop/join while the group dispatch is still intercepted: direct custody, not a
        // second settlement, so the teardown does not depend on the code this case faults.
        stop = await stopStandIn(leaderPid, childPid);
      } finally {
        spy?.mockRestore();
      }
    }
    // The captured marker error and its unconfirmed receipt survive a failed proof and/or teardown.
    standInTail(failure, verification, stop);
    // The teardown never rewrites the acquisition's own record, and the stand-in is now proven gone.
    expect(custodyOf(failure)?.disposition).toBe("unconfirmed");
    expect(await awaitTreeGone(leaderPid, { timeoutMs: 2_000 })).toBe("gone");
    if (childPid !== undefined) expect(await pidGone(childPid)).toBe(true);
  });

  it("keeps a captured acquisition error beside a refused launch-owned stop", async () => {
    const repo = makeRepo();
    temp = repo;
    const nonce = randomUUID();
    const marker = join(repo.root, "escaped-member-pids");
    const custody = join(repo.root, "escaped-member");
    // The member stays in the leader's group, so the real group kill below reaches it: only the
    // narrow member observation may refuse, never a detached raw rescue.
    const leaderPid = spawnStandIn(marker, randomUUID(), custody, nonce);
    const realKill = process.kill.bind(process);
    let childPid: number | undefined;
    let failure: Error | undefined;
    let verification: unknown;
    let stop: Error | undefined;
    let spy: { mockRestore(): void } | undefined;
    // Cleanup scope from the launch: the read that fails is inside it, not a precondition for it.
    try {
      childPid = await publishedSingle(custody, nonce);
      // Only the settlement's group probe is refused: it cannot dispatch, so the group stays live
      // for the launch-owned stop. Every other signal and probe in this case is the real one.
      spy = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | 0) => {
        if (target === -leaderPid && (signal ?? 0) === 0) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
        return realKill(target, signal ?? 0);
      }) as typeof process.kill);
      // A captured acquisition error: the foreign pair never matches this run's nonce, and the
      // refused group probe leaves the live group to the stop under test.
      failure = await publishedPidsOrSettle(marker, nonce, leaderPid).then(
        () => undefined,
        (cause: unknown) => cause as Error,
      );
      // The acquisition really ran and really owns an unconfirmed, dispatch-free receipt.
      expect(failure?.message).toContain("published no usable pids");
      expect(custodyOf(failure)).toMatchObject({ disposition: "unconfirmed", dispatched: false, groupDispatched: false });
    } catch (cause) {
      verification = cause;
    } finally {
      try {
        // The narrow seam: the group kill and the group/leader proof are real; only the member
        // observation fails, so the stop's own diagnostic is exactly the member-only one.
        stop = await stopStandIn(leaderPid, childPid, {
          probeMember: () => Promise.reject(Object.assign(new Error("kill EPERM"), { code: "EPERM" })),
        });
      } finally {
        spy?.mockRestore();
      }
    }
    // The caller's one escape: the shared path validates the actual tail escape against the
    // composition rebuilt from the captured acquisition, any premise failure, the real stop
    // evidence and a missing expected diagnostic, then inspects that actual escape.
    const expectedStop = `liveness probe for member ${childPid ?? 0} failed: kill EPERM`;
    refusedStopEscape(failure, verification, stop, expectedStop, {
      inspect: (composed) => {
        expect(composed).not.toBe(failure);
        // The captured primary keeps its text and its original causal value beside the stop failure.
        expect(failure).toBeDefined();
        const primary = failure as Error;
        expect(primary.cause).toBeInstanceOf(Error);
        expect(composed.cause).toBe(primary.cause);
        // The exact composed message: the acquisition's own text plus the exact member-only stop.
        expect(composed.message).toBe(`${primary.message}; cleanup: ${expectedStop}`);
        // The real receipt the acquisition carried is still the same object on the composed error.
        expect(custodyOf(composed)).toBe(custodyOf(primary));
        // Without a primary, the teardown failure is the whole failure.
        let standalone: unknown;
        try {
          standInTail(undefined, undefined, stop);
        } catch (cause) {
          standalone = cause;
        }
        expect(standalone).toBe(stop);
      },
    });
  });

  it("composes a missing refused-stop diagnostic from the captured acquisition", () => {
    const receipt: Settlement = {
      disposition: "unconfirmed",
      notes: ["supervised tree group 7 still running or unconfirmed; disposition unconfirmed"],
      dispatched: false,
      groupDispatched: false,
    };
    const readiness = new Error("readiness failed while the tree was live");
    const primary = Object.assign(new Error("acquisition failed"), { cause: readiness, custody: receipt });
    const expectedStop = "liveness probe for member 11 failed: kill EPERM";
    // The stop reported nothing at all: the caller must still compose the acquisition and receipt.
    const absent = refusedStopEscape(primary, undefined, undefined, expectedStop);
    expect(absent).not.toBe(primary);
    expect(absent.cause).toBe(readiness);
    expect(absent.message).toContain("acquisition failed");
    expect(absent.message).toContain("the launch-owned stop reported no member-only diagnostic");
    expect(custodyOf(absent)).toBe(receipt);
    // A malformed stop result is kept beside the missing expected diagnostic, never dropped.
    const malformed = refusedStopEscape(primary, undefined, new Error("a different stop outcome"), expectedStop);
    expect(malformed.message).toContain("acquisition failed");
    expect(malformed.message).toContain("a different stop outcome");
    expect(malformed.message).toContain("the launch-owned stop reported no member-only diagnostic");
    expect(malformed.cause).toBe(readiness);
    expect(custodyOf(malformed)).toBe(receipt);
    // A captured verification failure is composed exactly as the intended path composes it.
    const intended = refusedStopEscape(primary, undefined, new Error(expectedStop), expectedStop);
    expect(intended.message).toBe(`${primary.message}; cleanup: ${expectedStop}`);
    expect(custodyOf(intended)).toBe(receipt);

    // An actual escape that is structurally sound but is not the tail's own object is still
    // returned as it is: the caller never substitutes a reconstruction for the actual error.
    const verification = new Error("premise failed");
    const stop = new Error("a different stop outcome");
    const composedText = besidePrimary(primary, mergeFailures(verification, stop)).message;
    const actual = Object.assign(new Error(composedText), { cause: readiness });
    carryReceipt(actual, primary);
    const returned = refusedStopEscape(primary, verification, stop, expectedStop, {
      tail: () => {
        throw actual;
      },
    });
    expect(returned).toBe(actual);
    expect(returned.message).toBe(composedText);
    expect(returned.cause).toBe(readiness);
    expect(custodyOf(returned)).toBe(receipt);

    // A text-identical tail error with no cause is rejected: the fallback keeps the captured
    // acquisition, the verification and stop evidence, the exact cause and the receipt.
    const captureFallback = (tail: () => void): Error => {
      try {
        refusedStopEscape(primary, verification, stop, expectedStop, { tail });
      } catch (cause) {
        return cause as Error;
      }
      throw new Error("the refused-stop path accepted a defective tail");
    };
    const noCause = captureFallback(() => {
      throw new Error(composedText);
    });
    expect(noCause.message).toBe(`${composedText}; cleanup: the shared tail dropped the primary cause`);
    expect(noCause.cause).toBe(readiness);
    expect(custodyOf(noCause)).toBe(receipt);
    expect(noCause.message).toContain("premise failed");
    // The same text with the right cause but no receipt is rejected for the missing receipt.
    const noReceipt = captureFallback(() => {
      throw Object.assign(new Error(composedText), { cause: readiness });
    });
    expect(noReceipt.message).toBe(`${composedText}; cleanup: the shared tail dropped the acquisition receipt`);
    expect(noReceipt.cause).toBe(readiness);
    expect(custodyOf(noReceipt)).toBe(receipt);
    // A tail that returns without escaping is an explicit mismatch, never a silent pass.
    const returnedTail = captureFallback(() => undefined);
    expect(returnedTail.message).toBe(`${composedText}; cleanup: the shared tail returned without escaping`);
    expect(custodyOf(returnedTail)).toBe(receipt);

    // A throwing inspection runs on the actual escape through the same path: its failure is
    // appended to that escape, never substituted for it.
    let inspectionFailure: Error | undefined;
    try {
      refusedStopEscape(primary, undefined, new Error(expectedStop), expectedStop, {
        inspect: () => {
          throw new Error("inspection failed");
        },
      });
    } catch (cause) {
      inspectionFailure = cause as Error;
    }
    expect(inspectionFailure?.message).toBe(`${primary.message}; cleanup: ${expectedStop}; cleanup: inspection failed`);
    expect(inspectionFailure?.cause).toBe(readiness);
    expect(custodyOf(inspectionFailure)).toBe(receipt);
  });

  it("keeps the acquisition receipt when a wrapped primary is composed again", async () => {
    const repo = makeRepo();
    temp = repo;
    const nonce = randomUUID();
    const marker = join(repo.root, "recomposed-pids");
    const custody = join(repo.root, "recomposed-member");
    // A foreign nonce: this run never acquires the pair, while its leader-owned group stays live.
    const leaderPid = spawnStandIn(marker, randomUUID(), custody, nonce);
    const realKill = process.kill.bind(process);
    let childPid: number | undefined;
    let primary: Error | undefined;
    let verification: unknown;
    let stop: Error | undefined;
    let spy: { mockRestore(): void } | undefined;
    try {
      childPid = await publishedSingle(custody, nonce);
      // Only the group probe is refused, so the failed acquisition wraps the marker error with its
      // diagnostics and carries the real `Settlement` on `custody`.
      spy = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | 0) => {
        if (target === -leaderPid && (signal ?? 0) === 0) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
        return realKill(target, signal ?? 0);
      }) as typeof process.kill);
      primary = await publishedPidsOrSettle(marker, nonce, leaderPid).then(
        () => undefined,
        (cause: unknown) => cause as Error,
      );
    } catch (cause) {
      verification = cause;
    } finally {
      try {
        // The refused dispatch left the group live: the launch-owned stop is the real teardown.
        stop = await stopStandIn(leaderPid, childPid);
      } finally {
        spy?.mockRestore();
      }
    }
    // Any unexpected setup, probe or teardown outcome escapes through the shared tail first: it is
    // composed beside the captured primary, never replaced by the matchers below.
    standInTail(primary, verification, stop);
    let inspection: unknown;
    try {
      expect(primary?.message).toContain("published no usable pids");
      // Premise: this primary already has a cause, the shape the outer tail used to skip.
      expect(primary?.cause).toBeInstanceOf(Error);
      expect(custodyOf(primary)).toMatchObject({ disposition: "unconfirmed", dispatched: false, groupDispatched: false });
      const receipt = custodyOf(primary);
      // Captured before the second composition: a regression that flips a dispatch bit or rewrites
      // the mutable notes in place and returns the same receipt must fail these expectations.
      const before =
        receipt === undefined
          ? undefined
          : {
              disposition: receipt.disposition,
              dispatched: receipt.dispatched,
              groupDispatched: receipt.groupDispatched,
              notes: [...receipt.notes],
            };
      expect(before).toBeDefined();
      // The second composition every outer tail performs: text, cause and the receipt must survive.
      const recomposed = besidePrimary(primary, new Error("second composition failed"));
      expect(recomposed.cause).toBe(primary?.cause);
      expect(recomposed.message).toContain("second composition failed");
      const after = custodyOf(recomposed);
      expect(after).toBe(receipt);
      expect(after?.disposition).toBe(before?.disposition);
      expect(after?.dispatched).toBe(before?.dispatched);
      expect(after?.groupDispatched).toBe(before?.groupDispatched);
      expect(after?.notes).toEqual(before?.notes);
    } catch (cause) {
      inspection = cause;
    }
    // A failed inspection is appended to the primary, never substituted for it.
    if (inspection !== undefined) {
      throw besidePrimary(primary, inspection instanceof Error ? inspection : new Error(String(inspection)));
    }
  });

  it("escapes an unexpected verification and stop beside the primary, never as a matcher failure", () => {
    const receipt: Settlement = {
      disposition: "unconfirmed",
      notes: ["supervised tree group 7 still running or unconfirmed; disposition unconfirmed"],
      dispatched: false,
      groupDispatched: false,
    };
    const readiness = new Error("readiness failed while the tree was live");
    const primary = Object.assign(new Error("acquisition failed"), { cause: readiness, custody: receipt });
    const verification = new Error("premise failed");
    const stop = new Error("liveness probe for member 11 failed: kill EPERM");
    let escaped: unknown;
    try {
      standInTail(primary, verification, stop);
    } catch (cause) {
      escaped = cause;
    }
    expect(escaped).toBeInstanceOf(Error);
    const composed = escaped as Error;
    expect(composed).not.toBe(primary);
    expect(composed.cause).toBe(readiness);
    expect(composed.message).toContain("acquisition failed");
    expect(composed.message).toContain("premise failed");
    expect(composed.message).toContain("liveness probe for member 11 failed: kill EPERM");
    expect(custodyOf(composed)).toBe(receipt);
    // A matcher that fails afterwards is appended to the composed error, never substituted for it.
    const matcher = besidePrimary(composed, new Error("expected the intended composition"));
    expect(matcher.message).toContain("cleanup: expected the intended composition");
    expect(matcher.cause).toBe(readiness);
    expect(custodyOf(matcher)).toBe(receipt);
    // A standalone teardown failure is the whole failure only when no primary was captured.
    expect(() => standInTail(undefined, verification, undefined)).toThrow(verification);
  });

  it("composes a primary failure with a cleanup that could not settle the tree", async () => {
    const repo = makeRepo();
    temp = repo;
    const nonce = randomUUID();
    const marker = join(repo.root, "double-failure-pids");
    const script = [
      'const { spawn } = require("node:child_process");',
      PUBLISH_RECORD,
      `const child = spawn(process.execPath, ["-e", ${JSON.stringify(STAND_IN_MEMBER)}], { stdio: "ignore" });`,
      'process.on("SIGTERM", () => undefined);',
      `setTimeout(() => process.exit(0), ${STAND_IN_SELF_RELEASE_MS});`,
      `publish(${JSON.stringify(marker)}, ${JSON.stringify(`${nonce} `)} + process.pid + " " + String(child.pid) + "\\n");`,
      "setInterval(() => undefined, 1000);",
    ].join("\n");
    const leader = spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore" });
    const leaderPid = leader.pid;
    if (leaderPid === undefined) throw new Error("stand-in leader did not spawn");
    const realKill = process.kill.bind(process);
    let spy: { mockRestore(): void } | undefined;
    let tree: SupervisedTree | undefined;
    let primary: unknown;
    let stop: Error | undefined;
    try {
      // An accepted but undelivered group kill: the reclaim cannot settle, and its proof also fails.
      spy = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | 0) => {
        if (tree !== undefined && target === -tree.leader && signal === "SIGKILL") return true;
        return realKill(target, signal ?? 0);
      }) as typeof process.kill);
      tree = await publishedPidsOrSettle(marker, nonce, leaderPid);
      // The readiness cause this run would have reported, kept across a cleanup that also fails.
      const readiness = new Error("readiness failed while the tree was live");
      const cleanup = await reclaimAndProve(tree);
      expect(cleanup).toBeDefined();
      const composed = besidePrimary(readiness, cleanup);
      // Both failures survive: the original cause first, then the cleanup diagnosis.
      expect(composed.message).toContain("readiness failed while the tree was live");
      expect(composed.message).toContain("cleanup:");
      expect(composed.message).toContain("still running or unconfirmed");
      expect(composed.message).toContain("remained after the reclaim");
      expect(composed.cause).toBe(readiness);
    } catch (cause) {
      primary = cause;
    } finally {
      try {
        // Launch-owned containment before the spy is released: the accepted-but-undelivered group
        // kill above left the real group running, and no setup failure may escape that.
        stop = await stopStandIn(leaderPid, tree?.child);
      } finally {
        spy?.mockRestore();
      }
    }
    // The real cleanup after the mock is restored: this run owns the tree it started, and the shared
    // re-entry reuses a failed acquisition's own receipt instead of a second group budget.
    const sweep = await reentry(tree, leaderPid, undefined, primary);
    rawTail(primary, stop, sweep);
  });

  it("reports the joined tree on the CLI timeout path, not `none`", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = await managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    const nonce = randomUUID();
    const executable = writeFakeRuntime(dshHome, { dumpExit: 0, nonce, hang: true });
    const pids = join(dirname(executable), "hung.pids");
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    // Readiness captures and validates this run's pair once; teardown reuses that same snapshot
    // instead of rereading the marker after the CLI deadline.
    let tree: SupervisedTree | undefined;
    const result = await runCli(
      ["serve"],
      {
        ...process.env,
        MSTAR_HUB_STATE_DIR: repo.stateDir,
        MSTAR_DSH_HOME: dshHome,
        MSTAR_HUB_PORT: "0",
        TMPDIR: assertTmp,
      },
      {
        timeoutMs: 1_500,
        entry: SERVE_DRIVER,
        supervisedTree: () => tree,
        onSpawn: async () => {
          tree = await publishedPids(pids, nonce);
        },
      },
    );

    expect(tree).toBeDefined();
    expect(result.timedOut).toBe(true);
    // The timeout path returns what actually happened to the tree: the Hub joined it, so `joined`.
    expect(result.treeDisposition).toBe("joined");
    expect(result.treeNotes).toEqual([]);
    expect(result.exitCode).toBe(1);
    expect(result.signal).toBeNull();
    expect(readdirSync(repo.stateDir)).toEqual([]);
    expect(readdirSync(assertTmp)).toEqual([]);
  });

  it("fails a validation home that cannot be created through DSH_ASSERT_FAILED with no lease DB, token or listener", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = await managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    writeFakeRuntime(dshHome, { dumpExit: 0, nonce: randomUUID() });
    // Never created: `mkdtemp` cannot use this validation root.
    const missing = join(repo.root, "missing-validation-root");

    const result = await runServeToExit(repo.stateDir, {
      dshHome,
      port: 0,
      env: { MSTAR_TEST_VALIDATION_HOME_ROOT: missing },
    });

    expect(result.code).toBe(1);
    expect(result.signal).toBeNull();
    expect(result.output).toContain("hub: DSH_ASSERT_FAILED");
    expect(result.output).toContain("validation home unavailable");
    expect(result.output).not.toContain("hub: HUB_STARTUP_CANCELLED");
    expect(result.output).not.toContain("hub: listening");
    expect(result.leaksBearer).toBe(false);
    // Step 5 fails before the lease DB, the token or the bind.
    expect(readdirSync(repo.stateDir)).toEqual([]);
    const entries = readdirSync(dshHome);
    expect(entries).not.toContain(".install.lock");
    expect(entries.filter((entry) => entry.startsWith(".staging-"))).toEqual([]);
  });
});
