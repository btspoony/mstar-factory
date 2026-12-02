#!/usr/bin/env node
/**
 * Materializes the console profile into this process's cwd. The guard spawns it with cwd bound to
 * the approved directory, so every path below is relative to that directory inode: no pathname the
 * guard resolved is resolved again here, and a rename of the pathname cannot move these writes.
 *
 *   node materialize-console.mjs <fixture root> <pinned dsh version> <device> <inode> <approved path>
 *
 * Exit 0 on success; otherwise one `<CODE>: <detail>` line on stderr.
 */
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const [fixtureRoot, pin, device, inode, approvedPath] = process.argv.slice(2);
/**
 * Test-only rendezvous. Only with NODE_ENV=test and MSTAR_MATERIALIZE_HOOK set does the child pause
 * after binding the approved directory and before the fixture copy, so a test can move that
 * directory aside and install a replacement at the approved pathname. The guard never passes either
 * value, so production cannot reach this path.
 */
const HOOK = process.env.NODE_ENV === "test" ? process.env.MSTAR_MATERIALIZE_HOOK : undefined;
/** A paused child is a deadlock if the test dies: it refuses instead of waiting forever. */
const HOOK_LIMIT_MS = 10_000;
const LOCK = ".guard-materialize.lock";
const PROFILE = join("profiles", "factory-console");
/** The signin tree lives inside the profile tree but comes from its own fixture. */
const SIGNIN_ENTRY = "signin";
const SIGNIN = join(PROFILE, SIGNIN_ENTRY);
/** The generated file is the fixture's, with the pinned engine version in it. */
const GENERATED = "package.json";

/**
 * A refusal the parent reports as `TARGET_INVALID`. It is thrown rather than exiting, so the lock's
 * `finally` still runs and a refused run leaves no lock behind.
 */
class Refusal extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.code = code;
  }
}

function refuse(code, detail) {
  throw new Refusal(code, detail);
}

function describe(error) {
  return error instanceof Error ? `${error.code ?? ""} ${error.message}`.trim() : String(error);
}

/** Opens one path without following a final symlink; POSIX flags, where a platform omits them the caller's checks hold. */
const NOFOLLOW_READ = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);

/**
 * The cwd is the bind, and the approved name must still be that directory. The name check is a
 * detection, not the write binding: the writes here are relative to the bound inode, so a rename
 * moves the directory but cannot redirect them.
 */
