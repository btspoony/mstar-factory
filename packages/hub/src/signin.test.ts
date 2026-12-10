import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import type * as NodeFs from "node:fs";
import { spawn } from "node:child_process";
import { EventEmitter, getEventListeners } from "node:events";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertDsh, guardedEnv, type DshTarget, type GuardOptions, type GuardReport } from "./dsh/guard.ts";
import { DSH_PIN, type RunDsh } from "./dsh/pin.ts";
import type { TreeChild, TreeExit, TreeOptions, TreeState } from "./dsh/process.ts";
import { HomeOpenError, openHome, type HomeIdentity } from "./dsh/snapshot.ts";
import {
  collectSignin,
  createSigninService,
  openerCommand,
  platformOpenUrl,
  retainedOf,
  SIGNIN_DEADLINE_MS,
  type SigninAttempt,
  type SigninDeps,
  type SigninService,
} from "./signin.ts";

/**
 * Every filesystem access the Hub's sign-in graph makes is recorded, so the audit can prove the run
 * opens no credential store. The recorder is confined to this file and delegates untouched.
 */
const accesses = vi.hoisted(() => [] as string[]);

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  const source = actual as unknown as Record<string, (...args: unknown[]) => unknown>;
  const wrapped: Record<string, unknown> = { ...actual };
  const watched = [
    "open",
    "openSync",
    "readFile",
    "readFileSync",
    "createReadStream",
    "stat",
    "statSync",
    "lstatSync",
    "realpathSync",
    "access",
    "accessSync",
    "existsSync",
  ];
  for (const name of watched) {
    const original = source[name]!;
    wrapped[name] = (...args: unknown[]) => {
      accesses.push(String(args[0]));
      return original(...args);
    };
  }
  return wrapped as typeof NodeFs;
});

const ATTEMPT = "attempt-01";
const DSH_ID = "0f7c2c1e-1d3a-4f5b-8a6d-2c3b4a5d6e7f";
const URL = "https://chat.deepseek.com/authorize";
const TERMINAL = ["succeeded", "cancelled", "expired", "failed"];

const ok: GuardReport = { ok: true, version: "0.2.3-alpha.3", profiles: [{ id: "console", ok: true }], violations: [] };
const refused: GuardReport = {
  ok: false,
  version: null,
  profiles: [],
  violations: [{ kind: "launch", stage: "version", code: "ASSERT_FAILED", message: "ASSERT_FAILED: refused" }],
};

/** Every service a test acquired is stopped in teardown, before the temp homes it may still read. */
const services: SigninService[] = [];
/** Every held frame write is settled first: a stalled callback must not pin `stop(true)`. */
const heldWrites: (() => void)[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const release of heldWrites.splice(0)) release();
  // An unreclaimed tree deliberately makes `stop` fail; teardown still finishes every fixture.
  for (const service of services.splice(0)) await service.stop(true).catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A state barrier: waiters wake on the next observable change of the fixture, never on a fixed turn. */
interface Watch {
  changed(): void;
  until(check: () => boolean): Promise<void>;
}

function watch(): Watch {
  let waiters: (() => void)[] = [];
  return {
    changed() {
      const pending = waiters;
      waiters = [];
      for (const wake of pending) wake();
    },
    async until(check) {
      // No await between the check and the registration, so a change cannot slip in unnoticed.
      while (!check()) await new Promise<void>((resolve) => waiters.push(resolve));
    },
  };
}

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

function deferred(): Deferred {
  let resolve: () => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function terminal(f: Fixture): Promise<SigninAttempt> {
  await f.watch.until(() => {
    const last = f.events.at(-1);
    return last !== undefined && TERMINAL.includes(last.status);
  });
  const last = f.events.at(-1);
  if (last === undefined) throw new Error("no terminal event");
  return last;
}

/** A home whose executable really canonicalizes inside it: `containedDestinations` runs for real. */
function managedHome(): { dshHome: HomeIdentity; executable: string; node: string } {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "mstar-signin-")));
  dirs.push(path);
  mkdirSync(join(path, "runtime"));
  const executable = join(path, "runtime", "bin.js");
  writeFileSync(executable, "");
  const stats = statSync(path);
  return { dshHome: { path, dev: stats.dev, ino: stats.ino }, executable, node: process.execPath };
}

function update(phase: string, extra: Record<string, unknown> = {}, id = DSH_ID): string {
  return JSON.stringify({
    type: "snapshot",
    state: { status: "signed-out", links: { usageUrl: "", topUpUrl: "" }, attempt: { id, phase, ...extra } },
  });
}

interface ScriptSettings {
  readonly stdin?: boolean;
  /** Write callbacks are released by the test: the child's answer to a frame stays pending. */
  readonly gateWrites?: boolean;
  /** The child's own spawn failure, reported asynchronously by the real supervisor. */
  readonly spawnError?: string;
  /** Every frame write fails: the stdin path failed on top of the spawn failure. */
  readonly stdinError?: boolean;
  /** The fake child reports its exit only after this delay, like a real tree mid-teardown. */
  readonly endDelayMs?: number;
  /** Overrides the leader pid; a real detached group lets a reclaim test meet a survivor. */
  readonly pid?: number;
}

/** A supervised-child fixture: each protocol line is delivered synchronously to the real collector. */
interface Script {
  readonly child: TreeChild;
  readonly frames: string[];
  readonly aborts: () => number;
  readonly push: (line: string) => void;
  /** Raw stdout bytes, without a line terminator: an unterminated trailing frame. */
  readonly raw: (chunk: string | Uint8Array) => void;
  readonly end: (code: number | null, signal?: NodeJS.Signals | null) => void;
  readonly survive: (state?: TreeState) => void;
  readonly expire: () => void;
  readonly spawnFail: (code: string) => void;
  /** Holds every later frame write's callback until `release()` or `fail()`. */
  readonly hold: () => void;
  readonly release: () => void;
  readonly fail: () => void;
  /** The listener this fixture owns on the launch signal; the run's own must be gone after it. */
  readonly abortListener: (() => void) | undefined;
}

function script(options: TreeOptions, settings: ScriptSettings, changes: () => void): Script {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const frames: string[] = [];
  const deadline = { expired: false };
  const descendants = { value: "gone" as TreeState };
  let spawnFailure: NodeJS.ErrnoException | undefined =
    settings.spawnError === undefined ? undefined : Object.assign(new Error(`spawn ${settings.spawnError}`), { code: settings.spawnError });
  const held: ((error: Error | null) => void)[] = [];
  let gated = settings.gateWrites === true;
  let pending = "";
  let reaped = false;
  let closed = false;
  let aborts = 0;
  let settleExit: (exit: TreeExit) => void = () => undefined;
  const exited = new Promise<TreeExit>((resolve) => {
    settleExit = resolve;
  });
  const end = (code: number | null, signal: NodeJS.Signals | null = null): void => {
    if (closed) return;
    closed = true;
    const settle = (): void => {
      reaped = true;
      settleExit({ code, signal });
      changes();
    };
    if (settings.endDelayMs === undefined) settle();
    else setTimeout(settle, settings.endDelayMs);
  };
  // Only `write` is used on the child's stdin; delivering the frame synchronously keeps the test's
  // ordering exact, and a gated callback models a still-pending pipe write.
  const stdin =
    settings.stdin === false
      ? null
      : ({
          write(text: string, callback?: (error?: Error | null) => void): boolean {
            pending += text;
            let index = pending.indexOf("\n");
            while (index !== -1) {
              frames.push(pending.slice(0, index));
              pending = pending.slice(index + 1);
              index = pending.indexOf("\n");
            }
            changes();
            const done = (error: Error | null = null): void => callback?.(error);
            const failure = settings.stdinError === true ? new Error("EPIPE") : null;
            if (gated) held.push(done);
            else done(failure);
            return true;
          },
        } as unknown as TreeChild["stdin"]);
  const child: TreeChild = {
    pid: settings.pid ?? 0,
    stdout,
    stderr,
    stdin,
    exited,
    deadline,
    get spawnError() {
      return spawnFailure;
    },
    get descendantsAtLeaderExit() {
      return descendants.value;
    },
    outputForced: false,
    get exitedObserved() {
      return reaped;
    },
    get aborted() {
      return options.signal?.aborted === true;
    },
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    terminate: () => end(null, "SIGKILL"),
    forceClose: () => end(null, "SIGKILL"),
  };
  // The real supervisor kills the tree on abort; the fixture's tree is the leader alone.
  const abortListener = (): void => {
    aborts += 1;
    end(null, "SIGKILL");
  };
  options.signal?.addEventListener("abort", abortListener);
  const settleHeld = (error: Error | null): void => {
    gated = false;
    for (const done of held.splice(0)) done(error);
    changes();
  };
  heldWrites.push(() => settleHeld(null));
  return {
    child,
    frames,
    abortListener: options.signal === undefined ? undefined : abortListener,
    aborts: () => aborts,
    push: (line) => {
      stdout.emit("data", Buffer.from(`${line}\n`));
      changes();
    },
    raw: (chunk) => {
      stdout.emit("data", Buffer.from(chunk));
      changes();
    },
    end,
    survive: (state = "alive") => {
      descendants.value = state;
    },
    spawnFail: (code) => {
      spawnFailure = Object.assign(new Error(`spawn ${code}`), { code });
    },
    expire: () => {
      deadline.expired = true;
    },
    hold: () => {
      gated = true;
    },
    release: () => settleHeld(null),
    fail: () => settleHeld(new Error("EPIPE")),
  };
}

