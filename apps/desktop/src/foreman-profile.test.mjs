import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// The app may read only its own data directory, so `nsh test` cannot grant a real root here.
// These tests run under Node instead (`node --test src/foreman-profile.test.mjs`): the module
// imports NSH's Node-shaped `fs/promises`, and `process.dataDir` is pointed at a disposable
// temporary root, never at a user's real app data. The app's own imports leave out extensions,
// as the bundle's resolver expects; this hook adds them for Node's resolver only.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (!specifier.startsWith(".") || /\.[a-z]+$/.test(specifier)) throw error;
      return nextResolve(`${specifier}.ts`, context);
    }
  },
});

const {
  PLUGIN_INDEX_JS,
  PLUGIN_PACKAGE_JSON,
  PROFILE_COMPOSITION,
  PROFILE_PACKAGE_JSON,
} = await import("./foreman-profile-assets.ts");
const { createForemanProfile, internals } = await import("./foreman-profile.ts");

const here = fileURLToPath(new URL(".", import.meta.url));
const repo = resolve(here, "../../..");
const shipped = join(repo, "packages/hub/src/dsh/profiles/factory-official-plugin");
/** The digest the native verifier pins for `index.js` (ext/runtime-probe/src/lib.rs). */
const PINNED_INDEX_SHA256 = "f3aea1be224272906e4e613af9c9066f6429f1b47b0c82739fa00f245debd0c9";
/** The profile manifest the native probe fixture writes (lib.rs `foreman_fixture`). */
const FIXTURE_PROFILE_PACKAGE = '{"name":"dsh-profile-factory-brain","private":true,"dependencies":{},"dsh":{"profile":{"bundles":[]}}}\n';

const DIRECTORIES = [
  "",
  "dsh-home",
  "dsh-home/profiles",
  "dsh-home/profiles/factory-brain",
  "dsh-home/profiles/factory-brain/node_modules",
  "dsh-home/profiles/factory-brain/node_modules/@mstar-factory",
  "dsh-home/profiles/factory-brain/node_modules/@mstar-factory/dsh-brain-check",
  "workspace",
];

const FILES = [
  "dsh-home/profiles/factory-brain/package.json",
  "dsh-home/profiles/factory-brain/cordis.patch.yml",
  "dsh-home/profiles/factory-brain/node_modules/@mstar-factory/dsh-brain-check/package.json",
  "dsh-home/profiles/factory-brain/node_modules/@mstar-factory/dsh-brain-check/index.js",
];

/** Points `process.dataDir` at a fresh disposable root and removes it afterwards. */
async function withDataDir(body) {
  const dataDir = await mkdtemp(join(tmpdir(), "mstar-foreman-"));
  const had = Object.prototype.hasOwnProperty.call(process, "dataDir");
  const previous = process.dataDir;
  process.dataDir = dataDir;
  try {
    await body(dataDir, join(dataDir, "foreman"));
  } finally {
    if (had) process.dataDir = previous;
    else delete process.dataDir;
    await rm(dataDir, { recursive: true, force: true });
  }
}

/** The native verifier's admission rules, read from the tree it would inspect. */
async function assertProvenTree(root) {
  for (const relative of DIRECTORIES) {
    const path = relative === "" ? root : join(root, relative);
    const metadata = await lstat(path);
    assert.ok(metadata.isDirectory(), `${relative || "root"} is a directory`);
    assert.equal(metadata.isSymbolicLink(), false, `${relative || "root"} is not a link`);
    assert.equal(metadata.mode & 0o022, 0, `${relative || "root"} is not group/other writable`);
  }
  for (const relative of FILES) {
    const metadata = await lstat(join(root, relative));
    assert.ok(metadata.isFile(), `${relative} is a regular file`);
    assert.equal(metadata.isSymbolicLink(), false, `${relative} is not a link`);
    assert.equal(metadata.mode & 0o022, 0, `${relative} is not group/other writable`);
  }
  assert.deepEqual(await readdir(join(root, "workspace")), []);

  const profilePackage = JSON.parse(await readFile(join(root, FILES[0]), "utf8"));
  assert.equal(profilePackage.name, "dsh-profile-factory-brain");
  assert.deepEqual(profilePackage.dsh.profile.bundles, []);

  const lock = JSON.parse(await readFile(join(repo, "packages/hub/src/release-lock.json"), "utf8"));
  const pluginPackage = JSON.parse(await readFile(join(root, FILES[2]), "utf8"));
  assert.equal(pluginPackage.name, "@mstar-factory/dsh-brain-check");
  assert.equal(pluginPackage.version, "0.1.0");
  assert.equal(pluginPackage.engines.dsh, lock.dsh);

  const index = await readFile(join(root, FILES[3]));
  assert.equal(
    createHash("sha256").update(index).digest("hex"),
    PINNED_INDEX_SHA256,
    "index.js is the plugin the native verifier pins",
  );
}

