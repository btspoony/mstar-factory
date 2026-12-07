import { existsSync, realpathSync, statSync, type Stats } from "node:fs";
import { isAbsolute, join, parse, sep } from "node:path";
import { factoryContextEnv, type FactoryRuntimeContext } from "@mstar-factory/node";
import { FACTORY_READY_DIR_ENV } from "../factory-mcp/readiness.ts";
import { compareSnapshot } from "./compare.ts";
import { checkContract, contractsFor } from "./contract.ts";
import { DSH_PIN, PROFILE_IDS, type DshTarget, type ProfileId, type RunDsh } from "./pin.ts";
import { collectTree, isAborted, launchTree, OUTPUT_LIMIT_BYTES, type TreeChild } from "./process.ts";
import { redact, redactPathValue } from "./redact.ts";
import {
  accountHome,
  containedDestinations,
  dumpArgs,
  loadGeneration,
  materializeConsoleProfile,
  openHome,
  SnapshotGenerationError,
  TargetInvalidError,
  verifyRetainedHomePath,
  type HomeHandle,
  type HomeIdentity,
  type SnapshotGeneration,
} from "./snapshot.ts";
import { normalizeDump } from "./yaml.ts";

export type { DshTarget, RunDsh } from "./pin.ts";

export type LaunchCode =
  | "EXECUTABLE_MISSING"
  | "CANCELLED"
  | "TIMEOUT"
  | "EXIT_NONZERO"
  | "BAD_OUTPUT"
  | "TARGET_INVALID"
  | "DESCENDANTS_ALIVE"
  | "HOME_CLOSE_FAILED"
  | "ASSERT_FAILED";

export type GuardViolation =
  | { readonly kind: "version"; readonly expected: string; readonly found: string | null }
  | {
      readonly kind: "launch";
      readonly stage: "version" | "dump";
      readonly profile?: ProfileId;
      readonly code: LaunchCode;
      readonly message: string;
    }
  | { readonly kind: "snapshot"; readonly profile: ProfileId; readonly path: string; readonly expected: unknown; readonly found: unknown }
  | { readonly kind: "boundary"; readonly profile: ProfileId; readonly rule: string; readonly row?: string; readonly message: string }
  | { readonly kind: "snapshot_pin"; readonly expected: string; readonly found: string };

export interface GuardReport {
  readonly ok: boolean;
  readonly version: string | null;
  readonly profiles: readonly { readonly id: ProfileId; readonly ok: boolean }[];
  readonly violations: readonly GuardViolation[];
  /** Artifacts a guard-owned step could not remove; rendered beside the primary verdict. */
  readonly cleanup?: readonly string[];
  /** Paths retained because a writer was not confirmed gone; recovery evidence, never disposables. */
  readonly recovery?: readonly string[];
  /** Non-disposable evidence: a caller must not delete the enclosing home recursively. */
  readonly retainHome?: boolean;
}

export interface GuardOptions {
  readonly profiles?: readonly ProfileId[];
  readonly run?: RunDsh;
  /** Aborts the active stage: its tree is terminated, joined and reported as `CANCELLED`. */
  readonly signal?: AbortSignal;
  /** Opens the approved directory; the seam a test uses to observe the handle lifetime. */
  readonly open?: (approved: HomeIdentity) => HomeHandle;
  /** Runs the console materialization; the seam a test uses to interleave a path change or a cancel. */
  readonly materialize?: (home: HomeHandle, signal?: AbortSignal) => Promise<void>;
}

export interface RunTimeouts {
  readonly version: number;
  readonly dump: number;
}

/** A version probe has no reason to outlive 5 s, a config dump none to outlive 30 s. */
export const RUN_TIMEOUT_MS: RunTimeouts = { version: 5_000, dump: 30_000 };

/** Enough of a failed stage's stderr to explain it; metered in bytes, like the stdout bound. */
const STDERR_LIMIT_BYTES = 8_192;

/** A failed dsh child; `code` is what the guard reports as the violation code. */
export class DshRunError extends Error {
  // A field, not a parameter property: `node cli.ts` imports this graph under Node's
  // strip-only type stripping, which refuses constructor parameter properties.
  readonly code: LaunchCode;
  readonly descendants: "alive" | "unverified" | undefined;

