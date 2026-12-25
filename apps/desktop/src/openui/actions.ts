/**
 * Closed safe action whitelist and validator for OpenUI dynamic canvas boards.
 *
 * Security & honesty invariants (Spike F4 Guardrail #3):
 * - Generic `Mutation`, HTTP fetch verbs, `@OpenUrl`, `http(s)://`, `javascript:`,
 *   `eval`, and `<script>` / HTML injection are strictly rejected.
 * - `decide_l2` with a hardcoded option (`optionId`, `option_id`, `choice`,
 *   `selectedOptionId`, `defaultOption`, `preselected`, `selected`) originating
 *   outside `DecisionCard` (in particular from `ActionBar`) is ALWAYS rejected.
 * - `decide_l2` from `DecisionCard` is marked `requiresHumanConfirmation: true`
 *   so execution can only occur on an explicit human click.
 */
import { DECISION_CARD_PRESELECTION_FIELD_SET } from "./library-schema";

export const SAFE_ACTION_NAMES = [
  "decide_l2",
  "open_mstar_view",
  "focus_herdr",
  "inspect_mind",
  "pin_board",
  "dismiss_board",
  "@ToAssistant",
] as const;

export type SafeOpenUIActionName = (typeof SAFE_ACTION_NAMES)[number];

const SAFE_ACTION_SET: ReadonlySet<string> = new Set(SAFE_ACTION_NAMES);

export type OpenUIActionOrigin = "DecisionCard" | "ActionBar" | "ArtifactLink" | "unknown";

export type OpenUIActionErrorCode =
  | "ACTION_UNKNOWN"
  | "ACTION_MUTATION_FORBIDDEN"
  | "ACTION_URL_FORBIDDEN"
  | "ACTION_INJECTION_FORBIDDEN"
  | "ACTION_DECIDE_L2_PRESELECTION_FORBIDDEN"
  | "ACTION_INVALID_PARAMS";

export interface RawOpenUIActionInput {
  readonly label?: string;
  readonly action: string;
  readonly tone?: "primary" | "secondary" | "danger" | "ghost";
  readonly params?: Readonly<Record<string, unknown>>;
}

export type SafeOpenUIAction =
  | {
      readonly action: "decide_l2";
      readonly label: string;
      readonly tone?: "primary" | "secondary" | "danger" | "ghost";
      readonly params: Readonly<Record<string, unknown>>;
      readonly requiresHumanConfirmation: true;
      readonly navigationOnly: boolean;
    }
  | {
      readonly action:
        | "open_mstar_view"
        | "focus_herdr"
        | "inspect_mind"
        | "pin_board"
        | "dismiss_board"
        | "@ToAssistant";
      readonly label: string;
      readonly tone?: "primary" | "secondary" | "danger" | "ghost";
      readonly params: Readonly<Record<string, unknown>>;
    };

export type OpenUIActionValidationResult =
  | { readonly ok: true; readonly value: SafeOpenUIAction }
  | {
      readonly ok: false;
      readonly code: OpenUIActionErrorCode;
      readonly action: string;
      readonly message: string;
    };

const FORBIDDEN_MUTATION_NAMES = new Set([
  "mutation",
  "@mutation",
  "http",
  "fetch",
  "post",
  "put",
  "patch",
  "delete",
  "http_get",
  "http_post",
  "http_put",
  "http_patch",
  "http_delete",
  "graphql",
]);

const FORBIDDEN_URL_NAMES = new Set([
  "@openurl",
  "openurl",
  "open_url",
  "navigate",
  "redirect",
  "href",
]);

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const DECISION_OPTION_KEYS_LOWER: ReadonlySet<string> = new Set([
  ...[...DECISION_CARD_PRESELECTION_FIELD_SET].map((k) => k.toLowerCase()),
  "optionid",
  "option_id",
  "choice",
  "choiceid",
  "choice_id",
  "selectedoptionid",
  "defaultoption",
  "defaultoptionid",
  "preselected",
  "selected",
]);

