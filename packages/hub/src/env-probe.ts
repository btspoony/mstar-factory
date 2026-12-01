import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

export type ProbeId = "node" | "pnpm" | "hc" | "dsh";

export type ProbeStatus = "pass" | "fail" | "reported";

export type ProbeReasonCode = "NOT_FOUND" | "TIMEOUT" | "VERSION_UNPARSABLE" | "VERSION_TOO_LOW";

export interface ProbeReason {
  readonly code: ProbeReasonCode;
  readonly message: string;
}

export interface Probe {
  readonly id: ProbeId;
  readonly status: ProbeStatus;
  readonly version: string | null;
  readonly found: boolean;
  readonly required: string | null;
  readonly reason?: ProbeReason;
}

export interface ProbeReport {
  readonly ok: boolean;
  readonly probes: Probe[];
}

/** Minimums this iteration judges against; `dsh` has none until the 0.2.3-alpha pin lands. */
export const MINIMUMS = {
  node: "24.22.3",
  pnpm: "12.21.0",
  hc: "0.1.22",
} as const;

const TIMEOUT_MS = 3000;

/** Runs one `--version` command and returns its stdout; throws when it cannot start or times out. */
export type RunCommand = (
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => string;

const execVersion: RunCommand = (command, args, env) =>
  execFileSync(command, args, { env, timeout: TIMEOUT_MS, encoding: "utf8" });

const execFileAsync = promisify(execFile);

/** Same contract as `RunCommand`, without parking the event loop while the tool runs. */
export type RunCommandAsync = (
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => Promise<string>;

const execVersionAsync: RunCommandAsync = async (command, args, env) =>
  (await execFileAsync(command, args, { env, timeout: TIMEOUT_MS, encoding: "utf8" })).stdout;

interface TableRow {
  readonly id: ProbeId;
  readonly command: string;
  readonly minimum: string | null;
}

const TABLE: readonly TableRow[] = [
  { id: "node", command: "node", minimum: MINIMUMS.node },
  { id: "pnpm", command: "pnpm", minimum: MINIMUMS.pnpm },
  { id: "hc", command: "hc", minimum: MINIMUMS.hc },
  { id: "dsh", command: "dsh", minimum: null },
];

interface Parsed {
  readonly version: string;
  readonly parts: readonly [number, number, number];
}

const VERSION = /(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/;

/** First `major.minor.patch` (plus any pre-release suffix) on the first output line; prefixes ignored. */
function parseVersion(stdout: string): Parsed | null {
  const firstLine = stdout.split("\n")[0] ?? "";
  const [, major, minor, patch, preRelease] = VERSION.exec(firstLine) ?? [];
  if (major === undefined || minor === undefined || patch === undefined) return null;
  return {
    version: `${major}.${minor}.${patch}${preRelease ?? ""}`,
    parts: [Number(major), Number(minor), Number(patch)],
  };
}

/** Numeric comparison only: a pre-release suffix never decides a verdict. */
function atLeast({ parts }: Parsed, minimum: string): boolean {
  const [major = 0, minor = 0, patch = 0] = minimum.split(".").map(Number);
  if (parts[0] !== major) return parts[0] > major;
  if (parts[1] !== minor) return parts[1] > minor;
  return parts[2] >= patch;
}

/** A launch that produced no output: the binary is missing, or it did not exit in time. */
type LaunchFailure = "NOT_FOUND" | "TIMEOUT";

interface Launch {
  readonly stdout: string | null;
  readonly failure: LaunchFailure | null;
}

/** Reads one field off a caught value without assuming its shape. */
function field(error: unknown, key: string): unknown {
  if (typeof error !== "object" || error === null) return undefined;
  return key in error ? Reflect.get(error, key) : undefined;
}

function stdoutOf(error: unknown): string | null {
  const stdout = field(error, "stdout");
  return typeof stdout === "string" ? stdout : null;
}

function launchFailureOf(error: unknown): LaunchFailure | null {
  const code = field(error, "code");
  if (code === "ENOENT") return "NOT_FOUND";
  if (code === "ETIMEDOUT" || field(error, "signal") === "SIGTERM") return "TIMEOUT";
  return null; // it ran, but exited non-zero
}

function launch(run: RunCommand, command: string, env: NodeJS.ProcessEnv): Launch {
  try {
    return { stdout: run(command, ["--version"], env), failure: null };
  } catch (error) {
    return launchResult(error);
  }
}

/** The same reading of a rejected launch for both adapters; a non-zero exit may still print a version. */
function launchResult(error: unknown): Launch {
  const failure = launchFailureOf(error);
  return failure === null
    ? { stdout: stdoutOf(error), failure: null }
    : { stdout: null, failure };
}

function failed(
  id: ProbeId,
  required: string,
  reason: ProbeReason,
  version: string | null = null,
  found = true,
): Probe {
  return { id, status: "fail", version, found, required, reason };
}

function notFound(id: ProbeId, minimum: string): ProbeReason {
  return { code: "NOT_FOUND", message: `${id} not found on PATH; >= ${minimum} required` };
}

function timedOut(id: ProbeId): ProbeReason {
  return { code: "TIMEOUT", message: `${id} --version did not exit within ${TIMEOUT_MS / 1000} s` };
}

function unparsable(id: ProbeId, minimum: string): ProbeReason {
  return {
    code: "VERSION_UNPARSABLE",
    message: `could not read a version from \`${id} --version\`; >= ${minimum} required`,
  };
}

function tooLow(id: ProbeId, version: string, minimum: string): ProbeReason {
  return { code: "VERSION_TOO_LOW", message: `${id} ${version} is below >= ${minimum}` };
}

/** Async twin of `launch`; the same `launchResult` reading decides what a rejection means. */
async function launchAsync(
  run: RunCommandAsync,
  command: string,
  env: NodeJS.ProcessEnv,
): Promise<Launch> {
  try {
    return { stdout: await run(command, ["--version"], env), failure: null };
  } catch (error) {
    return launchResult(error);
  }
}

function judge({ id, minimum }: TableRow, { stdout, failure }: Launch): Probe {
  const parsed = stdout === null ? null : parseVersion(stdout);

  if (minimum === null) {
    // dsh has no verdict yet: report whatever it printed, never fail the report.
    const reported: Probe = {
      id,
      status: "reported",
      version: parsed?.version ?? null,
      found: failure !== "NOT_FOUND",
      required: null,
    };
    return failure === "TIMEOUT" ? { ...reported, reason: timedOut(id) } : reported;
  }

  if (failure === "TIMEOUT") return failed(id, minimum, timedOut(id), null, true);
  if (failure === "NOT_FOUND") return failed(id, minimum, notFound(id, minimum), null, false);
  if (parsed === null) return failed(id, minimum, unparsable(id, minimum));
  if (!atLeast(parsed, minimum)) {
    return failed(id, minimum, tooLow(id, parsed.version, minimum), parsed.version);
  }
  return { id, status: "pass", version: parsed.version, found: true, required: minimum };
}

/**
 * Runs the four `--version` probes and judges node/pnpm/hc against `MINIMUMS`.
 * Never throws: a missing or unparsable tool becomes a `fail` with a stable reason code.
 */
export function probeEnvironment(
  run: RunCommand = execVersion,
  env: NodeJS.ProcessEnv = process.env,
): ProbeReport {
  const probes = TABLE.map((row) => judge(row, launch(run, row.command, env)));
  return { ok: probes.every((probe) => probe.status !== "fail"), probes };
}

/**
 * `probeEnvironment` for a caller that must not park its event loop: the four probes start
 * together and the report is assembled when all of them settle. Same report, same seam shape.
 */
export async function probeEnvironmentAsync(
  run: RunCommandAsync = execVersionAsync,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ProbeReport> {
  const probes = await Promise.all(
    TABLE.map(async (row) => judge(row, await launchAsync(run, row.command, env))),
  );
  return { ok: probes.every((probe) => probe.status !== "fail"), probes };
}
