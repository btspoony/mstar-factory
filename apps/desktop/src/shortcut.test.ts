import { expect, test } from "nsh/test";
import { registerShortcut, shortcutState } from "./shortcut";

const noop = () => {};

test("records accepted, refused and unanswered registrations truthfully", async () => {
  registerShortcut("mod+alt+m", noop, { register: () => Promise.resolve(true) });
  await Promise.resolve();
  expect(shortcutState()).toBe("registered");

  registerShortcut("mod+alt+m", noop, { register: () => Promise.resolve(false) });
  await Promise.resolve();
  expect(shortcutState()).toBe("unavailable");

  registerShortcut("mod+alt+m", noop, { register: () => Promise.reject(new Error("denied")) });
  await Promise.resolve();
  await Promise.resolve();
  expect(shortcutState()).toBe("unavailable");

  let fire = () => {};
  let cancelled = false;
  registerShortcut("mod+alt+m", noop, {
    register: () => Promise.withResolvers<boolean>().promise,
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
});