interface Fixture {
  readonly service: SigninService;
  readonly events: SigninAttempt[];
  readonly scripts: Script[];
  readonly launches: { command: string; args: readonly string[]; options: TreeOptions }[];
  readonly asserts: { target: DshTarget; options: GuardOptions }[];
  readonly opens: string[];
  readonly order: string[];
  readonly home: { dshHome: HomeIdentity; executable: string; node: string };
  readonly watch: Watch;
}

function fixture(overrides: Partial<SigninDeps> = {}, settings: ScriptSettings = {}): Fixture {
  const home = managedHome();
  const events: SigninAttempt[] = [];
  const scripts: Script[] = [];
  const launches: Fixture["launches"] = [];
  const asserts: Fixture["asserts"] = [];
  const opens: string[] = [];
  const order: string[] = [];
  const changes = watch();
  const service = createSigninService({
    ...home,
    assert: async (target, options) => {
      asserts.push({ target, options: options ?? {} });
      changes.changed();
      return ok;
    },
    launch: (command, args, options) => {
      launches.push({ command, args, options });
      const created = script(options, settings, changes.changed);
      scripts.push(created);
      changes.changed();
      return created.child;
    },
    openUrl: async (url) => {
      opens.push(url);
      order.push("open");
      changes.changed();
    },
    emit: (attempt) => {
      events.push(attempt);
      order.push(`event:${attempt.status}`);
      changes.changed();
    },
    cancelGraceMs: 1_000,
    ...overrides,
  });
  services.push(service);
  return { service, events, scripts, launches, asserts, opens, order, home, watch: changes };
}

