import { expect, test } from "nsh/test";
import { createShortcutRegistration, registerShortcut, shortcutState } from "./shortcut";

const noop = () => {};

test("records accepted and refused registrations and clears their timer", async () => {
  for (const [taken, expected] of [[true, "registered"], [false, "unavailable"]] as const) {
    let cancelled = false;
    registerShortcut("mod+alt+m", noop, {
      register: () => Promise.resolve(taken),
      schedule: () => () => {
        cancelled = true;
      },
    });
    await Promise.resolve();
    expect(shortcutState()).toBe(expected);
    expect(cancelled).toBe(true);
  }
});

test("reports a timeout, then adopts a late answer and clears its timer", async () => {
  let fire = () => {};
  let cancelled = false;
  let resolveLate = (_taken: boolean) => {};
  const late = new Promise<boolean>((resolve) => {
    resolveLate = resolve;
  });
  registerShortcut("mod+alt+m", noop, {
    register: () => late,
    schedule: (onSettle) => {
      fire = onSettle;
      return () => {
        cancelled = true;
      };
    },
  });
  expect(shortcutState()).toBe("pending");
  fire();
  expect(shortcutState()).toBe("unavailable");
  expect(cancelled).toBe(false);

  resolveLate(true);
  await Promise.resolve();
  await Promise.resolve();
  expect(shortcutState()).toBe("registered");
  expect(cancelled).toBe(true);
});

test("keeps two registrations' states independent", async () => {
  const consoleReg = createShortcutRegistration();
  const petReg = createShortcutRegistration();
  const settled = () => () => {};

  consoleReg.register("mod+alt+m", noop, {
    register: () => Promise.resolve(true),
    schedule: settled,
  });
  await Promise.resolve();
  expect(consoleReg.state()).toBe("registered");
  expect(petReg.state()).toBe("pending");

  petReg.register("mod+alt+p", noop, {
    register: () => Promise.resolve(false),
    schedule: settled,
  });
  await Promise.resolve();
  expect(petReg.state()).toBe("unavailable");
  expect(consoleReg.state()).toBe("registered");
});
