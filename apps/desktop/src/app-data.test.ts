import { expect, test } from "nsh/test";
import { appDataPaths, factoryPaths, requireAppDataPaths } from "./app-data";

const ROOT = "/Users/example/Library/Application Support/dev.42ch.mstar-factory";

test("every app-owned path is one subpath of the host data directory", () => {
  expect(appDataPaths(ROOT)).toEqual({
    dataDir: ROOT,
    hubState: `${ROOT}/hub-state`,
    locks: `${ROOT}/locks`,
    logs: `${ROOT}/logs`,
    artifacts: `${ROOT}/artifacts`,
    updates: `${ROOT}/updates`,
    factories: `${ROOT}/factories`,
    preferences: `${ROOT}/preferences.json`,
    workTemplates: `${ROOT}/work-templates.json`,
  });
});

test("factory paths stay under the factories root for a single valid id segment", () => {
  const root = `${ROOT}/factories/factory-01_a.b`;
  expect(factoryPaths(ROOT, "factory-01_a.b")).toEqual({
    root,
    workspace: `${root}/workspace`,
    mind: `${root}/mind`,
    outbox: `${root}/outbox`,
  });
  expect(factoryPaths(`${ROOT}/`, "F1")).toEqual({
    root: `${ROOT}/factories/F1`,
    workspace: `${ROOT}/factories/F1/workspace`,
    mind: `${ROOT}/factories/F1/mind`,
    outbox: `${ROOT}/factories/F1/outbox`,
  });
});

test("factory paths refuse traversal, separators, empty and overlong ids", () => {
  for (const id of ["", "..", ".", "../escape", "a/b", "a\\b", "-lead", ".hidden", "a".repeat(65)]) {
    expect(factoryPaths(ROOT, id)).toBeNull();
  }
  expect(factoryPaths(ROOT, "a".repeat(64))?.root).toBe(`${ROOT}/factories/${"a".repeat(64)}`);
});

test("factory paths resolve nothing without a usable host directory", () => {
  expect(factoryPaths(null, "factory-01")).toBeNull();
  expect(factoryPaths("", "factory-01")).toBeNull();
  expect(factoryPaths("relative", "factory-01")).toBeNull();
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