  constructor(code: LaunchCode, message: string, descendants?: "alive" | "unverified") {
    super(message);
    this.name = "DshRunError";
    this.code = code;
    this.descendants = descendants;
  }
}

/** The attempt-scoped carrier values a factory child receives; nothing else joins the allowlist. */
export interface FactoryCarrierEnv {
  readonly mcpEntry: string;
  readonly pluginEntry: string;
  readonly mcpClientEntry: string;
  readonly readyDir: string;
}

/** `MSTAR_FACTORY_MCP_ENTRY`: the Hub-owned server the profile row's args name. */
export const FACTORY_MCP_ENTRY_ENV = "MSTAR_FACTORY_MCP_ENTRY";
/** `MSTAR_FACTORY_DSH_PLUGIN_ENTRY`: the Hub-owned plugin the profile row names. */
export const FACTORY_DSH_PLUGIN_ENTRY_ENV = "MSTAR_FACTORY_DSH_PLUGIN_ENTRY";
/** `MSTAR_FACTORY_DSH_MCP_CLIENT_ENTRY`: the pinned MCP client root the plugin imports. */
export const FACTORY_DSH_MCP_CLIENT_ENTRY_ENV = "MSTAR_FACTORY_DSH_MCP_CLIENT_ENTRY";

export function carrierEnv(carrier: FactoryCarrierEnv): Readonly<Record<string, string>> {
  return {
    [FACTORY_MCP_ENTRY_ENV]: carrier.mcpEntry,
    [FACTORY_READY_DIR_ENV]: carrier.readyDir,
    [FACTORY_DSH_PLUGIN_ENTRY_ENV]: carrier.pluginEntry,
    [FACTORY_DSH_MCP_CLIENT_ENTRY_ENV]: carrier.mcpClientEntry,
  };
}

/**
 * The allowlist: the child inherits no secret from the Hub's environment, and `HOME` is the isolated
 * home itself, so a tool that writes to `~` still writes inside it. The trusted factory context and
 * the attempt-scoped carrier values are the only additions a factory child receives, and they come
 * only from a resolved context and the Hub-created attempt directory.
 */
export function guardedEnv(
  dshHome: string,
  context?: FactoryRuntimeContext,
  carrier?: FactoryCarrierEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    HOME: dshHome,
    DSH_HOME: dshHome,
    DSH_TELEMETRY_DISABLED: "1",
  };
  const tmp = process.env["TMPDIR"];
  if (tmp !== undefined) env["TMPDIR"] = tmp;
  if (context !== undefined) Object.assign(env, factoryContextEnv(context));
  if (carrier !== undefined) Object.assign(env, carrierEnv(carrier));
  return env;
}

/**
 * The production `run`: one supervised child per stage. The deadline, the output bound and the exit
 * code each map to one `launch.code`; a group that outlives the stage is reported beside the result.
 */
