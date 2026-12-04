import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate as tick } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import type { DshTarget, GuardOptions, GuardReport } from "./dsh/guard.ts";
import type { TreeChild, TreeExit, TreeOptions, TreeState } from "./dsh/process.ts";
import type { HomeIdentity } from "./dsh/snapshot.ts";
import {
  createSigninService,
  SIGNIN_DEADLINE_MS,
  type SigninAttempt,
  type SigninDeps,
  type SigninService,
} from "./signin.ts";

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

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Two event-loop turns: pending stream callbacks, microtasks and zero-delay timers of the run settle. */
async function settle(): Promise<void> {
  await tick();
  await tick();
}

async function terminal(events: SigninAttempt[], turns = 500): Promise<SigninAttempt> {
  for (let turn = 0; turn < turns; turn += 1) {
    const last = events.at(-1);
    if (last !== undefined && TERMINAL.includes(last.status)) return last;
    await tick();
  }
  throw new Error(`no terminal event: ${JSON.stringify(events)}`);
}

/** A home whose executable really canonicalizes inside it: `containedDestinations` runs for real. */
function managedHome(): { dshHome: HomeIdentity; executable: string } {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "mstar-signin-")));
  dirs.push(path);
  mkdirSync(join(path, "runtime"));
  const executable = join(path, "runtime", "bin.js");
  writeFileSync(executable, "");
  const stats = statSync(path);
  return { dshHome: { path, dev: stats.dev, ino: stats.ino }, executable };
}

function update(phase: string, extra: Record<string, unknown> = {}, id = DSH_ID): string {
  return JSON.stringify({
    type: "snapshot",
    state: { status: "signed-out", links: { usageUrl: "", topUpUrl: "" }, attempt: { id, phase, ...extra } },
  });
}

interface ScriptOptions {
  readonly stdin?: boolean;
}

/** A supervised-child fixture: the service drives it through the real `collectHeadless`. */
interface Script {
  readonly child: TreeChild;
  readonly frames: string[];
  readonly push: (line: string) => void;
  readonly end: (code: number | null, signal?: NodeJS.Signals | null) => void;
  readonly survive: () => void;
  readonly expire: () => void;
}

function script(options: TreeOptions, settings: ScriptOptions = {}): Script {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = settings.stdin === false ? null : new PassThrough();
  const frames: string[] = [];
  const deadline = { expired: false };
  const descendants = { value: "gone" as TreeState };
  let pending = "";
  let reaped = false;
  let closed = false;
  let settleExit: (exit: TreeExit) => void = () => undefined;
  const exited = new Promise<TreeExit>((resolve) => {
    settleExit = resolve;
  });
  const end = (code: number | null, signal: NodeJS.Signals | null = null): void => {
    if (closed) return;
    closed = true;
    reaped = true;
    settleExit({ code, signal });
    stdout.end();
    stderr.end();
  };
  const child: TreeChild = {
    pid: 0,
    stdout,
    stderr,
    stdin,
    exited,
    deadline,
    spawnError: undefined,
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
  options.signal?.addEventListener("abort", () => end(null, "SIGKILL"));
  stdin?.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    let index = pending.indexOf("\n");
    while (index !== -1) {
      frames.push(pending.slice(0, index));
      pending = pending.slice(index + 1);
      index = pending.indexOf("\n");
    }
  });
  return {
    child,
    frames,
    push: (line) => {
      stdout.write(`${line}\n`);
    },
    end,
    survive: () => {
      descendants.value = "alive";
    },
    expire: () => {
      deadline.expired = true;
    },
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
  readonly home: { dshHome: HomeIdentity; executable: string };
}

function fixture(overrides: Partial<SigninDeps> = {}, settings: ScriptOptions = {}): Fixture {
  const home = managedHome();
  const events: SigninAttempt[] = [];
  const scripts: Script[] = [];
  const launches: Fixture["launches"] = [];
  const asserts: Fixture["asserts"] = [];
  const opens: string[] = [];
  const order: string[] = [];
  const service = createSigninService({
    ...home,
    assert: async (target, options) => {
      asserts.push({ target, options: options ?? {} });
      return ok;
    },
    launch: (command, args, options) => {
      launches.push({ command, args, options });
      const created = script(options, settings);
      scripts.push(created);
      return created.child;
    },
    openUrl: async (url) => {
      opens.push(url);
      order.push("open");
    },
    emit: (attempt) => {
      events.push(attempt);
      order.push(`event:${attempt.status}`);
    },
    cancelGraceMs: 1_000,
    ...overrides,
  });
  return { service, events, scripts, launches, asserts, opens, order, home };
}

