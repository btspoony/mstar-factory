import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NODE_RUNTIME_PIN } from "./node-runtime.js";
import { APP_RELEASE_LOCK, loadReleaseLock, parseReleaseLock, readSnapshotPins, releaseLockMismatch } from "./release-lock.js";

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

  it("agrees with the desktop manifest and the detailed Node manifest", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../../apps/desktop/nsh.json", import.meta.url), "utf8"),
    ) as { version: string };

    expect(APP_RELEASE_LOCK.appVersion).toBe(manifest.version);
    expect(APP_RELEASE_LOCK.node).toBe(NODE_RUNTIME_PIN.version);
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

  it("names every pin that disagrees with the lock", () => {
    expect(releaseLockMismatch(APP_RELEASE_LOCK, { node: APP_RELEASE_LOCK.node })).toBeUndefined();
    expect(releaseLockMismatch(APP_RELEASE_LOCK, { node: "0.0.1" })).toBe(
      `node: lock ${APP_RELEASE_LOCK.node} != pin 0.0.1`,
    );
  });

  it("reads the four independent snapshot pins at the lock's dsh", () => {
    const pins = readSnapshotPins();

    expect(pins.map((entry) => entry.file)).toEqual([
      "headless.json",
      "sdk.json",
      "console.json",
      "sdk-closure.json",
    ]);
    expect(pins.map((entry) => entry.pin)).toEqual([
      APP_RELEASE_LOCK.dsh,
      APP_RELEASE_LOCK.dsh,
      APP_RELEASE_LOCK.dsh,
      APP_RELEASE_LOCK.dsh,
    ]);
  });

  it("names the snapshot file whose generation is stale", () => {
    expect(
      releaseLockMismatch(
        APP_RELEASE_LOCK,
        { node: APP_RELEASE_LOCK.node },
        [
          { file: "headless.json", pin: APP_RELEASE_LOCK.dsh },
          { file: "sdk.json", pin: "0.0.1-stale" },
          { file: "console.json", pin: undefined },
        ],
      ),
    ).toBe(
      `sdk.json: lock dsh ${APP_RELEASE_LOCK.dsh} != snapshot pin 0.0.1-stale, ` +
        `console.json: lock dsh ${APP_RELEASE_LOCK.dsh} != snapshot pin missing`,
    );
  });
});
