#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openFactoryNotepad } from "../workspace/factory-notepad.ts";
import { resolveFactoryRuntimeContext } from "../workspace/factory-runtime-context.ts";
import { escalateToHuman, escalationInput, type EscalationResult } from "../workspace/factory-tools.ts";

export type Output = (text: string) => void;

const USAGE =
  "usage: factory-tools --state-dir <dir> --factory-id <id> --request-id <id> --reason-code <code>";

/** The complete flag set; anything else — including `--summary` and `--factory-dir` — is usage. */
const FLAGS = ["--state-dir", "--factory-id", "--request-id", "--reason-code"] as const;

type Parsed = ReadonlyMap<(typeof FLAGS)[number], string>;

/** Every flag is required exactly once and carries a value; positionals are refused. */
function parse(argv: readonly string[]): Parsed | undefined {
  const flags = new Map<(typeof FLAGS)[number], string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    const name = FLAGS.find((flag) => flag === arg);
    if (name === undefined || flags.has(name)) return undefined;
    const value = argv[index + 1];
    // Only a known flag in value position is a missing value: a `--`-prefixed token is a legal
    // opaque request id, and the shared validator owns what a value may contain.
    if (value === undefined || FLAGS.some((flag) => flag === value)) return undefined;
    flags.set(name, value);
    index += 1;
  }
  return flags.size === FLAGS.length ? flags : undefined;
}

function usage(out: Output): number {
  out(`${USAGE}\n`);
  return 2;
}

/**
 * `factory-tools` — one JSON object on stdout: exit 0 when the escalation is recorded or was already
 * recorded, 1 for every refusal/reconciliation/failure, 2 for a usage error (nothing is opened).
 */
export function cli(argv: readonly string[], out: Output): number {
  if (argv.length === 1 && argv[0] === "--help") {
    out(`${USAGE}\n`);
    return 0;
  }
  const flags = parse(argv);
  if (flags === undefined) return usage(out);
  const stateDir = flags.get("--state-dir");
  const factoryId = flags.get("--factory-id");
  const requestId = flags.get("--request-id");
  const reasonCode = flags.get("--reason-code");
  if (stateDir === undefined || factoryId === undefined || requestId === undefined || reasonCode === undefined) {
    return usage(out);
  }

  // The core's own closed-input rule runs before any directory or notepad access, so a bad value
  // leaves a fresh state directory untouched.
  const input = escalationInput({ requestId, reasonCode });
  if (input === null) return usage(out);

  // The canonical resolver is the only factory-root authority; there is no directory argument.
  const resolved = resolveFactoryRuntimeContext({ stateDir, factoryId });
  if (!resolved.ok) {
    out(`${JSON.stringify({ error: resolved.error })}\n`);
    return 1;
  }
  const context = resolved.value;

  let owner;
  try {
    owner = openFactoryNotepad(context);
  } catch {
    out(
      `${JSON.stringify({
        error: {
          code: "FACTORY_NOTEPAD_UNAVAILABLE",
          message: "The factory notepad could not be opened",
          details: {},
        },
      })}\n`,
    );
    return 1;
  }

  let result: EscalationResult;
  try {
    result = escalateToHuman(owner, input);
  } finally {
    owner.close();
  }
  out(`${JSON.stringify(result)}\n`);
  return result.status === "escalated" || result.status === "duplicate" ? 0 : 1;
}

/** `argv[1]` keeps the invoked path while the module resolves to its real path. */
function isEntryPoint(moduleUrl: string): boolean {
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
  process.exitCode = cli(process.argv.slice(2), (text) => process.stdout.write(text));
}
