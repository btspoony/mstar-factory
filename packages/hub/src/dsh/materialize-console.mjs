#!/usr/bin/env node
/**
 * Materializes the console profile into this process's cwd. The guard spawns it with cwd bound to
 * the approved directory, so every path below is relative to that directory inode: no pathname the
 * guard resolved is resolved again here, and a rename of the pathname cannot move these writes.
 *
 *   node materialize-console.mjs <fixture root> <pinned dsh version> <device> <inode> <approved path>
 *        (with MSTAR_MATERIALIZE_OWNER set to this run's owner token)
 *
 * Exit 0 on success; otherwise one `<CODE>: <detail>` line on stderr.
 */
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";

const [fixtureRoot, pin, device, inode, approvedPath] = process.argv.slice(2);
/**
 * This run's owner token. The parent generates it, the lock and the run temp directory carry it, and
 * the parent removes them after the join only when they still match it.
 */
const OWNER = process.env.MSTAR_MATERIALIZE_OWNER;
/**
 * Test-only rendezvous. Only with NODE_ENV=test and MSTAR_MATERIALIZE_HOOK set does the child pause
 * after binding the approved directory and before the fixture copy, so a test can move that
 * directory aside and install a replacement at the approved pathname. The guard never passes either
 * value, so production cannot reach this path.
 */
const HOOK = process.env.NODE_ENV === "test" ? process.env.MSTAR_MATERIALIZE_HOOK : undefined;
/** Test-only fault seam, gated exactly like HOOK: a bound-directory close that refuses instead of closing. */
const SEAM = process.env.NODE_ENV === "test" ? process.env.MSTAR_MATERIALIZE_SEAM : undefined;
/** A paused child is a deadlock if the test dies: it refuses instead of waiting forever. */
const HOOK_LIMIT_MS = 10_000;
// A hooked child ignores SIGTERM, so a cancellation test observes the supervisor's SIGKILL join
// instead of a lucky signal death. Production never has a hook and this handler never installs.
if (HOOK !== undefined) process.on("SIGTERM", () => undefined);
const LOCK = ".guard-materialize.lock";
/**
 * The run-owned temp directory for atomic writes. Its name carries the owner token, so only this
 * run can claim it; the `.owner` witness inside it is what lets the parent prove the directory is
 * this run's rather than deleting a same-named entry it never created.
 */
const TEMP = `.guard-materialize.tmp-${OWNER ?? "unowned"}`;
const TEMP_OWNER = ".owner";
const PROFILE = join("profiles", "factory-console");
/** The signin tree lives inside the profile tree but comes from its own fixture. */
const SIGNIN_ENTRY = "signin";
const SIGNIN = join(PROFILE, SIGNIN_ENTRY);
/** The generated file is the fixture's, with the pinned engine version in it. */
const GENERATED = "package.json";

/**
 * Factory-owned signin files this release replaces, keyed by their path inside the fixture. A
 * destination whose bytes are one of these exact predecessors is upgraded in place; every other
 * difference still refuses, so an unrelated entry is never overwritten.
 */
const SIGNIN_SUPERSEDED = new Map([
  ["index.js", new Set(["65bd101ca0857c90df73a82eb5c894af33dc572db9ce39d47eb8a2d14b16024e"])],
]);

/**
 * Package documents of earlier factory releases: the fixture bytes each release copied and the
 * pinned form its own pin wrote. The pins are literals, so a later re-pin never re-renders an old
 * home's document into a shape that release never wrote.
 */
const SUPERSEDED_FIXTURES = [
  {
    fixture: {
      name: "@mstar-factory/dsh-console-signin",
      version: "0.0.0",
      private: true,
      type: "module",
      main: "index.js",
      engines: { dsh: "${DSH_PIN.version}" },
    },
    pins: ["0.2.3-alpha.3"],
  },
  {
    // The package this release ships: a re-pin leaves a 0.1.0 home with the old pin literal.
    fixture: {
      name: "@mstar-factory/dsh-console-signin",
      version: "0.1.0",
      private: true,
      type: "module",
      main: "index.js",
      engines: { dsh: "${DSH_PIN.version}" },
    },
    pins: ["0.2.3-alpha.3"],
  },
];

/** Exact bytes identify a predecessor; a digest is not a path or a mode, only content. */
function digest(content) {
  return createHash("sha256").update(content).digest("hex");
}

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

