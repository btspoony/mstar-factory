#!/usr/bin/env node
/**
 * Writes the shipped query-only plugin's `engines.dsh` from the release lock, so a re-pin is one
 * edit and the manifest carries no second handwriting of the version. The native probe and
 * `pin.test.ts` read the generated manifest against the same lock.
 *
 *   node src/dsh/sync-plugin-engine.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const lockPath = fileURLToPath(new URL("../release-lock.json", import.meta.url));
const manifestPath = fileURLToPath(
  new URL("./profiles/factory-official-plugin/package.json", import.meta.url),
);
const { dsh } = JSON.parse(readFileSync(lockPath, "utf8"));
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
manifest.engines = { ...manifest.engines, dsh };
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`sync-plugin-engine: ${manifestPath} engines.dsh = ${dsh}`);
