import { expect, test } from "nsh/test";
import {
  createUpdater,
  type AppUpdate,
  type NativeUpdaterModule,
  type NshUpdaterApi,
  type UpdaterControl,
} from "./updater";

const LOCK = { appVersion: "0.1.0" };
const UPDATE: AppUpdate = { version: "0.2.0", url: "https://example.test/a.zip", canInstall: true, shell: false };

function json(value: unknown): string {
  return JSON.stringify(value);
}

// Real `updateStatus()` payloads, per the native contract: idle/pending
// carry failedCopy/restored as null; rolled-back carries the failed copy's
// path string with restored, and null versions after marker removal.
const REAL_IDLE_ROLLBACK = {
  status: "idle",
  target: null,
  previousVersion: null,
  previousBuild: null,
  backup: null,
  healthVersion: null,
  helperRunning: false,
  cancelled: false,
  failedCopy: null,
  restored: null,
};

const REAL_PENDING_ROLLBACK = {
  ...REAL_IDLE_ROLLBACK,
  status: "pending",
  target: "0.2.0",
  previousVersion: "0.1.0",
  previousBuild: 2,
  backup: "/tmp/mstar/updates/backups/app-1",
  healthVersion: null,
  helperRunning: true,
};

const REAL_ROLLED_BACK = {
  ...REAL_IDLE_ROLLBACK,
  status: "rolled-back",
  failedCopy: "/tmp/mstar/updates/App.app.failed-1",
  restored: true,
};

/** A fake NSH updater whose every step a test drives, and which records
 * the order it was called in — overrides are wrapped, so they record too. */
function fakeUpdater(overrides: Partial<NshUpdaterApi> = {}, sink: string[] | null = null) {
  const calls: string[] = [];
  let install: () => Promise<void> = () => Promise.resolve();
  const defaults: NshUpdaterApi = {
    checkForUpdate: () => Promise.resolve(null),
    downloadUpdate: (onProgress) => {
      onProgress({ received: 40, total: 100 });
      onProgress({ received: 100, total: 100 });
      return Promise.resolve();
    },
    installAndRestart: () => install(),
  };
  const fake = {} as NshUpdaterApi;
  for (const key of ["checkForUpdate", "downloadUpdate", "installAndRestart"] as const) {
    const impl = overrides[key] ?? defaults[key];
    Object.defineProperty(fake, key, {
      value: (...args: unknown[]) => {
        calls.push(key);
        sink?.push(key);
        return (impl as (...a: unknown[]) => unknown)(...args);
      },
    });
  }
  function failInstall(error: unknown) {
    install = () => Promise.reject(error);
  }
  return Object.assign(fake, { calls, failInstall });
}

/** A fake native coordinator: JSON strings in, validated answers out, every
 * call recorded. */
function fakeNative(
  overrides: Partial<Record<string, (...args: unknown[]) => Promise<string>>> = {},
  sink: string[] | null = null,
) {
  const calls: { method: string; args: unknown[] }[] = [];
  const impl: Record<string, (...args: never[]) => Promise<string>> = {
    releaseLock: () => Promise.resolve(json(LOCK)),
    prepareUpdate: () => Promise.resolve(json({ status: "prepared" })),
    beginInstall: () => Promise.resolve(json({ status: "begun" })),
    completeUpdate: () => Promise.resolve(json({ status: "cleared" })),
    cancelUpdate: () => Promise.resolve(json({ status: "cancelled" })),
    updateStatus: () => Promise.resolve(json(REAL_IDLE_ROLLBACK)),
    ...overrides,
  };
  const native: NativeUpdaterModule = new Proxy({} as NativeUpdaterModule, {
    get(_target, prop: string) {
      return (...args: unknown[]) => {
        calls.push({ method: prop, args });
        sink?.push(prop);
        return impl[prop](...(args as never[]));
      };
    },
  });
  return { native, calls };
}

async function reachReady(control: UpdaterControl) {
  await control.check();
  await control.download();
}

interface FakeHubPort {
  activeWork(): number;
  drain(): Promise<void>;
  resume?(): Promise<void>;
}

