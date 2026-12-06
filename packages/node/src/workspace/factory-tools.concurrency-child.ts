/**
 * Test-only process entry for `factory-tools.concurrency.test.ts`: performs one real
 * `escalate_to_human` in its own OS process and prints the envelope, so same-key claim contention
 * is exercised across processes rather than within one.
 */
import { openFactoryNotepad } from "./factory-notepad.ts";
import { resolveFactoryRuntimeContext } from "./factory-runtime-context.ts";
import { escalateToHuman } from "./factory-tools.ts";

const [stateDir, factoryId, requestId, reasonCode] = process.argv.slice(2);
if (
  stateDir === undefined ||
  factoryId === undefined ||
  requestId === undefined ||
  reasonCode === undefined
) {
  process.stderr.write("usage: concurrency-child <stateDir> <factoryId> <requestId> <reasonCode>\n");
  process.exit(2);
}

const resolved = resolveFactoryRuntimeContext({ stateDir, factoryId });
if (!resolved.ok) {
  process.stderr.write(`${resolved.error.code}: ${resolved.error.message}\n`);
  process.exit(2);
}

const owner = openFactoryNotepad(resolved.value);
try {
  process.stdout.write(JSON.stringify(escalateToHuman(owner, { requestId, reasonCode })));
} finally {
  owner.close();
}
