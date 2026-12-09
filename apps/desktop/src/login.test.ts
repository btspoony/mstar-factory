import { expect, test } from "nsh/test";
import { createLoginControl } from "./login";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test("reopening refreshes external changes and a write shows the authoritative answer", async () => {
  let enabled = true;
  const writes: boolean[] = [];
  const login = createLoginControl({
    launchAtLogin: async () => enabled,
    setLaunchAtLogin: async (value) => { writes.push(value); },
  });
  await login.refresh();
  expect(login.state()).toBe("on");
  enabled = false;
  await login.refresh();
  expect(login.state()).toBe("off");
  await login.toggle();
  expect(writes).toEqual([true]);
  expect(login.state()).toBe("off");
});

test("unknown, unavailable and in-flight states cannot issue a toggle", async () => {
  let read = deferred<boolean>();
  const writeGate = deferred<void>();
  let writes = 0;
  const login = createLoginControl({
    launchAtLogin: () => read.promise,
    setLaunchAtLogin: () => { writes++; return writeGate.promise; },
  });
  const initial = login.refresh();
  await login.toggle();
  expect(writes).toBe(0);
  read.resolve(false);
  await initial;
  read = deferred<boolean>();
  const write = login.toggle();
  expect(login.state()).toBe("applying");
  await login.toggle();
  await login.refresh();
  expect(writes).toBe(1);
  writeGate.resolve();
  await Promise.resolve();
  read.resolve(false);
  await write;
  expect(login.state()).toBe("off");

  const unavailable = createLoginControl({
    launchAtLogin: async () => { throw new Error("denied"); },
    setLaunchAtLogin: async () => { writes++; },
  });
  await unavailable.refresh();
  await unavailable.toggle();
  expect(unavailable.state()).toBe("unavailable");
  expect(writes).toBe(1);
});

test("a late older read cannot replace the newest answer", async () => {
  const oldRead = deferred<boolean>();
  let reads = 0;
  const login = createLoginControl({
    launchAtLogin: () => ++reads === 1 ? oldRead.promise : Promise.resolve(false),
    setLaunchAtLogin: async () => {},
  });
  const old = login.refresh();
  await login.refresh();
  oldRead.resolve(true);
  await old;
  expect(login.state()).toBe("off");
});
