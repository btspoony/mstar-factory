import { isAbsolute } from "node:path";
import { resolveStateDir } from "../state-dir.ts";
import { assertDsh, redactReport, type GuardReport, type GuardViolation } from "./guard.ts";
import {
  ManagedHomeError,
  openManagedHome,
  resolveManagedHome,
  type ManagedHome,
  type ManagedHomeRefusal,
  type ManagedHomeResolution,
} from "./managed-home.ts";
import { PROFILE_IDS, type DshTarget, type ProfileId } from "./pin.ts";
import { configureLockRoot } from "./snapshot.ts";
import { redact } from "./redact.ts";

export type Output = (text: string) => void;

const USAGE = [
  "usage: hub dsh assert --executable <path> --dsh-home <path> --node <path> [--profile <id>] [--json]",
  "       hub dsh assert --help",
  "",
  "  --executable <path>  absolute path to <prefix>/node_modules/@deepseek-ai/dsh/lib/bin.js",
  "  --dsh-home <path>    absolute path to an isolated, already created DSH_HOME",
  "  --node <path>        absolute path to the owned Node interpreter",
  `  --profile <id>       one of ${PROFILE_IDS.join(" | ")}; omitted runs all three`,
  "  --json               print the GuardReport as one JSON object",
].join("\n");

const HOME_USAGE = [
  "usage: hub dsh home [--state-dir <dir>] [--json]",
  "       hub dsh home --help",
  "",
  "  --state-dir <dir>  absolute Hub state directory; defaults to MSTAR_HUB_STATE_DIR",
  "  --json             print the opened home identity as one JSON object",
  "",
  "  MSTAR_DSH_HOME must be an absolute path to the managed home.",
].join("\n");

/** The flags this subcommand accepts; any other flag is a usage error, never ignored. */
const FLAGS: readonly string[] = ["--executable", "--dsh-home", "--node", "--profile", "--json"];

/** The flags `dsh home` accepts; `--state-dir` names the directory the home must not alias. */
const HOME_FLAGS: readonly string[] = ["--state-dir", "--json"];

interface Parsed {
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, string>;
}

/** Flags that carry no value; recorded as `"true"` without consuming the following argument. */
const VALUELESS: Readonly<Record<string, true>> = { "--json": true };

/** A refused argv: a flag without its value, or the same flag twice. */
type ParseFailure = "missing-value" | "duplicate";

/**
 * Every other `--name value` pair is taken as a flag; which ones this command accepts is checked later.
 * A repeated flag is refused rather than overwritten, so no earlier occurrence can be validated away.
 */
function parse(argv: readonly string[]): Parsed | ParseFailure {
  const positionals: string[] = [];
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    if (flags.has(arg)) return "duplicate";
    if (VALUELESS[arg] === true) {
      flags.set(arg, "true");
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) return "missing-value";
    flags.set(arg, value);
    index += 1;
  }
  return { positionals, flags };
}

function usage(out: Output, message?: string, text: string = USAGE): number {
  out(`${message === undefined ? "" : `${message}\n`}${text}\n`);
  return 2;
}

/** One aligned line per profile: id, version, then the status. */
function profileLines(report: GuardReport): string[] {
  const version = report.version ?? "-";
  if (report.profiles.length === 0) return [];
  const rows = report.profiles.map((profile) => ({
    id: profile.id,
    version,
    status: profile.ok ? "pass" : "fail",
  }));
  const idWidth = Math.max(...rows.map((row) => row.id.length));
  const versionWidth = Math.max(...rows.map((row) => row.version.length));
  return rows.map((row) => `${row.id.padEnd(idWidth)}  ${row.version.padEnd(versionWidth)}  ${row.status}`);
}

/**
 * One physical line: CR/LF, other C0/C1 controls and U+2028/U+2029 become visible escapes, so a
 * child cannot move the cursor, erase a line or split the diagnostic it appears in.
 */
