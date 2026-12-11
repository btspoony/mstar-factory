import { randomBytes } from "node:crypto";
import { lstat, open, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** The one lease that makes a state directory's control metadata single-writer. */
export const CONTROL_LOCK = "hub.control.lock";
/** The published files a native coordinator reads beside the token. */
export const HUB_PID_FILE = "hub.pid";
export const HUB_PORT_FILE = "hub.port";

/** One acquired control lease; only its own token may remove the lock file. */
export interface ControlLease {
  readonly pid: number;
  readonly token: string;
  release(): Promise<void>;
}

interface RecordedOwner {
  readonly pid: number;
  readonly token: string;
  readonly dev: number;
  readonly ino: number;
}

function causeOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function busy(path: string, detail: string): Error {
  return new Error(`HUB_METADATA_BUSY: ${path}: ${detail}`);
}

/**
 * The recorded owner and the inode it was read from; `undefined` when the file is gone. An unreadable
 * or malformed record is not proof of a dead owner, so it refuses instead of guessing.
 */
async function readOwner(path: string): Promise<RecordedOwner | undefined> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch (error) {
    if (codeOf(error) === "ENOENT") return undefined;
    throw busy(path, causeOf(error));
  }
  try {
    const entry = await handle.stat();
    const buffer = Buffer.alloc(entry.size);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    let parsed: unknown;
    try {
      parsed = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
    } catch {
      throw busy(path, "cannot be read; confirm no Hub is running before removing it");
    }
    const record = parsed as { readonly pid?: unknown; readonly token?: unknown } | null;
    const pid = record?.pid;
    const token = record?.token;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || typeof token !== "string" || token === "") {
      throw busy(path, "cannot be read; confirm no Hub is running before removing it");
    }
    return { pid, token, dev: entry.dev, ino: entry.ino };
  } finally {
    await handle.close();
  }
}

/** POSIX `kill(pid, 0)`: only `ESRCH` proves the process is gone; any other refusal means it is alive. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return codeOf(error) !== "ESRCH";
  }
}

async function releaseControlLease(path: string, token: string): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (codeOf(error) === "ENOENT") return;
    throw error;
  }
  let recorded: unknown;
  try {
    recorded = JSON.parse(raw);
  } catch {
    // Not this lease's record: a file another writer left is never removed on a guess.
    return;
  }
  if ((recorded as { readonly token?: unknown } | null)?.token !== token) return;
  await unlink(path);
}

/**
 * Takes the one control lease for `dir`. A live foreign owner refuses with `HUB_METADATA_BUSY`; a
 * stale one is reclaimed only after its pid is proven dead and the file is still the inode that was
 * read, so a replacement between the check and the removal is never deleted.
 */
export async function acquireControlLease(dir: string, pid: number): Promise<ControlLease> {
  const path = join(dir, CONTROL_LOCK);
  const token = randomBytes(16).toString("hex");
  // Two rounds: one recovery attempt when the stale file vanished under the check.
  for (let round = 0; round < 2; round += 1) {
    try {
      await writeFile(path, `${JSON.stringify({ pid, token })}\n`, { mode: 0o600, flag: "wx" });
      return { pid, token, release: () => releaseControlLease(path, token) };
    } catch (error) {
      if (codeOf(error) !== "EEXIST") {
        throw new Error(`HUB_METADATA_UNWRITABLE: ${path}: ${causeOf(error)}`);
      }
    }
    const owner = await readOwner(path);
    if (owner === undefined) continue;
    if (alive(owner.pid)) throw busy(path, `held by live pid ${owner.pid}`);
    let entry;
    try {
      entry = await lstat(path);
    } catch (error) {
      if (codeOf(error) === "ENOENT") continue;
      throw busy(path, causeOf(error));
    }
    if (entry.dev !== owner.dev || entry.ino !== owner.ino) {
      throw busy(path, "changed while its stale owner was checked");
    }
    await unlink(path);
  }
  throw busy(path, "is held by another Hub");
}

/**
 * One control file through a staged rename: `0600` is set on the staging file before a byte lands, so
 * a reader sees the previous file or the new one, and a mid-write failure removes the staging path.
 */
async function writeControlFile(dir: string, name: string, text: string): Promise<void> {
  const staging = join(dir, `${name}.new-${process.pid}`);
  // This pid's own residue from an interrupted start; no other writer's file is touched.
  await rm(staging, { force: true });
  try {
    await writeFile(staging, text, { mode: 0o600, flag: "wx" });
    await rename(staging, join(dir, name));
  } catch (cause) {
    try {
      await rm(staging, { force: true });
    } catch {
      // The write failure is the one the caller reports.
    }
    throw cause;
  }
}

/** Publishes both control files: the port first, so a pid never names a Hub whose port is unreadable. */
export async function publishControlFiles(dir: string, pid: number, port: number): Promise<void> {
  await writeControlFile(dir, HUB_PORT_FILE, `${port}\n`);
  try {
    await writeControlFile(dir, HUB_PID_FILE, `${pid}\n`);
  } catch (cause) {
    await removeOwnedMetadata(dir, pid, port);
    throw cause;
  }
}

/** Removes one published file only while it still holds `expected`. */
async function removeIfMatches(path: string, expected: string): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (codeOf(error) === "ENOENT") return;
    throw error;
  }
  if (raw.trim() === expected) await unlink(path);
}

/** Removes `hub.pid`/`hub.port` only while they still describe this server, never a newer one's pair. */
export async function removeOwnedMetadata(dir: string, pid: number, port: number): Promise<void> {
  await removeIfMatches(join(dir, HUB_PID_FILE), String(pid));
  await removeIfMatches(join(dir, HUB_PORT_FILE), String(port));
}
