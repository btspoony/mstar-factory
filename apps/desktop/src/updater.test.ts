import { expect, test } from "nsh/test";
import {
  createUpdater,
  type AppUpdate,
  type NativeUpdaterModule,
  type NshUpdaterApi,
  type PrepareAnswer,
  type UpdaterControl,
} from "./updater";

const LOCK = { appVersion: "0.1.0", node: "22.12.0", dsh: "0.9.0" };
const UPDATE: AppUpdate = { version: "0.2.0", url: "https://example.test/a.zip", canInstall: true, shell: false };

function json(value: unknown): string {
  return JSON.stringify(value);
}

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

/** A fake native coordinator: JSON strings in, named refusals out, every
 * call recorded. */
function fakeNative(overrides: Partial<Record<string, () => Promise<string>>> = {}, sink: string[] | null = null) {
  const calls: { method: string; args: unknown[] }[] = [];
  const impl: Record<string, (...args: never[]) => Promise<string>> = {
    releaseLock: () => Promise.resolve(json(LOCK)),
    hubStatus: () => Promise.resolve(json({ status: "idle", reachable: false })),
    prepareUpdate: () => Promise.resolve(json({ status: "prepared" } satisfies PrepareAnswer)),
    beginInstall: () => Promise.resolve(json({ status: "begun" })),
    completeUpdate: () => Promise.resolve(json({ status: "cleared" })),
    cancelUpdate: () => Promise.resolve(json({ status: "cancelled" })),
    updateStatus: () =>
      Promise.resolve(json({ status: "idle", target: null, previousVersion: null, helperRunning: false })),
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

test("a deferred preparation keeps the downloaded update and never installs", async () => {
  const updater = fakeUpdater({ checkForUpdate: () => Promise.resolve(UPDATE) });
  const { native, calls } = fakeNative({
    prepareUpdate: () =>
      Promise.resolve(json({ status: "deferred", code: "HUB_ACTIVE_WORK", reason: "active cells" })),
  });
  const control = createUpdater({ updater, native });
  await reachReady(control);
  await control.restart();
  expect(control.state().status).toBe("deferred");
  expect(control.state().updateVersion).toBe("0.2.0");
  expect(control.state().code).toBe("HUB_ACTIVE_WORK");
  expect(calls.map((call) => call.method)).not.toContain("beginInstall");
  expect(updater.calls).not.toContain("installAndRestart");

  // The download was kept: once the Hub drains the same flow installs.
  const drained = fakeNative();
  const control2 = createUpdater({ updater: fakeUpdater({ checkForUpdate: () => Promise.resolve(UPDATE) }), native: drained.native });
  await reachReady(control2);
  await control2.restart();
  expect(control2.state().status).toBe("verifying");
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
  expect(updater.calls).not.toContain("installAndRestart");
  expect(calls.map((call) => call.method)).not.toContain("cancelUpdate");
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
  const methods = calls.map((call) => call.method);
  expect(methods.indexOf("cancelUpdate")).toBeGreaterThan(methods.indexOf("beginInstall"));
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
  expect(calls.map((call) => call.method)).toContain("completeUpdate");
  expect(calls.map((call) => call.method)).toContain("updateStatus");
});

test("mount settles a pending attempt left by an ungraceful quit; a refusal to settle is surfaced", async () => {
  const pending = fakeNative({
    updateStatus: () =>
      Promise.resolve(json({ status: "pending", target: "0.2.0", previousVersion: "0.1.0", helperRunning: true })),
  });
  const control = createUpdater({ updater: fakeUpdater(), native: pending.native });
  await control.onAppMount();
  expect(control.state().status).toBe("idle");
  expect(pending.calls.map((call) => call.method)).toContain("completeUpdate");

  const refused = fakeNative({
    completeUpdate: () => Promise.resolve(json({ status: "waiting", code: "HEALTH_UNWRITTEN", reason: "no health file" })),
  });
  const control2 = createUpdater({ updater: fakeUpdater(), native: refused.native });
  await control2.onAppMount();
  expect(control2.state().status).toBe("error");
  expect(control2.state().code).toBe("HEALTH_UNWRITTEN");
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
});