interface ControlOptions {
  readonly updater?: Partial<NshUpdaterApi>;
  readonly native?: Partial<Record<string, (...args: unknown[]) => Promise<string>>>;
  readonly hub?: FakeHubPort;
  readonly order?: string[];
  readonly updaterOrder?: string[];
  readonly failInstall?: unknown;
}

async function readyControl(options: ControlOptions = {}) {
  const updater = fakeUpdater(
    { checkForUpdate: () => Promise.resolve(UPDATE), ...options.updater },
    options.updaterOrder,
  );
  if (options.failInstall !== undefined) updater.failInstall(options.failInstall);
  const { native, calls } = fakeNative(options.native ?? {}, options.order);
  const control = createUpdater({ updater, native, hub: options.hub });
  await reachReady(control);
  return { control, updater, calls };
}

async function mountedControl(
  options: Pick<ControlOptions, "native" | "hub"> = {},
) {
  const { native, calls } = fakeNative(options.native ?? {});
  const control = createUpdater({ updater: fakeUpdater(), native, hub: options.hub });
  await control.onAppMount();
  return { control, calls };
}

const INSTALL_FAILED = { code: "ERR_REPLACE_FAILED", message: "the bundle could not be replaced" };

function hubOf(
  activeWork: () => number,
  sink: string[],
  resume: () => Promise<void> = async () => {},
) {
  return {
    activeWork,
    drain: () => {
      sink.push("drain");
      return Promise.resolve();
    },
    resume: () => {
      sink.push("resume");
      return resume();
    },
  };
}

/** `Promise.withResolvers`, which the app's ES2023 target library lacks. */
function withResolvers<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test("check up to date rests at idle; a found update moves available then ready with progress", async () => {
  const current = fakeUpdater();
  const control = createUpdater({ updater: current, native: fakeNative().native });
  await control.check();
  expect(control.state().status).toBe("idle");
  expect(current.calls).toEqual(["checkForUpdate"]);

  const { control: control2, updater: found } = await readyControl();
  expect(control2.state().status).toBe("ready");
  expect(control2.state().updateVersion).toBe("0.2.0");
  expect(control2.state().received).toBe(100);
  expect(control2.state().total).toBe(100);
  expect(found.calls).toEqual(["checkForUpdate", "downloadUpdate"]);
});

test("a found update is available before download and named failures propagate", async () => {
  const available = fakeUpdater({ checkForUpdate: () => Promise.resolve(UPDATE) });
  const control = createUpdater({ updater: available, native: fakeNative().native });
  await control.check();
  expect(control.state().status).toBe("available");
  expect(available.calls).toEqual(["checkForUpdate"]);

  for (const [updater, expected] of [
    [{ checkForUpdate: () => Promise.reject({ code: "ERR_BAD_SIGNATURE", message: "manifest signature invalid" }) }, "ERR_BAD_SIGNATURE"],
    [
      {
        checkForUpdate: () => Promise.resolve(UPDATE),
        downloadUpdate: () => Promise.reject({ code: "ERR_DOWNLOAD_FAILED", message: "transfer interrupted" }),
      },
      "ERR_DOWNLOAD_FAILED",
    ],
  ] as const) {
    const failed = createUpdater({ updater: fakeUpdater(updater), native: fakeNative().native });
    await failed.check();
    if (expected === "ERR_DOWNLOAD_FAILED") await failed.download();
    expect(failed.state().status).toBe("error");
    expect(failed.state().code).toBe(expected);
  }
});

test("restart hands the exact target version to prepareUpdate and begins the install immediately before it", async () => {
  const order: string[] = [];
  const { control, updater, calls } = await readyControl({ order, updaterOrder: order });
  expect(control.state().status).toBe("ready");
  await control.restart();
  // The fake install resolves: the real app is mid-restart, settling its rollback point.
  expect(control.state().status).toBe("verifying");
  const prepare = calls.find((call) => call.method === "prepareUpdate");
  expect(prepare?.args).toEqual(["0.2.0", null, 0]);
  // One shared order across the native module and the NSH updater:
  // beginInstall runs immediately before installAndRestart, after prepareUpdate.
  expect(order.slice(-3)).toEqual(["prepareUpdate", "beginInstall", "installAndRestart"]);
  expect(updater.calls).toEqual(["checkForUpdate", "downloadUpdate", "installAndRestart"]);
});