export function oneLine(value: string): string {
  // oxlint-disable-next-line no-control-regex -- escaping these controls is the point
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (char) =>
    char === "\n" ? "\\n" : char === "\r" ? "\\r" : char === "\t" ? "\\t" : `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** One line per violation: kind, profile, the offending path or row, then the cause. */
export function violationLine(violation: GuardViolation): string {
  return oneLine(violationLayout(violation));
}

function violationLayout(violation: GuardViolation): string {
  switch (violation.kind) {
    case "version":
      return `version  expected ${violation.expected} found ${violation.found ?? "-"}`;
    case "launch":
      return ["launch", violation.profile ?? "-", `${violation.stage}:${violation.code}`, violation.message].join("  ");
    case "snapshot":
      return [
        "snapshot",
        violation.profile,
        violation.path,
        `expected ${JSON.stringify(violation.expected)} found ${JSON.stringify(violation.found)}`,
      ].join("  ");
    case "boundary":
      return ["boundary", violation.profile, violation.row ?? violation.rule, `${violation.rule}: ${violation.message}`].join("  ");
    case "snapshot_pin":
      return `snapshot_pin  expected ${violation.expected} found ${violation.found}`;
  }
}

function human(report: GuardReport): string {
  const version = report.version ?? "-";
  const passed = report.profiles.filter((profile) => profile.ok).length;
  const count = report.violations.length;
  const passCount = `${passed}/${report.profiles.length} profiles`;
  const summary = report.ok
    ? `dsh ${version} pass ${passCount}`
    : `dsh ${version} fail ${passCount}, ${count} violation${count === 1 ? "" : "s"}`;
  const lines = [summary, ...profileLines(report), ...report.violations.map(violationLine)];
  // Retained evidence is rendered beside the verdict, never folded into it.
  for (const item of report.cleanup ?? []) lines.push(`cleanup  ${oneLine(item)}`);
  for (const item of report.recovery ?? []) lines.push(`recovery  ${oneLine(item)}`);
  return `${lines.join("\n")}\n`;
}

/**
 * `hub dsh assert` — `0` when the guard passes, `1` for any violation, `2` for a usage error.
 * `assert` is the guard seam; the flags reach it as one target and one profile list.
 */
export async function dshAssertCommand(
  argv: readonly string[],
  out: Output,
  assert: typeof assertDsh = assertDsh,
): Promise<number> {
  if (argv.length === 1 && argv[0] === "--help") {
    out(`${USAGE}\n`);
    return 0;
  }
  const parsed = parse(argv);
  if (parsed === "missing-value") return usage(out, "error: a flag is missing its value");
  if (parsed === "duplicate") return usage(out, "error: a flag is repeated; see the usage below");
  // A diagnostic never repeats what the caller supplied: an argument can be a credential,
  // and usage output commonly lands in CI logs.
  if (parsed.positionals.length > 0) return usage(out, "error: unexpected argument; see the usage below");
  if ([...parsed.flags.keys()].some((name) => !FLAGS.includes(name))) {
    return usage(out, "error: unknown flag; see the usage below");
  }

  const executable = parsed.flags.get("--executable");
  if (executable === undefined) return usage(out, "error: --executable is required");
  if (!isAbsolute(executable)) return usage(out, "error: --executable must be an absolute path");
  const dshHome = parsed.flags.get("--dsh-home");
  if (dshHome === undefined) return usage(out, "error: --dsh-home is required");
  if (!isAbsolute(dshHome)) return usage(out, "error: --dsh-home must be an absolute path");
  const node = parsed.flags.get("--node");
  if (node === undefined) return usage(out, "error: --node is required");
  if (!isAbsolute(node)) return usage(out, "error: --node must be an absolute path");

  let profiles: readonly ProfileId[] | undefined;
  const profile = parsed.flags.get("--profile");
  if (profile !== undefined) {
    const id = PROFILE_IDS.find((candidate) => candidate === profile);
    if (id === undefined) return usage(out, `error: --profile must be one of ${PROFILE_IDS.join(" | ")}`);
    profiles = [id];
  }

  // This command is its own CLI boundary: the shared lock root is explicit, never a home fallback.
  const lockDir = process.env["MSTAR_LOCK_DIR"];
  if (lockDir !== undefined && lockDir !== "") configureLockRoot(lockDir);

  const target: DshTarget = { executable, node, dshHome };
  let report: GuardReport;
  try {
    report = await assert(target, profiles === undefined ? {} : { profiles });
  } catch (error) {
    // One report on every path: a rejected assert is still a launch/ASSERT_FAILED result, never a stack.
    report = {
      ok: false,
      version: null,
      profiles: [],
      violations: [
        {
          kind: "launch",
          stage: "version",
          code: "ASSERT_FAILED",
          message: `ASSERT_FAILED: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
    };
  }
  // Redact the structured report before serialization: redacting JSON text can consume its envelope.
  const redacted = redactReport(report);
  out(parsed.flags.has("--json") ? `${JSON.stringify(redacted)}\n` : redact(human(redacted)));
  return redacted.ok ? 0 : 1;
}