function verifyBoundDirectory() {
  let fd;
  try {
    fd = openSync(".", NOFOLLOW_READ);
    const stats = fstatSync(fd);
    if (!stats.isDirectory() || stats.dev !== Number(device) || stats.ino !== Number(inode)) {
      refuse("HOME_CHANGED", "the bound directory is not the approved home");
    }
  } catch (error) {
    if (error instanceof Refusal) throw error;
    refuse("HOME_CHANGED", `. cannot be opened (${describe(error)})`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  // The approved name must still resolve to the bound inode; a rename, an alias or a replacement
  // at that name is HOME_CHANGED even before the next write.
  let named;
  try {
    named = statSync(approvedPath);
  } catch (error) {
    refuse("HOME_CHANGED", `${approvedPath} cannot be stat'ed (${describe(error)})`);
  }
  if (!named.isDirectory() || named.dev !== Number(device) || named.ino !== Number(inode)) {
    refuse("HOME_CHANGED", `${approvedPath} is no longer the bound directory`);
  }
  let canonical;
  try {
    canonical = realpathSync(approvedPath);
  } catch (error) {
    refuse("HOME_CHANGED", `${approvedPath} cannot be resolved (${describe(error)})`);
  }
  if (canonical !== approvedPath) refuse("HOME_CHANGED", `${approvedPath} resolves to ${canonical}`);
}

/** `absent`, `link`, `dir`, `file`, `other` — `lstat`, so a symlink is never mistaken for its target. */
function kind(path) {
  try {
    const stats = lstatSync(path);
    return stats.isSymbolicLink() ? "link" : stats.isDirectory() ? "dir" : stats.isFile() ? "file" : "other";
  } catch (error) {
    if (error !== null && typeof error === "object" && error.code === "ENOENT") return "absent";
    throw error;
  }
}

/** A guard-owned directory: created when absent, refused when a symlink or something else owns the name. */
function enter(path) {
  const found = kind(path);
  if (found === "absent") {
    mkdirSync(path);
    return;
  }
  if (found === "link") refuse("PROFILE_DESTINATION_OUTSIDE_HOME", `${path} is a symbolic link`);
  if (found !== "dir") refuse("PROFILE_DESTINATION_CONFLICT", `${path} already exists and is not a directory`);
}

/** Writes through a sibling temp, so a reader never sees a half-written file; only its own temp is removed. */
function writeAtomic(path, content) {
  const temp = `${path}.tmp`;
  let created = false;
  try {
    const fd = openSync(temp, "wx");
    created = true;
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
    // The rename consumed the temp; whatever appears at that name next belongs to another writer.
    created = false;
  } finally {
    if (created) rmSync(temp, { force: true });
  }
}

/**
 * Idempotent fixture sync: absent entries are created, identical ones are left alone, and any
 * differing or unrelated entry is refused instead of overwritten or deleted.
 */
function syncTree(source, destination, skip = new Set(), owned = new Set()) {
  const entries = readdirSync(source, { withFileTypes: true });
  const expected = new Set([...entries.map((entry) => entry.name), ...owned]);
  for (const entry of entries) {
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) {
      enter(to);
      syncTree(from, to);
      continue;
    }
    if (!entry.isFile()) refuse("PROFILE_DESTINATION_CONFLICT", `${to} would come from a non-file fixture entry`);
    if (skip.has(entry.name)) continue;
    const wanted = readFileSync(from);
    const found = kind(to);
    if (found === "absent") {
      writeAtomic(to, wanted);
      continue;
    }
    if (found !== "file") refuse("PROFILE_DESTINATION_CONFLICT", `${to} already exists and is not a file`);
    if (!readFileSync(to).equals(wanted)) refuse("PROFILE_DESTINATION_CONFLICT", `${to} already exists with different content`);
  }
  for (const name of readdirSync(destination)) {
    if (!expected.has(name)) refuse("PROFILE_DESTINATION_CONFLICT", `${join(destination, name)} is not part of the fixture`);
  }
}

/** The fixture document with the pinned engine version in it. */
function pinnedDocument(fixtureText, version) {
  const document = JSON.parse(fixtureText);
  document.engines = { ...document.engines, dsh: version };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** The generated file: created, kept when identical, repaired from the raw fixture copy, otherwise refused. */
function syncGeneratedPackage(path, fixtureText, version) {
  const wanted = pinnedDocument(fixtureText, version);
  const found = kind(path);
  if (found === "absent") {
    writeAtomic(path, wanted);
    return;
  }
  if (found !== "file") refuse("PROFILE_DESTINATION_CONFLICT", `${path} already exists and is not a file`);
  const current = readFileSync(path, "utf8");
  if (current === wanted) return;
  // A previous run may have copied the fixture and stopped before the pin was written.
  if (current === fixtureText) {
    writeAtomic(path, wanted);
    return;
  }
  refuse("PROFILE_DESTINATION_CONFLICT", `${path} already exists with different content`);
}

function acquireLock() {
  let fd;
  try {
    fd = openSync(LOCK, "wx");
  } catch (error) {
    if (error !== null && typeof error === "object" && error.code === "EEXIST") {
      refuse("HOME_BUSY", `${LOCK} is held by another materialization`);
    }
    refuse("MATERIALIZE_FAILED", `cannot create ${LOCK} (${describe(error)})`);
  }
  const owner = `${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(fd, owner);
  } catch (error) {
    // A lock that cannot carry its owner is no lock: leave no entry for the next run to trip over.
    closeSync(fd);
    try {
      unlinkSync(LOCK);
    } catch {
      // Already gone.
    }
    throw error;
  }
  return { fd, owner };
}

/** Removes this run's lock and only this run's: a lock someone else wrote is left in place. */
function releaseLock(fd, owner) {
  try {
    if (readFileSync(LOCK, "utf8") === owner) unlinkSync(LOCK);
  } catch {
    // Already gone; nothing of ours to remove.
  }
  closeSync(fd);
}

/** Signals one test hook point and blocks until the test releases it; a no-op outside NODE_ENV=test. */
function hookPause(point) {
  if (HOOK === undefined) return;
  const marker = join(HOOK, point);
  writeFileSync(marker, String(process.pid));
  const resume = join(HOOK, `${point}.resume`);
  const deadline = Date.now() + HOOK_LIMIT_MS;
  while (!existsSync(resume)) {
    if (Date.now() >= deadline) refuse("MATERIALIZE_FAILED", `${marker} was not released`);
    // The child is synchronous here; Atomics.wait is the one portable sleep on the main thread.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

function main() {
  verifyBoundDirectory();
  const lock = acquireLock();
  try {
    hookPause("bound");
    enter("profiles");
    enter(PROFILE);
    syncTree(join(fixtureRoot, "factory-console"), PROFILE, new Set(), new Set([SIGNIN_ENTRY]));
    enter(SIGNIN);
    const fixtureText = readFileSync(join(fixtureRoot, "factory-console-signin", GENERATED), "utf8");
    syncTree(join(fixtureRoot, "factory-console-signin"), SIGNIN, new Set([GENERATED]));
    // Recheck after the copy: a path change during it is refused instead of written through.
    verifyBoundDirectory();
    syncGeneratedPackage(join(SIGNIN, GENERATED), fixtureText, pin);
  } finally {
    releaseLock(lock.fd, lock.owner);
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Refusal ? error.message : `MATERIALIZE_FAILED: ${describe(error)}`}\n`);
  process.exitCode = 1;
}