test("a deferred preparation keeps the update and the Hub running; retrying after work drains does not re-download", async () => {
  let active = 1;
  const order: string[] = [];
  let resumed = 0;
  const hub = {
    ...hubOf(() => active, order),
    resume: () => {
      resumed += 1;
      order.push("resume");
      return Promise.resolve();
    },
  };
  const updater = fakeUpdater({ checkForUpdate: () => Promise.resolve(UPDATE) });
  const { native, calls } = fakeNative(
    {
      prepareUpdate: (_target: unknown, _build: unknown, activeWork: unknown) =>
        Promise.resolve(
          json(
            (activeWork as number) > 0
              ? {
                  status: "deferred",
                  code: "HUB_ACTIVE_WORK",
                  reason: `the Hub has ${activeWork} active task(s) in flight`,
                }
              : { status: "prepared" },
          ),
        ),
    },
    order,
  );
  const control = createUpdater({ updater, native, hub });
  await reachReady(control);
  await control.restart();
  expect(control.state().status).toBe("deferred");
  expect(control.state().updateVersion).toBe("0.2.0");
  expect(control.state().code).toBe("HUB_ACTIVE_WORK");
  expect(calls.find((call) => call.method === "prepareUpdate")?.args).toEqual(["0.2.0", null, 1]);
  // Deferred never drained the Hub, began an install or ran one.
  const methods = calls.map((call) => call.method);
  expect(methods).not.toContain("beginInstall");
  expect(updater.calls).not.toContain("installAndRestart");
  expect(order).toEqual(["prepareUpdate"]);
  expect(resumed).toBe(0);

  // The Hub drains: the same controller retries the same downloaded update.
  active = 0;
  await control.restart();
  expect(control.state().status).toBe("verifying");
  expect(updater.calls.filter((name) => name === "downloadUpdate")).toHaveLength(1);
  const after = calls.map((call) => call.method);
  expect(after.filter((name) => name === "prepareUpdate")).toHaveLength(2);
  expect(after).toContain("beginInstall");
  expect(updater.calls).toContain("installAndRestart");
  expect(calls.filter((call) => call.method === "prepareUpdate").map((call) => call.args)).toEqual([
    ["0.2.0", null, 1],
    ["0.2.0", null, 0],
  ]);
  // The deferred prepare left the Hub untouched; the prepared one drains before beginInstall.
  expect(order).toEqual(["prepareUpdate", "prepareUpdate", "drain", "beginInstall"]);
  expect(resumed).toBe(0);
});

test("restart prepares before draining with zero active work", async () => {
  const order: string[] = [];
  const hub = hubOf(
    () => {
      order.push("activeWork");
      return 0;
    },
    order,
  );
  const seen: [string, number | null | undefined, number | undefined][] = [];
  const native: NativeUpdaterModule = {
    releaseLock: () => Promise.resolve(json(LOCK)),
    prepareUpdate: (target, build, activeWork) => {
      seen.push([target, build, activeWork]);
      order.push("prepareUpdate");
      return Promise.resolve(json({ status: "prepared" }));
    },
    beginInstall: () => {
      order.push("beginInstall");
      return Promise.resolve(json({ status: "begun" }));
    },
    completeUpdate: () => Promise.resolve(json({ status: "cleared" })),
    cancelUpdate: () => Promise.resolve(json({ status: "cancelled" })),
    updateStatus: () => Promise.resolve(json(REAL_IDLE_ROLLBACK)),
  };
  const updater = fakeUpdater({ checkForUpdate: () => Promise.resolve(UPDATE) });
  const control = createUpdater({ updater, native, hub });
  await reachReady(control);
  await control.restart();
  expect(control.state().status).toBe("verifying");
  expect(seen).toEqual([["0.2.0", null, 0]]);
  expect(order).toEqual(["activeWork", "prepareUpdate", "drain", "beginInstall"]);
});