/** The seams a test uses to observe the managed-home lifetime; production is the real resolve/open. */
export interface DshHomeSeams {
  readonly resolve?: (value: string | undefined, stateDir: string) => ManagedHomeResolution | ManagedHomeRefusal;
  readonly open?: (resolved: ManagedHomeResolution) => ManagedHome;
}

/**
 * One error object (JSON) or the human message plus its cleanup residues.
 * `cleanup` is the recovery evidence a failed cleanup left behind, not part of the classification.
 */
function homeFailure(
  out: Output,
  json: boolean,
  code: string,
  message: string,
  cleanup?: readonly string[],
): number {
  const residues = cleanup ?? [];
  if (json) {
    out(`${JSON.stringify({ error: { code, message, details: residues.length === 0 ? {} : { cleanup: residues } } })}\n`);
  } else {
    out(`${[message, ...residues.map((residue) => `cleanup: ${residue}`)].join("\n")}\n`);
  }
  return 1;
}

/**
 * `hub dsh home` — resolves and opens the managed production home named by `MSTAR_DSH_HOME`, prints
 * its pinned identity and closes the descriptor. Resolution is pure, so a refusal answers before any
 * directory is created or mutated; `0` on success, `1` for a refusal, `2` for a usage error.
 */
export async function dshHomeCommand(
  argv: readonly string[],
  out: Output,
  seams: DshHomeSeams = {},
): Promise<number> {
  if (argv.length === 1 && argv[0] === "--help") {
    out(`${HOME_USAGE}\n`);
    return 0;
  }
  const parsed = parse(argv);
  if (parsed === "missing-value") return usage(out, "error: a flag is missing its value", HOME_USAGE);
  if (parsed === "duplicate") return usage(out, "error: a flag is repeated; see the usage below", HOME_USAGE);
  if (parsed.positionals.length > 0) return usage(out, "error: unexpected argument; see the usage below", HOME_USAGE);
  const flags = parsed.flags;
  if ([...flags.keys()].some((name) => !HOME_FLAGS.includes(name))) {
    return usage(out, "error: unknown flag; see the usage below", HOME_USAGE);
  }
  const json = flags.has("--json");
  const flagged = flags.get("--state-dir");
  // Syntax before any file I/O, as for the root commands: an explicit relative path is usage, not a read.
  if (flagged !== undefined && !isAbsolute(flagged)) {
    return usage(out, "--state-dir must be an absolute path", HOME_USAGE);
  }

  // Compared against the home only; `resolveStateDir` validates the path and never creates it.
  const stateDir = resolveStateDir(flagged ?? process.env.MSTAR_HUB_STATE_DIR);
  if (!stateDir.ok) return homeFailure(out, json, stateDir.code, stateDir.message);

  const resolution = (seams.resolve ?? resolveManagedHome)(process.env.MSTAR_DSH_HOME, stateDir.dir);
  if (!resolution.ok) return homeFailure(out, json, resolution.code, resolution.message);

  let home: ManagedHome;
  try {
    home = await (seams.open ?? openManagedHome)(resolution);
  } catch (error) {
    if (!(error instanceof ManagedHomeError)) throw error;
    return homeFailure(out, json, error.code, error.message, error.cleanup);
  }
  try {
    home.close();
  } catch (error) {
    // Success is printed only once the pin is released; a failed close is one classified failure.
    const cause = error instanceof Error ? error.message : String(error);
    return homeFailure(out, json, "DSH_HOME_UNWRITABLE", `DSH_HOME_UNWRITABLE: ${home.identity.path}: ${cause}`, [
      `${home.identity.path} (held descriptor): ${cause}`,
      ...(home.cleanup ?? []),
    ]);
  }
  const residue = home.cleanup ?? [];
  out(
    json
      ? `${JSON.stringify(residue.length === 0 ? home.identity : { ...home.identity, cleanup: residue })}\n`
      : `dsh home ${home.identity.path}\n${residue.map((item) => `cleanup: ${item}\n`).join("")}`,
  );
  return 0;
}
