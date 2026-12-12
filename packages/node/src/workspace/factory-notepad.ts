import { closeSync, constants, lstatSync, openSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { FactoryId } from "../domain/index.ts";
import type { FactoryRuntimeContext } from "./factory-runtime-context.ts";
import { ensureAlarmLogSchema } from "./alarm-log.ts";
import { openFactoryNotepadDb, type FactoryNotepadDb } from "./intent-log.ts";
import type { StoreOpener } from "./store-contract.ts";

/**
 * The one handle this process holds for a factory's `notepad.sqlite`. It is single-use after
 * `close()`: reading `db` refuses, and a later open is a new owner over the same file.
 */
export interface FactoryNotepadOwner {
  readonly factoryId: FactoryId;
  readonly factoryDir: string;
  /** The owner's only handle; reading it after `close()` throws. */
  readonly db: FactoryNotepadDb;
  readonly closed: boolean;
  /** Idempotent; drops the process registration before the handle closes. */
  close(): void;
}

/** Keyed by canonical factory root: one owner per process and factory. */
const owners = new Map<string, FactoryNotepadOwner>();

/**
 * `notepad.sqlite` must be a regular file inside this factory root. The owner creates it itself with
 * `O_EXCL | O_NOFOLLOW`, so a symlink cannot redirect one factory's notepad into another's, and an
 * existing file must not be a symlink or resolve elsewhere.
 */
function prepareNotepadFile(factoryDir: string): string {
  const path = join(factoryDir, "notepad.sqlite");
  try {
    closeSync(
      openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_RDWR, 0o600),
    );
    return path;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
  }
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(
      "FACTORY_NOTEPAD_UNSAFE: notepad.sqlite must be a regular file inside the factory root",
    );
  }
  // shortcut: a same-user swap between this check and the SQLite open is not re-checked; upgrade if
  // the factory directory stops being owner-only (0700).
  if (realpathSync(path) !== path) {
    throw new Error("FACTORY_NOTEPAD_UNSAFE: notepad.sqlite is not its canonical path");
  }
  return path;
}

/**
 * Returns this process's owner for the factory, opening `notepad.sqlite` only on the first call.
 * The context must come from `resolveFactoryRuntimeContext` or `readFactoryRuntimeContextFromEnv`;
 * no other module may open the file, so open/close lifetime has exactly one authority.
 */
export function openFactoryNotepad(
  context: FactoryRuntimeContext,
  open: StoreOpener,
): FactoryNotepadOwner {
  const existing = owners.get(context.factoryDir);
  if (existing !== undefined) return existing;

  // The file guard runs before the opener; the opener itself still takes the factory root.
  prepareNotepadFile(context.factoryDir);
  const db = openFactoryNotepadDb(context.factoryDir, open);
  try {
    // Every process that holds the owner sees the alarm table beside the intent log.
    ensureAlarmLogSchema(db);
  } catch (cause) {
    db.close();
    throw cause;
  }
  let closed = false;
  const owner: FactoryNotepadOwner = {
    factoryId: context.factoryId,
    factoryDir: context.factoryDir,
    get db(): FactoryNotepadDb {
      if (closed) throw new Error("FACTORY_NOTEPAD_CLOSED: the factory notepad owner is closed");
      return db;
    },
    get closed(): boolean {
      return closed;
    },
    close(): void {
      if (closed) return;
      // New work is refused from here on, even while the handle is still closing.
      closed = true;
      owners.delete(context.factoryDir);
      db.close();
    },
  };
  owners.set(context.factoryDir, owner);
  return owner;
}