describe("hub sign-in service", () => {
  it("contains a throwing subscriber and still publishes the terminal", async () => {
    let calls = 0;
    const f = fixture({
      emit: () => {
        calls += 1;
        if (calls === 1) throw new Error("SUBSCRIBER_BOOM");
      },
    });
    expect(() => f.service.start(ATTEMPT)).not.toThrow();
    await vi.waitFor(() => expect(f.scripts).toHaveLength(1));
    f.scripts[0]?.push(update("succeeded"));
    f.scripts[0]?.end(0);
    // The throw never escapes the collector: the terminal publication still lands.
    await vi.waitFor(() => expect(f.service.current()?.status).toBe("succeeded"));
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it("waits for a delayed exit before publishing a failed collection", async () => {
    let exitedAtPublish: boolean | undefined;
    let f: Fixture;
    f = fixture(
      {
        collect: () => {
          throw new Error("COLLECTOR_EXPLODED");
        },
        emit: (attempt) => {
          if (attempt.status === "failed") exitedAtPublish = f.scripts[0]?.child.exitedObserved;
        },
      },
      { endDelayMs: 25 },
    );
    f.service.start(ATTEMPT);
    await vi.waitFor(() => expect(f.service.current()?.status).toBe("failed"));
    // The publication waits for the reap, not just for the kill signal.
    expect(exitedAtPublish).toBe(true);
  });

  it("keeps the slot when a survivor group cannot be reclaimed", async () => {
    const survivor = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
      detached: true,
      stdio: "ignore",
    });
    survivor.unref();
    const pgid = survivor.pid;
    if (pgid === undefined) throw new Error("the survivor has no pid");
    try {
      const f = fixture(
        {
          collect: () => {
            throw new Error("COLLECTOR_EXPLODED");
          },
          treeGone: { timeoutMs: 100, pollMs: 10 },
        },
        { pid: pgid },
      );
      f.service.start(ATTEMPT);
      await vi.waitFor(() => expect(f.service.current()?.status).toBe("failed"));
      expect(f.service.current()).toEqual({
        attemptId: ATTEMPT,
        status: "failed",
        reason: "SIGNIN_TREE_UNRECLAIMED",
      });
      // The unreclaimed tree retains the slot: no new attempt may take it.
      expect(f.service.start("attempt-02")).toMatchObject({ ok: false, code: "SIGNIN_BUSY" });
    } finally {
      process.kill(-pgid, "SIGKILL");
    }
  });

  it("stops a stranded child before publishing a failed collection", async () => {
    let stoppedBeforePublish = false;
    const recorded: SigninAttempt[] = [];
    let f: Fixture;
    f = fixture({
      collect: () => {
        throw new Error("COLLECTOR_EXPLODED");
      },
      emit: (attempt) => {
        recorded.push(attempt);
        if (attempt.status === "failed") {
          stoppedBeforePublish = f.scripts[0]?.child.exitedObserved === true;
        }
      },
    });
    f.service.start(ATTEMPT);
    await vi.waitFor(() => expect(f.service.current()?.status).toBe("failed"));
    expect(recorded.at(-1)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "BAD_OUTPUT" });
    expect(f.scripts[0]?.aborts()).toBe(1);
    expect(stoppedBeforePublish).toBe(true);
  });

  it("asserts the console profile, launches the managed runtime and reports one ordered attempt", async () => {
    const f = fixture();
    expect(f.service.start(ATTEMPT)).toEqual({ ok: true, attempt: { attemptId: ATTEMPT, status: "starting" } });
    await f.watch.until(() => f.scripts[0]?.frames.length === 1);

    expect(f.asserts).toHaveLength(1);
    expect(f.asserts[0]?.target).toEqual({ executable: f.home.executable, node: process.execPath, dshHome: f.home.dshHome.path });
    expect(f.asserts[0]?.options.profiles).toEqual(["console"]);
    expect(f.launches[0]?.command).toBe(process.execPath);
    expect(f.launches[0]?.args).toEqual([f.home.executable, "--profile", "factory-console"]);
    expect(f.launches[0]?.options.deadlineMs).toBe(SIGNIN_DEADLINE_MS);
    expect(f.launches[0]?.options.stdin).toBe(true);
    expect(f.launches[0]?.options.env).toMatchObject({ DSH_HOME: f.home.dshHome.path, HOME: f.home.dshHome.path });
    expect(f.scripts[0]?.frames).toEqual(["start"]);

    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL, expiresAt: 1_800_000_000_000 }));
    await f.watch.until(() => f.events.some((event) => event.status === "awaiting_browser"));
    expect(f.service.current()).toEqual({
      attemptId: ATTEMPT,
      status: "awaiting_browser",
      authorizeUrl: URL,
      expiresAt: 1_800_000_000_000,
    });
    expect(f.opens).toEqual([URL]);

    f.scripts[0]?.push(update("succeeded"));
    f.scripts[0]?.end(0);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });
    expect(f.order).toEqual(["event:starting", "open", "event:awaiting_browser", "event:succeeded"]);
  });

  it("opens only a URL carried by a waiting-browser frame, never one from an earlier phase", async () => {
    const stale = "https://chat.deepseek.com/stale";
    const f = fixture();
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts.length === 1);

    f.scripts[0]?.push(update("initializing", { authorizeUrl: stale }));
    f.scripts[0]?.push(update("waiting-browser"));
    await f.watch.until(() => f.events.at(-1)?.status === "awaiting_browser");
    expect(f.opens).toEqual([]);
    expect(f.events.at(-1)).toEqual({ attemptId: ATTEMPT, status: "awaiting_browser" });

    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    await f.watch.until(() => f.events.at(-1)?.authorizeUrl === URL);
    expect(f.opens).toEqual([URL]);
    f.scripts[0]?.push(update("succeeded"));
    f.scripts[0]?.end(0);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });
  });

  it("keeps a non-waiting phase's authorizeUrl out of the published attempt", async () => {
    const late = "https://chat.deepseek.com/exchange";
    let reads = 0;
    const f = fixture({ inspect: () => void (reads += 1) });
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts.length === 1);
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    await f.watch.until(() => f.events.at(-1)?.authorizeUrl === URL);

    // dsh may repeat its authorize URL on later snapshots; only the waiting frame may supply it.
    f.scripts[0]?.push(update("exchanging", { authorizeUrl: late }));
    f.scripts[0]?.push(update("committing", { authorizeUrl: late }));
    await f.watch.until(() => reads === 3);
    expect(f.events.some((event) => event.authorizeUrl === late)).toBe(false);
    expect(f.service.current()).toEqual({ attemptId: ATTEMPT, status: "awaiting_browser", authorizeUrl: URL });
    f.scripts[0]?.push(update("succeeded"));
    f.scripts[0]?.end(0);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });
  });

  it("holds awaiting_browser until the opener settles when other phases arrive first", async () => {
    const gate = deferred();
    const f = fixture({ openUrl: () => gate.promise });
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts.length === 1);
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    f.scripts[0]?.push(update("exchanging"));
    f.scripts[0]?.push(update("committing"));
    // The opener still owns the first awaiting_browser: exchanging/committing must not publish it.
    expect(f.events).toEqual([{ attemptId: ATTEMPT, status: "starting" }]);
    gate.resolve();
    await gate.promise;
    expect(f.events.at(-1)).toEqual({ attemptId: ATTEMPT, status: "awaiting_browser", authorizeUrl: URL });
    f.scripts[0]?.push(update("succeeded"));
    f.scripts[0]?.end(0);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });
  });

  it("returns from start before the assertion and the spawn", async () => {
    const f = fixture();
    expect(f.service.start(ATTEMPT)).toMatchObject({ ok: true });
    expect(f.events).toEqual([{ attemptId: ATTEMPT, status: "starting" }]);
    expect(f.asserts).toEqual([]);
    expect(f.launches).toEqual([]);

    await f.watch.until(() => f.asserts.length === 1);
    await f.watch.until(() => f.scripts.length === 1);
    await f.service.stop(true);
  });

  it("refuses a malformed attempt id and a second active attempt", async () => {
    const f = fixture();
    expect(f.service.start("short")).toEqual({ ok: false, code: "BAD_REQUEST" });
    expect(f.service.start("not a valid id!")).toEqual({ ok: false, code: "BAD_REQUEST" });
    expect(f.service.start(ATTEMPT)).toMatchObject({ ok: true });
    await f.watch.until(() => f.scripts.length === 1);
    expect(f.service.start("attempt-02")).toEqual({
      ok: false,
      code: "SIGNIN_BUSY",
      attempt: { attemptId: ATTEMPT, status: "starting" },
    });
  });

  it("ends the attempt as failed ASSERT_FAILED without launching when the guard refuses", async () => {
    const f = fixture({ assert: async () => refused });
    f.service.start(ATTEMPT);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "ASSERT_FAILED" });
    expect(f.launches).toEqual([]);
  });

  it("reports a missing executable and a launch refusal without a tree", async () => {
    const missing = fixture({
      launch: () => {
        throw Object.assign(new Error("spawn bin.js ENOENT"), { code: "ENOENT" });
      },
    });
    missing.service.start(ATTEMPT);
    expect(await terminal(missing)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "EXECUTABLE_MISSING" });

    const refusedLaunch = fixture({
      launch: () => {
        throw new Error("spawn refused");
      },
    });
    refusedLaunch.service.start(ATTEMPT);
    expect(await terminal(refusedLaunch)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "LAUNCH_FAILED" });
  });

  it("ends HOME_CHANGED when the managed home no longer matches its identity", async () => {
    const home = managedHome();
    const events: SigninAttempt[] = [];
    const changes = watch();
    let launched = false;
    const service = createSigninService({
      ...home,
      dshHome: { ...home.dshHome, ino: home.dshHome.ino + 1 },
      assert: async () => {
        changes.changed();
        return ok;
      },
      launch: () => {
        launched = true;
        throw new Error("must not launch");
      },
      emit: (attempt) => {
        events.push(attempt);
        changes.changed();
      },
    });
    services.push(service);
    service.start(ATTEMPT);
    await changes.until(() => events.length > 0);
    expect(await terminalOf(events, changes)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "HOME_CHANGED" });
    expect(launched).toBe(false);
  });

  it("cancels during the assertion through the guard signal", async () => {
    let guard: AbortSignal | undefined;
    let notify: () => void = () => undefined;
    const f = fixture({
      assert: async (_target, options) => {
        guard = options?.signal;
        notify();
        await new Promise<void>((resolve) => {
          options?.signal?.addEventListener("abort", () => resolve());
        });
        return { ok: false, version: null, profiles: [], violations: [{ kind: "launch", stage: "version", code: "CANCELLED", message: "CANCELLED: version stage" }] };
      },
    });
    notify = f.watch.changed;
    f.service.start(ATTEMPT);
    await f.watch.until(() => guard !== undefined);
    expect(f.service.cancel(ATTEMPT)).toMatchObject({ ok: true, attempt: { status: "cancelling" } });
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
    expect(guard?.aborted).toBe(true);
    expect(f.launches).toEqual([]);
  });

  it("cancels before the first update by aborting the launch signal", async () => {
    const f = fixture();
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts[0]?.frames.length === 1);
    expect(f.service.cancel(ATTEMPT)).toMatchObject({ ok: true, attempt: { status: "cancelling" } });
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
    expect(f.scripts[0]?.frames).toEqual(["start"]);
  });

  it("defers the cancel child work until after the command returns", async () => {
    const f = fixture();
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts[0]?.frames.length === 1);
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    await f.watch.until(() => f.events.some((event) => event.status === "awaiting_browser"));

    expect(f.service.cancel(ATTEMPT)).toMatchObject({ ok: true, attempt: { status: "cancelling" } });
    // The answer is out before the child is touched: no frame, no abort yet.
    expect(f.scripts[0]?.frames).toEqual(["start"]);
    expect(f.scripts[0]?.aborts()).toBe(0);
    await f.watch.until(() => f.scripts[0]?.frames.includes(`cancel ${DSH_ID}`) === true);
  });

  it("sends the dsh attempt id on cancel and keeps the attempt active until dsh reports", async () => {
    const f = fixture();
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts[0]?.frames.length === 1);
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    await f.watch.until(() => f.events.some((event) => event.status === "awaiting_browser"));
    f.service.cancel(ATTEMPT);
    await f.watch.until(() => f.scripts[0]?.frames.includes(`cancel ${DSH_ID}`) === true);
    f.scripts[0]?.push(update("cancelled"));
    f.scripts[0]?.end(2);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
    expect(f.events.map((event) => event.status)).toEqual(["starting", "awaiting_browser", "cancelling", "cancelled"]);
  });

  it("acknowledges a cancel during committing without escalating", async () => {
    const f = fixture();
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts[0]?.frames.length === 1);
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    f.scripts[0]?.push(update("exchanging"));
    f.scripts[0]?.push(update("committing"));
    expect(f.service.cancel(ATTEMPT)).toMatchObject({ ok: true, attempt: { status: "cancelling" } });
    f.scripts[0]?.push(update("succeeded"));
    f.scripts[0]?.end(0);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });
    expect(f.scripts[0]?.frames).toEqual(["start"]);
    expect(f.scripts[0]?.aborts()).toBe(0);
  });

  it("clears an armed grace when committing lands", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture({ cancelGraceMs: 100 });
      f.service.start(ATTEMPT);
      await f.watch.until(() => f.scripts[0]?.frames.length === 1);
      f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
      await f.watch.until(() => f.events.some((event) => event.status === "awaiting_browser"));
      f.service.cancel(ATTEMPT);
      await f.watch.until(() => f.scripts[0]?.frames.includes(`cancel ${DSH_ID}`) === true);
      // The write callback's reaction arms the grace; let it run before the clock moves.
      await Promise.resolve();
      vi.advanceTimersByTime(99);
      expect(f.scripts[0]?.aborts()).toBe(0);
      // The timer is armed and one tick short; committing must clear it.
      f.scripts[0]?.push(update("committing"));
      vi.advanceTimersByTime(5_000);
      expect(f.scripts[0]?.aborts()).toBe(0);
      f.scripts[0]?.push(update("succeeded"));
      f.scripts[0]?.end(0);
      expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("arms the grace even when the cancel write callback never settles", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture({ cancelGraceMs: 100 });
      f.service.start(ATTEMPT);
      await f.watch.until(() => f.scripts[0]?.frames.length === 1);
      f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
      await f.watch.until(() => f.events.some((event) => event.status === "awaiting_browser"));
      f.scripts[0]?.hold();
      f.service.cancel(ATTEMPT);
      await f.watch.until(() => f.scripts[0]?.frames.includes(`cancel ${DSH_ID}`) === true);
      expect(f.scripts[0]?.aborts()).toBe(0);
      // The frame's callback is still pending; the grace must not depend on it.
      vi.advanceTimersByTime(100);
      expect(f.scripts[0]?.aborts()).toBe(1);
      expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts on a failed cancel write before any verdict", async () => {
    const f = fixture();
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts[0]?.frames.length === 1);
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    await f.watch.until(() => f.events.some((event) => event.status === "awaiting_browser"));
    f.scripts[0]?.hold();
    f.service.cancel(ATTEMPT);
    await f.watch.until(() => f.scripts[0]?.frames.includes(`cancel ${DSH_ID}`) === true);
    f.scripts[0]?.fail();
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
    expect(f.scripts[0]?.aborts()).toBe(1);
  });

  it("rechecks committing before aborting on a failed cancel write", async () => {
    const f = fixture();
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts[0]?.frames.length === 1);
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    await f.watch.until(() => f.events.some((event) => event.status === "awaiting_browser"));
    f.scripts[0]?.hold();
    f.service.cancel(ATTEMPT);
    await f.watch.until(() => f.scripts[0]?.frames.includes(`cancel ${DSH_ID}`) === true);
    f.scripts[0]?.push(update("committing"));
    f.scripts[0]?.fail();
    await Promise.resolve();
    expect(f.scripts[0]?.aborts()).toBe(0);
    f.scripts[0]?.push(update("succeeded"));
    f.scripts[0]?.end(0);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });
  });

  it("escalates a cancel that dsh does not acknowledge after the grace", async () => {
    const f = fixture({ cancelGraceMs: 0 });
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts[0]?.frames.length === 1);
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    await f.watch.until(() => f.events.some((event) => event.status === "awaiting_browser"));
    f.service.cancel(ATTEMPT);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
    expect(f.scripts[0]?.aborts()).toBe(1);
  });

  it("reports the deadline as TIMEOUT and a natural exit without updates as BAD_OUTPUT", async () => {
    const timed = fixture();
    timed.service.start(ATTEMPT);
    await timed.watch.until(() => timed.scripts.length === 1);
    timed.scripts[0]?.expire();
    timed.scripts[0]?.end(null, "SIGKILL");
    expect(await terminal(timed)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "TIMEOUT" });

    const natural = fixture();
    natural.service.start(ATTEMPT);
    await natural.watch.until(() => natural.scripts.length === 1);
    natural.scripts[0]?.end(0);
    expect(await terminal(natural)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "BAD_OUTPUT" });
  });

  it("maps a succeeded update with an unclean exit or a survivor to a failure", async () => {
    const abnormal = fixture();
    abnormal.service.start(ATTEMPT);
    await abnormal.watch.until(() => abnormal.scripts.length === 1);
    abnormal.scripts[0]?.push(update("succeeded"));
    abnormal.scripts[0]?.end(1);
    expect(await terminal(abnormal)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "ABNORMAL_EXIT" });

    const survivors = fixture();
    survivors.service.start(ATTEMPT);
    await survivors.watch.until(() => survivors.scripts.length === 1);
    survivors.scripts[0]?.push(update("succeeded"));
    survivors.scripts[0]?.survive();
    survivors.scripts[0]?.end(0);
    expect(await terminal(survivors)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "DESCENDANTS_ALIVE" });
  });

  it("fails BAD_FRAME on an unparsable line, a changed attempt id or a backwards phase", async () => {
    const missingAttempt = JSON.stringify({
      type: "snapshot",
      state: { status: "signed-out", links: { usageUrl: "", topUpUrl: "" } },
    });
    const cases: string[][] = [
      ["not json"],
      [missingAttempt],
      [update("waiting-browser", { authorizeUrl: URL }), update("waiting-browser", { authorizeUrl: URL }, "11111111-2222-4333-8444-555555555555")],
      [update("exchanging"), update("initializing")],
    ];
    for (const lines of cases) {
      const f = fixture();
      f.service.start(ATTEMPT);
      await f.watch.until(() => f.scripts.length === 1);
      for (const line of lines) f.scripts[0]?.push(line);
      expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "BAD_FRAME" });
    }
  });

  it("ignores an update whose attempt is present but null", async () => {
    const f = fixture();
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts.length === 1);
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    await f.watch.until(() => f.events.some((event) => event.status === "awaiting_browser"));
    // A present-null attempt means "no attempt in this update", not a malformed frame.
    f.scripts[0]?.push(
      JSON.stringify({
        type: "credentials-changed",
        state: { status: "signed-out", links: { usageUrl: "", topUpUrl: "" }, attempt: null },
      }),
    );
    f.scripts[0]?.push(update("succeeded"));
    f.scripts[0]?.end(0);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });
    expect(f.events.some((event) => event.reason === "BAD_FRAME")).toBe(false);
  });

  it("never opens the browser for a frame buffered after a forced stop", async () => {
    const f = fixture();
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts.length === 1);
    const stopping = f.service.stop(true);
    // A waiting-browser line the child had already buffered arrives after the abort:
    // the forced stop owns the verdict and must never dispatch its URL.
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    f.scripts[0]?.end(null, "SIGKILL");
    await stopping;
    expect(f.opens).toEqual([]);
    expect(f.service.current()).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
  });

  it("fails STDIN_FAILED when the child exposes no stdin", async () => {
    const f = fixture({}, { stdin: false });
    f.service.start(ATTEMPT);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "STDIN_FAILED" });
  });

  it("re-emits awaiting_browser with BROWSER_OPEN_FAILED and keeps the attempt running", async () => {
    const f = fixture({
      openUrl: async () => {
        throw new Error("no opener");
      },
    });
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts.length === 1);
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    await f.watch.until(() => f.events.at(-1)?.reason === "BROWSER_OPEN_FAILED");
    expect(f.events.at(-1)).toEqual({ attemptId: ATTEMPT, status: "awaiting_browser", authorizeUrl: URL, reason: "BROWSER_OPEN_FAILED" });
    f.scripts[0]?.push(update("succeeded"));
    f.scripts[0]?.end(0);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });
  });

  it("ignores a late opener resolution after the attempt ended", async () => {
    const gate = deferred();
    const f = fixture({ openUrl: () => gate.promise });
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts.length === 1);
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    f.scripts[0]?.push(update("succeeded"));
    f.scripts[0]?.end(0);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });

    const seen = f.events.length;
    gate.resolve();
    await gate.promise;
    expect(f.events).toHaveLength(seen);
    expect(f.service.current()).toEqual({ attemptId: ATTEMPT, status: "succeeded" });
  });

  it("ignores a late opener rejection after the attempt ended", async () => {
    const gate = deferred();
    const f = fixture({ openUrl: () => gate.promise });
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts.length === 1);
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    f.scripts[0]?.push(update("succeeded"));
    f.scripts[0]?.end(0);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });

    const seen = f.events.length;
    gate.reject(new Error("late opener failure"));
    await gate.promise.catch(() => undefined);
    expect(f.events).toHaveLength(seen);
    expect(f.service.current()).toEqual({ attemptId: ATTEMPT, status: "succeeded" });
  });

  it("ignores a late opener resolution once a newer attempt owns the service", async () => {
    const gate = deferred();
    const f = fixture({ openUrl: () => gate.promise });
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts.length === 1);
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    f.scripts[0]?.push(update("succeeded"));
    f.scripts[0]?.end(0);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });

    expect(f.service.start("attempt-02")).toMatchObject({ ok: true });
    const seen = f.events.length;
    gate.resolve();
    await gate.promise;
    expect(f.events).toHaveLength(seen);
    expect(f.service.current()?.attemptId).toBe("attempt-02");
  });

  it("stops gracefully by cancelling the active attempt and joining its tree", async () => {
    const f = fixture();
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts[0]?.frames.length === 1);
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    await f.watch.until(() => f.events.some((event) => event.status === "awaiting_browser"));
    const stopping = f.service.stop();
    await f.watch.until(() => f.scripts[0]?.frames.includes(`cancel ${DSH_ID}`) === true);
    f.scripts[0]?.push(update("cancelled"));
    f.scripts[0]?.end(2);
    await stopping;
    expect(f.service.current()).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
    expect(f.service.start("attempt-02")).toEqual({ ok: false, code: "SHUTTING_DOWN" });
  });

  it("stops forcibly without waiting for dsh's own terminal", async () => {
    const f = fixture();
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts.length === 1);
    await f.service.stop(true);
    expect(f.events.at(-1)).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
    expect(f.service.cancel(ATTEMPT)).toEqual({ ok: false, code: "SHUTTING_DOWN" });
  });

  it("keeps a protocol failure recorded before the start write fails", async () => {
    const f = fixture({}, { gateWrites: true });
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts.length === 1);
    // A malformed line fails the attempt while the start write is still pending;
    // the failing write and a cancel must not overwrite that verdict.
    f.scripts[0]?.push("not json");
    f.service.cancel(ATTEMPT);
    f.scripts[0]?.fail();
    f.scripts[0]?.end(null, "SIGKILL");
    expect(await terminal(f)).toEqual({
      attemptId: ATTEMPT,
      status: "failed",
      reason: "BAD_FRAME",
    });
  });

  it("keeps a protocol failure when a cancel arrives after it", async () => {
    const f = fixture();
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts.length === 1);
    // A malformed line fails the attempt and aborts the tree; a later cancel
    // must not repaint that verdict as cancelled.
    f.scripts[0]?.push("not json");
    f.service.cancel(ATTEMPT);
    f.scripts[0]?.end(null, "SIGKILL");
    expect(await terminal(f)).toEqual({
      attemptId: ATTEMPT,
      status: "failed",
      reason: "BAD_FRAME",
    });
  });

  it("reports cancelled when a cancel races a gated start-frame write", async () => {
    const f = fixture({}, { gateWrites: true });
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts.length === 1);
    // The start frame is still pending; the cancel aborts the tree and the gate
    // then fails that write, which must not outrank the user's verdict.
    f.service.cancel(ATTEMPT);
    f.scripts[0]?.fail();
    f.scripts[0]?.end(2);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
  });

  it("cancels an attempt immediately after start without launching", async () => {
    const f = fixture();
    f.service.start(ATTEMPT);
    expect(f.service.cancel(ATTEMPT)).toMatchObject({ ok: true, attempt: { status: "cancelling" } });
    expect(f.launches).toEqual([]);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
    expect(f.launches).toEqual([]);
  });

  it("lets teardown settle a held write before stopping an interrupted attempt", async () => {
    const f = fixture({}, { gateWrites: true });
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts[0]?.frames.length === 1);
    // Interrupted while the start frame's callback is still held: `afterEach` must release the write
    // before it awaits `stop(true)`, or the run would never reach its collection.
    expect(f.events).toEqual([{ attemptId: ATTEMPT, status: "starting" }]);
    expect(f.scripts[0]?.frames).toEqual(["start"]);
  });

  it("verifies the startup identity before the guard runs", async () => {
    const home = managedHome();
    const events: SigninAttempt[] = [];
    const changes = watch();
    let asserted = 0;
    const service = createSigninService({
      ...home,
      dshHome: { ...home.dshHome, ino: home.dshHome.ino + 1 },
      assert: async () => {
        asserted += 1;
        changes.changed();
        return ok;
      },
      emit: (attempt) => {
        events.push(attempt);
        changes.changed();
      },
    });
    services.push(service);
    service.start(ATTEMPT);
    expect(await terminalOf(events, changes)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "HOME_CHANGED" });
    expect(asserted).toBe(0);
  });

  it("rechecks the startup identity after the assertion before launching", async () => {
    const home = managedHome();
    const events: SigninAttempt[] = [];
    const changes = watch();
    let launched = false;
    const service = createSigninService({
      ...home,
      assert: async () => {
        // A replacement between the pre-check and the guard's asynchronous stages.
        rmSync(home.dshHome.path, { recursive: true, force: true });
        mkdirSync(home.dshHome.path);
        changes.changed();
        return ok;
      },
      launch: () => {
        launched = true;
        throw new Error("must not launch");
      },
      emit: (attempt) => {
        events.push(attempt);
        changes.changed();
      },
    });
    services.push(service);
    service.start(ATTEMPT);
    expect(await terminalOf(events, changes)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "HOME_CHANGED" });
    expect(launched).toBe(false);
  });

  it("keeps the approved home pinned, so a replacement before the attempt cannot reuse it", async () => {
    const home = managedHome();
    const events: SigninAttempt[] = [];
    const changes = watch();
    let asserted = 0;
    let launched = false;
    const service = createSigninService({
      ...home,
      assert: async () => {
        asserted += 1;
        return ok;
      },
      launch: () => {
        launched = true;
        throw new Error("must not launch");
      },
      emit: (attempt) => {
        events.push(attempt);
        changes.changed();
      },
    });
    services.push(service);
    // The service pins the approved inode when it is built, so the re-created directory cannot
    // inherit its device/inode whatever the filesystem's reuse policy; the numbers alone decide.
    rmSync(home.dshHome.path, { recursive: true, force: true });
    mkdirSync(home.dshHome.path);
    service.start(ATTEMPT);
    expect(await terminalOf(events, changes)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "HOME_CHANGED" });
    expect(asserted).toBe(0);
    expect(launched).toBe(false);
  });

  it("reports a non-identity home open failure without claiming the identity changed", async () => {
    const home = managedHome();
    const events: SigninAttempt[] = [];
    const changes = watch();
    let asserted = 0;
    let opens = 0;
    const service = createSigninService({
      ...home,
      // The production wrapper for an ordinary descriptor failure on a home that still verifies.
      open: () => {
        opens += 1;
        throw new HomeOpenError(home.dshHome.path, Object.assign(new Error("EMFILE"), { code: "EMFILE" }));
      },
      assert: async () => {
        asserted += 1;
        changes.changed();
        return ok;
      },
      emit: (attempt) => {
        events.push(attempt);
        changes.changed();
      },
    });
    services.push(service);
    service.start(ATTEMPT);
    expect(await terminalOf(events, changes)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "LAUNCH_FAILED" });
    // The construction open is the only one: a resource failure is never cached as an identity verdict.
    expect(opens).toBe(1);
    expect(asserted).toBe(0);
  });

  it("never re-opens an unpinned home for a later attempt", async () => {
    let opens = 0;
    const f = fixture({
      open: (approved) => {
        opens += 1;
        if (opens === 1) {
          throw new HomeOpenError(approved.path, Object.assign(new Error("EMFILE"), { code: "EMFILE" }));
        }
        // A retry would succeed here; the construction-time verdict must stand instead.
        return openHome(approved);
      },
    });
    f.service.start(ATTEMPT);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "LAUNCH_FAILED" });
    expect(opens).toBe(1);
    expect(f.asserts).toEqual([]);
    expect(f.launches).toEqual([]);
  });

  it("stays fail-closed on a construction-time open failure even after the home is replaced", async () => {
    const home = managedHome();
    const events: SigninAttempt[] = [];
    const changes = watch();
    let opens = 0;
    let asserted = 0;
    let launched = false;
    const service = createSigninService({
      ...home,
      open: (approved) => {
        opens += 1;
        if (opens === 1) {
          throw new HomeOpenError(approved.path, Object.assign(new Error("EMFILE"), { code: "EMFILE" }));
        }
        // A retrying implementation would re-open here; the service must never ask again.
        return openHome(approved);
      },
      assert: async () => {
        asserted += 1;
        changes.changed();
        return ok;
      },
      launch: () => {
        launched = true;
        throw new Error("must not launch");
      },
      emit: (attempt) => {
        events.push(attempt);
        changes.changed();
      },
    });
    services.push(service);
    // APFS does not readily reuse a directory inode, so the reuse itself cannot be reproduced
    // locally; the guarantee under test is that the service never re-opens, so it can never be accepted.
    rmSync(home.dshHome.path, { recursive: true, force: true });
    mkdirSync(home.dshHome.path);
    service.start(ATTEMPT);
    expect(await terminalOf(events, changes)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "LAUNCH_FAILED" });
    expect(opens).toBe(1);
    expect(asserted).toBe(0);
    expect(launched).toBe(false);
  });

  it("observes protocol lines without retaining raw child output", async () => {
    const token = "sk-live-0123456789abcdef0123456789abcdef";
    const child = script({ deadlineMs: 1_000 }, {}, () => undefined);
    const seen: string[] = [];
    const collecting = collectSignin(child.child, (text) => seen.push(text));
    child.push(
      JSON.stringify({
        type: "snapshot",
        state: { attempt: { id: DSH_ID, phase: "waiting-browser", authorizeUrl: `${URL}?token=${token}` }, note: token },
      }),
    );
    // A rejected frame is still raw child data: the collection boundary must not keep it either.
    child.push(`not a frame ${token}`);
    child.child.stderr.emit("data", Buffer.from(`debug ${token}\n`));
    child.end(0);
    const collected = await collecting;
    // Framing still sees every line; the collection boundary retains neither stream.
    expect(seen.join("")).toContain(token);
    expect(seen.join("")).toContain("not a frame");
    expect(collected.stdout).toBe("");
    expect(collected.stderr).toBe("");
  });

  it("rejects an unterminated trailing frame after a valid terminal", async () => {
    const f = fixture();
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts.length === 1);
    f.scripts[0]?.push(update("succeeded"));
    f.scripts[0]?.raw('{"type":"snapshot"');
    f.scripts[0]?.end(0);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "BAD_FRAME" });

    // An incomplete multi-byte sequence is hidden inside the observer's incremental decoder until
    // the collector flushes at EOF; the bridge then sees a nonempty tail and rejects the run.
    const truncated = fixture();
    truncated.service.start(ATTEMPT);
    await truncated.watch.until(() => truncated.scripts.length === 1);
    truncated.scripts[0]?.push(update("succeeded"));
    truncated.scripts[0]?.raw(Buffer.from([0xe2, 0x82]));
    truncated.scripts[0]?.end(0);
    expect(await terminal(truncated)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "BAD_FRAME" });

    // A timeout is not turned into a protocol failure: the classification is preserved.
    const timed = fixture();
    timed.service.start(ATTEMPT);
    await timed.watch.until(() => timed.scripts.length === 1);
    timed.scripts[0]?.raw('{"type":"snapshot"');
    timed.scripts[0]?.expire();
    timed.scripts[0]?.end(null, "SIGKILL");
    expect(await terminal(timed)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "TIMEOUT" });
  });

  it("reports a spawn failure even when the stdin write also fails", async () => {
    const f = fixture({}, { spawnError: "EMFILE", stdinError: true });
    f.service.start(ATTEMPT);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "LAUNCH_FAILED" });

    const missing = fixture({}, { spawnError: "ENOENT", stdinError: true });
    missing.service.start(ATTEMPT);
    expect(await terminal(missing)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "EXECUTABLE_MISSING" });
  });

  it("validates the stream through collection end after a terminal frame", async () => {
    const bad = fixture();
    bad.service.start(ATTEMPT);
    await bad.watch.until(() => bad.scripts.length === 1);
    bad.scripts[0]?.push(update("succeeded"));
    bad.scripts[0]?.push("not a frame");
    bad.scripts[0]?.end(0);
    expect(await terminal(bad)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "BAD_FRAME" });

    const contradictory = fixture();
    contradictory.service.start(ATTEMPT);
    await contradictory.watch.until(() => contradictory.scripts.length === 1);
    contradictory.scripts[0]?.push(update("succeeded"));
    contradictory.scripts[0]?.push(update("cancelled"));
    contradictory.scripts[0]?.end(0);
    expect(await terminal(contradictory)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "BAD_FRAME" });

    const repeat = fixture();
    repeat.service.start(ATTEMPT);
    await repeat.watch.until(() => repeat.scripts.length === 1);
    repeat.scripts[0]?.push(update("succeeded"));
    repeat.scripts[0]?.push(update("succeeded"));
    repeat.scripts[0]?.end(0);
    expect(await terminal(repeat)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });
  });

  it("never opens the browser for an attempt cancelled before the URL frame", async () => {
    const f = fixture();
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts.length === 1);
    f.scripts[0]?.push(update("initializing"));
    f.service.cancel(ATTEMPT);
    await f.watch.until(() => f.scripts[0]?.frames.includes(`cancel ${DSH_ID}`) === true);
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    expect(f.opens).toEqual([]);
    expect(f.events.at(-1)).toMatchObject({ status: "cancelling" });
    f.scripts[0]?.push(update("cancelled"));
    f.scripts[0]?.end(2);
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
  });

  it("maps a real spawn failure from the child's spawnError", async () => {
    const missing = fixture();
    missing.service.start(ATTEMPT);
    await missing.watch.until(() => missing.scripts.length === 1);
    missing.scripts[0]?.spawnFail("ENOENT");
    missing.scripts[0]?.end(null);
    expect(await terminal(missing)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "EXECUTABLE_MISSING" });

    const refusedSpawn = fixture();
    refusedSpawn.service.start(ATTEMPT);
    await refusedSpawn.watch.until(() => refusedSpawn.scripts.length === 1);
    refusedSpawn.scripts[0]?.spawnFail("EMFILE");
    refusedSpawn.scripts[0]?.end(null);
    expect(await terminal(refusedSpawn)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "LAUNCH_FAILED" });
  });

  it("never dispatches a non-HTTPS authorize URL", async () => {
    for (const url of ["file:///etc/passwd", "http://127.0.0.1:9/oauth/callback"]) {
      const f = fixture();
      f.service.start(ATTEMPT);
      await f.watch.until(() => f.scripts.length === 1);
      f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: url }));
      await f.watch.until(() => f.events.some((event) => event.authorizeUrl === url));
      expect(f.opens).toEqual([]);
      expect(f.events.at(-1)).toEqual({ attemptId: ATTEMPT, status: "awaiting_browser", authorizeUrl: url, reason: "BROWSER_OPEN_FAILED" });
      f.scripts[0]?.push(update("succeeded"));
      f.scripts[0]?.end(0);
      expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });
    }
  });

  it("refuses a dsh attempt id that is not the pinned UUID", async () => {
    // The same id on the terminal frame: the changed-id rule cannot catch these, only the shape can.
    for (const id of ["not-a-uuid", `x\ncancel ${DSH_ID}`]) {
      const f = fixture();
      f.service.start(ATTEMPT);
      await f.watch.until(() => f.scripts.length === 1);
      f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }, id));
      f.scripts[0]?.push(update("cancelled", {}, id));
      f.scripts[0]?.end(2);
      expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "BAD_FRAME" });
      expect(f.scripts[0]?.frames).toEqual(["start"]);
    }
  });

  it("refuses a cancel for another or a finished attempt", async () => {
    const f = fixture();
    expect(f.service.cancel(ATTEMPT)).toEqual({ ok: false, code: "SIGNIN_NOT_ACTIVE" });
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts.length === 1);
    expect(f.service.cancel("attempt-02")).toEqual({ ok: false, code: "SIGNIN_NOT_ACTIVE" });
    f.scripts[0]?.push(update("succeeded"));
    f.scripts[0]?.end(0);
    await terminal(f);
    expect(f.service.cancel(ATTEMPT)).toEqual({ ok: false, code: "SIGNIN_NOT_ACTIVE" });
  });

  it("maps every platform to its no-shell opener", () => {
    expect(openerCommand("darwin")).toEqual({ command: "/usr/bin/open", args: [] });
    expect(openerCommand("linux")).toEqual({ command: "xdg-open", args: [] });
    expect(openerCommand("win32")).toEqual({ command: "rundll32", args: ["url.dll,FileProtocolHandler"] });
  });

  it("spawns the opener with array arguments, no shell, and settles at spawn", async () => {
    const calls: { command: string; args: readonly string[]; options: Record<string, unknown> }[] = [];
    const spawner = ((command: string, args: readonly string[], options: Record<string, unknown>) => {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      // No `exit` or `close` is ever emitted: settling on spawn alone is what the promise proves.
      queueMicrotask(() => child.emit("spawn"));
      return child;
    }) as unknown as Parameters<typeof platformOpenUrl>[1];

    await platformOpenUrl(URL, spawner);

    const opener = openerCommand(process.platform);
    expect(calls).toEqual([
      { command: opener.command, args: [...opener.args, URL], options: { shell: false, stdio: "ignore" } },
    ]);
  });

  it("rejects when the opener cannot be spawned", async () => {
    const spawner = (() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("error", new Error("ENOENT")));
      return child;
    }) as unknown as Parameters<typeof platformOpenUrl>[1];

    await expect(platformOpenUrl(URL, spawner)).rejects.toThrow("ENOENT");
  });
});

