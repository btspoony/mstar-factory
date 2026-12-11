import { redact } from "../dsh/redact.ts";
import { installNodeRuntime, type ArchiveFetch, type NodeRuntimeResult } from "../node-runtime.ts";
import { resolveStateDir } from "../state-dir.ts";
import { defaultFetch, openArchiveStream } from "./node-archive.ts";

export type Output = (text: string) => void;

const USAGE = [
  "usage: hub runtime install [--json]",
  "",
  "Installs the exact Node build the Hub runs into <MSTAR_HUB_STATE_DIR>/runtime/node.",
  "  --json   one JSON object instead of the human summary",
].join("\n");

/** The seams a test uses to feed a local archive and a temporary state directory. */
export interface RuntimeInstallSeams {
  readonly install?: typeof installNodeRuntime;
  readonly fetchArchive?: ArchiveFetch;
  /** Tests only: the digest of a local fixture archive, matching the installer's own seam. */
  readonly expectedSha256?: string;
  /** Tests only: a fixed target so the fixture archive is host-independent. */
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly env?: NodeJS.ProcessEnv;
}

function usage(out: Output, message: string): number {
  out(`${message}\n${USAGE}\n`);
  return 2;
}

function failure(
  out: Output,
  json: boolean,
  code: string,
  message: string,
  cleanup?: readonly string[],
  recovery?: readonly string[],
): number {
  const details: Record<string, unknown> = {};
  if (cleanup !== undefined && cleanup.length > 0) details.cleanup = cleanup;
  if (recovery !== undefined && recovery.length > 0) details.recovery = recovery;
  if (json) {
    out(`${JSON.stringify({ error: { code, message, details } })}\n`);
    return 1;
  }
  const lines = [
    message,
    ...(cleanup ?? []).map((path) => `cleanup: ${path}`),
    ...(recovery ?? []).map((path) => `recovery: ${path}`),
  ];
  out(`${redact(lines.join("\n"))}\n`);
  return 1;
}

/**
 * `hub runtime install` — installs, verifies and publishes the one exact Node build the Hub runs.
 * Output is the owned runtime identity only: no PATH lookup and no ambient interpreter is probed.
 * `0` on success, `1` for a refusal, `2` for a usage error.
 */
export async function runtimeInstallCommand(
  argv: readonly string[],
  out: Output,
  seams: RuntimeInstallSeams = {},
): Promise<number> {
  const env = seams.env ?? process.env;
  if (argv.length === 1 && argv[0] === "--help") {
    out(`${USAGE}\n`);
    return 0;
  }
  let json = false;
  for (const arg of argv) {
    if (arg === "--json" && !json) {
      json = true;
      continue;
    }
    // The argument is never echoed: usage output commonly lands in shared logs.
    return usage(out, "error: unexpected argument; see the usage below");
  }

  const stateDir = resolveStateDir(env.MSTAR_HUB_STATE_DIR);
  if (!stateDir.ok) return failure(out, json, stateDir.code, stateDir.message);

  let result: NodeRuntimeResult;
  try {
    result = await (seams.install ?? installNodeRuntime)({
      stateDir: stateDir.dir,
      fetchArchive: seams.fetchArchive ?? defaultFetch,
      openArchive: openArchiveStream,
      ...(seams.expectedSha256 === undefined ? {} : { expectedSha256: seams.expectedSha256 }),
      ...(seams.platform === undefined ? {} : { platform: seams.platform }),
      ...(seams.arch === undefined ? {} : { arch: seams.arch }),
    });
  } catch (error) {
    return failure(out, json, "NODE_RUNTIME_FAILED", error instanceof Error ? error.message : String(error));
  }
  if (!result.ok) return failure(out, json, result.code, result.message, result.cleanup, result.recovery);

  const { runtime } = result;
  if (json) {
    out(
      `${JSON.stringify({
        status: result.status,
        runtime,
        ...(result.cleanup === undefined ? {} : { cleanup: result.cleanup }),
        ...(result.recovery === undefined ? {} : { recovery: result.recovery }),
      })}\n`,
    );
    return 0;
  }
  const lines = [
    `node runtime ${result.status}: v${runtime.version} ${runtime.target}`,
    `executable ${runtime.executable}`,
    `archive sha256 ${runtime.archiveSha256}`,
    ...(result.cleanup ?? []).map((path) => `cleanup: ${path}`),
    ...(result.recovery ?? []).map((path) => `recovery: ${path}`),
  ];
  out(`${redact(lines.join("\n"))}\n`);
  return 0;
}
