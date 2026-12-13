/**
 * Creates the dedicated Foreman DSH target under the app's own data directory, once, and only on
 * an explicit user action. The runtime probe (`apps/desktop/ext/runtime-probe/src/lib.rs`) admits
 * this exact tree and nothing else: `<dataDir>/foreman` as HOME, `<dataDir>/foreman/dsh-home` as
 * DSH_HOME, `<dataDir>/foreman/workspace`, and the query-only profile with the official plugin.
 * The probe inspects the result itself, so this module never reports a success it did not prove.
 */
import { lstat, mkdir, readFile, rmdir, unlink, writeFile } from "fs/promises";
import { requireAppDataPaths } from "./app-data";
import {
  PLUGIN_INDEX_JS,
  PLUGIN_PACKAGE_JSON,
  PROFILE_COMPOSITION,
  PROFILE_PACKAGE_JSON,
} from "./foreman-profile-assets";

export type ForemanProfileResult = "created" | "exists" | "failed";

/** The profile directory below `<dataDir>/foreman/dsh-home`. */
const PROFILE = "dsh-home/profiles/factory-brain";
/** The plugin package below the profile's own node_modules. */
const PLUGIN = `${PROFILE}/node_modules/@mstar-factory/dsh-brain-check`;

/** Every directory between the root and the payload, in creation order. */
const DIRECTORIES = [
  "dsh-home",
  "dsh-home/profiles",
  PROFILE,
  `${PROFILE}/node_modules`,
  `${PROFILE}/node_modules/@mstar-factory`,
  PLUGIN,
  "workspace",
];

/** The payload files, in write order; no other name is ever written. */
const FILES: readonly (readonly [string, string])[] = [
  [`${PROFILE}/package.json`, PROFILE_PACKAGE_JSON],
  [`${PROFILE}/cordis.patch.yml`, PROFILE_COMPOSITION],
  [`${PLUGIN}/package.json`, PLUGIN_PACKAGE_JSON],
  [`${PLUGIN}/index.js`, PLUGIN_INDEX_JS],
];

/** Test seam: the write call, replaceable to prove a partial creation leaves no tree behind. */
export const internals: { write: (path: string, text: string) => Promise<void> } = {
  write: (path, text) => writeFile(path, text),
};

/**
 * The profile's one entry point. A host without an app data directory or a failed creation answers
 * `failed`; an entry that already exists — directory, file or dangling link — answers `exists`
 * without being touched or followed. A concurrent creator wins the exclusive `mkdir`, and the
 * loser answers `exists`; the recheck, not this answer, decides whether the target is usable.
 */
export async function createForemanProfile(): Promise<ForemanProfileResult> {
  let root: string;
  try {
    root = `${requireAppDataPaths().dataDir}/foreman`;
  } catch {
    return "failed";
  }
  try {
    // Non-recursive: the data directory must already exist, and an existing entry is a refusal.
    await mkdir(root, { mode: 0o700 });
  } catch (error) {
    const exists =
      typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
    return exists ? "exists" : "failed";
  }
  const directories: string[] = [];
  const files: string[] = [];
  try {
    for (const directory of DIRECTORIES) {
      const target = `${root}/${directory}`;
      await mkdir(target, { mode: 0o700 });
      directories.push(target);
    }
    for (const [path, text] of FILES) {
      const target = `${root}/${path}`;
      // The root is new, so a pre-existing name is a collision or a link, never a file to replace.
      const taken = await lstat(target).then(
        () => true,
        (error: unknown) =>
          !(typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"),
      );
      if (taken) throw new Error(`FOREMAN_PROFILE_COLLISION: ${path}`);
      await internals.write(target, text);
      files.push(target);
    }
    await prove(root);
    return "created";
  } catch {
    await discard(root, directories, files);
    return "failed";
  }
}

/** The verifier's admission rules: owned private directories, regular files, exact bytes. */
async function prove(root: string): Promise<void> {
  const rootStats = await lstat(root);
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink() || (rootStats.mode & 0o022) !== 0) {
    throw new Error("FOREMAN_PROFILE_UNSAFE: the root is not a private directory");
  }
  for (const directory of DIRECTORIES) {
    const stats = await lstat(`${root}/${directory}`);
    if (!stats.isDirectory() || stats.isSymbolicLink() || (stats.mode & 0o022) !== 0) {
      throw new Error(`FOREMAN_PROFILE_UNSAFE: ${directory}`);
    }
  }
  for (const [path, text] of FILES) {
    const stats = await lstat(`${root}/${path}`);
    if (!stats.isFile() || stats.isSymbolicLink() || (stats.mode & 0o022) !== 0) {
      throw new Error(`FOREMAN_PROFILE_UNSAFE: ${path}`);
    }
    if ((await readFile(`${root}/${path}`, "utf8")) !== text) {
      throw new Error(`FOREMAN_PROFILE_MISMATCH: ${path}`);
    }
  }
}

/** Removes only the entries this call made; anything else the root holds stays. */
async function discard(
  root: string,
  directories: readonly string[],
  files: readonly string[],
): Promise<void> {
  for (const path of [...files].reverse()) {
    await unlink(path).catch(() => {});
  }
  for (const path of [...directories].reverse()) {
    await rmdir(path).catch(() => {});
  }
  await rmdir(root).catch(() => {});
}
