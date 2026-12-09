#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// A `.ts` specifier keeps `node cli.ts` runnable: Node's type stripping does not map `./x.js` to
// `./x.ts`. The package tsconfig allows it (it is already `noEmit`).
import { dshAssertCommand, dshHomeCommand } from "./dsh/cli.ts";
import { probeEnvironment, type ProbeReport } from "./env-probe.ts";
import { runtimeInstallCommand } from "./runtime/install-cli.ts";
import { serveMain, type ServeOptions } from "./serve.ts";
import { resolveStateDir } from "./state-dir.ts";
import { readToken } from "./token.ts";

const DEFAULT_PORT = 4270;

const USAGE = [
  "usage: hub factory create <name> [--charter <file>] [--state-dir <dir>] [--port <n>]",
  "       hub cell create <factoryId> --repo <path> --charter <file> [--base-port <n> --port-count <n>] [--state-dir <dir>] [--port <n>]",
  "       hub status [--port <n>]",
  "       hub serve",
  "       hub env probe [--json]",
  "       hub dsh assert --executable <path> --dsh-home <path> [--node <path>] [--profile <id>] [--json]",
  "       hub dsh home [--state-dir <dir>] [--json]",
  "       hub runtime install [--json]",
  "       hub --help",
].join("\n");

/** The flags each subcommand accepts; a known flag on the wrong command is a usage error. */
const COMMAND_FLAGS: Readonly<Record<string, readonly string[]>> = {
  "factory create": ["--charter", "--state-dir", "--port"],
  "cell create": ["--repo", "--charter", "--base-port", "--port-count", "--state-dir", "--port"],
  status: ["--port"],
  serve: [],
  "env probe": ["--json"],
};

export type Output = (text: string) => void;

interface Parsed {
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, string>;
}

/** Flags that carry no value; recorded as `"true"` without consuming the next token. */
const VALUELESS: Readonly<Record<string, true>> = { "--json": true };

/** Every other `--name value` pair is taken as a flag; a repeat is usage, not a silent override. */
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
    if (flags.has(arg)) return undefined;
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

function integer(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isInteger(value) ? value : undefined;
}

function portOf(parsed: Parsed): number | undefined {
  const raw = parsed.flags.get("--port");
  if (raw === undefined) return DEFAULT_PORT;
  const port = integer(raw);
  return port !== undefined && port >= 1 && port <= 65_535 ? port : undefined;
}

/** A flag value, with the empty string treated as absent (a shell can pass `--repo ""`). */
function flag(parsed: Parsed, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return value === undefined || value === "" ? undefined : value;
}

/** One JSON object on stdout; a body carrying `error` is a failure. */
function emit(out: Output, body: unknown): number {
  out(`${JSON.stringify(body)}\n`);
  return typeof body === "object" && body !== null && "error" in body ? 1 : 0;
}

function usage(out: Output, message?: string): number {
  out(`${message === undefined ? "" : `${message}\n`}${USAGE}\n`);
  return 2;
}

/** A flag the selected subcommand does not list is refused, never ignored; `undefined` = none. */
function foreignFlag(parsed: Parsed, command: string): string | undefined {
  const allowed = COMMAND_FLAGS[command];
  if (allowed === undefined) return undefined;
  for (const name of parsed.flags.keys()) {
    if (!allowed.includes(name)) return name;
  }
  return undefined;
}

