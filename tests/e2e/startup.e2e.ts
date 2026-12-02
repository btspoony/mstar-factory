import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeExecutable } from "../../packages/hub/src/dsh/installer.js";
import { openManagedHome, resolveManagedHome, type ManagedHome } from "../../packages/hub/src/dsh/managed-home.js";
import { awaitTreeGone } from "../../packages/hub/src/dsh/process.js";
import { createRunner } from "../../packages/hub/src/dsh/runner.js";
import { generateToken, tokenMatches } from "../../packages/hub/src/token.js";
import { authedRequest } from "./fixtures/http.js";
import { cleanupHubs, parseSupervisedTree, readToken, readTree, runServeToExit, startHub, writeFakeRuntime, type SupervisedTree } from "./fixtures/process.js";
import { makeRepo, type TempRepo } from "./fixtures/repo.js";

/** The token shape only: a captured output that matches it printed a bearer. */
const TOKEN_SHAPE = /[A-Za-z0-9_-]{43}/;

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
function managedHome(root: string, stateDir: string): ManagedHome {
  const path = join(root, "dsh-home");
  mkdirSync(path);
  const resolved = resolveManagedHome(path, stateDir);
  if (!resolved.ok) throw new Error(resolved.message);
  return openManagedHome(resolved);
}

/**
 * The leader and same-group child pids the hanging fake publishes once the child exists. A missing,
 * empty, unreadable or non-positive pair never satisfies the proof: the wait retries only within its
 * bound and then throws, so the caller's readiness failure retains that error.
 */
async function publishedPids(path: string): Promise<SupervisedTree> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    let content: string | undefined;
    try {
      content = readFileSync(path, "utf8");
    } catch {
      // Not published yet (missing, or a path that can never hold the file); the bound decides.
    }
    const tree = content === undefined ? undefined : parseSupervisedTree(content);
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
  cancel?: AbortController,
): Promise<{ readonly leader: number; readonly child: number }> {
  const settled = settle(run);
  try {
    return await publishedPids(path);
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
async function pidGone(pid: number): Promise<boolean> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      throw error;
    }
    if (Date.now() >= deadline) return false;
    await new Promise((settle) => setTimeout(settle, 20));
  }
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
 * Bounded SIGKILL + join for a stand-in detached group. The leader pid is enough to reach the whole
 * group, so this runs from `finally` even when a readiness marker never named the child.
 */
