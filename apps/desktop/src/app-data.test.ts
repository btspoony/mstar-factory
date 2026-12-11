import { expect, test } from "nsh/test";
import { appDataPaths, requireAppDataPaths } from "./app-data";

const ROOT = "/Users/example/Library/Application Support/dev.42ch.mstar-factory";

test("every app-owned path is one subpath of the host data directory", () => {
  expect(appDataPaths(ROOT)).toEqual({
    dataDir: ROOT,
    hubState: `${ROOT}/hub-state`,
    dshHome: `${ROOT}/runtime/dsh`,
    locks: `${ROOT}/locks`,
    logs: `${ROOT}/logs`,
    artifacts: `${ROOT}/artifacts`,
    updates: `${ROOT}/updates`,
  });
});

test("a trailing separator names the same paths", () => {
  expect(appDataPaths(`${ROOT}/`)).toEqual(appDataPaths(ROOT));
  expect(appDataPaths("C:\\Users\\example\\AppData\\Roaming\\dev.42ch.mstar-factory\\")).toEqual(
    appDataPaths("C:\\Users\\example\\AppData\\Roaming\\dev.42ch.mstar-factory"),
  );
});

test("no host directory, an empty one or a relative one resolves nothing", () => {
  expect(appDataPaths(null)).toBeNull();
  expect(appDataPaths("")).toBeNull();
  expect(appDataPaths(".")).toBeNull();
  expect(appDataPaths("hub-state")).toBeNull();
});

test("the resolver reads only the host directory, never an environment or account path", () => {
  const previous = process.env["MSTAR_HUB_STATE_DIR"];
  try {
    process.env["MSTAR_HUB_STATE_DIR"] = "/operator/hub";
    expect(appDataPaths("/var/lib/mstar")?.hubState).toBe("/var/lib/mstar/hub-state");
  } finally {
    if (previous === undefined) delete process.env["MSTAR_HUB_STATE_DIR"];
    else process.env["MSTAR_HUB_STATE_DIR"] = previous;
  }
});

test("a caller that cannot start without app data gets the named refusal", () => {
  if (process.dataDir === null) {
    expect(() => requireAppDataPaths()).toThrow("APP_DATA_DIR_UNAVAILABLE");
  } else {
    expect(requireAppDataPaths()).toEqual(appDataPaths(process.dataDir));
  }
});
