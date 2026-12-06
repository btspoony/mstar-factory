#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openFactoryNotepad } from "../workspace/factory-notepad.ts";
import { isRegisteredFactory } from "../workspace/factory-registry.ts";
import { resolveFactoryRuntimeContext } from "../workspace/factory-runtime-context.ts";
import {
  escalateToHuman,
  escalationInput,
  failedEscalation,
  publicFactoryId,
  refusedEscalation,
  type EscalationResult,
} from "../workspace/factory-tools.ts";

export type Output = (text: string) => void;

const USAGE =
  "usage: factory-tools --state-dir <dir> --factory-id <id> --request-id <id> --reason-code <code>";

/** The complete flag set; anything else — including `--summary` and `--factory-dir` — is usage. */
const FLAGS = ["--state-dir", "--factory-id", "--request-id", "--reason-code"] as const;

type Parsed = ReadonlyMap<(typeof FLAGS)[number], string>;

/**
 * Every flag is required exactly once and carries a value; positionals are refused. `--name=value`
 * and `--name value` both work, and the separate value may begin with `--`, so an opaque id such as
 * `--review-42` is representable.
 */
function parse(argv: readonly string[]): Parsed | undefined {
  const flags = new Map<(typeof FLAGS)[number], string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    const separator = arg.indexOf("=");
    const name = FLAGS.find((flag) => flag === (separator === -1 ? arg : arg.slice(0, separator)));
    if (name === undefined || flags.has(name)) return undefined;
    const value = separator === -1 ? argv[index + 1] : arg.slice(separator + 1);
    if (value === undefined) return undefined;
    flags.set(name, value);
    if (separator === -1) index += 1;
  }
  return flags.size === FLAGS.length ? flags : undefined;
}

function usage(out: Output): number {
  out(`${USAGE}\n`);
  return 2;
}

function emit(out: Output, result: EscalationResult): number {
  out(`${JSON.stringify(result)}\n`);
  return result.status === "escalated" || result.status === "duplicate" ? 0 : 1;
}

/**
 * `factory-tools` — one JSON receipt on stdout: exit 0 when the escalation is recorded or was
 * already recorded, 1 for every refusal/reconciliation/failure, 2 only for help and malformed flag
 * syntax. A complete operation invocation never falls back to usage text.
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
  const args = { requestId, reasonCode };

  // The core's own closed-input rule runs before any directory, registry, or notepad access.
  const input = escalationInput(args);
  if (input === null) return emit(out, refusedEscalation(factoryId, args));

  // A path-shaped or otherwise unsafe selection is never looked up, and never echoed.
  if (publicFactoryId(factoryId) === "") {
    return emit(out, refusedEscalation(factoryId, input, "FACTORY_NOT_REGISTERED"));
  }

  // Registry identity is the only authority for a factory: the CLI selects one, never creates one.
  const registered = isRegisteredFactory(stateDir, factoryId);
  if (!registered.ok) {
    const code =
      registered.error.code === "FACTORY_REGISTRY_UNAVAILABLE"
        ? registered.error.code
        : "FACTORY_ROOT_UNSAFE";
    return emit(out, refusedEscalation(factoryId, input, code));
  }
  if (!registered.value) {
    return emit(out, refusedEscalation(factoryId, input, "FACTORY_NOT_REGISTERED"));
  }

  // The canonical resolver is the only factory-root authority; there is no directory argument.
  const resolved = resolveFactoryRuntimeContext({ stateDir, factoryId });
  if (!resolved.ok) return emit(out, refusedEscalation(factoryId, input, "FACTORY_ROOT_UNSAFE"));
  const context = resolved.value;

  let owner;
  try {
    owner = openFactoryNotepad(context);
  } catch {
    return emit(out, failedEscalation(factoryId, input, "FACTORY_NOTEPAD_OPEN_FAILED"));
  }

  let result: EscalationResult;
  try {
    result = escalateToHuman(owner, input);
  } finally {
    owner.close();
  }
  return emit(out, result);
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
