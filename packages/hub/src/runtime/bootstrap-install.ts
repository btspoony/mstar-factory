/**
 * `bin/hub`'s install step: runs under the temporary interpreter of the archive the launcher already
 * verified, and streams that same archive through the one owned installer, so the fixed-port lease,
 * safe extraction, validation and atomic publication are the code `hub runtime install` uses.
 * Prints only named failures and the residue a completed install leaves for an operator; the
 * launcher then execs the published runtime and the CLI reports it.
 */
import { createReadStream } from "node:fs";
import { redact } from "../dsh/redact.ts";
import { installNodeRuntime } from "../node-runtime.ts";

const USAGE = "usage: bootstrap-install.ts <state dir> <archive> <sha256> <platform> <arch>";

function line(text: string): void {
  process.stderr.write(`${redact(`hub: ${text}`)}\n`);
}

const [stateDir, archive, expectedSha256, platform, arch] = process.argv.slice(2);
if (
  stateDir === undefined ||
  archive === undefined ||
  expectedSha256 === undefined ||
  platform === undefined ||
  arch === undefined
) {
  line(`NODE_RUNTIME_FAILED: ${USAGE}`);
  process.exitCode = 2;
} else {
  const result = await installNodeRuntime({
    stateDir,
    platform: platform as NodeJS.Platform,
    arch,
    expectedSha256,
    fetchArchive: async () => createReadStream(archive),
  });
  if (result.ok) {
    for (const path of result.cleanup ?? []) line(`cleanup: ${path}`);
    for (const path of result.recovery ?? []) line(`recovery: ${path}`);
  } else {
    line(result.message);
    for (const path of result.cleanup ?? []) line(`cleanup: ${path}`);
    for (const path of result.recovery ?? []) line(`recovery: ${path}`);
    process.exitCode = 1;
  }
}
