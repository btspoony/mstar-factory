/**
 * Test-only process entry for the notepad migration barrier: opens one factory's notepad and, at the
 * moment its upgrade is about to take the writer lock, injects a rival opener that commits the
 * pre-claim -> current migration and releases the legacy pending claim. The real opener then
 * re-reads the schema under the lock, so the test can prove a second opener adds no claim of its own.
 */
import { DatabaseSync } from "node:sqlite";
import { openFactoryNotepadDb } from "../../src/workspace/intent-log.ts";
import { openStore } from "../../src/workspace/store-runtime.ts";

const [factoryDir] = process.argv.slice(2);
if (factoryDir === undefined) {
  process.stderr.write("usage: intent-migration-child <factoryDir>\n");
  process.exit(2);
}

const originalExec = DatabaseSync.prototype.exec;
let injected = false;
DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string): void {
  if (!injected && sql.trim() === "BEGIN IMMEDIATE") {
    injected = true;
    // Between this opener's outer probe and its lock check, another opener finishes the migration.
    // Its backfill is then released, simulating a migrated owner that gave the claim back.
    const rival = openFactoryNotepadDb(factoryDir, openStore);
    rival.connection
      .prepare(
        `UPDATE factory_intent_log SET claim_token = NULL, claim_expires_at = NULL
         WHERE intent_id = 'legacy-intent'`,
      )
      .run();
    rival.close();
  }
  originalExec.call(this, sql);
};

const db = openFactoryNotepadDb(factoryDir, openStore);
db.close();
process.stdout.write("opened\n");
