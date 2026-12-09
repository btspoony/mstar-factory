import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** The shipped entry script, as it is installed. */
const LAUNCHER = readFileSync(fileURLToPath(new URL("../bin/hub", import.meta.url)), "utf8");

describe("shipped launcher", () => {
  it("uses only absolute system tools and never looks anything up on PATH", () => {
    const executable = LAUNCHER.split("\n").filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#"));

    // No PATH resolution of any kind, so neither the downloader nor an interpreter can be swapped in.
    expect(executable.filter((line) => line.includes("command -v"))).toEqual([]);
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
