import type { FactoryId } from "../domain/index.ts";
import type { FactoryRuntimeContext } from "./factory-runtime-context.ts";
import { openFactoryNotepadDb, type FactoryNotepadDb } from "./intent-log.ts";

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
 * Returns this process's owner for the factory, opening `notepad.sqlite` only on the first call.
 * The context must come from `resolveFactoryRuntimeContext` or `readFactoryRuntimeContextFromEnv`;
 * no other module may open the file, so open/close lifetime has exactly one authority.
 */
export function openFactoryNotepad(context: FactoryRuntimeContext): FactoryNotepadOwner {
  const existing = owners.get(context.factoryDir);
  if (existing !== undefined) return existing;

  const db = openFactoryNotepadDb(context.factoryDir);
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
