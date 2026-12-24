import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { APP_RELEASE_LOCK, loadReleaseLock, parseReleaseLock } from "./release-lock.js";

/** `x.y.z` with an optional prerelease: the only spelling a lock may carry. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

describe("release lock", () => {
  it("carries an exact app, Node and dsh version and their Node range", () => {
    expect(Object.isFrozen(APP_RELEASE_LOCK)).toBe(true);
    for (const version of [APP_RELEASE_LOCK.appVersion, APP_RELEASE_LOCK.node, APP_RELEASE_LOCK.dsh]) {
      expect(version).toMatch(EXACT_VERSION);
    }
    expect(APP_RELEASE_LOCK.nodeRange).toMatch(/^(?:\^|>=)\d+\.\d+\.\d+(?:\s*\|\|\s*(?:\^|>=)\d+\.\d+\.\d+)*$/);
  });

  it("agrees with the desktop manifest", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../../apps/desktop/nsh.json", import.meta.url), "utf8"),
    ) as { version: string };

    expect(APP_RELEASE_LOCK.appVersion).toBe(manifest.version);
  });

  it.each([
    [
      "a missing version",
      '{"appVersion":"0.1.0","node":"24.23.0","nodeRange":"^24.22.3 || >=26.13.1"}',
    ],
    [
      "a non-exact version",
      '{"appVersion":"0.1","node":"24.23.0","dsh":"0.2.3-alpha.3","nodeRange":"^24.22.3"}',
    ],
    [
      "a non-string version",
      '{"appVersion":1,"node":"24.23.0","dsh":"0.2.3-alpha.3","nodeRange":"^24.22.3"}',
    ],
    [
      "a missing nodeRange",
      '{"appVersion":"0.1.0","node":"24.23.0","dsh":"0.2.3-alpha.3"}',
    ],
    [
      "a range outside the ^ and >= grammar",
      '{"appVersion":"0.1.0","node":"24.23.0","dsh":"0.2.3-alpha.3","nodeRange":"~24.22.3"}',
    ],
    [
      "an unknown key",
      '{"appVersion":"0.1.0","node":"24.23.0","dsh":"0.2.3-alpha.3","nodeRange":"^24.22.3","extra":"x"}',
    ],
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
