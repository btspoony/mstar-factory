import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generateToken } from "../../packages/hub/src/token.js";
import {
  OUTPUT_LIMIT,
  cleanupHubs,
  createCapture,
  readinessPort,
  startHub,
} from "./fixtures/process.js";
import { makeRepo } from "./fixtures/repo.js";

/**
 * `process.env.X = undefined` stores the string `"undefined"`, which `tmpdir()` would then use as a
 * directory. An originally absent key must go back to absent, so the next case still sees the OS
 * default.
 */
function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

describe("fixtures", () => {
  // QC3-03: a green run never splits the ready line, so the chunk boundary is pinned here.
  it("reads the port only from a complete ready line", () => {
    const line = "hub: listening on http://127.0.0.1:43125 (state /tmp/state)\n";
    const insideDigits = line.indexOf(":43125") + 3;

    expect(readinessPort(line.slice(0, insideDigits))).toBeUndefined();
    expect(readinessPort(line.slice(0, line.indexOf(" (")))).toBeUndefined();
    expect(readinessPort(line)).toBe(43_125);
  });

  // QC fix5: detection reads every chunk, so the evidence limit and chunk boundaries cannot hide
  // a bearer a Hub printed.
  it("detects a bearer across a chunk boundary and after the evidence limit", () => {
    const token = generateToken();

    // One shape, two chunks: the tail of the previous chunk is scanned with the new one.
    const split = createCapture(8);
    split.push(`hub: ${token.slice(0, 20)}`);
    split.push(`${token.slice(20)} end\n`);
    expect(split.leaksBearer()).toBe(true);

    // The `Bearer ` form splits too, right after the prefix.
    const bearerSplit = createCapture(4);
    bearerSplit.push("hub: Bearer ");
    bearerSplit.push(`${token} \n`);
    expect(bearerSplit.leaksBearer()).toBe(true);

    // The evidence buffer stops at the limit; detection keeps reading what it never kept.
    const late = createCapture(OUTPUT_LIMIT);
    // Plain words: no 43-character run here, so only the late bearer can set the detector.
    late.push("noise ".repeat(1_400));
    expect(late.leaksBearer()).toBe(false);
    late.push(`\nhub: listening on http://127.0.0.1:4270 (state Bearer ${token})\n`);
    expect(late.leaksBearer()).toBe(true);
    expect(late.output().includes(token)).toBe(false);
    expect(late.output().startsWith("noise")).toBe(true);

    // Noise alone is not a leak, and the evidence still reads.
    const clean = createCapture(8);
    clean.push("hub: listening on http://127.0.0.1:4270\n");
    expect(clean.leaksBearer()).toBe(false);
    expect(clean.output()).toContain("hub: listening");
  });

  // QC1/QC2/QC3 F-001: setup cannot return a handle, so it must release the root itself.
  it("removes the root it could not finish setting up", () => {
    const privateTmp = mkdtempSync(join(tmpdir(), "mstar-e2e-tmp-"));
    const saved = { TMPDIR: process.env.TMPDIR, PATH: process.env.PATH };
    try {
      // `git` is gone, so `git init` throws after the root already exists.
      process.env.TMPDIR = privateTmp;
      process.env.PATH = privateTmp;

      expect(() => makeRepo()).toThrow();

      expect(readdirSync(privateTmp)).toEqual([]);
    } finally {
      restoreEnv("TMPDIR", saved.TMPDIR);
      restoreEnv("PATH", saved.PATH);
      rmSync(privateTmp, { recursive: true, force: true });
    }

    // QC1/QC2/QC3 F-004: the next case in this worker calls `makeRepo()` via `tmpdir()`.
    expect(process.env.TMPDIR).toBe(saved.TMPDIR);
    expect(process.env.PATH).toBe(saved.PATH);
  });

  // QC1/QC2/QC3 F-002: a Hub that cannot act on SIGTERM must still be killed, reaped and reported
  // inside the hook. SIGSTOP is how a real child stops handling signals without a Hub change.
  it("kills and reports a Hub that does not exit on SIGTERM", async (context) => {
    const temp = makeRepo();
    try {
      const hub = await startHub(temp.stateDir);
      process.kill(hub.pid, "SIGSTOP");
      hub.stop();

      await expect(cleanupHubs(context)).rejects.toThrow(/still running/);
      expect(hub.child.signalCode).toBe("SIGKILL");
    } finally {
      await temp.cleanup();
    }
  });
});
