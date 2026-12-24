/**
 * The output boundary: shape-based redaction for every string that leaves the guard. The shapes are
 * deliberately narrow; a secret matching none of them, or split across fields, is not caught.
 */

/** A 43-character base64url run that is not a pure hex token (the Hub token shape). */
const BASE64URL_43 = /(?<![A-Za-z0-9_-])(?![0-9a-fA-F]{43}(?![A-Za-z0-9_-]))[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/;

/** `key`-shaped name, separator, then at least eight non-blank characters that are not a structure. */
const SECRET_PAIR = /(\b(?:api[_-]?key|token|secret|password)\b\s*["']?\s*[:=]\s*["']?)([^\s{[][^\s"']{7,})/i;

const SHAPES: readonly { readonly pattern: RegExp; readonly replacement: string }[] = [
  { pattern: /sk-[A-Za-z0-9_-]{16,}/, replacement: "[redacted]" },
  { pattern: /Bearer\s+\S{16,}/, replacement: "[redacted]" },
  { pattern: BASE64URL_43, replacement: "[redacted]" },
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/, replacement: "[redacted]" },
  { pattern: SECRET_PAIR, replacement: "$1[redacted]" },
];

/** The same shapes Phase 0 scans its captured child output and evidence with. */
export const CREDENTIAL_SHAPES: readonly RegExp[] = SHAPES.map((shape) => shape.pattern);

/** An object key whose value is a secret regardless of the value's own shape. */
const SECRET_NAME = /^(?:api[_-]?key|token|secret|password)$/i;

export function redact(text: string): string {
  let result = text;
  for (const shape of SHAPES) {
    result = result.replace(new RegExp(shape.pattern.source, `${shape.pattern.flags}g`), shape.replacement);
  }
  return result;
}

function redactAt(value: unknown, secret: boolean): unknown {
  if (typeof value === "string") return secret ? "[redacted]" : redact(value);
  if (Array.isArray(value)) return value.map((entry) => redactAt(entry, secret));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        // A credential-shaped key is redacted too; a secret-named key redacts every string below it.
        redact(key),
        redactAt(entry, secret || SECRET_NAME.test(key)),
      ]),
    );
  }
  return value;
}

export function redactValue(value: unknown): unknown {
  return redactAt(value, false);
}

/**
 * A diff path names the keys that led to a scalar, so a secret-named segment redacts the value even
 * when the value itself matches no credential shape (for example `[timer].config.apiKey`).
 */
export function redactPathValue(path: string, value: unknown): unknown {
  return redactAt(
    value,
    path.split(/[.[\]]+/).some((segment) => SECRET_NAME.test(segment)),
  );
}