async function reclaimDetached(leader: number, child?: number): Promise<void> {
  for (const target of child === undefined ? [-leader] : [-leader, child]) {
    try {
      process.kill(target, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  const leaderGone = await pidGone(leader);
  if (leaderGone && (child === undefined || (await pidGone(child)))) return;
  throw new Error(`detached supervised tree ${leader} did not settle: ${leader}, ${child ?? "unknown"}`);
}

/** Sends the operator's signal only after the supervised tree published its marker. */
function signalOnce(marker: string, signal: NodeJS.Signals = "SIGINT") {
  return async (child: ChildProcess): Promise<void> => {
    await waitForFile(marker);
    child.kill(signal);
  };
}

/**
 * A private fake Node install: `npmCliPath` resolves inside `process.execPath`'s prefix, so running
 * the Hub with this binary makes the first install launch `FAKE_NPM_SCRIPT` instead of npm. A
 * hardlink keeps `realpath` inside the fake prefix and costs no copy; a cross-device copy is the
 * fallback.
 */
function fakeNpmInstall(root: string): { readonly node: string; readonly npmCli: string } {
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
  writeFileSync(npmCli, FAKE_NPM_SCRIPT);
  return { node, npmCli };
}

/**
 * The install stand-in: starts a same-group leader/child, publishes their pids beside the staging
 * root (`HOME` is the staging root, so its parent is the managed home) where cancellation cannot
 * remove them, and ignores SIGTERM so only the supervisor's SIGKILL group termination ends it. It
 * never contacts a registry.
 */
const FAKE_NPM_SCRIPT = [
  'const { spawn } = require("node:child_process");',
  'const { writeFileSync } = require("node:fs");',
  'const { join } = require("node:path");',
  'const child = spawn(process.execPath, ["-e", "process.on(\'SIGTERM\', () => undefined); setInterval(() => undefined, 1000)"], { stdio: "ignore" });',
  'process.on("SIGTERM", () => undefined);',
  'try { writeFileSync(join(process.env.HOME, "..", "fake-npm-pids"), `${process.pid} ${String(child.pid)}\\n`); } catch {}',
  "setInterval(() => undefined, 1000);",
  "",
].join("\n");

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
    const home = managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    writeFakeRuntime(dshHome, { dumpExit: 2 });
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
    const home = managedHome(repo.root, repo.stateDir);
    try {
      writeFakeRuntime(home.identity.path, { dumpExit: 0, hang: true });
      const runner = createRunner({ home, executable: runtimeExecutable(home) });

      // The fake publishes both pids only after its same-group child exists, so the timeout starts
      // against a live leader+child pair and a leader-only kill is detected by the child probe.
      const timeoutPids = join(home.identity.path, "fake-pids-timeout");
      const started = Date.now();
      const timeoutRun = runner.run({
        args: ["--dump-config"],
        deadlineMs: 1_000,
        env: { FAKE_PID_FILE: timeoutPids },
      });
      const timedOutPids = await awaitReadiness(timeoutRun, timeoutPids);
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
      const cancelledPids = await awaitReadiness(cancelRun, cancelPidsPath, controller);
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
    const home = managedHome(repo.root, repo.stateDir);
    try {
      writeFakeRuntime(home.identity.path, { dumpExit: 0, hang: true });
      const runner = createRunner({ home, executable: runtimeExecutable(home) });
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

      const failure = await awaitReadiness(observed, brokenPids, controller).then(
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
      // The fake's stderr still names the processes it started before the run settled.
      const [leader, child] = settled.stderr.trim().split(/\s+/).map(Number);
      expect(Number.isInteger(leader) && (leader ?? 0) > 0).toBe(true);
      expect(Number.isInteger(child) && (child ?? 0) > 0).toBe(true);
      expect(await awaitTreeGone(leader!, { timeoutMs: 2_000 })).toBe("gone");
      expect(await pidGone(child!)).toBe(true);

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
        early = await awaitReadiness(rejected, brokenPids, new AbortController()).then(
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
    const home = managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    const executable = writeFakeRuntime(dshHome, { dumpExit: 0, versionHang: true });
    const hang = join(dirname(executable), "hung");
    const pids = join(dirname(executable), "hung.pids");
    // A dedicated TMPDIR makes "no validation home" checkable without touching the worker's temp dir.
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    const result = await runServeToExit(repo.stateDir, {
      dshHome,
      port: 0,
      env: { TMPDIR: assertTmp },
      supervisedTree: () => readTree(pids),
      onSpawn: signalOnce(hang),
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

    const probeTree = parseSupervisedTree(readFileSync(hang, "utf8"));
    expect(probeTree).toBeDefined();
    if (probeTree === undefined) return;
    expect(await awaitTreeGone(probeTree.leader, { timeoutMs: 2_000 })).toBe("gone");
    expect(await pidGone(probeTree.child)).toBe(true);
  });

  it("cancels a hanging guard through HUB_STARTUP_CANCELLED and removes the validation home", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    // `--version` satisfies the install probe; the guard's console stage hangs on `--dump-config`.
    const executable = writeFakeRuntime(dshHome, { dumpExit: 0, hang: true });
    const hang = join(dirname(executable), "hung");
    const pids = join(dirname(executable), "hung.pids");
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    const result = await runServeToExit(repo.stateDir, {
      dshHome,
      port: 0,
      env: { TMPDIR: assertTmp },
      supervisedTree: () => readTree(pids),
      onSpawn: signalOnce(hang),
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

    const guardTree = parseSupervisedTree(readFileSync(hang, "utf8"));
    expect(guardTree).toBeDefined();
    if (guardTree === undefined) return;
    expect(await awaitTreeGone(guardTree.leader, { timeoutMs: 2_000 })).toBe("gone");
    expect(await pidGone(guardTree.child)).toBe(true);
  });

  it("cancels a first install's npm tree through HUB_STARTUP_CANCELLED", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    // No published runtime: this exercises the staging npm path, not an existing-runtime probe.
    const { node } = fakeNpmInstall(repo.root);
    const pids = join(dshHome, "fake-npm-pids");
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    let pidsText: string | undefined;
    const result = await runServeToExit(repo.stateDir, {
      dshHome,
      port: 0,
      env: { TMPDIR: assertTmp },
      interpreter: node,
      supervisedTree: () => readTree(pids),
      onSpawn: async (child) => {
        // The fake npm publishes its leader/child once the install tree is in flight. The marker
        // lives beside the staging root, so a failed teardown can still identify the tree.
        await waitForFile(pids);
        pidsText = readFileSync(pids, "utf8");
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

    expect(pidsText).toBeDefined();
    const npmTree = parseSupervisedTree(pidsText!);
    expect(npmTree).toBeDefined();
    if (npmTree === undefined) return;
    expect(await awaitTreeGone(npmTree.leader, { timeoutMs: 2_000 })).toBe("gone");
    expect(await pidGone(npmTree.child)).toBe(true);
  });

  it("signals and joins the supervised tree when the readiness marker fails to publish", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    const executable = writeFakeRuntime(dshHome, { dumpExit: 0, hang: true });
    // A directory at the marker path makes the fake's readiness write fail while its tree stays alive.
    const marker = join(dirname(executable), "hung");
    mkdirSync(marker);
    // The fallback file still names the leader/child, so the join is provable without the marker.
    const pids = join(dirname(executable), "hung.pids");
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    const failure = await runServeToExit(repo.stateDir, {
      dshHome,
      port: 0,
      env: { TMPDIR: assertTmp },
      supervisedTree: () => readTree(pids),
      onSpawn: async () => {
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
    const [leader, child] = readFileSync(pids, "utf8").trim().split(/\s+/).map(Number);
    expect(await awaitTreeGone(leader!, { timeoutMs: 2_000 })).toBe("gone");
    expect(await pidGone(child!)).toBe(true);
  });

  it("kills and joins a detached tree when the Hub is force-killed before readiness", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    const executable = writeFakeRuntime(dshHome, { dumpExit: 0, hang: true });
    const pids = join(dirname(executable), "hung.pids");
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    let tree: SupervisedTree | undefined;
    const failure = await runServeToExit(repo.stateDir, {
      dshHome,
      port: 0,
      env: { TMPDIR: assertTmp },
      supervisedTree: () => readTree(pids),
      onSpawn: async (child) => {
        await waitForFile(pids);
        tree = readTree(pids);
        expect(tree).toBeDefined();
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
    const home = managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    const executable = writeFakeRuntime(dshHome, { dumpExit: 0, versionHang: true });
    const pids = join(dirname(executable), "hung.pids");
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    let tree: SupervisedTree | undefined;
    const failure = await runServeToExit(repo.stateDir, {
      dshHome,
      port: 0,
      env: { TMPDIR: assertTmp },
      supervisedTree: () => readTree(pids),
      onSpawn: async (child) => {
        await waitForFile(pids);
        tree = readTree(pids);
        expect(tree).toBeDefined();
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
    const home = managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    const { node } = fakeNpmInstall(repo.root);
    const pids = join(dshHome, "fake-npm-pids");
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    let tree: SupervisedTree | undefined;
    const failure = await runServeToExit(repo.stateDir, {
      dshHome,
      port: 0,
      env: { TMPDIR: assertTmp },
      interpreter: node,
      supervisedTree: () => readTree(pids),
      onSpawn: async (child) => {
        await waitForFile(pids);
        tree = readTree(pids);
        expect(tree).toBeDefined();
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
    const home = managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    const executable = writeFakeRuntime(dshHome, { dumpExit: 0, hang: true });
    const marker = join(dirname(executable), "hung");
    // A directory at the pid path: the identity read fails instead of naming a tree.
    const unreadable = join(dirname(executable), "hung.pids");
    mkdirSync(unreadable);
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    const readiness = new Error("readiness failed with an unreadable pid marker");
    let tree: SupervisedTree | undefined;
    try {
      const failure = await runServeToExit(repo.stateDir, {
        dshHome,
        port: 0,
        env: { TMPDIR: assertTmp },
        supervisedTree: () => readTree(unreadable),
        onSpawn: async (child) => {
          await waitForFile(marker);
          // Capture the tree before the Hub is forced down: the cleanup below owns it from here.
          tree = readTree(marker);
          expect(tree).toBeDefined();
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
      // No guessed reclaim: the tree is still live before the `finally` reclaims it.
      expect(() => process.kill(tree!.leader, 0)).not.toThrow();
      expect(() => process.kill(tree!.child, 0)).not.toThrow();
    } finally {
      if (tree !== undefined) await reclaimDetached(tree.leader, tree.child);
    }
  });

  it("accepts only exactly two positive integer marker fields", () => {
    // Missing, unreadable, incomplete, zero, negative, fractional and extra-token shapes are all
    // unavailable identities, never a destination for a probe or a signal.
    for (const text of ["", "  ", "1", "1 2 3", "0 2", "2 0", "-1 2", "1.5 2", "1 nope", "1 2junk"]) {
      expect(parseSupervisedTree(text)).toBeUndefined();
    }
    expect(parseSupervisedTree(" 42 43\n")).toEqual({ leader: 42, child: 43 });
  });

  it("preserves the readiness error and signals nothing for a readable invalid pid marker", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    const executable = writeFakeRuntime(dshHome, { dumpExit: 0, hang: true });
    const marker = join(dirname(executable), "hung");
    // Readable but invalid: PID zero would target this worker's own process group instead of a child.
    const invalid = join(dirname(executable), "invalid.pids");
    writeFileSync(invalid, "0 0\n");
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    const readiness = new Error("readiness failed with an invalid pid marker");
    const signals: number[] = [];
    const spy = vi.spyOn(process, "kill").mockImplementation(((target: number) => {
      signals.push(target);
      return true;
    }) as typeof process.kill);
    let failure: Error | undefined;
    try {
      failure = await runServeToExit(repo.stateDir, {
        dshHome,
        port: 0,
        env: { TMPDIR: assertTmp },
        supervisedTree: () => readTree(invalid),
        onSpawn: async (child) => {
          await waitForFile(marker, 1_000);
          // The real tree still exists; the invalid marker must never become its signal source.
          child.kill("SIGKILL");
          throw readiness;
        },
      }).then(
        () => undefined,
        (cause: unknown) => cause as Error,
      );
      // The readiness hook killed the Hub directly; the marker read is what the fixture owns here.
      const message = failure?.message ?? "";
      expect(message).toContain("readiness failed with an invalid pid marker");
      expect(message).toContain("identity unavailable");
      expect(message).toContain("disposition unconfirmed");
      expect(message).not.toContain("killed directly");
      expect((failure as Error).cause).toBe(readiness);
      // No signal, probe included, was sent to PID 0 or any other unowned destination.
      expect(signals.filter((target) => target <= 0)).toEqual([]);
      expect(readFileSync(invalid, "utf8")).toBe("0 0\n");
    } finally {
      spy.mockRestore();
      // The invalid marker never named the stand-in tree; reap it from what the fake published.
      const standIn = readTree(join(dirname(executable), "hung.pids"));
      if (standIn !== undefined) await reclaimDetached(standIn.leader, standIn.child).catch(() => undefined);
    }
  });

  it("reclaims the supervised tree when the Hub exits without joining it", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    const executable = writeFakeRuntime(dshHome, { dumpExit: 0, hang: true });
    const pids = join(dirname(executable), "hung.pids");
    const assertTmp = join(repo.root, "assert-tmp");
    mkdirSync(assertTmp);

    const result = await runServeToExit(repo.stateDir, {
      dshHome,
      port: 0,
      env: { TMPDIR: assertTmp },
      supervisedTree: () => readTree(pids),
      onSpawn: async (child) => {
        // SIGKILL cannot be handled: the Hub exits ready-path with its detached tree still live.
        await waitForFile(pids, 5_000);
        child.kill("SIGKILL");
      },
    });

    // Cleanup is established, and the disposition says the Hub did not own it.
    expect(result.code).toBeNull();
    expect(result.signal).toBe("SIGKILL");
    expect(result.leaksBearer).toBe(false);
    expect(result.treeDisposition).toBe("reclaimed");
    expect(result.treeNotes.join("; ")).toContain("killed directly after the Hub exited without joining it");
    const tree = parseSupervisedTree(readFileSync(pids, "utf8"));
    expect(tree).toBeDefined();
    if (tree === undefined) return;
    expect(await awaitTreeGone(tree.leader, { timeoutMs: 2_000 })).toBe("gone");
    expect(await pidGone(tree.child)).toBe(true);
  });

  it("reclaims a captured detached tree when a diagnostic assertion fails", async () => {
    const repo = makeRepo();
    temp = repo;
    const marker = join(repo.root, "stand-in-pids");
    const script = [
      'const { spawn } = require("node:child_process");',
      'const { writeFileSync } = require("node:fs");',
      'const child = spawn(process.execPath, ["-e", "process.on(\'SIGTERM\', () => undefined); setInterval(() => undefined, 1000)"], { stdio: "ignore" });',
      'process.on("SIGTERM", () => undefined);',
      `writeFileSync(${JSON.stringify(marker)}, \`\${process.pid} \${child.pid}\\n\`);`,
      "setInterval(() => undefined, 1000);",
    ].join("\n");
    // An untracked detached leader/child stands in for a startup tree a failed assertion would leak.
    const leader = spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore" });
    const leaderPid = leader.pid;
    if (leaderPid === undefined) throw new Error("stand-in leader did not spawn");
    let child: number | undefined;
    try {
      await waitForFile(marker);
      const tree = readTree(marker);
      expect(tree).toBeDefined();
      child = tree!.child;
      let failure: unknown;
      try {
        try {
          // Stands in for the diagnostic/cause assertions that fail this regression.
          throw new Error("diagnostic assertion failed");
        } finally {
          await reclaimDetached(tree!.leader, tree!.child);
        }
      } catch (cause) {
        failure = cause;
      }
      expect((failure as Error).message).toBe("diagnostic assertion failed");
      // Cleanup is deterministic on the failure path: both processes are gone afterwards.
      expect(await pidGone(tree!.leader)).toBe(true);
      expect(await pidGone(tree!.child)).toBe(true);
    } finally {
      // Registered from the known leader pid: the group is reclaimable even if the marker never came.
      await reclaimDetached(leaderPid, child).catch(() => undefined);
    }
  });

  it("reclaims a stand-in group when the readiness marker never publishes", async () => {
    const repo = makeRepo();
    temp = repo;
    const marker = join(repo.root, "delayed-marker");
    const pids = join(repo.root, "stand-in-pids");
    const script = [
      'const { spawn } = require("node:child_process");',
      'const { writeFileSync } = require("node:fs");',
      'const child = spawn(process.execPath, ["-e", "process.on(\'SIGTERM\', () => undefined); setInterval(() => undefined, 1000)"], { stdio: "ignore" });',
      'process.on("SIGTERM", () => undefined);',
      `writeFileSync(${JSON.stringify(pids)}, \`\${process.pid} \${child.pid}\\n\`);`,
      "setInterval(() => undefined, 1000);",
    ].join("\n");
    const leader = spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore" });
    const leaderPid = leader.pid;
    if (leaderPid === undefined) throw new Error("stand-in leader did not spawn");
    let child: number | undefined;
    try {
      try {
        // The readiness marker never appears: the bounded wait fails while the group is live.
        const failure = await waitForFile(marker, 400).then(
          () => undefined,
          (cause: unknown) => cause as Error,
        );
        expect(failure?.message).toContain("within 400 ms");
        expect(() => process.kill(leaderPid, 0)).not.toThrow();
        // The child is observed independently, only for the post-cleanup assertion.
        await waitForFile(pids, 2_000);
        child = readTree(pids)?.child;
        expect(child).toBeDefined();
        expect(() => process.kill(child!, 0)).not.toThrow();
      } finally {
        // Only the known leader pid: the negative-leader group signal must reap the child itself.
        await reclaimDetached(leaderPid);
      }
      expect(await pidGone(leaderPid)).toBe(true);
      expect(await pidGone(child!)).toBe(true);
    } finally {
      // Failure hygiene: if group-only reclaim was broken, do not leak the observed child.
      await reclaimDetached(leaderPid, child).catch(() => undefined);
    }
  });

  it("fails an unusable TMPDIR through DSH_ASSERT_FAILED with no lease DB, token or listener", async () => {
    const repo = makeRepo();
    temp = repo;
    const home = managedHome(repo.root, repo.stateDir);
    const dshHome = home.identity.path;
    home.close();
    writeFakeRuntime(dshHome, { dumpExit: 0 });
    // Never created: `mkdtempSync` cannot use this TMPDIR.
    const missing = join(repo.root, "missing-tmp");

    const result = await runServeToExit(repo.stateDir, {
      dshHome,
      port: 0,
      env: { TMPDIR: missing },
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
