import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** The shipped entry script, as it is installed. */
const LAUNCHER = readFileSync(fileURLToPath(new URL("../bin/hub", import.meta.url)), "utf8");

describe("shipped launcher", () => {
  it("pins one fixed tool environment before any external command", () => {
    const executable = LAUNCHER.split("\n").filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#"));

    // Exactly one PATH, the system directories, exported before the script resolves anything.
    expect(executable.filter((line) => /^PATH=/.test(line))).toEqual(["PATH=/usr/bin:/bin"]);
    expect(executable).toContain("export PATH");
    expect(executable.indexOf("PATH=/usr/bin:/bin")).toBeLessThan(executable.indexOf("export PATH"));
    expect(executable.indexOf("export PATH")).toBeLessThan(executable.indexOf("self=$0"));
    // The caller's PATH is never consulted: no `command -v`, no `$PATH` reference, no `env` shebang.
    expect(executable.filter((line) => line.includes("command -v"))).toEqual([]);
    expect(executable.filter((line) => line.includes("$PATH") || line.includes("${PATH"))).toEqual([]);
    expect(LAUNCHER).not.toMatch(/^#!.*env /m);

    // Every mention of curl outside a comment is the absolute system binary.
    const curlLines = executable.filter((line) => /\bcurl\b/.test(line));
    expect(curlLines.length).toBeGreaterThan(0);
    for (const line of curlLines) expect(line).toContain("/usr/bin/curl");

    // The download is the official URL, and the interpreter gate stays in the script.
    expect(LAUNCHER).toContain("https://nodejs.org/dist/v");
    expect(LAUNCHER).toContain("NODE_RUNTIME_EXECUTABLE_MISMATCH");
  });

  it("reads no test archive or URL variable", () => {
    expect(LAUNCHER).not.toMatch(/MSTAR_E2E_/);
  });
});
