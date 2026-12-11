import { nativeModule } from "nsh";

/** The frozen refusals of the read-only `hc` port. A refusal is always named
 * and always fails closed: it never answers an empty terminal list. */
export const HC_REFUSAL_CODES = [
  "HC_BINARY_NOT_FOUND",
  "HC_CORE_UNREACHABLE",
  "HC_CORE_UNSUPPORTED",
  "HC_RESPONSE_MALFORMED",
  "HC_LIST_REFUSED",
] as const;

export type HcRefusalCode = (typeof HC_REFUSAL_CODES)[number];

/** Fixed copy for each refusal; the core's own text never reaches a person. */
export const HC_REFUSAL_REASONS: Record<HcRefusalCode, string> = {
  HC_BINARY_NOT_FOUND: "hc is not an executable file at the configured path.",
  HC_CORE_UNREACHABLE: "the hc core did not answer on the connection.",
  HC_CORE_UNSUPPORTED: "the hc core does not offer the read-only protocol this app needs.",
  HC_RESPONSE_MALFORMED: "the hc core answered with a message this app cannot read.",
  HC_LIST_REFUSED: "the hc core refused to list terminals.",
};

export interface HcRefusal {
  readonly status: "unavailable";
  readonly code: HcRefusalCode;
  readonly reason: string;
  readonly detail?: string;
}

export interface HcTerminal {
  readonly address: string;
  readonly labels: Record<string, string>;
  readonly state: string;
}

export interface HcVersion {
  readonly status: "ok";
  readonly version: string;
  readonly methods: readonly string[];
}

export interface HcList {
  readonly status: "ok";
  readonly terminals: readonly HcTerminal[];
}

export type HcVersionResult = HcVersion | HcRefusal;
export type HcListResult = HcList | HcRefusal;

/** The exact difference between the live and the recorded addresses. */
export interface HcReconciliation {
  readonly matched: readonly string[];
  readonly labelledOnly: readonly string[];
  readonly recordedOnly: readonly string[];
}

/** What the `mstar-hc` module exports: each call answers JSON text. */
export interface NativeHcModule {
  version(hcPath: string): Promise<string>;
  list(hcPath: string, labels: Record<string, string>): Promise<string>;
}

interface NativeHcBinding {
  readonly Hc?: NativeHcModule;
}

let bound: NativeHcModule | null | undefined;

function nativeHc(): NativeHcModule | null {
  if (bound === undefined) {
    try {
      const binding = nativeModule<NativeHcBinding>("mstar-hc");
      bound = binding.Hc ?? (binding as unknown as NativeHcModule);
    } catch {
      bound = null;
    }
  }
  return bound;
}

/** The core's version and method list, after the minimum-version assertion. */
export async function version(
  hcPath: string,
  native?: NativeHcModule | null,
): Promise<HcVersionResult> {
  const module = native === undefined ? nativeHc() : native;
  if (!module) return unreachable();
  let raw: string;
  try {
    raw = await module.version(hcPath);
  } catch {
    return unreachable();
  }
  return parseVersion(raw);
}

/** The live terminals carrying every requested label. */
export async function list(
  hcPath: string,
  labels: Record<string, string>,
  native?: NativeHcModule | null,
): Promise<HcListResult> {
  const module = native === undefined ? nativeHc() : native;
  if (!module) return unreachable();
  let raw: string;
  try {
    raw = await module.list(hcPath, labels);
  } catch {
    return unreachable();
  }
  return parseList(raw);
}

/** The exact set reconciliation of the live and the recorded addresses, sorted,
 * duplicates collapsed. It reports and never acts: no terminal method exists
 * on this path, and the result is data for the caller's ownership alarm. */
export function reconcile(
  labelled: readonly string[],
  recorded: readonly string[],
): HcReconciliation {
  const live = new Set(labelled);
  const kept = new Set(recorded);
  const matched: string[] = [];
  const labelledOnly: string[] = [];
  const recordedOnly: string[] = [];
  for (const address of live) {
    (kept.has(address) ? matched : labelledOnly).push(address);
  }
  for (const address of kept) {
    if (!live.has(address)) recordedOnly.push(address);
  }
  return {
    matched: matched.sort(),
    labelledOnly: labelledOnly.sort(),
    recordedOnly: recordedOnly.sort(),
  };
}

export function parseVersion(raw: string): HcVersionResult {
  const value = parseJson(raw);
  if (value === null) return malformed();
  const answer = refusalOrOk(value.value);
  if (answer === null) return malformed();
  if (answer !== "ok") return answer;
  const fields = value.value as Fields;
  const methods = fields.methods;
  if (
    typeof fields.version !== "string" ||
    !Array.isArray(methods) ||
    !methods.every((method) => typeof method === "string")
  ) {
    return malformed();
  }
  return { status: "ok", version: fields.version, methods: methods as string[] };
}

export function parseList(raw: string): HcListResult {
  const value = parseJson(raw);
  if (value === null) return malformed();
  const answer = refusalOrOk(value.value);
  if (answer === null) return malformed();
  if (answer !== "ok") return answer;
  const terminals = (value.value as Fields).terminals;
  if (!Array.isArray(terminals)) return malformed();
  const kept: HcTerminal[] = [];
  for (const terminal of terminals) {
    const fields = fieldsOf(terminal);
    if (!fields || typeof fields.address !== "string" || typeof fields.state !== "string") {
      return malformed();
    }
    const labels = stringLabels(fields.labels);
    if (!labels) return malformed();
    kept.push({ address: fields.address, labels, state: fields.state });
  }
  return { status: "ok", terminals: kept };
}

type Fields = Record<string, unknown>;

function parseJson(raw: string): { value: unknown } | null {
  try {
    return { value: JSON.parse(raw) as unknown };
  } catch {
    return null;
  }
}

function fieldsOf(value: unknown): Fields | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : null;
}


function refusalOrOk(value: unknown): HcRefusal | "ok" | null {
  const answer = fieldsOf(value);
  if (!answer) return null;
  if (answer.status === "ok") return "ok";
  if (answer.status !== "unavailable") return null;
  if (typeof answer.code !== "string" || !isRefusalCode(answer.code)) return null;
  if (typeof answer.reason !== "string") return null;
  const detail = answer.detail;
  if (detail !== undefined && typeof detail !== "string") return null;
  // The core's own text never reaches a person: only the fixed copy for the
  // validated code is forwarded.
  const reason = HC_REFUSAL_REASONS[answer.code];
  return detail === undefined
    ? { status: "unavailable", code: answer.code, reason }
    : { status: "unavailable", code: answer.code, reason, detail };
}

function isRefusalCode(code: string): code is HcRefusalCode {
  return (HC_REFUSAL_CODES as readonly string[]).includes(code);
}

function stringLabels(value: unknown): Record<string, string> | null {
  const object = fieldsOf(value);
  if (!object) return null;
  const entries: [string, string][] = [];
  for (const [key, label] of Object.entries(object)) {
    if (typeof label !== "string") return null;
    entries.push([key, label]);
  }
  // `Object.fromEntries` defines own data properties, so a `__proto__` label
  // stays a label instead of reaching the inherited setter.
  return Object.fromEntries(entries);
}

function malformed(): HcRefusal {
  return {
    status: "unavailable",
    code: "HC_RESPONSE_MALFORMED",
    reason: HC_REFUSAL_REASONS.HC_RESPONSE_MALFORMED,
  };
}

function unreachable(): HcRefusal {
  return {
    status: "unavailable",
    code: "HC_CORE_UNREACHABLE",
    reason: HC_REFUSAL_REASONS.HC_CORE_UNREACHABLE,
  };
}
