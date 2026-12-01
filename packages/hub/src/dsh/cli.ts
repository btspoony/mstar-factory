import { isAbsolute } from "node:path";
import { assertDsh, type GuardReport, type GuardViolation } from "./guard.ts";
import { PROFILE_IDS, type DshTarget, type ProfileId } from "./pin.ts";

export type Output = (text: string) => void;

const USAGE = [
  "usage: hub dsh assert --executable <path> --dsh-home <path> [--node <path>] [--profile <id>] [--json]",
  "       hub dsh assert --help",
  "",
  "  --executable <path>  absolute path to <prefix>/node_modules/@deepseek-ai/dsh/lib/bin.js",
  "  --dsh-home <path>    absolute path to an isolated, already created DSH_HOME",
  "  --node <path>        absolute path to the Node interpreter; defaults to this process",
  `  --profile <id>       one of ${PROFILE_IDS.join(" | ")}; omitted runs all three`,
  "  --json               print the GuardReport as one JSON object",
].join("\n");

/** The flags this subcommand accepts; any other flag is a usage error, never ignored. */
const FLAGS: readonly string[] = ["--executable", "--dsh-home", "--node", "--profile", "--json"];

interface Parsed {
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, string>;
}

/** Flags that carry no value; recorded as `"true"` without consuming the following argument. */
const VALUELESS: Readonly<Record<string, true>> = { "--json": true };

/** Every other `--name value` pair is taken as a flag; which ones this command accepts is checked later. */
function parse(argv: readonly string[]): Parsed | undefined {
  const positionals: string[] = [];
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    if (VALUELESS[arg] === true) {
      flags.set(arg, "true");
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) return undefined;
    flags.set(arg, value);
    index += 1;
  }
  return { positionals, flags };
}

/** A flag value, with the empty string treated as absent (a shell can pass `--dsh-home ""`). */
function valueOf(parsed: Parsed, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return value === undefined || value === "" ? undefined : value;
}

function usage(out: Output, message?: string): number {
  out(`${message === undefined ? "" : `${message}\n`}${USAGE}\n`);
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

/** One line per violation: kind, profile, the offending path or row, then the cause. */
function violationLine(violation: GuardViolation): string {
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
  if (parsed === undefined) return usage(out, "error: a flag is missing its value");
  if (parsed.positionals.length > 0) return usage(out, `error: unexpected argument ${parsed.positionals[0] ?? ""}`);
  const foreign = [...parsed.flags.keys()].find((name) => !FLAGS.includes(name));
  if (foreign !== undefined) return usage(out, `error: unknown flag ${foreign}`);

  const executable = valueOf(parsed, "--executable");
  if (executable === undefined) return usage(out, "error: --executable is required");
  if (!isAbsolute(executable)) return usage(out, "error: --executable must be an absolute path");
  const dshHome = valueOf(parsed, "--dsh-home");
  if (dshHome === undefined) return usage(out, "error: --dsh-home is required");
  if (!isAbsolute(dshHome)) return usage(out, "error: --dsh-home must be an absolute path");
  const node = valueOf(parsed, "--node");
  if (node !== undefined && !isAbsolute(node)) return usage(out, "error: --node must be an absolute path");

  let profiles: readonly ProfileId[] | undefined;
  const profile = valueOf(parsed, "--profile");
  if (profile !== undefined) {
    const id = PROFILE_IDS.find((candidate) => candidate === profile);
    if (id === undefined) return usage(out, `error: unknown profile ${profile}`);
    profiles = [id];
  }

  const target: DshTarget = node === undefined ? { executable, dshHome } : { executable, dshHome, node };
  const report = await assert(target, profiles === undefined ? {} : { profiles });
  out(parsed.flags.has("--json") ? `${JSON.stringify(report)}\n` : human(report));
  return report.ok ? 0 : 1;
}