test("a failed beginInstall or install resumes the drained Hub", async () => {
  const refusedOrder: string[] = [];
  const { control: refusedControl } = await readyControl({
    order: refusedOrder,
    hub: hubOf(() => 0, refusedOrder),
    native: {
      beginInstall: () =>
        Promise.resolve(
          json({ status: "unavailable", code: "UPDATE_EXPIRED", reason: "helper gave up" }),
        ),
    },
  });
  await refusedControl.restart();
  expect(refusedControl.state().status).toBe("error");
  expect(refusedControl.state().code).toBe("UPDATE_EXPIRED");
  expect(refusedOrder).toEqual(["prepareUpdate", "drain", "beginInstall", "resume", "cancelUpdate"]);

  const installOrder: string[] = [];
  const { control: control2 } = await readyControl({
    order: installOrder,
    hub: hubOf(() => 0, installOrder, () =>
      Promise.reject({ code: "HUB_RESUME_FAILED", message: "the brain could not reopen" }),
    ),
    failInstall: INSTALL_FAILED,
  });
  const original = console.error;
  const logged: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };
  try {
    await control2.restart();
  } finally {
    console.error = original;
  }
  expect(control2.state().status).toBe("error");
  expect(control2.state().code).toBe("ERR_REPLACE_FAILED");
  expect(control2.state().recovery).toBeNull();
  expect(installOrder).toEqual(["prepareUpdate", "drain", "beginInstall", "resume", "cancelUpdate"]);
  expect(logged.length).toBe(1);
});

test("check during the native withdrawal is a no-op and cannot discard its result", async () => {
  const cancelGate = withResolvers<string>();
  const cancelStarted = withResolvers<void>();
  const { control } = await readyControl({
    failInstall: INSTALL_FAILED,
    native: {
      cancelUpdate: () => {
        cancelStarted.resolve();
        return cancelGate.promise;
      },
    },
  });
  const restarting = control.restart();
  await cancelStarted.promise;
  // The install failed and the withdrawal is still running: the operation
  // keeps owning the state as `installing`, and a tray/panel check is a
  // no-op that cannot bump the generation or discard the withdrawal.
  expect(control.state().status).toBe("installing");
  await control.check();
  expect(control.state().status).toBe("installing");
  cancelGate.resolve(json({ status: "cancelled" }));
  await restarting;
  expect(control.state().status).toBe("error");
  expect(control.state().code).toBe("ERR_REPLACE_FAILED");
  expect(control.state().recovery).toBeNull();
});

test("check is a no-op while a recovery is unresolved", async () => {
  // settle recovery: the health write is refused.
  const { control } = await mountedControl({
    native: {
      completeUpdate: () =>
        Promise.resolve(json({ status: "waiting", code: "HEALTH_UNWRITTEN", reason: "no health file" })),
    },
  });
  expect(control.state().recovery).toBe("settle");
  const settleCode = control.state().code;
  await control.check();
  expect(control.state().status).toBe("error");
  expect(control.state().code).toBe(settleCode);
  expect(control.state().recovery).toBe("settle");

  // cancel recovery: the withdrawal is refused beside the install error.
  const { control: control2 } = await readyControl({
    failInstall: INSTALL_FAILED,
    native: {
      cancelUpdate: () =>
        Promise.resolve(
          json({ status: "unavailable", code: "WITHDRAW_REFUSED", reason: "wedged" }),
        ),
    },
  });
  await control2.restart();
  expect(control2.state().recovery).toBe("cancel");
  await control2.check();
  expect(control2.state().status).toBe("error");
  expect(control2.state().code).toBe("ERR_REPLACE_FAILED");
  expect(control2.state().recovery).toBe("cancel");
  expect(control2.state().recoveryCode).toBe("WITHDRAW_REFUSED");
});

test("a refused preparation or expired beginInstall surfaces the named code and never installs", async () => {
  for (const [step, refusalCode] of [
    ["prepareUpdate", "UPDATE_IN_PROGRESS"],
    ["beginInstall", "UPDATE_EXPIRED"],
  ] as const) {
    const { control, updater, calls } = await readyControl({
      native: {
        [step]: () =>
          Promise.resolve(json({ status: "unavailable", code: refusalCode, reason: "fixture refusal" })),
      },
    });
    await control.restart();
    expect(control.state().status).toBe("error");
    expect(control.state().code).toBe(refusalCode);
    expect(control.state().recovery).toBeNull();
    expect(updater.calls).not.toContain("installAndRestart");
    const methods = calls.map((call) => call.method);
    if (step === "prepareUpdate") expect(methods).not.toContain("cancelUpdate");
    else expect(methods).toContain("cancelUpdate");
  }
});