/** `token` is sent only on POST: a read route is open and must not carry a bearer (A-21). */
async function request(
  out: Output,
  port: number,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
  token?: string,
): Promise<number> {
  const url = `http://127.0.0.1:${port}${path}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(method !== "POST" || token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (cause) {
    return emit(out, {
      error: { code: "HUB_UNREACHABLE", message: String(cause), details: { url } },
    });
  }

  const text = await response.text();
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return emit(out, {
      error: { code: "HUB_BAD_RESPONSE", message: text, details: { status: response.status, url } },
    });
  }
  return emit(out, payload);
}

type Auth =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly exit: number };

/** `--state-dir` syntax before any file I/O: an explicit relative path is usage, never a read. */
function stateDirUsage(parsed: Parsed, out: Output): number | undefined {
  const flagged = flag(parsed, "--state-dir");
  return flagged !== undefined && !isAbsolute(flagged)
    ? usage(out, "--state-dir must be an absolute path")
    : undefined;
}

/**
 * The bearer a mutating command needs: `--state-dir` or else `MSTAR_HUB_STATE_DIR`; the token is
 * read from `hub.token` there. Every failure answers before a request is built, so a missing state
 * dir, an unreadable token or no token never reaches the Hub.
 */
function authFor(parsed: Parsed, out: Output): Auth {
  const dir = resolveStateDir(flag(parsed, "--state-dir") ?? process.env.MSTAR_HUB_STATE_DIR);
  if (!dir.ok) {
    return { ok: false, exit: emit(out, { error: { code: dir.code, message: dir.message, details: {} } }) };
  }
  let token: string | undefined;
  try {
    token = readToken(dir.dir);
  } catch (cause) {
    return {
      ok: false,
      exit: emit(out, {
        error: {
          code: "HUB_TOKEN_UNREADABLE",
          message: String(cause),
          details: { dir: dir.dir },
        },
      }),
    };
  }
  if (token === undefined) {
    return {
      ok: false,
      exit: emit(out, {
        error: {
          code: "HUB_TOKEN_MISSING",
          message: `hub.token not found under ${dir.dir}`,
          details: { dir: dir.dir },
        },
      }),
    };
  }
  return { ok: true, token };
}

/** A port slice is both fields or neither; a lone or non-integer field is a usage error. */
function sliceOf(parsed: Parsed): { basePort: number; portCount: number } | "invalid" | undefined {
  const baseRaw = parsed.flags.get("--base-port");
  const countRaw = parsed.flags.get("--port-count");
  if (baseRaw === undefined && countRaw === undefined) return undefined;
  const basePort = integer(baseRaw);
  const portCount = integer(countRaw);
  if (basePort === undefined || portCount === undefined) return "invalid";
  return { basePort, portCount };
}

/** One aligned line per probe: id, version (or `-`), status, then the reason or the minimum. */
function probeLines(report: ProbeReport): string {
  const rows = report.probes.map((probe) => ({
    id: probe.id,
    version: probe.version ?? "-",
    status: probe.status,
    detail:
      probe.reason === undefined
        ? probe.required === null
          ? ""
          : `>= ${probe.required}`
        : `${probe.reason.code}: ${probe.reason.message}`,
  }));
  const idWidth = Math.max(...rows.map((row) => row.id.length));
  const versionWidth = Math.max(...rows.map((row) => row.version.length));
  const statusWidth = Math.max(...rows.map((row) => row.status.length));
  const lines = rows.map((row) =>
    [row.id.padEnd(idWidth), row.version.padEnd(versionWidth), row.status.padEnd(statusWidth), row.detail]
      .join("  ")
      .trimEnd(),
  );
  return `${lines.join("\n")}\n`;
}

/**
 * `hub` — one JSON object per command: exit 0 on success, 1 when the body carries `error`,
 * 2 for a usage error (nothing is sent).
 */
export async function cli(
  argv: readonly string[],
  out: Output = (text) => void process.stdout.write(text),
  probe: () => ProbeReport = probeEnvironment,
  serve: (options: ServeOptions) => Promise<number> = serveMain,
): Promise<number> {
  if (argv.length === 1 && argv[0] === "--help") {
    out(`${USAGE}\n`);
    return 0;
  }

  // The `dsh` subcommands parse their own argv: each has a second `--help` and its own flag table,
  // so neither the shared parser nor `COMMAND_FLAGS` sees them.
  if (argv[0] === "dsh" && argv[1] === "assert") return dshAssertCommand(argv.slice(2), out);
  if (argv[0] === "dsh" && argv[1] === "home") return dshHomeCommand(argv.slice(2), out);
  if (argv[0] === "runtime" && argv[1] === "install") return runtimeInstallCommand(argv.slice(2), out);

  const parsed = parse(argv);
  if (parsed === undefined) return usage(out);
  const port = portOf(parsed);
  if (port === undefined) return usage(out);

  const [command, sub, target, extra] = parsed.positionals;
  if (extra !== undefined) return usage(out);

  const name = command === undefined ? "" : sub === undefined ? command : `${command} ${sub}`;
  const foreign = foreignFlag(parsed, name);
  if (foreign !== undefined) return usage(out, `${foreign} is not a flag of \`hub ${name}\``);

  if (name === "serve" && target === undefined) return serve({ assertRuntime: true });

  if (name === "status" && target === undefined) return request(out, port, "GET", "/status");

  if (name === "env probe" && target === undefined) {
    const report = probe();
    const code = report.ok ? 0 : 1;
    if (parsed.flags.get("--json") === "true") {
      out(`${JSON.stringify(report)}\n`);
      return code;
    }
    out(probeLines(report));
    return code;
  }

  if (name === "factory create" && target !== undefined) {
    // Syntax before any file I/O: a relative --state-dir is usage 2, not a charter read.
    const syntax = stateDirUsage(parsed, out);
    if (syntax !== undefined) return syntax;
    const charterPath = flag(parsed, "--charter");
    if (charterPath === undefined) {
      const auth = authFor(parsed, out);
      if (!auth.ok) return auth.exit;
      return request(out, port, "POST", "/factories", { name: target }, auth.token);
    }

    // Same contract as `cell create`: a charter the caller cannot read never reaches the Hub.
    try {
      await readFile(charterPath, "utf8");
    } catch (cause) {
      return emit(out, {
        error: { code: "CHARTER_UNREADABLE", message: String(cause), details: { path: charterPath } },
      });
    }

    const auth = authFor(parsed, out);
    if (!auth.ok) return auth.exit;
    return request(
      out,
      port,
      "POST",
      "/factories",
      { name: target, charterPath: resolve(charterPath) },
      auth.token,
    );
  }

  if (name === "cell create" && target !== undefined) {
    const syntax = stateDirUsage(parsed, out);
    if (syntax !== undefined) return syntax;
    const repo = flag(parsed, "--repo");
    const charter = flag(parsed, "--charter");
    const slice = sliceOf(parsed);
    if (repo === undefined || charter === undefined || slice === "invalid") return usage(out);

    let charterText: string;
    try {
      charterText = await readFile(charter, "utf8");
    } catch (cause) {
      return emit(out, {
        error: { code: "CHARTER_UNREADABLE", message: String(cause), details: { path: charter } },
      });
    }

    const auth = authFor(parsed, out);
    if (!auth.ok) return auth.exit;

    return request(
      out,
      port,
      "POST",
      `/factories/${encodeURIComponent(target)}/cells`,
      {
        // Resolved here: the Hub's cwd is not the caller's, so `--repo .` must leave concrete.
        repo: resolve(repo),
        charterText,
        ...(slice === undefined ? {} : slice),
      },
      auth.token,
    );
  }

  return usage(out);
}

/**
 * Whether `moduleUrl` (the caller's own `import.meta.url`) is the invoked entry. Node resolves the
 * entry module to its real path while `argv[1]` keeps the invoked path, so a symlinked `hub` bin
 * must be compared after `realpathSync` on both sides.
 */
export function isEntryPoint(moduleUrl: string): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined) return false;
  const self = fileURLToPath(moduleUrl);
  try {
    return realpathSync(invoked) === realpathSync(self);
  } catch {
    return invoked === self;
  }
}

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await cli(process.argv.slice(2));
}