/** The token-shaped fixtures: they ride the child's protocol and stderr, never a Hub surface. */
const GRANT = "grant-fixture-4d7a91c2";
const API_KEY = "sk-fixture-8e2b6f30";
const CREDENTIAL = ".credentials.yaml";

/** The needles a surface must not carry; flattened once so one scan covers every field. */
function leaked(surfaces: unknown, needles: readonly string[]): string[] {
  const text = JSON.stringify(surfaces);
  return needles.filter((needle) => text.includes(needle));
}

/** Every launched child was reaped, the run released its abort listener and no attempt stays active. */
async function joined(f: Fixture, stopped = false): Promise<void> {
  f.scripts.forEach((script, index) => {
    expect(script.child.exitedObserved).toBe(true);
    const signal = f.launches[index]?.options.signal;
    const foreign =
      signal === undefined ? [] : getEventListeners(signal, "abort").filter((listener) => listener !== script.abortListener);
    expect(foreign).toEqual([]);
  });
  if (stopped) {
    expect(f.service.start("attempt-02")).toEqual({ ok: false, code: "SHUTTING_DOWN" });
    return;
  }
  // Settlement is not reclaim: `cancel` answers NOT_ACTIVE for a terminal attempt that still owns
  // the slot, so only admission proves the verified reclaim released it.
  expect(f.service.start("attempt-02")).toMatchObject({ ok: true });
  // The probe attempt never spawns: its run sees the abort and ends cancelled, leaving nothing.
  await f.service.stop(true);
}