test("check during a restart is a no-op and the attempt is still withdrawn on install failure", async () => {
  const gate = withResolvers<string>();
  const prepareStarted = withResolvers<void>();
  const order: string[] = [];
  const { control, updater } = await readyControl({
    order,
    failInstall: INSTALL_FAILED,
    native: {
      prepareUpdate: () => {
        prepareStarted.resolve();
        return gate.promise;
      },
    },
  });
  const restarting = control.restart();
  await prepareStarted.promise;
  expect(control.state().status).toBe("installing");

  // The tray check is always reachable; while an operation owns the state
  // it must do nothing — no state change, no generation bump.
  await control.check();
  expect(control.state().status).toBe("installing");
  expect(updater.calls).toEqual(["checkForUpdate", "downloadUpdate"]);

  // The same operation still owns the flow: it finishes, and its native
  // cleanup still runs when the install fails.
  gate.resolve(json({ status: "prepared" }));
  await restarting;
  expect(control.state().status).toBe("error");
  expect(control.state().code).toBe("ERR_REPLACE_FAILED");
  expect(control.state().recovery).toBeNull();
  expect(order.indexOf("cancelUpdate")).toBeGreaterThan(order.indexOf("beginInstall"));
});

test("a refused or rejected withdrawal is surfaced with a cancel-recovery retry", async () => {
  // Refused: the native module answers a named refusal.
  let cancelMode: "refuse" | "ok" = "refuse";
  const { control, calls } = await readyControl({
    failInstall: INSTALL_FAILED,
    native: {
      cancelUpdate: () =>
        Promise.resolve(
          json(
            cancelMode === "refuse"
              ? { status: "unavailable", code: "WITHDRAW_REFUSED", reason: "the helper is wedged" }
              : { status: "cancelled" },
          ),
        ),
    },
  });
  await control.restart();
  expect(control.state().status).toBe("error");
  // Both refusals are preserved: the install error as the main line, the
  // withdrawal refusal as the recovery detail.
  expect(control.state().code).toBe("ERR_REPLACE_FAILED");
  expect(control.state().reason).toBe("the bundle could not be replaced");
  expect(control.state().recovery).toBe("cancel");
  expect(control.state().recoveryCode).toBe("WITHDRAW_REFUSED");
  expect(control.state().recoveryReason).toBe("the helper is wedged");

  // The retry withdraws the attempt and returns to the retained update.
  cancelMode = "ok";
  await control.withdraw();
  expect(control.state().status).toBe("ready");
  expect(control.state().updateVersion).toBe("0.2.0");
  expect(control.state().recovery).toBeNull();
  expect(calls.filter((call) => call.method === "cancelUpdate")).toHaveLength(2);

  // Rejected: the native call itself throws, twice — the recovery stays.
  const { control: control2 } = await readyControl({
    failInstall: INSTALL_FAILED,
    native: {
      cancelUpdate: () => Promise.reject({ code: "CANCEL_REJECTED", message: "state directory locked" }),
    },
  });
  await control2.restart();
  expect(control2.state().code).toBe("ERR_REPLACE_FAILED");
  expect(control2.state().recovery).toBe("cancel");
  expect(control2.state().recoveryCode).toBe("CANCEL_REJECTED");
  expect(control2.state().recoveryReason).toBe("state directory locked");
  await control2.withdraw();
  expect(control2.state().status).toBe("error");
  expect(control2.state().code).toBe("CANCEL_REJECTED");
  expect(control2.state().recovery).toBe("cancel");
});

test("mount settles a healthy start and reports the version lock", async () => {
  const { control, calls } = await mountedControl();
  expect(control.state().lock).toEqual(LOCK);
  expect(control.state().status).toBe("idle");
  expect(control.state().recovery).toBeNull();
  expect(calls.map((call) => call.method)).toContain("completeUpdate");
  expect(calls.map((call) => call.method)).toContain("updateStatus");
});

