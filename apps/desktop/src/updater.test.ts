import { expect, test } from "nsh/test";
import {
  createUpdater,
  type AppUpdate,
  type NativeUpdaterModule,
  type NshUpdaterApi,
  type UpdaterControl,
} from "./updater";

const LOCK = { appVersion: "0.1.0", node: "22.12.0", dsh: "0.9.0" };
const UPDATE: AppUpdate = { version: "0.2.0", url: "https://example.test/a.zip", canInstall: true, shell: false };

function json(value: unknown): string {
  return JSON.stringify(value);
}

const IDLE_ROLLBACK = {
  status: "idle",
  target: null,
  previousVersion: null,
  previousBuild: null,
  helperRunning: false,
  cancelled: false,
  failedCopy: false,
  restored: false,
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
function fakeNative(overrides: Partial<Record<string, () => Promise<string>>> = {}, sink: string[] | null = null) {
  const calls: { method: string; args: unknown[] }[] = [];
  const impl: Record<string, (...args: never[]) => Promise<string>> = {
    releaseLock: () => Promise.resolve(json(LOCK)),
    hubStatus: () => Promise.resolve(json({ status: "idle", reachable: false })),
    prepareUpdate: () => Promise.resolve(json({ status: "prepared" })),
    beginInstall: () => Promise.resolve(json({ status: "begun" })),
    completeUpdate: () => Promise.resolve(json({ status: "cleared" })),
    cancelUpdate: () => Promise.resolve(json({ status: "cancelled" })),
    updateStatus: () => Promise.resolve(json(IDLE_ROLLBACK)),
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

test("check up to date rests at idle; a found update moves available then ready with progress", async () => {
  const current = fakeUpdater();
  const control = createUpdater({ updater: current, native: fakeNative().native });
  await control.check();
  expect(control.state().status).toBe("idle");
  expect(current.calls).toEqual(["checkForUpdate"]);

  const found = fakeUpdater({ checkForUpdate: () => Promise.resolve(UPDATE) });
  const control2 = createUpdater({ updater: found, native: fakeNative().native });
  await control2.check();
  expect(control2.state().status).toBe("available");
  expect(control2.state().updateVersion).toBe("0.2.0");
  await control2.download();
  expect(control2.state().status).toBe("ready");
  expect(control2.state().received).toBe(100);
  expect(control2.state().total).toBe(100);
  expect(found.calls).toEqual(["checkForUpdate", "downloadUpdate"]);
});

test("restart hands the exact target version to prepareUpdate and begins the install immediately before it", async () => {
  const order: string[] = [];
  const updater = fakeUpdater({ checkForUpdate: () => Promise.resolve(UPDATE) }, order);
  const { native, calls } = fakeNative({}, order);
  const control = createUpdater({ updater, native });
  await reachReady(control);
  expect(control.state().status).toBe("ready");
  await control.restart();
  // The fake install resolves: the real app is mid-restart, settling its rollback point.
  expect(control.state().status).toBe("verifying");
  const prepare = calls.find((call) => call.method === "prepareUpdate");
  expect(prepare?.args).toEqual(["0.2.0"]);
  // One shared order across the native module and the NSH updater:
  // beginInstall runs immediately before installAndRestart, after prepareUpdate.
  expect(order.slice(-3)).toEqual(["prepareUpdate", "beginInstall", "installAndRestart"]);
  expect(updater.calls).toEqual(["checkForUpdate", "downloadUpdate", "installAndRestart"]);
});

test("a deferred preparation keeps the update; retrying the same controller after the Hub drains does not re-download", async () => {
  let drained = false;
  const updater = fakeUpdater({ checkForUpdate: () => Promise.resolve(UPDATE) });
  const { native, calls } = fakeNative({
    prepareUpdate: () =>
      Promise.resolve(
        json(drained ? { status: "prepared" } : { status: "deferred", code: "HUB_ACTIVE_WORK", reason: "active cells" }),
      ),
  });
  const control = createUpdater({ updater, native });
  await reachReady(control);
  await control.restart();
  expect(control.state().status).toBe("deferred");
  expect(control.state().updateVersion).toBe("0.2.0");
  expect(control.state().code).toBe("HUB_ACTIVE_WORK");

  // The Hub drains: the same controller, the same downloaded update.
  drained = true;
  await control.restart();
  expect(control.state().status).toBe("verifying");
  expect(updater.calls.filter((name) => name === "downloadUpdate")).toHaveLength(1);
  const methods = calls.map((call) => call.method);
  expect(methods.filter((name) => name === "prepareUpdate")).toHaveLength(2);
  expect(methods).not.toContain("cancelUpdate");
});

test("a refused preparation surfaces the named code and never installs", async () => {
  const updater = fakeUpdater({ checkForUpdate: () => Promise.resolve(UPDATE) });
  const { native, calls } = fakeNative({
    prepareUpdate: () =>
      Promise.resolve(json({ status: "unavailable", code: "HUB_CONTROL_UNVERIFIED", reason: "stale pair" })),
  });
  const control = createUpdater({ updater, native });
  await reachReady(control);
  await control.restart();
  expect(control.state().status).toBe("error");
  expect(control.state().code).toBe("HUB_CONTROL_UNVERIFIED");
  expect(control.state().recovery).toBeNull();
  expect(updater.calls).not.toContain("installAndRestart");
  expect(calls.map((call) => call.method)).not.toContain("cancelUpdate");
});

test("check during a restart is a no-op and the attempt is still withdrawn on install failure", async () => {
  const gate = Promise.withResolvers<string>();
  const prepareStarted = Promise.withResolvers<void>();
  const order: string[] = [];
  const { native } = fakeNative(
    {
      prepareUpdate: () => {
        prepareStarted.resolve();
        return gate.promise;
      },
    },
    order,
  );
  const updater = fakeUpdater({ checkForUpdate: () => Promise.resolve(UPDATE) }, order);
  updater.failInstall({ code: "ERR_REPLACE_FAILED", message: "the bundle could not be replaced" });
  const control = createUpdater({ updater, native });
  await reachReady(control);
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

test("an expired beginInstall refuses the install and withdraws the attempt", async () => {
  const updater = fakeUpdater({ checkForUpdate: () => Promise.resolve(UPDATE) });
  const { native, calls } = fakeNative({
    beginInstall: () =>
      Promise.resolve(json({ status: "unavailable", code: "UPDATE_EXPIRED", reason: "helper gave up" })),
  });
  const control = createUpdater({ updater, native });
  await reachReady(control);
  await control.restart();
  expect(control.state().status).toBe("error");
  expect(control.state().code).toBe("UPDATE_EXPIRED");
  expect(control.state().recovery).toBeNull();
  expect(updater.calls).not.toContain("installAndRestart");
  expect(calls.map((call) => call.method)).toContain("cancelUpdate");
});

test("an install failure is cancelled and surfaced with its name", async () => {
  const updater = fakeUpdater({ checkForUpdate: () => Promise.resolve(UPDATE) });
  updater.failInstall({ code: "ERR_REPLACE_FAILED", message: "the bundle could not be replaced" });
  const { native, calls } = fakeNative();
  const control = createUpdater({ updater, native });
  await reachReady(control);
  await control.restart();
  expect(control.state().status).toBe("error");
  expect(control.state().code).toBe("ERR_REPLACE_FAILED");
  expect(control.state().recovery).toBeNull();
  const methods = calls.map((call) => call.method);
  expect(methods.indexOf("cancelUpdate")).toBeGreaterThan(methods.indexOf("beginInstall"));
});

test("a refused or rejected withdrawal is surfaced with a cancel-recovery retry", async () => {
  // Refused: the native module answers a named refusal.
  let cancelMode: "refuse" | "ok" = "refuse";
  const updater = fakeUpdater({ checkForUpdate: () => Promise.resolve(UPDATE) });
  updater.failInstall({ code: "ERR_REPLACE_FAILED", message: "the bundle could not be replaced" });
  const { native, calls } = fakeNative({
    cancelUpdate: () =>
      Promise.resolve(
        json(
          cancelMode === "refuse"
            ? { status: "unavailable", code: "WITHDRAW_REFUSED", reason: "the helper is wedged" }
            : { status: "cancelled" },
        ),
      ),
  });
  const control = createUpdater({ updater, native });
  await reachReady(control);
  await control.restart();
  expect(control.state().status).toBe("error");
  expect(control.state().code).toBe("ERR_REPLACE_FAILED");
  expect(control.state().recovery).toBe("cancel");

  // The retry withdraws the attempt and returns to the retained update.
  cancelMode = "ok";
  await control.withdraw();
  expect(control.state().status).toBe("ready");
  expect(control.state().updateVersion).toBe("0.2.0");
  expect(control.state().recovery).toBeNull();
  expect(calls.filter((call) => call.method === "cancelUpdate")).toHaveLength(2);

  // Rejected: the native call itself throws, twice — the recovery stays.
  const updater2 = fakeUpdater({ checkForUpdate: () => Promise.resolve(UPDATE) });
  updater2.failInstall({ code: "ERR_REPLACE_FAILED", message: "the bundle could not be replaced" });
  const rejected = fakeNative({
    cancelUpdate: () => Promise.reject({ code: "CANCEL_REJECTED", message: "state directory locked" }),
  });
  const control2 = createUpdater({ updater: updater2, native: rejected.native });
  await reachReady(control2);
  await control2.restart();
  expect(control2.state().code).toBe("ERR_REPLACE_FAILED");
  expect(control2.state().recovery).toBe("cancel");
  await control2.withdraw();
  expect(control2.state().status).toBe("error");
  expect(control2.state().code).toBe("CANCEL_REJECTED");
  expect(control2.state().recovery).toBe("cancel");
});

test("check and download failures propagate their named errors", async () => {
  const failCheck = fakeUpdater({
    checkForUpdate: () => Promise.reject({ code: "ERR_BAD_SIGNATURE", message: "manifest signature invalid" }),
  });
  const control = createUpdater({ updater: failCheck, native: fakeNative().native });
  await control.check();
  expect(control.state().status).toBe("error");
  expect(control.state().code).toBe("ERR_BAD_SIGNATURE");

  const failDownload = fakeUpdater({
    checkForUpdate: () => Promise.resolve(UPDATE),
    downloadUpdate: () => Promise.reject({ code: "ERR_DOWNLOAD_FAILED", message: "transfer interrupted" }),
  });
  const control2 = createUpdater({ updater: failDownload, native: fakeNative().native });
  await control2.check();
  await control2.download();
  expect(control2.state().status).toBe("error");
  expect(control2.state().code).toBe("ERR_DOWNLOAD_FAILED");
});

test("mount settles a healthy start and reports the version lock", async () => {
  const updater = fakeUpdater();
  const { native, calls } = fakeNative();
  const control = createUpdater({ updater, native });
  await control.onAppMount();
  expect(control.state().lock).toEqual(LOCK);
  expect(control.state().status).toBe("idle");
  expect(calls.map((call) => call.method)).toContain("completeUpdate");
  expect(calls.map((call) => call.method)).toContain("updateStatus");
});

test("mount settles a pending attempt left by an ungraceful quit; a refusal to settle is surfaced", async () => {
  const pending = fakeNative({
    updateStatus: () =>
      Promise.resolve(
        json({ ...IDLE_ROLLBACK, status: "pending", target: "0.2.0", previousVersion: "0.1.0", previousBuild: 2, helperRunning: true }),
      ),
  });
  const control = createUpdater({ updater: fakeUpdater(), native: pending.native });
  await control.onAppMount();
  expect(control.state().status).toBe("idle");
  expect(pending.calls.map((call) => call.method)).toContain("completeUpdate");

  const refused = fakeNative({
    completeUpdate: () =>
      Promise.resolve(json({ status: "waiting", code: "HEALTH_UNWRITTEN", reason: "no health file" })),
  });
  const control2 = createUpdater({ updater: fakeUpdater(), native: refused.native });
  await control2.onAppMount();
  expect(control2.state().status).toBe("error");
  expect(control2.state().code).toBe("HEALTH_UNWRITTEN");
  expect(control2.state().recovery).toBe("settle");
});

test("a mount read failure still settles, and settlement is retryable", async () => {
  // The release lock cannot be read, but the health write is still attempted.
  const { native, calls } = fakeNative({
    releaseLock: () => Promise.reject({ code: "LOCK_READ_FAILED", message: "lock file unreadable" }),
  });
  const control = createUpdater({ updater: fakeUpdater(), native });
  await control.onAppMount();
  expect(calls.map((call) => call.method)).toContain("completeUpdate");
  expect(control.state().status).toBe("error");
  expect(control.state().code).toBe("LOCK_READ_FAILED");
  expect(control.state().recovery).toBe("settle");

  // The settle retry re-reads the lock and confirms the install.
  const healthy = fakeNative();
  const control2 = createUpdater({ updater: fakeUpdater(), native: healthy.native });
  await control2.onAppMount();
  expect(control2.state().status).toBe("idle");
  expect(control2.state().recovery).toBeNull();

  let settleMode: "waiting" | "cleared" = "waiting";
  const retry = fakeNative({
    completeUpdate: () => Promise.resolve(json(settleMode === "waiting" ? { status: "waiting", code: "HEALTH_UNWRITTEN", reason: "no health file" } : { status: "cleared" })),
  });
  const control3 = createUpdater({ updater: fakeUpdater(), native: retry.native });
  await control3.onAppMount();
  expect(control3.state().recovery).toBe("settle");
  settleMode = "cleared";
  await control3.settle();
  expect(control3.state().status).toBe("idle");
  expect(control3.state().recovery).toBeNull();
  expect(retry.calls.filter((call) => call.method === "completeUpdate")).toHaveLength(2);
});

test("a settlement error is not suppressed by an overlapping update check", async () => {
  const settleGate = Promise.withResolvers<string>();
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
  const rolledBack = fakeNative({
    updateStatus: () =>
      Promise.resolve(
        json({
          ...IDLE_ROLLBACK,
          status: "rolled-back",
          target: "0.2.0",
          previousVersion: "0.1.0",
          previousBuild: 2,
          failedCopy: true,
          restored: true,
        }),
      ),
    completeUpdate: () => Promise.resolve(json({ status: "idle" })),
  });
  const control = createUpdater({ updater: fakeUpdater(), native: rolledBack.native });
  await control.onAppMount();
  expect(control.state().status).toBe("idle");
  expect(control.state().rollback).toMatchObject({
    status: "rolled-back",
    target: "0.2.0",
    previousVersion: "0.1.0",
    failedCopy: true,
    restored: true,
  });
});

test("valid JSON with the wrong shape is a named payload error, never a property-access throw", async () => {
  const badPrepare = fakeNative({ prepareUpdate: () => Promise.resolve("null") });
  const updater = fakeUpdater({ checkForUpdate: () => Promise.resolve(UPDATE) });
  const control = createUpdater({ updater, native: badPrepare.native });
  await reachReady(control);
  await control.restart();
  expect(control.state().status).toBe("error");
  expect(control.state().code).toBe("INVALID_NATIVE_PAYLOAD");
  expect(updater.calls).not.toContain("installAndRestart");

  const badStatus = fakeNative({ updateStatus: () => Promise.resolve("42") });
  const control2 = createUpdater({ updater: fakeUpdater(), native: badStatus.native });
  await control2.onAppMount();
  expect(control2.state().code).toBe("INVALID_NATIVE_PAYLOAD");
  expect(control2.state().recovery).toBe("settle");

  const badLock = fakeNative({
    releaseLock: () => Promise.resolve(json({ appVersion: "0.1.0", node: "22.12.0" })),
  });
  const control3 = createUpdater({ updater: fakeUpdater(), native: badLock.native });
  await control3.onAppMount();
  expect(control3.state().code).toBe("INVALID_NATIVE_PAYLOAD");
  expect(control3.state().lock).toBeNull();
  expect(control3.state().recovery).toBe("settle");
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

test("invalid native JSON is a named error, never an unhandled throw", async () => {
  const { native } = fakeNative({ releaseLock: () => Promise.resolve("not json") });
  const control = createUpdater({ updater: fakeUpdater(), native });
  await control.onAppMount();
  expect(control.state().status).toBe("error");
  expect(control.state().code).toBe("INVALID_NATIVE_JSON");
  expect(control.state().recovery).toBe("settle");
});