describe("hub sign-in service", () => {
  it("asserts the console profile, launches the managed runtime and reports one ordered attempt", async () => {
    const f = fixture();
    expect(f.service.start(ATTEMPT)).toEqual({ ok: true, attempt: { attemptId: ATTEMPT, status: "starting" } });
    await settle();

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
    await settle();
    expect(f.service.current()).toEqual({
      attemptId: ATTEMPT,
      status: "awaiting_browser",
      authorizeUrl: URL,
      expiresAt: 1_800_000_000_000,
    });
    expect(f.opens).toEqual([URL]);

    f.scripts[0]?.push(update("succeeded"));
    f.scripts[0]?.end(0);
    expect(await terminal(f.events)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });
    expect(f.order).toEqual(["event:starting", "open", "event:awaiting_browser", "event:succeeded"]);
  });

  it("refuses a malformed attempt id and a second active attempt", async () => {
    const f = fixture();
    expect(f.service.start("short")).toEqual({ ok: false, code: "BAD_REQUEST" });
    expect(f.service.start("not a valid id!")).toEqual({ ok: false, code: "BAD_REQUEST" });
    expect(f.service.start(ATTEMPT)).toMatchObject({ ok: true });
    await settle();
    expect(f.service.start("attempt-02")).toEqual({
      ok: false,
      code: "SIGNIN_BUSY",
      attempt: { attemptId: ATTEMPT, status: "starting" },
    });
    await f.service.stop(true);
  });

  it("ends the attempt as failed ASSERT_FAILED without launching when the guard refuses", async () => {
    const f = fixture({ assert: async () => refused });
    f.service.start(ATTEMPT);
    expect(await terminal(f.events)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "ASSERT_FAILED" });
    expect(f.launches).toEqual([]);
  });

  it("reports a missing executable and a launch refusal without a tree", async () => {
    const missing = fixture({
      launch: () => {
        throw Object.assign(new Error("spawn bin.js ENOENT"), { code: "ENOENT" });
      },
    });
    missing.service.start(ATTEMPT);
    expect(await terminal(missing.events)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "EXECUTABLE_MISSING" });

    const refusedLaunch = fixture({
      launch: () => {
        throw new Error("spawn refused");
      },
    });
    refusedLaunch.service.start(ATTEMPT);
    expect(await terminal(refusedLaunch.events)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "LAUNCH_FAILED" });
  });

  it("ends HOME_CHANGED when the managed home no longer matches its identity", async () => {
    const home = managedHome();
    const events: SigninAttempt[] = [];
    let launched = false;
    const service = createSigninService({
      ...home,
      dshHome: { ...home.dshHome, ino: home.dshHome.ino + 1 },
      assert: async () => ok,
      launch: () => {
        launched = true;
        throw new Error("must not launch");
      },
      emit: (attempt) => events.push(attempt),
    });
    service.start(ATTEMPT);
    expect(await terminal(events)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "HOME_CHANGED" });
    expect(launched).toBe(false);
  });

  it("cancels during the assertion through the guard signal", async () => {
    let guard: AbortSignal | undefined;
    const f = fixture({
      assert: async (_target, options) => {
        guard = options?.signal;
        await new Promise<void>((resolve) => {
          options?.signal?.addEventListener("abort", () => resolve());
        });
        return { ok: false, version: null, profiles: [], violations: [{ kind: "launch", stage: "version", code: "CANCELLED", message: "CANCELLED: version stage" }] };
      },
    });
    f.service.start(ATTEMPT);
    await tick();
    expect(f.service.cancel(ATTEMPT)).toMatchObject({ ok: true, attempt: { status: "cancelling" } });
    expect(await terminal(f.events)).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
    expect(guard?.aborted).toBe(true);
    expect(f.launches).toEqual([]);
  });

  it("cancels before the first update by aborting the launch signal", async () => {
    const f = fixture();
    f.service.start(ATTEMPT);
    await settle();
    expect(f.service.cancel(ATTEMPT)).toMatchObject({ ok: true, attempt: { status: "cancelling" } });
    expect(await terminal(f.events)).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
    expect(f.scripts[0]?.frames).toEqual(["start"]);
  });

  it("sends the dsh attempt id on cancel and keeps the attempt active until dsh reports", async () => {
    const f = fixture();
    f.service.start(ATTEMPT);
    await settle();
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    await settle();
    expect(f.service.cancel(ATTEMPT)).toMatchObject({ ok: true, attempt: { status: "cancelling" } });
    await settle();
    expect(f.scripts[0]?.frames).toContain(`cancel ${DSH_ID}`);
    f.scripts[0]?.push(update("cancelled"));
    f.scripts[0]?.end(2);
    expect(await terminal(f.events)).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
    expect(f.events.map((event) => event.status)).toEqual(["starting", "awaiting_browser", "cancelling", "cancelled"]);
  });

  it("acknowledges a cancel during committing without escalating", async () => {
    const f = fixture();
    f.service.start(ATTEMPT);
    await settle();
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    f.scripts[0]?.push(update("exchanging"));
    f.scripts[0]?.push(update("committing"));
    await settle();
    expect(f.service.cancel(ATTEMPT)).toMatchObject({ ok: true, attempt: { status: "cancelling" } });
    await settle();
    expect(f.scripts[0]?.frames).toEqual(["start"]);
    f.scripts[0]?.push(update("succeeded"));
    f.scripts[0]?.end(0);
    expect(await terminal(f.events)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });
  });

  it("escalates a cancel that dsh does not acknowledge after the grace", async () => {
    const f = fixture({ cancelGraceMs: 0 });
    f.service.start(ATTEMPT);
    await settle();
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    await settle();
    f.service.cancel(ATTEMPT);
    await settle();
    expect(f.scripts[0]?.frames).toContain(`cancel ${DSH_ID}`);
    expect(await terminal(f.events)).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
  });

  it("reports the deadline as TIMEOUT and a natural exit without updates as BAD_OUTPUT", async () => {
    const timed = fixture();
    timed.service.start(ATTEMPT);
    await settle();
    timed.scripts[0]?.expire();
    timed.scripts[0]?.end(null, "SIGKILL");
    expect(await terminal(timed.events)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "TIMEOUT" });

    const natural = fixture();
    natural.service.start(ATTEMPT);
    await settle();
    natural.scripts[0]?.end(0);
    expect(await terminal(natural.events)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "BAD_OUTPUT" });
  });

  it("maps a succeeded update with an unclean exit or a survivor to a failure", async () => {
    const abnormal = fixture();
    abnormal.service.start(ATTEMPT);
    await settle();
    abnormal.scripts[0]?.push(update("succeeded"));
    abnormal.scripts[0]?.end(1);
    expect(await terminal(abnormal.events)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "ABNORMAL_EXIT" });

    const survivors = fixture();
    survivors.service.start(ATTEMPT);
    await settle();
    survivors.scripts[0]?.push(update("succeeded"));
    survivors.scripts[0]?.survive();
    survivors.scripts[0]?.end(0);
    expect(await terminal(survivors.events)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "DESCENDANTS_ALIVE" });
  });

  it("fails BAD_FRAME on an unparsable line, a changed attempt id or a backwards phase", async () => {
    const cases: string[][] = [
      ["not json"],
      [update("waiting-browser", { authorizeUrl: URL }), update("waiting-browser", { authorizeUrl: URL }, "another-id")],
      [update("exchanging"), update("initializing")],
    ];
    for (const lines of cases) {
      const f = fixture();
      f.service.start(ATTEMPT);
      await settle();
      for (const line of lines) f.scripts[0]?.push(line);
      expect(await terminal(f.events)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "BAD_FRAME" });
    }
  });

  it("fails STDIN_FAILED when the child exposes no stdin", async () => {
    const f = fixture({}, { stdin: false });
    f.service.start(ATTEMPT);
    expect(await terminal(f.events)).toEqual({ attemptId: ATTEMPT, status: "failed", reason: "STDIN_FAILED" });
  });

  it("re-emits awaiting_browser with BROWSER_OPEN_FAILED and keeps the attempt running", async () => {
    const f = fixture({
      openUrl: async () => {
        throw new Error("no opener");
      },
    });
    f.service.start(ATTEMPT);
    await settle();
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    await settle();
    expect(f.events.at(-1)).toEqual({ attemptId: ATTEMPT, status: "awaiting_browser", authorizeUrl: URL, reason: "BROWSER_OPEN_FAILED" });
    f.scripts[0]?.push(update("succeeded"));
    f.scripts[0]?.end(0);
    expect(await terminal(f.events)).toEqual({ attemptId: ATTEMPT, status: "succeeded" });
  });

  it("stops gracefully by cancelling the active attempt and joining its tree", async () => {
    const f = fixture();
    f.service.start(ATTEMPT);
    await settle();
    f.scripts[0]?.push(update("waiting-browser", { authorizeUrl: URL }));
    await settle();
    const stopping = f.service.stop();
    await settle();
    expect(f.scripts[0]?.frames).toContain(`cancel ${DSH_ID}`);
    f.scripts[0]?.push(update("cancelled"));
    f.scripts[0]?.end(2);
    await stopping;
    expect(f.service.current()).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
    expect(f.service.start("attempt-02")).toEqual({ ok: false, code: "SHUTTING_DOWN" });
  });

  it("stops forcibly without waiting for dsh's own terminal", async () => {
    const f = fixture();
    f.service.start(ATTEMPT);
    await settle();
    await f.service.stop(true);
    expect(f.events.at(-1)).toEqual({ attemptId: ATTEMPT, status: "cancelled" });
    expect(f.service.cancel(ATTEMPT)).toEqual({ ok: false, code: "SHUTTING_DOWN" });
  });

  it("refuses a cancel for another or a finished attempt", async () => {
    const f = fixture();
    expect(f.service.cancel(ATTEMPT)).toEqual({ ok: false, code: "SIGNIN_NOT_ACTIVE" });
    f.service.start(ATTEMPT);
    await settle();
    expect(f.service.cancel("attempt-02")).toEqual({ ok: false, code: "SIGNIN_NOT_ACTIVE" });
    f.scripts[0]?.push(update("succeeded"));
    f.scripts[0]?.end(0);
    await terminal(f.events);
    expect(f.service.cancel(ATTEMPT)).toEqual({ ok: false, code: "SIGNIN_NOT_ACTIVE" });
  });
});