test("mount settles a pending attempt left by an ungraceful quit; a refusal to settle is surfaced", async () => {
  // The first read sees the attempt pending; after `completeUpdate`
  // answers cleared, the report reads idle — the settled snapshot must
  // not keep claiming pending.
  let settled = false;
  const { control, calls } = await mountedControl({
    native: {
      updateStatus: () => {
        const snapshot = settled ? REAL_IDLE_ROLLBACK : REAL_PENDING_ROLLBACK;
        settled = true;
        return Promise.resolve(json(snapshot));
      },
    },
  });
  expect(control.state().status).toBe("idle");
  expect(control.state().rollback).toBeNull();
  expect(calls.map((call) => call.method)).toContain("completeUpdate");
  expect(calls.filter((call) => call.method === "updateStatus").length).toBeGreaterThanOrEqual(2);

  const { control: control2 } = await mountedControl({
    native: {
      completeUpdate: () =>
        Promise.resolve(json({ status: "waiting", code: "HEALTH_UNWRITTEN", reason: "no health file" })),
    },
  });
  expect(control2.state().status).toBe("error");
  expect(control2.state().code).toBe("HEALTH_UNWRITTEN");
  expect(control2.state().recovery).toBe("settle");
});

test("a mount read failure still settles, and settlement is retryable", async () => {
  // The release lock cannot be read, but the health write is still attempted.
  const { control, calls } = await mountedControl({
    native: {
      releaseLock: () => Promise.reject({ code: "LOCK_READ_FAILED", message: "lock file unreadable" }),
    },
  });
  expect(calls.map((call) => call.method)).toContain("completeUpdate");
  expect(control.state().status).toBe("error");
  expect(control.state().code).toBe("LOCK_READ_FAILED");
  expect(control.state().recovery).toBe("settle");

  let settleMode: "waiting" | "cleared" = "waiting";
  const { control: control3, calls: retryCalls } = await mountedControl({
    native: {
      completeUpdate: () =>
        Promise.resolve(
          json(
            settleMode === "waiting"
              ? { status: "waiting", code: "HEALTH_UNWRITTEN", reason: "no health file" }
              : { status: "cleared" },
          ),
        ),
    },
  });
  expect(control3.state().recovery).toBe("settle");
  settleMode = "cleared";
  await control3.settle();
  expect(control3.state().status).toBe("idle");
  expect(control3.state().recovery).toBeNull();
  expect(retryCalls.filter((call) => call.method === "completeUpdate")).toHaveLength(2);
});

test("a settlement error is not suppressed by an overlapping update check", async () => {
  const settleGate = withResolvers<string>();
  const { native } = fakeNative({
    completeUpdate: () => settleGate.promise,
  });
  const control = createUpdater({ updater: fakeUpdater(), native });
  const mounting = control.onAppMount();
  const checking = control.check();
  expect(control.state().status).toBe("checking");
  await checking;
  settleGate.resolve(json({ status: "waiting", code: "HEALTH_UNWRITTEN", reason: "no health file" }));
  await mounting;
  expect(control.state().status).toBe("error");
  expect(control.state().code).toBe("HEALTH_UNWRITTEN");
  expect(control.state().recovery).toBe("settle");
});

test("a restored rollback stays visible after the settle that reports it", async () => {
  const { control } = await mountedControl({
    native: {
      updateStatus: () => Promise.resolve(json(REAL_ROLLED_BACK)),
      completeUpdate: () => Promise.resolve(json({ status: "idle" })),
    },
  });
  expect(control.state().status).toBe("idle");
  // The real payload keeps the failed copy's path; the versions are null
  // after marker removal and the state reports them as null, not invented.
  expect(control.state().rollback).toEqual({
    status: "rolled-back",
    target: null,
    previousVersion: null,
    previousBuild: null,
    backup: null,
    healthVersion: null,
    helperRunning: false,
    cancelled: false,
    failedCopy: "/tmp/mstar/updates/App.app.failed-1",
    restored: true,
  });
});

