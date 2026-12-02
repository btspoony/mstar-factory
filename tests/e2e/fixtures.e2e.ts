import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generateToken } from "../../packages/hub/src/token.js";
import {
  OUTPUT_LIMIT,
  cleanupHubs,
  createCapture,
  leakDiagnostic,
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

  // QC fix6: detection and redaction are per stream, so one pipe cannot break the other's shape.
  it("detects a bearer across chunks, across interleaved streams, and after the limit", () => {
    const token = generateToken();

    // One shape, two chunks of the same pipe.
    const split = createCapture(8);
    split.push("stdout", `hub: ${token.slice(0, 20)}`);
    split.push("stdout", `${token.slice(20)} end\n`);
    expect(split.leaksBearer()).toBe(true);

    // The `Bearer ` form alone, with a credential too short for the 43-character alternative.
    const short = createCapture(64);
    short.push("stdout", "hub: Bearer ");
    short.push("stdout", "abc\n");
    expect(short.leaksBearer()).toBe(true);
    expect(short.output()).toContain("Bearer <redacted>");

    // Interleaved: a stderr chunk must not evict stdout's overlap, and stdout's evidence stays one
    // piece, so the split token is still detected and neither half is ever printed.
    const interleaved = createCapture(OUTPUT_LIMIT);
    interleaved.push("stdout", `hub: ${token.slice(0, 20)}`);
    interleaved.push("stderr", "warning: disk\n");
    interleaved.push("stdout", `${token.slice(20)} end\n`);
    expect(interleaved.leaksBearer()).toBe(true);
    expect(interleaved.output().includes(token.slice(0, 20))).toBe(false);
    expect(interleaved.output().includes(token.slice(20))).toBe(false);
    expect(interleaved.output()).toContain("warning: disk");

    // The evidence buffer stops at the limit; detection keeps reading what it never kept.
    const late = createCapture(OUTPUT_LIMIT);
    late.push("stdout", "noise ".repeat(1_400));
    expect(late.leaksBearer()).toBe(false);
    late.push("stdout", `\nhub: listening on http://127.0.0.1:4270 (state Bearer ${token})\n`);
    expect(late.leaksBearer()).toBe(true);
    expect(late.output().includes(token)).toBe(false);
    expect(late.output().startsWith("noise")).toBe(true);

    // Noise alone is not a leak, and the evidence still reads.
    const clean = createCapture(64);
    clean.push("stdout", "hub: listening on http://127.0.0.1:4270\n");
    expect(clean.leaksBearer()).toBe(false);
    expect(clean.output()).toContain("hub: listening");
  });

  // QC fix7: where the evidence buffer stops, a bearer must not be left as a fragment.
  it("keeps no bearer fragment where the evidence buffer stops", () => {
    const token = generateToken();
    const cap = 60;
    const lead = "hub: listening\n";
    const atCap = createCapture(cap);

    // The first chunk ends exactly at the cap, holding the first 42 of its 43 characters. The
    // padding is blank lines: alphanumeric filler would glue onto the run and hide the fragment.
    atCap.push("stdout", `${lead}${"\n".repeat(cap - lead.length - 42)}${token.slice(0, 42)}`);
    expect(atCap.output().includes(token.slice(0, 42))).toBe(false);
    expect(atCap.output()).toContain("hub: listening");

    // The character that would complete it is detected, and never kept.
    atCap.push("stdout", token.slice(42));
    expect(atCap.leaksBearer()).toBe(true);
    expect(atCap.output().includes(token.slice(0, 42))).toBe(false);
    expect(atCap.output()).toContain("hub: listening");
  });

  it("keeps the evidence inside the declared limit when one chunk overruns it", () => {
    const capped = createCapture(8);
    capped.push("stdout", "hub: listening\n");

    expect(capped.output().length).toBeLessThanOrEqual(8);
    expect(capped.output()).toContain("hub:");
  });

  // The diagnostic names the fact: a process still running when the hook ran is not a pipe that
  // outlived an already exited one.
  it("tells a process it had to kill apart from a pipe that never closed", () => {
    const exited = new Promise<void>(() => {});
    const running = { child: { exitCode: null, signalCode: null, pid: 111, kill: () => true }, exited, stopping: false };
    const undrained = { child: { exitCode: 0, signalCode: null, pid: 222, kill: () => true }, exited, stopping: false };

    expect(leakDiagnostic({ killed: [running], leaked: [running, undrained] })).toBe(
      "hub process(es) still running after the test: 111; exited without closing its pipes: 222",
    );
    expect(leakDiagnostic({ killed: [], leaked: [undrained] })).toBe("hub process(es) exited without closing its pipes: 222");
    expect(leakDiagnostic({ killed: [], leaked: [] })).toBe("");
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
