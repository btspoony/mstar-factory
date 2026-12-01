import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DSH_PIN } from "./pin.ts";
import { redact, redactPathValue, redactValue } from "./redact.ts";

const SHAPES: readonly { readonly name: string; readonly sentinel: string }[] = [
  { name: "sk- key", sentinel: `sk-${"A".repeat(24)}` },
  { name: "bearer token", sentinel: `Bearer ${"b".repeat(24)}` },
  { name: "hub token shape", sentinel: randomBytes(32).toString("base64url") },
  {
    name: "PEM block",
    sentinel: `-----BEGIN RSA PRIVATE KEY-----\n${randomBytes(32).toString("base64")}\n-----END RSA PRIVATE KEY-----`,
  },
  { name: "secret pair", sentinel: `"apiKey": "sentinel-value-0123456789"` },
];

const PRESERVED: readonly string[] = [
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  DSH_PIN.version,
  "factory-console-signin",
  "/a/b/c",
  "EXIT_NONZERO",
  "row authorization is disabled",
  '"authorization":{"disabled":true}',
  "apiKeyEnv: PATH",
];

describe("redact", () => {
  it.each(SHAPES)("replaces the $name alone", ({ sentinel }) => {
    const output = redact(sentinel);

    expect(output).toContain("[redacted]");
    expect(output).not.toContain(sentinel);
  });

  it.each(SHAPES)("replaces the $name inside a longer line", ({ sentinel }) => {
    const output = redact(`prefix ${sentinel} suffix`);

    expect(output).toContain("[redacted]");
    expect(output).not.toContain(sentinel);
    expect(output).toContain("prefix");
    expect(output).toContain("suffix");
  });

  it.each(PRESERVED)("preserves %s", (value) => {
    expect(redact(value)).toBe(value);
  });

  it("keeps the key name of a secret pair so the line stays readable", () => {
    expect(redact(`"apiKey": "sentinel-value-0123456789"`)).toBe('"apiKey": "[redacted]"');
  });

  it("redacts every shape in one text", () => {
    const text = SHAPES.map((shape) => shape.sentinel).join(" | ");

    const output = redact(text);

    for (const shape of SHAPES) expect(output).not.toContain(shape.sentinel);
    expect(output.match(/\[redacted\]/g)?.length).toBeGreaterThanOrEqual(SHAPES.length);
  });
});

describe("redactValue", () => {
  it("reaches strings nested in arrays and objects", () => {
    const sentinel = `sk-${"C".repeat(24)}`;

    const output = redactValue({ rows: [{ id: "tool-bash", note: `value ${sentinel}` }], list: [sentinel, 7, true, null] });

    expect(JSON.stringify(output)).not.toContain(sentinel);
    expect(output).toEqual({ rows: [{ id: "tool-bash", note: "value [redacted]" }], list: ["[redacted]", 7, true, null] });
  });

  it("leaves non-string values alone", () => {
    expect(redactValue(42)).toBe(42);
    expect(redactValue(true)).toBe(true);
    expect(redactValue(null)).toBeNull();
  });
});

describe("redactValue secret-named keys", () => {
  it("redacts a plain string under a secret-named key", () => {
    expect(redactValue({ apiKey: "sentinel-value-0123456789" })).toEqual({ apiKey: "[redacted]" });
  });

  it("reaches secret-named keys in nested objects", () => {
    expect(redactValue({ outer: { token: "plain" } })).toEqual({ outer: { token: "[redacted]" } });
  });

  it("leaves non-secret names alone", () => {
    expect(redactValue({ apiKeyEnv: "PATH", authorization: "disabled" })).toEqual({ apiKeyEnv: "PATH", authorization: "disabled" });
  });

  it("redacts every string inside a secret-named array", () => {
    expect(redactValue({ token: ["plain-one", "plain-two"] })).toEqual({ token: ["[redacted]", "[redacted]"] });
  });

  it("redacts strings nested under a secret-named key", () => {
    expect(redactValue({ token: { nested: ["plain"] } })).toEqual({ token: { nested: ["[redacted]"] } });
  });

  it("redacts a scalar whose diff path names a secret", () => {
    expect(redactPathValue("[timer].config.apiKey", "sentinel-value-0123456789")).toBe("[redacted]");
    expect(redactPathValue("[timer].config.token", "plain")).toBe("[redacted]");
  });

  it("leaves a scalar whose diff path names no secret", () => {
    expect(redactPathValue("[timer].config.host", "127.0.0.1")).toBe("127.0.0.1");
  });

  it("redacts a credential-shaped object key", () => {
    const key = `sk-${"D".repeat(24)}`;
    expect(redactValue({ [key]: "value" })).toEqual({ "[redacted]": "value" });
  });
});