/**
 * Every cleanup this child owns is attempted independently and its failure is recorded, never
 * thrown: the primary refusal or write cause is the first stderr line, and these lines follow it.
 * The parent parses them into `TargetInvalidError.cleanup`.
 */
const cleanupFailures = [];

function attemptCleanup(label, action) {
  try {
    action();
  } catch (error) {
    cleanupFailures.push(`${label}: ${describe(error)}`);
  }
}

/** Opens one path without following a final symlink; POSIX flags, where a platform omits them the caller's checks hold. */
const NOFOLLOW_READ = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);

/** The verified cwd descriptor: a refused close is a recorded cleanup, never a replacement refusal. */
function closeVerified(fd) {
  if (SEAM === "close-cwd") throw Object.assign(new Error("the bound-directory close was refused"), { code: "EIO" });
  closeSync(fd);
}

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
    // A close failure is a secondary diagnostic: the refusal above stays the primary line.
    if (fd !== undefined) attemptCleanup("close .", () => closeVerified(fd));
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

/**
 * Writes through a sibling temp in this run's temp directory, so a reader never sees a half-written
 * file and no other run's temp name is touched; only this run's temp entry is removed.
 */
function writeAtomic(path, content) {
  const temp = join(TEMP, basename(path));
  let created = false;
  try {
    const fd = openSync(temp, "wx");
    created = true;
    try {
      writeFileSync(fd, content);
    } finally {
      // A failed close is cleanup evidence: it never replaces the write or rename cause.
      attemptCleanup(`close ${temp}`, () => closeSync(fd));
    }
    renameSync(temp, path);
    // The rename consumed the temp; whatever appears at that name next belongs to another writer.
    created = false;
  } finally {
    if (created) attemptCleanup(`remove ${temp}`, () => rmSync(temp, { force: true }));
  }
}

/** Creates this run's temp directory and its ownership witness; a foreign entry is never adopted or removed. */
function enterTemp(owner) {
  try {
    mkdirSync(TEMP);
  } catch (error) {
    if (error !== null && typeof error === "object" && error.code === "EEXIST") {
      refuse("HOME_BUSY", `${TEMP} already exists`);
    }
    refuse("MATERIALIZE_FAILED", `cannot create ${TEMP} (${describe(error)})`);
  }
  try {
    // `wx` and the name alone are not ownership evidence: this witness is what the parent reads
    // after the join, and it is created exclusively so no planted link can redirect the write.
    writeFileSync(join(TEMP, TEMP_OWNER), owner, { flag: "wx", mode: 0o600 });
  } catch (error) {
    // This call did create the directory, so removing it here is authorized; a failed rollback is
    // reported beside the witness cause, never in place of it.
    attemptCleanup(`remove ${TEMP}`, () => rmSync(TEMP, { recursive: true, force: true }));
    refuse("MATERIALIZE_FAILED", `cannot witness ${TEMP} (${describe(error)})`);
  }
}

/**
 * Takes the home's one materialization lock with this run's token already in it: the token is written
 * under a staging name and hard-linked into the lock name, so a kill can never leave an ownerless
 * lock that no later run can prove it may remove.
 */
function acquireLock(owner) {
  const staged = `${LOCK}.${owner}`;
  // Only a staging name this call created may be removed: an occupied one belongs to someone else.
  let created = false;
  try {
    try {
      writeFileSync(staged, owner, { flag: "wx", mode: 0o600 });
      created = true;
    } catch (error) {
      if (error !== null && typeof error === "object" && error.code === "EEXIST") {
        refuse("HOME_BUSY", `${staged} already exists`);
      }
      refuse("MATERIALIZE_FAILED", `cannot create ${staged} (${describe(error)})`);
    }
    try {
      linkSync(staged, LOCK);
    } catch (error) {
      if (error !== null && typeof error === "object" && error.code === "EEXIST") {
        refuse("HOME_BUSY", `${LOCK} is held by another materialization`);
      }
      refuse("MATERIALIZE_FAILED", `cannot create ${LOCK} (${describe(error)})`);
    }
  } finally {
    // The hard link keeps the record at the lock name; this run's staging name goes on every exit.
    // A failed removal is a secondary diagnostic: it never replaces the refusal it accompanies.
    if (created) attemptCleanup(`remove ${staged}`, () => rmSync(staged, { force: true }));
  }
}

/** A lock record is one short line (the owner token); anything longer is not this run's record. */
const LOCK_BYTES = 256;

