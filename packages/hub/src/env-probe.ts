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

/**
 * Only what a `--version` call needs. The Hub may hold tokens in its own environment; four
 * external executables (one of them un-pinned) have no business inheriting them.
 */
const ALLOWED = ["PATH", "HOME", "TMPDIR"] as const;

/**
 * win32 children need these to start at all: libuv reads `SystemRoot`/`windir` for the process
 * environment, and the `.cmd`/`.bat` shims pnpm/hc/dsh install need `ComSpec`/`PATHEXT`.
 */
const WINDOWS_REQUIRED = ["SystemRoot", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP"] as const;

/** The fixed allowlist above, for `platform`; a seam so the win32 branch is testable off Windows. */
export function minimalEnvFor(
  platform: NodeJS.Platform,
  source: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const keys = platform === "win32" ? [...ALLOWED, ...WINDOWS_REQUIRED] : ALLOWED;
  const env: NodeJS.ProcessEnv = {};
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** Runs one `--version` command and returns its stdout; throws when it cannot start or times out. */
export type RunCommand = (
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => string;

export interface ProbeExecOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly timeout: number;
  readonly killSignal: "SIGKILL";
  readonly encoding: "utf8";
  readonly shell: boolean;
}

/**
 * Both adapters launch through this. win32 cannot start a `.cmd`/`.bat` shim with a bare
 * `execFile` — libuv only execs PE images — so the pnpm/hc/dsh shims must reach `cmd.exe`. Off
 * win32 a shell would change what `execFile` means, so the direct path stays. `cmd.exe` joins its
 * argv into one line, and only the fixed command names and the fixed `--version` literal reach it.
 *
 * Through `cmd.exe` a missing tool exits 1 with empty stdout instead of failing the spawn, so
 * win32 asks `existsOnWin32` before this launch; the shell no longer decides the verdict alone.
 */
export function launchOptionsFor(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): ProbeExecOptions {
  return {
    env,
    // SIGKILL: `--version` has nothing to clean up, and a tool that ignores SIGTERM would
    // otherwise outlive the deadline and pin the caller's promise.
    timeout: TIMEOUT_MS,
    killSignal: "SIGKILL",
    encoding: "utf8",
    shell: platform === "win32",
  };
}

const execVersion: RunCommand = (command, args, env) =>
  execFileSync(command, args, launchOptionsFor(process.platform, env));

const execFileAsync = promisify(execFile);

/**
 * Whether a command is on PATH. `null` means the check itself could not run, so the capture has to
 * decide; on win32 only.
 */
export type CommandExists = (command: string, env: NodeJS.ProcessEnv) => boolean | null;

/** `CommandExists` for the async adapter. */
export type CommandExistsAsync = (
  command: string,
  env: NodeJS.ProcessEnv,
) => Promise<boolean | null>;

/**
 * win32's `where`: a tool it cannot find is the exit-1 empty-stdout case `cmd.exe` gives the
 * capture. Only exit 1 is that answer — `where` exits 2 for its own errors, and a spawn failure
 * never ran it — so every other rejection leaves the verdict to the capture rather than
 * inventing a `NOT_FOUND` the check cannot support.
 *
 * `where.exe` is a PE image, so it needs no shell — `shell: false` keeps argv literal and lets a
 * missing `where` fail the spawn instead of becoming another exit status.
 */
const whereOptions = (env: NodeJS.ProcessEnv): ProbeExecOptions => ({
  ...launchOptionsFor("win32", env),
  shell: false,
});

/**
 * The existence answer a `where` rejection carries: `false` only for its exit-1 "no match",
 * `null` for any other non-zero exit or a failure to start.
 *
 * `execFileSync` reports an exit status on `status`; `execFile` reports it on a numeric `code`
 * and leaves `status` undefined. A string `code` is a spawn errno (`ENOENT`, …): never ran.
 * `where` exits 2 for its own errors, which is not an answer either way.
 */
export function whereVerdict(error: unknown): boolean | null {
  const status = field(error, "status") ?? field(error, "code");
  return status === 1 ? false : null;
}

const existsOnWin32: CommandExists = (command, env) => {
  try {
    execFileSync("where", [command], whereOptions(env));
    return true;
  } catch (error) {
    return whereVerdict(error);
  }
};

const existsOnWin32Async: CommandExistsAsync = async (command, env) => {
  try {
    await execFileAsync("where", [command], whereOptions(env));
    return true;
  } catch (error) {
    return whereVerdict(error);
  }
};

/** Same contract as `RunCommand`, without parking the event loop while the tool runs. */
export type RunCommandAsync = (
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => Promise<string>;

const execVersionAsync: RunCommandAsync = async (command, args, env) =>
  (
    await execFileAsync(command, args, launchOptionsFor(process.platform, env))
  ).stdout;

/** dsh 0.2.3's engines floor: any 24.x from 24.22.3 up, or 26.13.1 and later (no 25.x, no 26.0–26.13.0). */
const NODE_RANGE = "^24.22.3 || >=26.13.1";

interface TableRow {
  readonly id: ProbeId;
  readonly command: string;
  /** The floor reported as `required`; `null` for a probe without a verdict. */
  readonly minimum: string | null;
  /** What a failing version must satisfy, when it is stricter than `>= minimum`. */
  readonly floor?: string;
  /** Verdict rule; defaults to `atLeast(parsed, minimum)`. */
  readonly accepts?: (parsed: Parsed) => boolean;
}

const TABLE: readonly TableRow[] = [
  // Node passes on 24.22.3+ within 24.x, or on 26.13.1+; `>=` alone would pass 25.x.
  {
    id: "node",
    command: "node",
    minimum: MINIMUMS.node,
    floor: NODE_RANGE,
    accepts: (parsed) => atLeast(parsed, parsed.parts[0] === 24 ? MINIMUMS.node : "26.13.1"),
  },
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

/** A launch that produced no output: the binary could not start, or it did not exit in time. */
type LaunchFailure =
  /** `detail` is the spawn errno, or `null` when an existence check reported it off PATH. */
  | { readonly kind: "NOT_FOUND"; readonly detail: string | null }
  | { readonly kind: "TIMEOUT" };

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

/** The capture cap, reported per adapter after the tool ran: `ENOBUFS` sync, MAXBUFFER async. */
const OVERFLOW_CODES: readonly string[] = ["ENOBUFS", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"];

/**
 * A failed launch is one of two things: the binary could not start, or it did not exit in time.
 * Anything else is a child that ran; its captured output is judged as-is.
 *
 * - Capture overflow outgrew `maxBuffer` after the tool ran, so it is not a spawn failure; the
 *   truncated stdout still goes to the judge.
 * - `execFileSync` reports `ETIMEDOUT` for a capture deadline that expired while a helper the tool
 *   left behind still held its output pipe. A recorded exit status means the tool itself exited,
 *   which is what `execFile` reports as success; both adapters read it the same way.
 * - Real deadline expiry is `ETIMEDOUT` with no exit status, or the `killed` flag `execFile` sets
 *   when it terminated the child.
 * - Any other string `code` is a spawn-time errno (`ENOENT`, `EACCES`, `E2BIG`, …): never ran.
 */
function launchFailureOf(error: unknown): LaunchFailure | null {
  const code = field(error, "code");
  // `execFile` reports a deadline kill as `code: null, killed: true`, so check it before the code.
  if (field(error, "killed") === true) return { kind: "TIMEOUT" };
  if (typeof code !== "string") return null;
  if (code === "ETIMEDOUT" && typeof field(error, "status") === "number") return null;
  if (code === "ETIMEDOUT") return { kind: "TIMEOUT" };
  if (OVERFLOW_CODES.includes(code)) return null;
  return { kind: "NOT_FOUND", detail: code };
}

function launch(
  run: RunCommand,
  command: string,
  env: NodeJS.ProcessEnv,
  exists: CommandExists | null,
): Launch {
  if (exists?.(command, env) === false) {
    return { stdout: null, failure: { kind: "NOT_FOUND", detail: null } };
  }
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

function notFound(id: ProbeId, detail: string | null, minimum: string | null): ProbeReason {
  const suffix = minimum === null ? "" : `; >= ${minimum} required`;
  return {
    code: "NOT_FOUND",
    message:
      detail === null || detail === "ENOENT"
        ? `${id} not found on PATH${suffix}`
        : `${id} could not be started (${detail})${suffix}`,
  };
}

function timedOut(id: ProbeId): ProbeReason {
  return { code: "TIMEOUT", message: `${id} --version did not exit within ${TIMEOUT_MS / 1000} s` };
}

function unparsable(id: ProbeId, minimum: string | null): ProbeReason {
  const suffix = minimum === null ? "" : `; >= ${minimum} required`;
  return {
    code: "VERSION_UNPARSABLE",
    message: `could not read a version from \`${id} --version\`${suffix}`,
  };
}

function tooLow(id: ProbeId, version: string, minimum: string, floor: string | undefined): ProbeReason {
  return {
    code: "VERSION_TOO_LOW",
    message:
      floor === undefined
        ? `${id} ${version} is below >= ${minimum}`
        : `${id} ${version} is outside ${floor}`,
  };
}

/** Async twin of `launch`; the same `launchResult` reading decides what a rejection means. */
async function launchAsync(
  run: RunCommandAsync,
  command: string,
  env: NodeJS.ProcessEnv,
  exists: CommandExistsAsync | null,
): Promise<Launch> {
  if (exists !== null && (await exists(command, env)) === false) {
    return { stdout: null, failure: { kind: "NOT_FOUND", detail: null } };
  }
  try {
    return { stdout: await run(command, ["--version"], env), failure: null };
  } catch (error) {
    return launchResult(error);
  }
}

function judge({ id, minimum, floor, accepts }: TableRow, { stdout, failure }: Launch): Probe {
  const parsed = stdout === null ? null : parseVersion(stdout);

  if (minimum === null) {
    // dsh has no verdict yet: report whatever it printed, never fail the report — but say why
    // when nothing usable came back.
    const reported: Probe = {
      id,
      status: "reported",
      version: parsed?.version ?? null,
      // A timed-out child did start; only a launch failure means it never ran.
      found: failure?.kind !== "NOT_FOUND",
      required: null,
    };
    if (failure?.kind === "TIMEOUT") return { ...reported, reason: timedOut(id) };
    if (failure?.kind === "NOT_FOUND") {
      return { ...reported, reason: notFound(id, failure.detail, null) };
    }
    if (parsed === null) return { ...reported, reason: unparsable(id, null) };
    return reported;
  }

  if (failure?.kind === "TIMEOUT") return failed(id, minimum, timedOut(id), null, true);
  if (failure?.kind === "NOT_FOUND") {
    return failed(id, minimum, notFound(id, failure.detail, minimum), null, false);
  }
  if (parsed === null) return failed(id, minimum, unparsable(id, minimum));
  if (!(accepts?.(parsed) ?? atLeast(parsed, minimum))) {
    return failed(id, minimum, tooLow(id, parsed.version, minimum, floor), parsed.version);
  }
  return { id, status: "pass", version: parsed.version, found: true, required: minimum };
}

/**
 * Runs the four `--version` probes and judges node/pnpm/hc against `MINIMUMS`.
 * Never throws: a missing or unparsable tool becomes a `fail` with a stable reason code.
 *
 * `exists` is the win32 existence check; off win32 the default is `null` and the capture decides.
 */
export function probeEnvironment(
  run: RunCommand = execVersion,
  env: NodeJS.ProcessEnv = minimalEnvFor(process.platform, process.env),
  exists: CommandExists | null = process.platform === "win32" ? existsOnWin32 : null,
): ProbeReport {
  const probes = TABLE.map((row) => judge(row, launch(run, row.command, env, exists)));
  return { ok: probes.every((probe) => probe.status !== "fail"), probes };
}

/**
 * `probeEnvironment` for a caller that must not park its event loop: the four probes start
 * together and the report is assembled when all of them settle. Same report, same seam shape.
 */
export async function probeEnvironmentAsync(
  run: RunCommandAsync = execVersionAsync,
  env: NodeJS.ProcessEnv = minimalEnvFor(process.platform, process.env),
  exists: CommandExistsAsync | null = process.platform === "win32" ? existsOnWin32Async : null,
): Promise<ProbeReport> {
  const probes = await Promise.all(
    TABLE.map(async (row) => judge(row, await launchAsync(run, row.command, env, exists))),
  );
  return { ok: probes.every((probe) => probe.status !== "fail"), probes };
}
