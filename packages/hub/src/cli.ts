#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const DEFAULT_PORT = 4270;

const USAGE = [
  "usage: hub factory create <name> [--charter <file>] [--port <n>]",
  "       hub cell create <factoryId> --repo <path> --charter <file> [--base-port <n> --port-count <n>] [--port <n>]",
  "       hub status [--port <n>]",
  "       hub --help",
].join("\n");

/** Every flag takes a value; membership is the only thing the parser needs from it. */
const FLAGS: Readonly<Record<string, true>> = {
  "--charter": true,
  "--port": true,
  "--repo": true,
  "--base-port": true,
  "--port-count": true,
};

export type Output = (text: string) => void;

interface Parsed {
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, string>;
}

/** `--flag value` only: an unknown flag, a missing value or a value that looks like a flag refuses. */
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
    const value = argv[index + 1];
    if (FLAGS[arg] !== true || value === undefined || value.startsWith("--")) return undefined;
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

function usage(out: Output): number {
  out(`${USAGE}\n`);
  return 2;
}

async function request(
  out: Output,
  port: number,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
): Promise<number> {
  const url = `http://127.0.0.1:${port}${path}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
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

/**
 * `hub` — one JSON object per command: exit 0 on success, 1 when the body carries `error`,
 * 2 for a usage error (nothing is sent).
 */
export async function cli(
  argv: readonly string[],
  out: Output = (text) => void process.stdout.write(text),
): Promise<number> {
  if (argv.length === 1 && argv[0] === "--help") {
    out(`${USAGE}\n`);
    return 0;
  }

  const parsed = parse(argv);
  if (parsed === undefined) return usage(out);
  const port = portOf(parsed);
  if (port === undefined) return usage(out);

  const [command, sub, target, extra] = parsed.positionals;
  if (extra !== undefined) return usage(out);

  if (command === "status" && sub === undefined) return request(out, port, "GET", "/status");

  if (command === "factory" && sub === "create" && target !== undefined) {
    const charterPath = flag(parsed, "--charter");
    return request(out, port, "POST", "/factories", {
      name: target,
      ...(charterPath === undefined ? {} : { charterPath }),
    });
  }

  if (command === "cell" && sub === "create" && target !== undefined) {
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

    return request(out, port, "POST", `/factories/${encodeURIComponent(target)}/cells`, {
      repo,
      charterText,
      ...(slice === undefined ? {} : slice),
    });
  }

  return usage(out);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await cli(process.argv.slice(2));
}
