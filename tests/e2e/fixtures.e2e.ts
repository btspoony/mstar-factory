import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cleanupHubs, readinessPort, startHub } from "./fixtures/process.js";
import { makeRepo } from "./fixtures/repo.js";

describe("fixtures", () => {
  // QC3-03: a green run never splits the ready line, so the chunk boundary is pinned here.
  it("reads the port only from a complete ready line", () => {
    const line = "hub: listening on http://127.0.0.1:43125 (state /tmp/state)\n";
    const insideDigits = line.indexOf(":43125") + 3;

    expect(readinessPort(line.slice(0, insideDigits))).toBeUndefined();
    expect(readinessPort(line.slice(0, line.indexOf(" (")))).toBeUndefined();
    expect(readinessPort(line)).toBe(43_125);
  });

  // QC1/QC2/QC3 F-001: setup cannot return a handle, so it must release the root itself.
  it("removes the root it could not finish setting up", () => {
    const privateTmp = mkdtempSync(join(tmpdir(), "mstar-e2e-tmp-"));
    const { TMPDIR, PATH } = process.env;
    try {
      // `git` is gone, so `git init` throws after the root already exists.
      process.env.TMPDIR = privateTmp;
      process.env.PATH = privateTmp;

      expect(() => makeRepo()).toThrow();

      expect(readdirSync(privateTmp)).toEqual([]);
    } finally {
      process.env.TMPDIR = TMPDIR;
      process.env.PATH = PATH;
      rmSync(privateTmp, { recursive: true, force: true });
    }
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