test("an interrupted install on relaunch offers the withdrawal, not an endless settle retry", async () => {
  const { control } = await mountedControl({
    native: {
      updateStatus: () => Promise.resolve(json(REAL_PENDING_ROLLBACK)),
      completeUpdate: () =>
        Promise.resolve(
          json({ status: "unavailable", code: "PENDING_TARGET_MISMATCH", reason: "the previous bundle runs again" }),
        ),
    },
  });
  expect(control.state().status).toBe("error");
  expect(control.state().code).toBe("PENDING_TARGET_MISMATCH");
  // Settlement can never confirm this attempt: the offered action is the withdrawal.
  expect(control.state().recovery).toBe("cancel");
  // The refusal is the install's; no withdrawal has been attempted, so none is reported failed.
  expect(control.state().recoveryCode).toBeNull();
  expect(control.state().recoveryReason).toBeNull();
  await control.withdraw();
  expect(control.state().recovery).toBeNull();
  // A fresh launch holds no downloaded update to restart into.
  expect(control.state().status).toBe("idle");
  // With the attempt withdrawn, the check is no longer blocked by the failed settle.
  await control.check();
  expect(control.state().status).toBe("idle");

});

test("a pending attempt outside this bundle's identity offers no withdrawal", async () => {
  // A foreign app path, and a same-path third bundle that is neither the target nor the attempt's
  // recorded previous bundle: neither is this app's to withdraw.
  for (const code of ["PENDING_APP_MISMATCH", "PENDING_BUNDLE_MISMATCH"]) {
    const { control, calls } = await mountedControl({
      native: {
        updateStatus: () => Promise.resolve(json(REAL_PENDING_ROLLBACK)),
        completeUpdate: () =>
          Promise.resolve(json({ status: "unavailable", code, reason: "not this app's attempt" })),
      },
    });
    expect(control.state().status).toBe("error");
    expect(control.state().code).toBe(code);
    // Only the recorded previous bundle of this path may be withdrawn.
    expect(control.state().recovery).toBe("settle");
    await control.withdraw();
    expect(calls.filter((call) => call.method === "cancelUpdate")).toHaveLength(0);
  }
});

test("a same-bundle withdrawal clears the settled pending report", async () => {
  let cancelled = false;
  const { control, calls: settledCalls } = await mountedControl({
    native: {
      updateStatus: () => Promise.resolve(json(cancelled ? REAL_IDLE_ROLLBACK : REAL_PENDING_ROLLBACK)),
      completeUpdate: () =>
        Promise.resolve(json({ status: "unavailable", code: "PENDING_TARGET_MISMATCH", reason: "old bundle" })),
      cancelUpdate: () => {
        cancelled = true;
        return Promise.resolve(json({ status: "cancelled" }));
      },
    },
  });
  expect(control.state().rollback?.status).toBe("pending");
  await control.withdraw();
  expect(control.state().rollback).toBeNull();
  expect(settledCalls.filter((call) => call.method === "updateStatus")).toHaveLength(2);

  // An unreadable report after a successful withdrawal is cleared, not kept: the withdrawal is
  // the authority that the attempt is gone.
  let reads = 0;
  const { control: control2 } = await mountedControl({
    native: {
      updateStatus: () => {
        reads += 1;
        return reads === 1
          ? Promise.resolve(json(REAL_PENDING_ROLLBACK))
          : Promise.reject({ code: "STATE_UNREADABLE", message: "state directory locked" });
      },
      completeUpdate: () =>
        Promise.resolve(json({ status: "unavailable", code: "PENDING_TARGET_MISMATCH", reason: "old bundle" })),
    },
  });
  expect(control2.state().rollback?.status).toBe("pending");
  await control2.withdraw();
  expect(control2.state().rollback).toBeNull();
  expect(control2.state().recovery).toBeNull();
});

test("a repeated settle activation runs one native settlement", async () => {
  const called = withResolvers<undefined>();
  const gate = withResolvers<string>();
  const { native, calls } = fakeNative({
    completeUpdate: () => {
      called.resolve(undefined);
      return gate.promise;
    },
  });
  const control = createUpdater({ updater: fakeUpdater(), native });

  const first = control.settle();
  const second = control.settle();
  await second;
  await called.promise;
  expect(calls.filter((call) => call.method === "completeUpdate")).toHaveLength(1);

  gate.resolve(json({ status: "cleared" }));
  await first;
  expect(control.state().status).toBe("idle");
  expect(control.state().recovery).toBeNull();
  expect(calls.filter((call) => call.method === "completeUpdate")).toHaveLength(1);
});

