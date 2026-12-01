import { execFile } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { compareSnapshot } from "./compare.ts";
import { checkContract, contractsFor } from "./contract.ts";
import { DSH_PIN, PROFILE_IDS, type DshTarget, type ProfileId, type RunDsh } from "./pin.ts";
import { dumpArgs, loadGeneration, materializeConsoleProfile, SnapshotGenerationError, type SnapshotGeneration } from "./snapshot.ts";
import { normalizeDump } from "./yaml.ts";

export type { DshTarget, RunDsh } from "./pin.ts";

export type LaunchCode = "EXECUTABLE_MISSING" | "TIMEOUT" | "EXIT_NONZERO" | "BAD_OUTPUT";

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
}

export interface GuardOptions {
  readonly profiles?: readonly ProfileId[];
  readonly run?: RunDsh;
}

export interface RunTimeouts {
  readonly version: number;
  readonly dump: number;
}

/** A version probe has no reason to outlive 5 s, a config dump none to outlive 30 s. */
export const RUN_TIMEOUT_MS: RunTimeouts = { version: 5_000, dump: 30_000 };

/** A failed dsh child; `code` is what the guard reports as the violation code. */
export class DshRunError extends Error {
  // A field, not a parameter property: `node cli.ts` imports this graph under Node's
  // strip-only type stripping, which refuses constructor parameter properties.
  readonly code: LaunchCode;

  constructor(code: LaunchCode, message: string) {
    super(message);
    this.name = "DshRunError";
    this.code = code;
  }
}

/**
 * The allowlist: the child inherits no secret from the Hub's environment, and `HOME` is the isolated
 * home itself, so a tool that writes to `~` still writes inside it.
 */
function guardedEnv(dshHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    HOME: dshHome,
    DSH_HOME: dshHome,
    DSH_TELEMETRY_DISABLED: "1",
  };
  const tmp = process.env["TMPDIR"];
  if (tmp !== undefined) env["TMPDIR"] = tmp;
  return env;
}

/** The production `run`: one child per stage, killed with `SIGKILL` when the stage timeout expires. */
export function productionRun(target: DshTarget, timeouts: RunTimeouts = RUN_TIMEOUT_MS): RunDsh {
  const node = target.node ?? process.execPath;
  return (stage, args) =>
    // `Promise.withResolvers` is ES2024; this package compiles with the ES2023 lib.
    new Promise((resolveRun, rejectRun) => {
      execFile(
        node,
        [target.executable, ...args],
        { env: guardedEnv(target.dshHome), timeout: timeouts[stage], killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024, encoding: "utf8" },
        (error, stdout, stderr) => {
          if (error === null) {
            resolveRun(stdout);
            return;
          }
          const killed = error.killed === true || typeof error.signal === "string";
          const code: LaunchCode = killed ? "TIMEOUT" : error.code === "ENOENT" ? "EXECUTABLE_MISSING" : "EXIT_NONZERO";
          const detail = killed ? `killed after ${timeouts[stage]} ms` : stderr.trim() || error.message;
          rejectRun(new DshRunError(code, `${code}: ${detail}`));
        },
      );
    });
}

/**
 * Step order matters: an invalid or non-canonical target, a stale or locked generation, and an invalid
 * baseline start no process and no copy; a version that is not the complete exact pin runs only
 * `--version`; each profile dump is compared and checked against the one generation loaded for this call.
 */
export async function assertDsh(target: DshTarget, options: GuardOptions = {}): Promise<GuardReport> {
  const checked = checkTarget(target);
  if (!checked.ok) return failed([checked.violation]);
  const canonical = checked.target;

  let generation: SnapshotGeneration;
  try {
    generation = loadGeneration();
  } catch (error) {
    return failed([generationViolation(error)]);
  }

  const requested = options.profiles ?? PROFILE_IDS;
  const baseline = baselineViolations(generation, requested);
  if (baseline.length > 0) return failed(baseline);

  const contracts = contractsFor(generation);
  const run = options.run ?? productionRun(canonical);
  let version: string | null;
  try {
    const reported = (await run("version", ["--version"])).trim();
    version = reported.length === 0 ? null : reported;
  } catch (error) {
    return failed([launchViolation("version", error)]);
  }
  if (version !== DSH_PIN.version) return { ok: false, version, profiles: [], violations: [{ kind: "version", expected: DSH_PIN.version, found: version }] };

  const violations: GuardViolation[] = [];
  const profiles: { id: ProfileId; ok: boolean }[] = [];
  for (const id of requested) {
    const before = violations.length;
    try {
      if (id === "console") await materializeConsoleProfile(canonical.dshHome);
      const dumped = normalizeDump(await run("dump", dumpArgs(id)), canonical.dshHome);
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
    }
    profiles.push({ id, ok: violations.length === before });
  }
  return { ok: violations.length === 0, version, profiles, violations };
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

type TargetCheck = { readonly ok: true; readonly target: DshTarget } | { readonly ok: false; readonly violation: GuardViolation };

/** Canonical paths only: an alias or any descendant of the real home is refused before a process or copy. */
function checkTarget(target: DshTarget): TargetCheck {
  const node = target.node ?? process.execPath;
  const refuse = (problem: string): TargetCheck => ({
    ok: false,
    violation: { kind: "launch", stage: "version", code: "EXECUTABLE_MISSING", message: `TARGET_INVALID: ${problem}` },
  });
  if (!isAbsolute(target.executable) || !isAbsolute(node) || !isAbsolute(target.dshHome)) return refuse("every target path must be absolute");
  if (!existsSync(target.executable)) return refuse(`executable ${target.executable} does not exist`);
  if (!existsSync(target.dshHome) || !statSync(target.dshHome).isDirectory()) return refuse(`dsh home ${target.dshHome} is not a directory`);

  let executable: string;
  let dshHome: string;
  let realHome: string;
  try {
    executable = realpathSync(target.executable);
    dshHome = realpathSync(target.dshHome);
    realHome = realpathSync(homedir());
  } catch (error) {
    // Without canonical paths isolation cannot be established, so there is no lexical fallback.
    return refuse(`cannot canonicalize the target: ${error instanceof Error ? error.message : String(error)}`);
  }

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
  return { ok: true, target: { executable, dshHome, ...(target.node === undefined ? {} : { node: target.node }) } };
}

function launchViolation(stage: "version" | "dump", error: unknown, profile?: ProfileId): GuardViolation {
  const code = error instanceof DshRunError ? error.code : "EXIT_NONZERO";
  const message = error instanceof Error ? error.message : String(error);
  return profile === undefined
    ? { kind: "launch", stage, code, message }
    : { kind: "launch", stage, code, profile, message };
}

function failed(violations: readonly GuardViolation[]): GuardReport {
  return { ok: false, version: null, profiles: [], violations };
}