/**
 * Reads the lock record without following a final symlink and without blocking on a non-regular
 * entry: a FIFO, a link, a directory or an oversized file yields no owner. An absent entry is
 * already released; any other read failure is thrown so the caller records it as cleanup evidence.
 */
function lockOwner() {
  let fd;
  try {
    fd = openSync(LOCK, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) return undefined;
    const buffer = Buffer.alloc(LOCK_BYTES + 1);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    if (read <= 0 || read > LOCK_BYTES) return undefined;
    return buffer.subarray(0, read).toString("utf8");
  } catch (error) {
    // Absent means already released; every other refusal is a diagnostic, never a silent release.
    if (error !== null && typeof error === "object" && (error.code === "ENOENT" || error.code === "ENOTDIR")) return undefined;
    throw error;
  } finally {
    // A failed close is secondary: it is recorded and can never replace the read cause above.
    if (fd !== undefined) attemptCleanup(`close ${LOCK}`, () => closeSync(fd));
  }
}

/** Removes this run's lock and only this run's: a lock someone else wrote is left in place. */
function releaseLock(owner) {
  if (lockOwner() !== owner) return;
  try {
    unlinkSync(LOCK);
  } catch (error) {
    // Already gone is the intended end state; anything else is a cleanup failure the caller reports.
    if (error !== null && typeof error === "object" && error.code === "ENOENT") return;
    throw error;
  }
}

/**
 * Idempotent fixture decision: absent entries are created, identical ones are left alone, an entry
 * whose bytes are an exact listed predecessor is upgraded, and any other differing or unrelated
 * entry is refused instead of overwritten or deleted. It only reads and refuses; `applyPlan` is
 * what writes, so a refusal anywhere in the tree can never leave a partial upgrade behind.
 */
function planTree(source, destination, skip = new Set(), owned = new Set(), superseded = new Map(), prefix = "") {
  const entries = readdirSync(source, { withFileTypes: true });
  const expected = new Set([...entries.map((entry) => entry.name), ...owned]);
  const found = kind(destination);
  if (found === "link") refuse("PROFILE_DESTINATION_OUTSIDE_HOME", `${destination} is a symbolic link`);
  if (found !== "absent" && found !== "dir") {
    refuse("PROFILE_DESTINATION_CONFLICT", `${destination} already exists and is not a directory`);
  }
  const plan = { directories: found === "absent" ? [destination] : [], files: [] };
  for (const entry of entries) {
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      const child = planTree(from, to, skip, owned, superseded, relative);
      plan.directories.push(...child.directories);
      plan.files.push(...child.files);
      continue;
    }
    if (!entry.isFile()) refuse("PROFILE_DESTINATION_CONFLICT", `${to} would come from a non-file fixture entry`);
    if (skip.has(entry.name)) continue;
    const wanted = readFileSync(from);
    const current = kind(to);
    if (current === "absent") {
      plan.files.push({ path: to, content: wanted });
      continue;
    }
    if (current !== "file") refuse("PROFILE_DESTINATION_CONFLICT", `${to} already exists and is not a file`);
    const present = readFileSync(to);
    if (present.equals(wanted)) continue;
    const known = superseded.get(relative);
    if (known === undefined || !known.has(digest(present))) {
      refuse("PROFILE_DESTINATION_CONFLICT", `${to} already exists with different content`);
    }
    plan.files.push({ path: to, content: wanted });
  }
  // Only a destination that already existed can carry an entry the fixture does not own.
  if (found === "dir") {
    for (const name of readdirSync(destination)) {
      if (!expected.has(name)) refuse("PROFILE_DESTINATION_CONFLICT", `${join(destination, name)} is not part of the fixture`);
    }
  }
  return plan;
}

/** Creates the planned directories, then writes the planned files; nothing else is touched. */
function applyPlan(plan) {
  for (const directory of plan.directories) enter(directory);
  for (const file of plan.files) writeAtomic(file.path, file.content);
}