test("a repeated withdraw activation runs one native withdrawal", async () => {
  const gate = withResolvers<string>();
  const { control, calls } = await mountedControl({
    native: {
      updateStatus: () => Promise.resolve(json(REAL_PENDING_ROLLBACK)),
      completeUpdate: () =>
        Promise.resolve(json({ status: "unavailable", code: "PENDING_TARGET_MISMATCH", reason: "old bundle" })),
      cancelUpdate: () => gate.promise,
    },
  });
  expect(control.state().recovery).toBe("cancel");

  const first = control.withdraw();
  const second = control.withdraw();
  await second;
  expect(calls.filter((call) => call.method === "cancelUpdate")).toHaveLength(1);

  gate.resolve(json({ status: "cancelled" }));
  await first;
  expect(calls.filter((call) => call.method === "cancelUpdate")).toHaveLength(1);
  expect(control.state().recovery).toBeNull();
  expect(control.state().status).toBe("idle");
});

test("valid JSON with the wrong shape is a named payload error, never a property-access throw", async () => {
  const { control, updater } = await readyControl({
    native: { prepareUpdate: () => Promise.resolve("null") },
  });
  await control.restart();
  expect(control.state().status).toBe("error");
  expect(control.state().code).toBe("INVALID_NATIVE_PAYLOAD");
  expect(updater.calls).not.toContain("installAndRestart");

  const { control: control2 } = await mountedControl({
    native: { updateStatus: () => Promise.resolve("42") },
  });
  expect(control2.state().code).toBe("INVALID_NATIVE_PAYLOAD");
  expect(control2.state().recovery).toBe("settle");

  const { control: control3 } = await mountedControl({
    native: { releaseLock: () => Promise.resolve(json({ node: "22.12.0" })) },
  });
  expect(control3.state().code).toBe("INVALID_NATIVE_PAYLOAD");
  expect(control3.state().lock).toBeNull();
  expect(control3.state().recovery).toBe("settle");

  // Wrong non-null field types are refusals, never silently normalized.
  for (const native of [
    { updateStatus: () => Promise.resolve(json({ ...REAL_IDLE_ROLLBACK, target: 42 })) },
    { updateStatus: () => Promise.resolve(json({ ...REAL_ROLLED_BACK, restored: "yes" })) },
  ]) {
    const { control } = await mountedControl({ native });
    expect(control.state().code).toBe("INVALID_NATIVE_PAYLOAD");
  }
});

test("a missing native module is reported, not thrown, and dismiss returns to idle", async () => {
  const control = createUpdater({ updater: fakeUpdater(), native: null });
  await control.onAppMount();
  expect(control.state().status).toBe("error");
  expect(control.state().code).toBe("UPDATER_NATIVE_UNAVAILABLE");
  control.dismiss();
  expect(control.state().status).toBe("idle");
  expect(control.state().code).toBeNull();
});

test("the release lock requires only appVersion", async () => {
  const cases = [
    { appVersion: "0.1.0" },
    { appVersion: "0.1.0", node: "22.12.0", dsh: "0.9.0" },
  ];
  for (const lock of cases) {
    const { control } = await mountedControl({
      native: { releaseLock: () => Promise.resolve(json(lock)) },
    });
    expect(control.state().lock).toEqual({ appVersion: "0.1.0" });
    expect(control.state().status).toBe("idle");
  }

  const { control: control3 } = await mountedControl({
    native: { releaseLock: () => Promise.resolve(json({ appVersion: 1 })) },
  });
  expect(control3.state().code).toBe("INVALID_NATIVE_PAYLOAD");
  expect(control3.state().lock).toBeNull();
});

test("invalid native JSON is a named error, never an unhandled throw", async () => {
  const { control } = await mountedControl({
    native: { releaseLock: () => Promise.resolve("not json") },
  });
  expect(control.state().status).toBe("error");
  expect(control.state().code).toBe("INVALID_NATIVE_JSON");
  expect(control.state().recovery).toBe("settle");
});
