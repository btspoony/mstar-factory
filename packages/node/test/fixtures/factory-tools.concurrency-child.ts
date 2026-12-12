/**
 * Test-only process entry for `factory-tools.concurrency.test.ts`: performs one real
 * `escalate_to_human` in its own OS process and prints the envelope, so same-key claim contention
 * is exercised across processes rather than within one.
 *
 * Its first settlement wait announces `observed-pending` on stderr. That wait only happens after
 * the process read a live pending claim, so the test can hold the winner back until the duplicate
 * has genuinely observed the pending row.
 */
import { openFactoryNotepad } from "../../src/workspace/factory-notepad.ts";
import { resolveFactoryRuntimeContext } from "../../src/workspace/factory-runtime-context.ts";
import { escalateToHuman, type EscalationClock } from "../../src/workspace/factory-tools.ts";
import { openStore } from "../../src/workspace/store-runtime.ts";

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

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
let announced = false;
const clock: EscalationClock = {
  now: Date.now,
  sleep: (ms) => {
    if (!announced) {
      announced = true;
      process.stderr.write("observed-pending\n");
    }
    Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
  },
};

const owner = openFactoryNotepad(resolved.value, openStore);
try {
  process.stdout.write(JSON.stringify(escalateToHuman(owner, { requestId, reasonCode }, clock)));
} finally {
  owner.close();
}