/** The fixture document with the pinned engine version in it. */
function pinnedDocument(fixture, version) {
  const document = typeof fixture === "string" ? JSON.parse(fixture) : { ...fixture };
  document.engines = { ...document.engines, dsh: version };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** Every package document an earlier release could leave behind, by exact bytes. */
const SUPERSEDED_PACKAGES = new Set(
  SUPERSEDED_FIXTURES.flatMap(({ fixture, pins }) => [
    // The fixture copy an interrupted run can leave before the pin is written.
    pinnedDocument(fixture, "${DSH_PIN.version}"),
    ...pins.map((pin) => pinnedDocument(fixture, pin)),
  ]),
);

/**
 * The generated file's decision, taken before any write: absent means create, identical means keep,
 * a raw or pinned predecessor form means upgrade, anything else is refused.
 */
function planGeneratedPackage(path, fixtureText, version) {
  const wanted = pinnedDocument(fixtureText, version);
  const found = kind(path);
  if (found === "absent") return wanted;
  if (found !== "file") refuse("PROFILE_DESTINATION_CONFLICT", `${path} already exists and is not a file`);
  const current = readFileSync(path, "utf8");
  if (current === wanted) return undefined;
  // A previous run may have copied the fixture and stopped before the pin was written.
  if (current === fixtureText || SUPERSEDED_PACKAGES.has(current)) return wanted;
  refuse("PROFILE_DESTINATION_CONFLICT", `${path} already exists with different content`);
}

/** Signals one test hook point and blocks until the test releases it; a no-op outside NODE_ENV=test. */
function hookPause(point) {
  if (HOOK === undefined) return;
  const marker = join(HOOK, point);
  // A sibling temp plus rename, so a reader never sees a half-written pid at the hook point.
  const temp = `${marker}.${String(process.pid)}`;
  writeFileSync(temp, String(process.pid));
  renameSync(temp, marker);
  const resume = join(HOOK, `${point}.resume`);
  const deadline = Date.now() + HOOK_LIMIT_MS;
  while (!existsSync(resume)) {
    if (Date.now() >= deadline) refuse("MATERIALIZE_FAILED", `${marker} was not released`);
    // The child is synchronous here; Atomics.wait is the one portable sleep on the main thread.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

function main(owner) {
  verifyBoundDirectory();
  // The lock is taken before the temp directory exists, so a busy home creates no artifact at all.
  acquireLock(owner);
  let tempOwned = false;
  try {
    enterTemp(owner);
    tempOwned = true;
    hookPause("bound");
    enter("profiles");
    // Every decision, including every predecessor match, is taken before the first write, so a
    // refusal can never leave a half-upgraded home behind.
    const profilePlan = planTree(join(fixtureRoot, "factory-console"), PROFILE, new Set(), new Set([SIGNIN_ENTRY]));
    const fixtureText = readFileSync(join(fixtureRoot, "factory-console-signin", GENERATED), "utf8");
    const signinPlan = planTree(join(fixtureRoot, "factory-console-signin"), SIGNIN, new Set([GENERATED]), new Set(), SIGNIN_SUPERSEDED);
    const generated = planGeneratedPackage(join(SIGNIN, GENERATED), fixtureText, pin);
    applyPlan(profilePlan);
    applyPlan(signinPlan);
    // Recheck after the copy: a path change during it is refused instead of written through. The
    // copy itself followed the bound inode, so a replaced approved name never receives a write.
    verifyBoundDirectory();
    if (generated !== undefined) writeAtomic(join(SIGNIN, GENERATED), generated);
  } finally {
    // Only a directory this run created is removed; a refused `enterTemp` leaves the foreign one
    // alone. Temp removal and lock release are independent, so one failure cannot skip the other.
    if (tempOwned) attemptCleanup(`remove ${TEMP}`, () => rmSync(TEMP, { recursive: true, force: true }));
    attemptCleanup(`release ${LOCK}`, () => releaseLock(owner));
  }
}

let failure;
try {
  if (OWNER === undefined || OWNER === "") refuse("MATERIALIZE_FAILED", "MSTAR_MATERIALIZE_OWNER is required");
  main(OWNER);
  // A cleanup failure with no primary refusal is still a named materializer failure.
  if (cleanupFailures.length > 0) failure = "MATERIALIZE_FAILED: cleanup incomplete";
} catch (error) {
  failure = error instanceof Refusal ? error.message : `MATERIALIZE_FAILED: ${describe(error)}`;
}
if (failure !== undefined || cleanupFailures.length > 0) {
  // The primary line first, then one line per owned cleanup that could not finish.
  process.stderr.write(`${failure ?? "MATERIALIZE_FAILED: cleanup incomplete"}\n`);
  for (const cleanupFailure of cleanupFailures) process.stderr.write(`MATERIALIZE_CLEANUP: ${cleanupFailure}\n`);
  process.exitCode = 1;
}
