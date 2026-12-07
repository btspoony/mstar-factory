#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openFactoryNotepad } from "../workspace/factory-notepad.ts";
import { resolveFactoryRuntimeContext } from "../workspace/factory-runtime-context.ts";
import {
  escalateToHuman,
  escalationInput,
  reconcilePendingEscalations,
  type EscalationResult,
} from "../workspace/factory-tools.ts";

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

/** One controlled notepad refusal on stdout; the cause is the core's own message. */
function notepadUnavailable(out: Output, message: string): number {
  out(
    `${JSON.stringify({
      error: { code: "FACTORY_NOTEPAD_UNAVAILABLE", message, details: {} },
    })}\n`,
  );
  return 1;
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
  // Escalation requires an existing factory root, so a mistyped id refuses instead of materializing
  // a fresh one. A root on disk is the precondition, not registry membership: the CLI reads no
  // registry, and an unlisted root that exists still accepts the escalation.
  const resolved = resolveFactoryRuntimeContext({ stateDir, factoryId, requireExisting: true });
  if (!resolved.ok) {
    out(`${JSON.stringify({ error: resolved.error })}\n`);
    return 1;
  }
  const context = resolved.value;

  let owner;
  try {
    owner = openFactoryNotepad(context);
  } catch (cause) {
    // The opener's own cause crosses: an unusable file and a missing root read differently.
    return notepadUnavailable(
      out,
      `The factory notepad could not be opened: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  // The restart-discovery precondition, not the Hub's full boundary: a failed discovery refuses here
  // exactly as it does at Hub owner open, so this call never runs against an unread state. The
  // discovered escalations themselves stay for the Hub's operator surface to report — the CLI has no
  // operator read of its own, so it neither inspects nor echoes them.
  const reconciled = reconcilePendingEscalations(owner);
  if (!reconciled.ok) {
    owner.close();
    return notepadUnavailable(out, `The factory notepad could not be reconciled: ${reconciled.error.message}`);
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