export function productionRun(
  target: DshTarget,
  timeouts: RunTimeouts = RUN_TIMEOUT_MS,
  signal?: AbortSignal,
): RunDsh {
  const node = target.node ?? process.execPath;
  return async (stage, args) => {
    if (isAborted(signal)) throw new DshRunError("CANCELLED", `CANCELLED: the ${stage} stage was cancelled before it started`);
    let child: TreeChild;
    try {
      child = launchTree(node, [target.executable, ...args], {
        env: guardedEnv(target.dshHome),
        deadlineMs: timeouts[stage],
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      // The signal can land between the pre-check and the spawn; that refusal is a cancellation.
      if (isAborted(signal)) throw new DshRunError("CANCELLED", `CANCELLED: the ${stage} stage was cancelled`);
      throw error;
    }
    const collected = await collectTree(child, { stdoutBytes: OUTPUT_LIMIT_BYTES, stderrBytes: STDERR_LIMIT_BYTES });

    // A group that outlived its leader stays reported even when the reclaim killed it.
    const survivors = collected.descendantsBeforeReclaim !== "gone" ? collected.descendantsBeforeReclaim : collected.descendants;
    const descendants = survivors === "gone" ? undefined : survivors;
    // The operator's cancel outranks every stage verdict; the join already reaped the tree.
    if (collected.aborted) throw new DshRunError("CANCELLED", `CANCELLED: the ${stage} stage was cancelled`, descendants);
    if (collected.stdoutOversized) throw new DshRunError("BAD_OUTPUT", "BAD_OUTPUT: output exceeded the 64 MiB bound", descendants);
    if (child.spawnError !== undefined) {
      const detail = redact(child.spawnError.message);
      if (child.spawnError.code === "ENOENT") throw new DshRunError("EXECUTABLE_MISSING", `EXECUTABLE_MISSING: ${detail}`, descendants);
      throw new DshRunError("EXIT_NONZERO", `EXIT_NONZERO: ${detail}`, descendants);
    }
    if (child.deadline.expired) {
      throw new DshRunError("TIMEOUT", `TIMEOUT: the ${stage} stage did not finish within ${timeouts[stage]} ms`, descendants);
    }
    if (collected.exit.signal !== null) throw new DshRunError("EXIT_NONZERO", `EXIT_NONZERO: signal ${collected.exit.signal}`, descendants);
    if (collected.exit.code !== 0) {
      const tail = collected.stderr.trim();
      throw new DshRunError(
        "EXIT_NONZERO",
        `EXIT_NONZERO: ${tail.length === 0 ? `exit ${String(collected.exit.code)}` : redact(tail)}`,
        descendants,
      );
    }
    // A close that needed the bound may have discarded trailing output: never approve the prefix.
    if (collected.forced) throw new DshRunError("BAD_OUTPUT", "BAD_OUTPUT: output closed before EOF", descendants);
    return descendants === undefined ? { stdout: collected.stdout } : { stdout: collected.stdout, descendants };
  };
}

/**
 * Step order matters: an invalid target or copy destination, a locked or invalid generation, and an
 * invalid baseline start no process and no copy; a version that is not the complete exact pin runs
 * only `--version`; each profile dump is compared and checked against the one generation loaded here.
 *
 * The approved directory is opened and held from before the version stage: while that fd is open
 * its inode cannot be freed and reused by a replacement, and the console copy is made by a child
 * whose cwd is that directory. The handle is closed on every return and every throw.
 */
export async function assertDsh(target: DshTarget, options: GuardOptions = {}): Promise<GuardReport> {
  const requested = options.profiles ?? PROFILE_IDS;
  const checked = checkTarget(target, accountHome, requested);
  if (!checked.ok) return redactReport(failed([checked.violation]));

  let home: HomeHandle;
  try {
    home = (options.open ?? openHome)(checked.approvedHome);
  } catch (error) {
    return redactReport(failed([launchViolation("version", error)]));
  }
  let report: GuardReport;
  try {
    report = await assertApproved(requested, checked.target, home, options);
  } catch (error) {
    // An unexpected throw is the primary outcome; a descriptor close is secondary to it either way.
    try {
      home.close();
    } catch {
      // Nothing to attach: the caller is already receiving the primary cause.
    }
    throw error;
  }
  try {
    home.close();
  } catch (error) {
    // Descriptor closure is secondary: the determined report and its retention veto survive, and the
    // failure is still named — never a silent pass and never a replacement verdict.
    const detail = `${home.identity.path} (held descriptor): ${error instanceof Error ? error.message : String(error)}`;
    return redactReport({
      ...report,
      ok: false,
      violations: [
        ...report.violations,
        { kind: "launch", stage: "dump", code: "HOME_CLOSE_FAILED", message: `TARGET_INVALID: HOME_CLOSE_FAILED: ${detail}` },
      ],
      cleanup: [...(report.cleanup ?? []), detail],
    });
  }
  return report;
}

async function assertApproved(
  requested: readonly ProfileId[],
  canonical: DshTarget,
  home: HomeHandle,
  options: GuardOptions,
): Promise<GuardReport> {
  let generation: SnapshotGeneration;
  try {
    generation = loadGeneration();
  } catch (error) {
    return redactReport(failed([generationViolation(error)]));
  }

  const baseline = baselineViolations(generation, requested);
  if (baseline.length > 0) return redactReport(failed(baseline));

  const contracts = contractsFor(generation);
  const run = options.run ?? productionRun(canonical, RUN_TIMEOUT_MS, options.signal);
  const violations: GuardViolation[] = [];
  // The materializer's retained evidence survives every verdict, including a cancellation that
  // replaces its message with the operator-facing one.
  const cleanup: string[] = [];
  const recovery: string[] = [];
  let retainHome = false;
  let version: string | null;
  let versionGroup: "alive" | "unverified" | undefined;
  try {
    const result = await run("version", ["--version"]);
    const reported = (typeof result === "string" ? result : result.stdout).trim();
    version = reported.length === 0 ? null : reported;
    versionGroup = typeof result === "string" ? undefined : result.descendants;
  } catch (error) {
    const violations = [launchViolation("version", error)];
    if (error instanceof DshRunError && error.descendants !== undefined) {
      violations.push(descendantsViolation("version", error.descendants));
    }
    return redactReport(failed(violations));
  }
  if (version !== DSH_PIN.version) {
    violations.push({ kind: "version", expected: DSH_PIN.version, found: version });
    if (versionGroup !== undefined) violations.push(descendantsViolation("version", versionGroup));
    return redactReport({ ok: false, version, profiles: [], violations });
  }
  if (versionGroup !== undefined) violations.push(descendantsViolation("version", versionGroup));

  const profiles: { id: ProfileId; ok: boolean }[] = [];
  // A cancellation observed at any handoff ends the guard: no later profile may start a child or a
  // copy, and the cancelled stage keeps its own profile and descendant evidence.
  const cancelledBefore = (id: ProfileId, detail: string): void => {
    violations.push(launchViolation("dump", new DshRunError("CANCELLED", `CANCELLED: ${detail}`), id));
    profiles.push({ id, ok: false });
  };
  for (const id of requested) {
    if (isAborted(options.signal)) {
      cancelledBefore(id, `the ${id} profile was cancelled before it started`);
      break;
    }
    const before = violations.length;
    let descendants: "alive" | "unverified" | undefined;
    if (id === "console") {
      try {
        await (options.materialize ?? materializeConsoleProfile)(home, options.signal);
        // A seam can interleave a path change after the child bound the directory; the run refuses
        // a name that no longer resolves to the approved inode instead of accepting the copy, and the
        // refusal carries the retention veto so no enclosing owner deletes the rejected name.
        verifyRetainedHomePath(home.identity);
      } catch (error) {
        // Whatever this run could not release or had to retain is reported beside the verdict.
        if (error instanceof TargetInvalidError) {
          cleanup.push(...(error.cleanup ?? []));
          recovery.push(...(error.recovery ?? []));
          if (error.retainHome === true) retainHome = true;
        }
        if (isAborted(options.signal)) {
          cancelledBefore(id, `the ${id} profile was cancelled during materialization`);
          break;
        }
        // No dump ran, so this is a materialization failure of the target, never an unparsable dump.
        const failure =
          error instanceof TargetInvalidError
            ? error
            : new TargetInvalidError(`TARGET_INVALID: MATERIALIZE_FAILED: ${error instanceof Error ? error.message : String(error)}`);
        violations.push(launchViolation("dump", failure, id));
        profiles.push({ id, ok: false });
        continue;
      }
    }
    let cancelled = false;
    try {
      const result = await run("dump", dumpArgs(id));
      if (typeof result !== "string") descendants = result.descendants;
      const dumped = normalizeDump(typeof result === "string" ? result : result.stdout, canonical.dshHome);
      for (const drift of compareSnapshot(generation.snapshots[id], dumped)) {
        violations.push({ kind: "snapshot", profile: id, path: drift.path, expected: drift.expected, found: drift.found });
      }
      for (const violation of checkContract(contracts[id], dumped)) {
        violations.push(
          violation.row === undefined
            ? { kind: "boundary", profile: id, rule: violation.rule, message: violation.message }
            : { kind: "boundary", profile: id, rule: violation.rule, row: violation.row, message: violation.message },
        );
      }
    } catch (error) {
      violations.push(launchViolation("dump", error, id));
      if (error instanceof DshRunError) {
        descendants = error.descendants;
        cancelled = error.code === "CANCELLED";
      }
    }
    // A group that outlived the stage is reported beside that stage's own result, success or not.
    if (descendants !== undefined) violations.push(descendantsViolation("dump", descendants, id));
    profiles.push({ id, ok: violations.length === before });
    if (cancelled) break;
  }
  return redactReport(withDiagnostics({ ok: violations.length === 0, version, profiles, violations }, cleanup, recovery, retainHome));
}

/** Attaches retained cleanup/recovery evidence without changing the report's verdict. */
function withDiagnostics(
  report: GuardReport,
  cleanup: readonly string[],
  recovery: readonly string[],
  retainHome: boolean,
): GuardReport {
  return {
    ...report,
    ...(cleanup.length === 0 ? {} : { cleanup }),
    ...(recovery.length === 0 ? {} : { recovery }),
    // Recovery paths are themselves non-disposable evidence, so either fact withdraws the veto.
    ...(retainHome || recovery.length > 0 ? { retainHome: true } : {}),
  };
}

/**
 * The output boundary: every string the report can carry is shape-redacted, while versions, rows,
 * paths, rule names and exit-code diagnostics pass through verbatim.
 */
export function redactReport(report: GuardReport): GuardReport {
  return {
    ok: report.ok,
    version: report.version === null ? null : redact(report.version),
    profiles: report.profiles,
    violations: report.violations.map((violation): GuardViolation => {
      switch (violation.kind) {
        case "version":
          return { kind: "version", expected: redact(violation.expected), found: violation.found === null ? null : redact(violation.found) };
        case "launch":
          return { ...violation, message: redact(violation.message) };
        case "snapshot":
          return {
            kind: "snapshot",
            profile: violation.profile,
            path: redact(violation.path),
            // The scalar's key context lives in the path, not in the value.
            expected: redactPathValue(violation.path, violation.expected),
            found: redactPathValue(violation.path, violation.found),
          };
        case "boundary":
          return {
            ...violation,
            rule: redact(violation.rule),
            message: redact(violation.message),
            ...(violation.row === undefined ? {} : { row: redact(violation.row) }),
          };
        case "snapshot_pin":
          return { kind: "snapshot_pin", expected: redact(violation.expected), found: redact(violation.found) };
      }
    }),
    ...(report.cleanup === undefined ? {} : { cleanup: report.cleanup.map(redact) }),
    ...(report.recovery === undefined ? {} : { recovery: report.recovery.map(redact) }),
    ...(report.retainHome === true ? { retainHome: true } : {}),
  };
}

/** A generation the guard could not use, as the structured failure the report carries. */
export function generationViolation(error: unknown): GuardViolation {
  if (error instanceof SnapshotGenerationError && error.code === "SNAPSHOT_PIN_MISMATCH") {
    return { kind: "snapshot_pin", expected: DSH_PIN.version, found: error.found ?? "unknown" };
  }
  return { kind: "launch", stage: "dump", code: "BAD_OUTPUT", message: error instanceof Error ? error.message : String(error) };
}

/**
 * Step 0b: the stored composition must satisfy its own contract before any executable is launched, so a
 * tampered or half-written generation can never be compared against a live dsh.
 */
export function baselineViolations(generation: SnapshotGeneration, profiles: readonly ProfileId[]): GuardViolation[] {
  const contracts = contractsFor(generation);
  return profiles.flatMap((id) =>
    checkContract(contracts[id], generation.snapshots[id]).map(
      (violation): GuardViolation =>
        violation.row === undefined
          ? { kind: "boundary", profile: id, rule: violation.rule, message: `BASELINE: ${violation.message}` }
          : { kind: "boundary", profile: id, rule: violation.rule, row: violation.row, message: `BASELINE: ${violation.message}` },
    ),
  );
}

type TargetCheck =
  | { readonly ok: true; readonly target: DshTarget; readonly approvedHome: HomeIdentity }
  | { readonly ok: false; readonly violation: GuardViolation };

/** The real-home identity, injectable so a test can prove `HOME` does not move it. */
export type AccountHome = () => string;

/**
 * Canonical paths only: an alias or any descendant of the account home is refused, and a console copy
 * destination that canonicalizes outside the isolated home is refused with zero process calls.
 */
export function checkTarget(
  target: DshTarget,
  home: AccountHome = accountHome,
  profiles: readonly ProfileId[] = PROFILE_IDS,
): TargetCheck {
  const node = target.node ?? process.execPath;
  const refuse = (problem: string): TargetCheck => ({
    ok: false,
    violation: { kind: "launch", stage: "version", code: "TARGET_INVALID", message: `TARGET_INVALID: ${problem}` },
  });
  if (!isAbsolute(target.executable) || !isAbsolute(node) || !isAbsolute(target.dshHome)) return refuse("every target path must be absolute");

  let realHome: string;
  try {
    const homePath = home();
    if (!isAbsolute(homePath)) return refuse("HOME_UNRESOLVED");
    realHome = realpathSync(homePath);
  } catch {
    return refuse("HOME_UNRESOLVED");
  }

  let executable: string;
  let dshHome: string;
  let homeStats: Stats;
  try {
    if (!existsSync(target.executable)) throw new Error(`executable ${target.executable} does not exist`);
    if (!existsSync(target.dshHome)) throw new Error(`dsh home ${target.dshHome} is not a directory`);
    executable = realpathSync(target.executable);
    dshHome = realpathSync(target.dshHome);
    // One resolution, and the tuple it produced is the approval: resolving the pathname again could
    // follow a replacement into the real home.
    homeStats = statSync(dshHome);
    if (!homeStats.isDirectory()) throw new Error(`dsh home ${target.dshHome} is not a directory`);
  } catch (error) {
    // Without canonical paths isolation cannot be established, so there is no lexical fallback.
    return refuse(error instanceof Error ? error.message : String(error));
  }

  // A root home contains every path: the console copy and the child cwd would land at `/`.
  if (dshHome === parse(dshHome).root) return refuse(`${target.dshHome} is the filesystem root`);

  const realDsh = join(realHome, ".dsh");
  let canonicalDsh: string;
  try {
    canonicalDsh = existsSync(realDsh) ? realpathSync(realDsh) : realDsh;
  } catch (error) {
    return refuse(`cannot canonicalize the real dsh home: ${error instanceof Error ? error.message : String(error)}`);
  }
  const inside = (path: string, parent: string): boolean => path === parent || path.startsWith(`${parent}${sep}`);
  if (inside(dshHome, realHome)) return refuse(`FORBIDDEN_DSH_HOME: ${target.dshHome} is inside the real home`);
  if (inside(dshHome, canonicalDsh)) return refuse(`FORBIDDEN_DSH_HOME: ${target.dshHome} is inside the real dsh home`);

  if (profiles.includes("console")) {
    const destination = containedDestinations(
      dshHome,
      join(dshHome, "profiles"),
      join(dshHome, "profiles", "factory-console"),
      join(dshHome, "profiles", "factory-console", "signin"),
    );
    if (!destination.ok) {
      return refuse(`PROFILE_DESTINATION_OUTSIDE_HOME: ${destination.path} resolves to ${destination.canonical}`);
    }
  }
  return {
    ok: true,
    target: { executable, dshHome, ...(target.node === undefined ? {} : { node: target.node }) },
    approvedHome: { path: dshHome, dev: homeStats.dev, ino: homeStats.ino },
  };
}

function descendantsViolation(stage: "version" | "dump", state: "alive" | "unverified", profile?: ProfileId): GuardViolation {
  const message = `DESCENDANTS_ALIVE: the process group outlived the ${stage} stage (${state})`;
  return profile === undefined
    ? { kind: "launch", stage, code: "DESCENDANTS_ALIVE", message }
    : { kind: "launch", stage, code: "DESCENDANTS_ALIVE", profile, message };
}

function launchViolation(stage: "version" | "dump", error: unknown, profile?: ProfileId): GuardViolation {
  const message = error instanceof Error ? error.message : String(error);
  const code: LaunchCode =
    error instanceof TargetInvalidError ? "TARGET_INVALID" : error instanceof DshRunError ? error.code : "BAD_OUTPUT";
  const detail = error instanceof TargetInvalidError || error instanceof DshRunError ? message : `BAD_OUTPUT: unparsable dump: ${message}`;
  return profile === undefined ? { kind: "launch", stage, code, message: detail } : { kind: "launch", stage, code, profile, message: detail };
}

function failed(violations: readonly GuardViolation[]): GuardReport {
  return { ok: false, version: null, profiles: [], violations };
}