const DANGEROUS_URL_PATTERN = /(?:^\/\/|(?:https?|javascript|vbscript|data|file|ftp|wss?):)/i;
const HTML_OR_SCRIPT_PATTERN = /(?:<\s*script\b|<\/?[a-z][a-z0-9-]*\b[^>]*>|\beval\s*\(|\bnew\s+Function\b)/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 16 || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1));
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (UNSAFE_KEYS.has(key)) continue;
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      out[key] = sanitizeValue(value[key], depth + 1);
    }
    return out;
  }
  return value;
}

function sanitizeParams(input: unknown): Record<string, unknown> {
  if (!isPlainRecord(input)) return {};
  return sanitizeValue(input, 0) as Record<string, unknown>;
}

function containsDangerousUrlOrInjection(
  value: unknown,
  depth = 0,
): "url" | "injection" | null {
  if (depth > 8) return "injection";
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (DANGEROUS_URL_PATTERN.test(trimmed)) return "url";
    if (HTML_OR_SCRIPT_PATTERN.test(trimmed)) return "injection";
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = containsDangerousUrlOrInjection(item, depth + 1);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (isPlainRecord(value)) {
    for (const k of Object.keys(value)) {
      if (UNSAFE_KEYS.has(k)) continue;
      if (!Object.prototype.hasOwnProperty.call(value, k)) continue;
      if (HTML_OR_SCRIPT_PATTERN.test(k)) return "injection";
      const hit = containsDangerousUrlOrInjection(value[k], depth + 1);
      if (hit !== null) return hit;
    }
  }
  return null;
}

function containsHardcodedDecisionOption(value: unknown, depth = 0): string | null {
  if (depth > 6) return "<max_depth_exceeded>";
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = containsHardcodedDecisionOption(item, depth + 1);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (isPlainRecord(value)) {
    for (const key of Object.keys(value)) {
      if (UNSAFE_KEYS.has(key)) continue;
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      const val = value[key];
      if (
        DECISION_OPTION_KEYS_LOWER.has(key.toLowerCase()) &&
        val !== undefined &&
        val !== null &&
        val !== ""
      ) {
        return key;
      }
      const nested = containsHardcodedDecisionOption(val, depth + 1);
      if (nested !== null) return nested;
    }
  }
  return null;
}

function normalizeActionName(rawName: string): string {
  const trimmed = rawName.trim();
  if (trimmed === "ToAssistant" || trimmed === "continue_conversation") {
    return "@ToAssistant";
  }
  if (trimmed.startsWith("@") && trimmed !== "@ToAssistant") {
    const withoutAt = trimmed.slice(1);
    if (SAFE_ACTION_SET.has(withoutAt)) {
      return withoutAt;
    }
  }
  return trimmed;
}

