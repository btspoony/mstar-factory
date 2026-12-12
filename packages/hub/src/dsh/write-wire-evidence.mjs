#!/usr/bin/env node
/**
 * Writes `wire-evidence/sdk-<pin>.json` from one Phase 0 evidence directory: the SDK wire shape, the
 * completion bodies the mock recorded, and the pin the run proved. Nothing here is hand-edited, so a
 * re-pin regenerates the tracked evidence instead of re-keying it.
 *
 *   node src/dsh/write-wire-evidence.mjs <phase0 evidence dir>
 */
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const evidenceDir = process.argv[2];
if (evidenceDir === undefined) {
  console.error("usage: node src/dsh/write-wire-evidence.mjs <phase0 evidence dir>");
  process.exit(2);
}
const shape = JSON.parse(readFileSync(join(evidenceDir, "sdk-wire-shape.json"), "utf8"));
const { dsh } = JSON.parse(readFileSync(new URL("../release-lock.json", import.meta.url), "utf8"));
if (shape.pin !== dsh) {
  console.error(`write-wire-evidence: the run proved ${shape.pin}, the lock ships ${dsh}; not writing`);
  process.exit(1);
}
const requests = {};
const transcript = readFileSync(join(evidenceDir, "smoke-requests.jsonl"), "utf8").trim();
for (const line of transcript.length === 0 ? [] : transcript.split("\n")) {
  const { episode, body } = JSON.parse(line);
  const request = JSON.parse(body);
  const list = (requests[episode] ??= []);
  list.push({ model: request.model, tools: request.tools ?? [], stream: request.stream });
}
const directory = fileURLToPath(new URL("./wire-evidence/", import.meta.url));
const target = join(directory, `sdk-${shape.pin}.json`);
writeFileSync(target, `${JSON.stringify({ ...shape, requests }, null, 2)}\n`);
// The tracked SDK evidence answers one pin: an earlier file beside it is stale, never a second pin.
for (const name of readdirSync(directory)) {
  if (/^sdk-.*\.json$/.test(name) && join(directory, name) !== target) {
    rmSync(join(directory, name));
    console.log(`write-wire-evidence: removed stale ${name}`);
  }
}
console.log(`write-wire-evidence: ${target}`);
