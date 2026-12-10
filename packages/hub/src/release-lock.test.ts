import { describe, expect, it } from "vitest";
import { NODE_RUNTIME_PIN } from "./node-runtime.js";
import { APP_RELEASE_LOCK, loadReleaseLock, parseReleaseLock, releaseLockMismatch } from "./release-lock.js";

describe("release lock", () => {
  it("pins the exact app, Node and dsh release", () => {
    expect(APP_RELEASE_LOCK).toEqual({ appVersion: "0.1.0", node: "24.23.0", dsh: "0.2.3-alpha.3" });
    expect(Object.isFrozen(APP_RELEASE_LOCK)).toBe(true);
  });

  it("agrees with the detailed Node manifest", () => {
    expect(APP_RELEASE_LOCK.node).toBe(NODE_RUNTIME_PIN.version);
  });

  it.each([
    ["a missing version", '{"appVersion":"0.1.0","node":"24.23.0"}'],
    ["a non-exact version", '{"appVersion":"0.1","node":"24.23.0","dsh":"0.2.3-alpha.3"}'],
    ["a non-string version", '{"appVersion":1,"node":"24.23.0","dsh":"0.2.3-alpha.3"}'],
    ["an unknown key", '{"appVersion":"0.1.0","node":"24.23.0","dsh":"0.2.3-alpha.3","extra":"x"}'],
    ["a non-object", "[]"],
    ["malformed JSON", "appVersion: 0.1.0"],
  ])("refuses %s", (_label, text) => {
    expect(() => parseReleaseLock(text)).toThrow(/^RELEASE_LOCK_INVALID: /);
  });

  it("names a missing or unreadable lock instead of leaking a filesystem error", () => {
    expect(() => loadReleaseLock("/nonexistent/mstar/release-lock.json")).toThrow(
      /^RELEASE_LOCK_INVALID: .*release-lock\.json: unreadable: /,
    );
  });

  it("names every pin that disagrees with the lock", () => {
    expect(
      releaseLockMismatch(APP_RELEASE_LOCK, { node: APP_RELEASE_LOCK.node, dsh: APP_RELEASE_LOCK.dsh }),
    ).toBeUndefined();
    expect(releaseLockMismatch(APP_RELEASE_LOCK, { node: "24.23.1", dsh: "0.2.3-alpha.2" })).toBe(
      "node: lock 24.23.0 != pin 24.23.1, dsh: lock 0.2.3-alpha.3 != pin 0.2.3-alpha.2",
    );
  });
});