function extractCallActionNameAndMessage(raw: string): {
  readonly actionName: string;
  readonly inlineMessage?: string;
} {
  const trimmed = raw.trim();
  const toAssistantMatch = /^@?ToAssistant\s*\(\s*["']([^"']*)["']/.exec(trimmed);
  if (toAssistantMatch !== null) {
    return { actionName: "@ToAssistant", inlineMessage: toAssistantMatch[1] };
  }
  const parenIndex = trimmed.indexOf("(");
  if (parenIndex > 0 && trimmed.endsWith(")")) {
    return { actionName: trimmed.slice(0, parenIndex).trim() };
  }
  return { actionName: trimmed };
}

function sanitizeTone(
  tone: unknown,
): "primary" | "secondary" | "danger" | "ghost" | undefined {
  if (tone === "primary" || tone === "secondary" || tone === "danger" || tone === "ghost") {
    return tone;
  }
  return undefined;
}

/**
 * Validates and normalizes an OpenUI action descriptor against the closed safe
 * whitelist and origin component rules.
 */
export function validateOpenUIAction(
  input: RawOpenUIActionInput,
  originComponent: OpenUIActionOrigin = "unknown",
): OpenUIActionValidationResult {
  if (!isPlainRecord(input) || typeof input.action !== "string") {
    return {
      ok: false,
      code: "ACTION_INVALID_PARAMS",
      action: "",
      message: "Action descriptor must be an object with a string `action` field.",
    };
  }

  const rawAction = input.action.trim();
  if (rawAction.length === 0) {
    return {
      ok: false,
      code: "ACTION_INVALID_PARAMS",
      action: rawAction,
      message: "Action name cannot be empty.",
    };
  }

  if (HTML_OR_SCRIPT_PATTERN.test(rawAction) || rawAction.toLowerCase() === "eval") {
    return {
      ok: false,
      code: "ACTION_INJECTION_FORBIDDEN",
      action: rawAction,
      message: `Action "${rawAction}" contains forbidden script or eval syntax.`,
    };
  }

  if (DANGEROUS_URL_PATTERN.test(rawAction.trim())) {
    return {
      ok: false,
      code: "ACTION_URL_FORBIDDEN",
      action: rawAction,
      message: `Action "${rawAction}" contains a forbidden URL scheme.`,
    };
  }

  const { actionName: parsedName, inlineMessage } = extractCallActionNameAndMessage(rawAction);
  const lowerParsed = parsedName.toLowerCase();

  if (FORBIDDEN_MUTATION_NAMES.has(lowerParsed) || lowerParsed.startsWith("mutation.")) {
    return {
      ok: false,
      code: "ACTION_MUTATION_FORBIDDEN",
      action: rawAction,
      message: `Generic mutation action "${rawAction}" is forbidden on the canvas.`,
    };
  }

  if (FORBIDDEN_URL_NAMES.has(lowerParsed)) {
    return {
      ok: false,
      code: "ACTION_URL_FORBIDDEN",
      action: rawAction,
      message: `External URL action "${rawAction}" is forbidden on the canvas.`,
    };
  }

  const normalizedName = normalizeActionName(parsedName);
  if (!SAFE_ACTION_SET.has(normalizedName)) {
    return {
      ok: false,
      code: "ACTION_UNKNOWN",
      action: rawAction,
      message: `Action "${rawAction}" is not in the safe OpenUI action whitelist.`,
    };
  }

  const params: Record<string, unknown> = sanitizeParams(input.params);
  if (inlineMessage !== undefined && params.message === undefined) {
    params.message = inlineMessage;
  }

  const rawTextRisk = containsDangerousUrlOrInjection(rawAction);
  const labelRisk = typeof input.label === "string" ? containsDangerousUrlOrInjection(input.label) : null;
  const paramRisk = containsDangerousUrlOrInjection(params);
  const risk = rawTextRisk ?? labelRisk ?? paramRisk;
  if (risk === "url") {
    return {
      ok: false,
      code: "ACTION_URL_FORBIDDEN",
      action: normalizedName,
      message: `Action "${normalizedName}" contains a forbidden URL scheme in its label or params.`,
    };
  }
  if (risk === "injection") {
    return {
      ok: false,
      code: "ACTION_INJECTION_FORBIDDEN",
      action: normalizedName,
      message: `Action "${normalizedName}" contains forbidden HTML/script injection content.`,
    };
  }

  const label = typeof input.label === "string" && input.label.trim().length > 0
    ? input.label.trim()
    : normalizedName;
  const tone = sanitizeTone(input.tone);

  if (normalizedName === "decide_l2") {
    const hardcodedKey = containsHardcodedDecisionOption(params);
    if (originComponent !== "DecisionCard" && hardcodedKey !== null) {
      return {
        ok: false,
        code: "ACTION_DECIDE_L2_PRESELECTION_FORBIDDEN",
        action: "decide_l2",
        message: `Origin "${originComponent}" is forbidden from hardcoding "${hardcodedKey}" on decide_l2.`,
      };
    }
    return {
      ok: true,
      value: {
        action: "decide_l2",
        label,
        tone,
        params,
        requiresHumanConfirmation: true,
        navigationOnly: originComponent !== "DecisionCard",
      },
    };
  }

  return {
    ok: true,
    value: {
      action: normalizedName as Exclude<SafeOpenUIActionName, "decide_l2">,
      label,
      tone,
      params,
    },
  };
}

/** Alias preserving clean naming for callers normalizing untrusted action entries. */
export function normalizeSafeAction(
  raw: RawOpenUIActionInput,
  originComponent: OpenUIActionOrigin = "unknown",
): OpenUIActionValidationResult {
  return validateOpenUIAction(raw, originComponent);
}