describe("hub sign-in audit surfaces", () => {
  it("keeps the grant token, the API key and the dsh attempt id off every Hub surface", async () => {
    const retained: Readonly<Record<string, unknown>>[] = [];
    const f = fixture({ inspect: (state) => retained.push(state) });
    const inherited = process.env["MSTAR_AUDIT_SECRET"];
    process.env["MSTAR_AUDIT_SECRET"] = GRANT;
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      f.service.start(ATTEMPT);
      await f.watch.until(() => f.scripts.length === 1);
      const child = f.scripts[0]!;
      // Token-shaped values ride the child's protocol lines and its stderr noise.
      child.push(update("waiting-browser", { authorizeUrl: URL, accessToken: GRANT, apiKey: API_KEY }));
      child.child.stderr.emit("data", Buffer.from(`debug ${GRANT} ${API_KEY}\n`));
      await f.watch.until(() => f.events.length === 2);
      // The service's in-memory state, observed while the token-bearing update is still the active
      // attempt: the seam sees the retained fields, not only their terminal projection.
      expect(retained.some((state) => state["phase"] === "waiting-browser" && state["dshId"] === DSH_ID)).toBe(true);
      expect(leaked({ retained, current: f.service.current() }, [GRANT, API_KEY, CREDENTIAL])).toEqual([]);
      expect(f.service.current()?.authorizeUrl).toBe(URL);

      f.service.cancel(ATTEMPT);
      await f.watch.until(() => child.frames.includes(`cancel ${DSH_ID}`));
      child.push(update("cancelled", { accessToken: GRANT }));
      child.end(2);
      const ended = await terminal(f);

      const launch = f.launches[0]!;
      // The child inherits the allowlist alone: the secret set on the Hub process never crosses.
      expect(launch.options.env).toEqual(guardedEnv(f.home.dshHome.path));
      const surfaces = {
        events: f.events,
        state: f.service.current(),
        env: launch.options.env,
        args: launch.args,
        stderr: written.join(""),
      };
      expect(leaked(surfaces, [GRANT, API_KEY, DSH_ID, CREDENTIAL])).toEqual([]);
      expect(leaked(retained, [GRANT, API_KEY, CREDENTIAL])).toEqual([]);
      // The audit enforces the token invariant over the actual retained values, not their internal
      // shape: a behavior-preserving rename of private bookkeeping must not fail it.
      const browser = retained.find((state) => state["phase"] === "waiting-browser");
      expect(browser?.["authorizeUrl"]).toBe(URL);
      // The id and the cancel live on the process channel; the card sees only the Hub's attempt.
      expect(child.frames).toEqual(["start", `cancel ${DSH_ID}`]);
      expect(ended).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
      expect(f.events.some((event) => event.authorizeUrl === URL)).toBe(true);
    } finally {
      stderr.mockRestore();
      if (inherited === undefined) delete process.env["MSTAR_AUDIT_SECRET"];
      else process.env["MSTAR_AUDIT_SECRET"] = inherited;
    }
  });

  it("scans a field that reaches the retained attempt without a projection entry", () => {
    // The snapshot is derived from the object, so a field `Active` gains is scanned without an
    // entry anywhere: this is the check that no hand-kept projection can hide one.
    const retained = retainedOf({
      attemptId: ATTEMPT,
      phase: "waiting-browser",
      dshId: DSH_ID,
      opened: false,
      signal: new AbortController(),
      child: {},
      done: Promise.resolve(),
      grace: {},
      buffer: "half a frame",
      accessToken: GRANT,
    });

    // The injected field is in the snapshot and the scan fails on it; only the documented non-data
    // exclusions are dropped, and no private data-field name is pinned.
    expect(retained["accessToken"]).toBe(GRANT);
    expect(retained["signal"]).toBeUndefined();
    expect(retained["child"]).toBeUndefined();
    expect(retained["grace"]).toBeUndefined();
    expect(retained["buffer"]).toBeUndefined();
    expect(leaked(retained, [GRANT, API_KEY, CREDENTIAL])).toEqual([GRANT]);
  });

  it("observes the retained reason a rejected frame leaves", async () => {
    const retained: Readonly<Record<string, unknown>>[] = [];
    const f = fixture({ inspect: (state) => retained.push(state) });
    f.service.start(ATTEMPT);
    await f.watch.until(() => f.scripts.length === 1);
    f.scripts[0]!.push("not a frame");
    expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "BAD_FRAME" });

    // The rejection path is part of the retained state: its fixed reason is in the snapshot.
    expect(retained.at(-1)).toMatchObject({ attemptId: ATTEMPT, frame: "BAD_FRAME" });
    expect(leaked(retained, [GRANT, API_KEY, CREDENTIAL])).toEqual([]);
  });

  it("frees the slot for a verified reclaim and keeps it only for a non-gone final check", async () => {
    const verified = fixture();
    verified.service.start(ATTEMPT);
    await verified.watch.until(() => verified.scripts.length === 1);
    verified.scripts[0]!.push(update("succeeded"));
    verified.scripts[0]!.end(0);
    expect(await terminal(verified)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });
    // A verified reclaim frees the slot: the next admission is accepted and the close joins.
    expect(verified.service.start("attempt-02")).toMatchObject({ ok: true });
    await verified.service.stop(true);

    // A descendant seen at leader exit is a business failure, but the final `gone` reclaim still
    // releases the slot: the historical observation is not a cleanup failure.
    for (const tree of ["alive", "unverified"] as const) {
      const history = fixture();
      history.service.start(ATTEMPT);
      await history.watch.until(() => history.scripts.length === 1);
      history.scripts[0]!.push(update("succeeded"));
      history.scripts[0]!.survive(tree);
      history.scripts[0]!.end(0);
      expect(await terminal(history)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "DESCENDANTS_ALIVE" });
      expect(history.service.start("attempt-02")).toMatchObject({ ok: true });
      await history.watch.until(() => history.scripts.length === 2);
      await expect(history.service.stop()).resolves.toBeUndefined();
    }

    // Only a genuinely non-gone final check keeps the slot and fails the close.
    for (const tree of ["alive", "unverified"] as const) {
      const f = fixture({
        collect: async (child, observe) => ({ ...(await collectSignin(child, observe)), descendants: tree }),
      });
      f.service.start(ATTEMPT);
      await f.watch.until(() => f.scripts.length === 1);
      f.scripts[0]!.push(update("succeeded"));
      f.scripts[0]!.end(0);
      expect(await terminal(f)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "DESCENDANTS_ALIVE" });
      expect(f.service.start("attempt-02")).toMatchObject({ ok: false, code: "SIGNIN_BUSY" });
      await expect(f.service.stop()).rejects.toThrow(
        new RegExp(`^SIGNIN_TREE_UNRECLAIMED: attempt ${ATTEMPT} left a ${tree} tree after reclaim`),
      );
      // The failed join leaves the service stopped: both the commands and the read surface say so.
      expect(f.service.isStopped()).toBe(true);
    }
  });

  it("opens no credential store on start, cancel, deadline or an assertion failure", async () => {
    accesses.length = 0;
    const homes: string[] = [];
    const drive = async (kind: "cancel" | "deadline"): Promise<void> => {
      const f = fixture();
      // The store exists in the managed home, so an accidental read would have a file to open.
      writeFileSync(join(f.home.dshHome.path, CREDENTIAL), "token: fixture\n", { mode: 0o600 });
      homes.push(f.home.dshHome.path);
      f.service.start(ATTEMPT);
      await f.watch.until(() => f.scripts.length === 1);
      const child = f.scripts[0]!;
      if (kind === "cancel") {
        child.push(update("waiting-browser", { authorizeUrl: URL }));
        await f.watch.until(() => f.events.length === 2);
        f.service.cancel(ATTEMPT);
        await f.watch.until(() => child.frames.includes(`cancel ${DSH_ID}`));
        child.push(update("cancelled"));
      } else {
        child.expire();
      }
      child.end(kind === "cancel" ? 2 : null);
      await terminal(f);
    };

    await drive("cancel");
    await drive("deadline");
    const refusedRun = fixture({ assert: async () => refused });
    refusedRun.service.start(ATTEMPT);
    expect(await terminal(refusedRun)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "ASSERT_FAILED" });
    expect(refusedRun.launches).toEqual([]);

    // The recorder sees this graph: the home itself is verified before every spawn.
    for (const home of homes) expect(accesses).toContain(home);
    expect(accesses.filter((path) => basename(path) === CREDENTIAL)).toEqual([]);
  });

  it("runs the production guard under the recorder for a pass and a refusal", async () => {
    accesses.length = 0;
    const snapshot: unknown = JSON.parse(
      readFileSync(new globalThis.URL("./dsh/snapshots/console.json", import.meta.url), "utf8"),
    );
    if (typeof snapshot !== "object" || snapshot === null || !("config" in snapshot)) {
      throw new Error("the committed console snapshot carries no config");
    }
    const dump = snapshot.config;
    const guardRun =
      (version: string): RunDsh =>
      async (stage) =>
        stage === "version" ? `${version}\n` : JSON.stringify(dump);
    const prepare = (version: string): { f: Fixture; reports: GuardReport[] } => {
      const reports: GuardReport[] = [];
      const f = fixture({
        // The production guard runs; only its lower-level materializer and run are controlled.
        assert: async (target, options) => {
          const report = await assertDsh(target, { ...options, run: guardRun(version), materialize: async () => {} });
          reports.push(report);
          return report;
        },
      });
      writeFileSync(join(f.home.dshHome.path, CREDENTIAL), "token: fixture\n", { mode: 0o600 });
      f.service.start(ATTEMPT);
      return { f, reports };
    };

    const lock = mkdtempSync(join(tmpdir(), "mstar-signin-locks-"));
    const previous = process.env["MSTAR_LOCK_DIR"];
    process.env["MSTAR_LOCK_DIR"] = lock;
    try {
      const passed = prepare(DSH_PIN.version);
      await passed.f.watch.until(() => passed.f.scripts.length === 1);
      passed.f.scripts[0]!.push(update("succeeded"));
      passed.f.scripts[0]!.end(0);
      expect(await terminal(passed.f)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });
      expect(passed.reports).toHaveLength(1);
      expect(passed.reports[0]?.ok).toBe(true);
      expect(passed.f.launches).toHaveLength(1);

      const refusedRun = prepare("0.0.0");
      expect(await terminal(refusedRun.f)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "ASSERT_FAILED" });
      // The refusal is the real guard's version verdict, not an unexpected throw mapped to one.
      expect(refusedRun.reports[0]?.ok).toBe(false);
      expect(refusedRun.reports[0]?.violations).toEqual([{ kind: "version", expected: DSH_PIN.version, found: "0.0.0" }]);
      expect(refusedRun.f.launches).toEqual([]);

      // The recorder saw each guard's own filesystem work, and never the credential store.
      for (const run of [passed, refusedRun]) expect(accesses).toContain(run.f.home.dshHome.path);
      expect(accesses.filter((path) => basename(path) === CREDENTIAL)).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env["MSTAR_LOCK_DIR"];
      else process.env["MSTAR_LOCK_DIR"] = previous;
      rmSync(lock, { recursive: true, force: true });
    }
  });

  it("leaves no owned child, listener or active attempt on any terminal path", async () => {
    const success = fixture();
    success.service.start(ATTEMPT);
    await success.watch.until(() => success.scripts.length === 1);
    success.scripts[0]!.push(update("waiting-browser", { authorizeUrl: URL }));
    success.scripts[0]!.push(update("succeeded"));
    success.scripts[0]!.end(0);
    expect(await terminal(success)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });
    await joined(success);

    const cancelled = fixture();
    cancelled.service.start(ATTEMPT);
    await cancelled.watch.until(() => cancelled.scripts.length === 1);
    cancelled.scripts[0]!.push(update("waiting-browser", { authorizeUrl: URL }));
    await cancelled.watch.until(() => cancelled.events.length === 2);
    cancelled.service.cancel(ATTEMPT);
    await cancelled.watch.until(() => cancelled.scripts[0]!.frames.includes(`cancel ${DSH_ID}`));
    cancelled.scripts[0]!.push(update("cancelled"));
    cancelled.scripts[0]!.end(2);
    expect(await terminal(cancelled)).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
    await joined(cancelled);

    const timedOut = fixture();
    timedOut.service.start(ATTEMPT);
    await timedOut.watch.until(() => timedOut.scripts.length === 1);
    timedOut.scripts[0]!.expire();
    timedOut.scripts[0]!.end(null);
    expect(await terminal(timedOut)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "TIMEOUT" });
    await joined(timedOut);

    const abnormal = fixture();
    abnormal.service.start(ATTEMPT);
    await abnormal.watch.until(() => abnormal.scripts.length === 1);
    abnormal.scripts[0]!.push(update("succeeded"));
    abnormal.scripts[0]!.end(2);
    expect(await terminal(abnormal)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "ABNORMAL_EXIT" });
    await joined(abnormal);

    const refusedRun = fixture({ assert: async () => refused });
    refusedRun.service.start(ATTEMPT);
    expect(await terminal(refusedRun)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "ASSERT_FAILED" });
    expect(refusedRun.launches).toEqual([]);
    expect(refusedRun.service.cancel(ATTEMPT)).toEqual({ ok: false, code: "SIGNIN_NOT_ACTIVE" });
  });

  it("joins its tree in both stop modes", async () => {
    const graceful = fixture();
    graceful.service.start(ATTEMPT);
    await graceful.watch.until(() => graceful.scripts.length === 1);
    graceful.scripts[0]!.push(update("waiting-browser", { authorizeUrl: URL }));
    await graceful.watch.until(() => graceful.events.length === 2);
    const stopping = graceful.service.stop();
    await graceful.watch.until(() => graceful.scripts[0]!.frames.includes(`cancel ${DSH_ID}`));
    graceful.scripts[0]!.push(update("cancelled"));
    graceful.scripts[0]!.end(2);
    await stopping;
    expect(graceful.service.current()).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
    await joined(graceful, true);

    const forced = fixture();
    forced.service.start(ATTEMPT);
    await forced.watch.until(() => forced.scripts.length === 1);
    await forced.service.stop(true);
    expect(forced.service.current()).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
    await joined(forced, true);
  });
});

async function terminalOf(events: SigninAttempt[], changes: Watch): Promise<SigninAttempt> {
  await changes.until(() => {
    const last = events.at(-1);
    return last !== undefined && TERMINAL.includes(last.status);
  });
  const last = events.at(-1);
  if (last === undefined) throw new Error("no terminal event");
  return last;
}
