import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { APP_RELEASE_LOCK, loadReleaseLock, parseReleaseLock } from "./release-lock.js";

/** `x.y.z` with an optional prerelease: the only spelling a lock may carry. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

describe("release lock", () => {
  it("carries only an exact app version", () => {
    expect(Object.isFrozen(APP_RELEASE_LOCK)).toBe(true);
    expect(Object.keys(APP_RELEASE_LOCK)).toEqual(["appVersion"]);
    expect(APP_RELEASE_LOCK.appVersion).toMatch(EXACT_VERSION);
  });

  it("agrees with the desktop manifest", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../../apps/desktop/nsh.json", import.meta.url), "utf8"),
    ) as { version: string };

    expect(APP_RELEASE_LOCK.appVersion).toBe(manifest.version);
  });

  it.each([
    ["a missing appVersion", '{"node":"24.23.0"}'],
    ["a non-exact appVersion", '{"appVersion":"0.1"}'],
    ["a non-string appVersion", '{"appVersion":1}'],
    ["an unknown node key", '{"appVersion":"0.1.0","node":"24.23.0"}'],
    ["an unknown dsh key", '{"appVersion":"0.1.0","dsh":"0.3.0-rc.1"}'],
    ["an unknown nodeRange key", '{"appVersion":"0.1.0","nodeRange":"^24.22.3"}'],
    ["an unknown extra key", '{"appVersion":"0.1.0","extra":"x"}'],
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
});