test("the bundled payload is the shipped official payload, byte for byte", async () => {
  const read = (name) => readFile(join(shipped, name), "utf8");
  assert.equal(PLUGIN_INDEX_JS, await read("index.js"));
  assert.equal(PLUGIN_PACKAGE_JSON, await read("package.json"));
  assert.equal(PROFILE_COMPOSITION, await read("cordis.patch.yml"));
  assert.equal(PROFILE_PACKAGE_JSON, FIXTURE_PROFILE_PACKAGE);
  assert.equal(
    createHash("sha256").update(PLUGIN_INDEX_JS).digest("hex"),
    PINNED_INDEX_SHA256,
  );
});

test("an explicit creation writes the verified target once, and nothing happens on import", async () => {
  await withDataDir(async (_dataDir, root) => {
    assert.equal(existsSync(root), false, "importing the module wrote nothing");

    assert.equal(await createForemanProfile(), "created");
    await assertProvenTree(root);

    for (const relative of FILES) {
      assert.ok(existsSync(join(root, relative)), `${relative} exists`);
    }
    assert.equal(await readFile(join(root, FILES[1]), "utf8"), PROFILE_COMPOSITION);
  });
});

test("a repeated attempt answers exists and leaves every byte in place", async () => {
  await withDataDir(async (_dataDir, root) => {
    assert.equal(await createForemanProfile(), "created");
    const before = await readFile(join(root, FILES[3]));
    const entries = (await readdir(root)).sort();

    assert.equal(await createForemanProfile(), "exists");

    assert.deepEqual((await readdir(root)).sort(), entries);
    assert.deepEqual(await readFile(join(root, FILES[3])), before);
    await assertProvenTree(root);
  });
});

test("an existing directory, file or dangling link is refused without being written into", async () => {
  await withDataDir(async (_dataDir, root) => {
    await mkdir(root);
    await writeFile(join(root, "keep.txt"), "mine");
    assert.equal(await createForemanProfile(), "exists");
    assert.deepEqual(await readdir(root), ["keep.txt"]);
  });

  await withDataDir(async (_dataDir, root) => {
    await writeFile(root, "not a directory");
    assert.equal(await createForemanProfile(), "exists");
    assert.equal(await readFile(root, "utf8"), "not a directory");
  });

  await withDataDir(async (dataDir, root) => {
    const target = join(dataDir, "missing-target");
    await symlink(target, root);
    assert.equal(await createForemanProfile(), "exists");
    assert.equal(existsSync(target), false, "the link's target was not created");
    assert.equal((await lstat(root)).isSymbolicLink(), true);
  });
});

test("two attempts at once create one tree: one created, one exists", async () => {
  await withDataDir(async (_dataDir, root) => {
    const results = await Promise.all([createForemanProfile(), createForemanProfile()]);
    assert.deepEqual(results.sort(), ["created", "exists"]);
    await assertProvenTree(root);
  });
});

test("a creation that fails midway removes its own entries and can be retried", async () => {
  await withDataDir(async (_dataDir, root) => {
    const write = internals.write;
    internals.write = (path, text) =>
      path.endsWith("cordis.patch.yml") ? Promise.reject(new Error("ENOSPC")) : write(path, text);
    try {
      assert.equal(await createForemanProfile(), "failed");
      assert.equal(existsSync(root), false, "the partial tree was removed");
    } finally {
      internals.write = write;
    }
    assert.equal(await createForemanProfile(), "created");
    await assertProvenTree(root);
  });
});

test("a host with no app data directory answers failed without touching any path", async () => {
  const had = Object.prototype.hasOwnProperty.call(process, "dataDir");
  const previous = process.dataDir;
  delete process.dataDir;
  try {
    assert.equal(await createForemanProfile(), "failed");
  } finally {
    if (had) process.dataDir = previous;
  }
});
