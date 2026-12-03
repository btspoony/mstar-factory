import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeAndRelease, homeIdentity, openHome, releaseRoot, TargetInvalidError } from "./snapshot.ts";

/**
 * Phase 0 is a production caller of the console materializer and owns the enclosing temporary root.
 * These regressions pin the boundary that caller uses: a structured refusal with non-disposable
 * evidence must stop the recursive disposal, while an ordinary failure still removes the root.
 */
describe("phase0 root release", () => {
  let base: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "dsh-phase0-release-"));
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  /** The Phase 0 shape: `<root>/home` with one materializer artifact still on disk. */
  const isolatedRoot = (): { readonly root: string; readonly home: string; readonly lock: string } => {
    const root = join(base, "root");
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const lock = join(home, ".guard-materialize.lock");
    writeFileSync(lock, "owner-token");
    return { root, home, lock };
  };

  it("retains the root and its artifacts when the materializer reported recovery", () => {
    const { root, home, lock } = isolatedRoot();
    const failure = new TargetInvalidError("TARGET_INVALID: CANCELLED: the console materialization was cancelled", {
      recovery: [home, lock],
      retainHome: true,
    });

    const released = releaseRoot(root, failure);

    expect(released).toEqual({ ok: true, retained: true, cleanup: [], recovery: [home, lock] });
    // The recovery home and the artifact are evidence: neither is deleted by the enclosing owner.
    expect(existsSync(home)).toBe(true);
    expect(readdirSync(home)).toEqual([".guard-materialize.lock"]);
    expect(existsSync(root)).toBe(true);
  });

  it("retains the root for ownership-only cleanup evidence", () => {
    const { root, home, lock } = isolatedRoot();
    // No recovery path: the materializer removed its own artifacts but refused a foreign entry.
    const retained = [`${lock}.foreign: not this run's acquisition; retained`];
    const failure = new TargetInvalidError("TARGET_INVALID: HOME_BUSY: a foreign lock is present", {
      cleanup: retained,
      retainHome: true,
    });

    const released = releaseRoot(root, failure);

    expect(released.retained).toBe(true);
    expect(released.cleanup).toEqual(retained);
    expect(released.recovery).toEqual([]);
    expect(existsSync(join(home, ".guard-materialize.lock"))).toBe(true);
    expect(existsSync(root)).toBe(true);
  });

  it("still disposes of the root after an ordinary failed assertion", () => {
    const { root, home } = isolatedRoot();

    const released = releaseRoot(root, new Error("diagnostic assertion failed"));

    expect(released).toEqual({ ok: true, retained: false, cleanup: [], recovery: [] });
    expect(existsSync(root)).toBe(false);
    expect(existsSync(home)).toBe(false);
  });

  it("treats a recovery path as a veto even without the explicit flag", () => {
    const { root, home } = isolatedRoot();
    const failure = new TargetInvalidError("TARGET_INVALID: MATERIALIZE_FAILED: not confirmed reaped", {
      recovery: [home],
    });

    expect(releaseRoot(root, failure).retained).toBe(true);
    expect(existsSync(home)).toBe(true);
  });

  it("keeps the retention veto when the held descriptor refuses to close", () => {
    const { root, home, lock } = isolatedRoot();
    const handle = openHome(homeIdentity(home));
    const failure = new TargetInvalidError("TARGET_INVALID: CANCELLED: the console materialization was cancelled", {
      recovery: [home, lock],
      retainHome: true,
    });

    const handoff = closeAndRelease(
      {
        ...handle,
        close: () => {
          handle.close();
          throw Object.assign(new Error("EIO: close failed"), { code: "EIO" });
        },
      },
      root,
      failure,
    );

    // The close failure is secondary; the release still happened and kept the evidence.
    expect(handoff.close).toContain("EIO: close failed");
    expect(handoff.release).toEqual({ ok: true, retained: true, cleanup: [], recovery: [home, lock] });
    expect(existsSync(lock)).toBe(true);
    expect(existsSync(root)).toBe(true);
  });

  it("reports a close-only failure as a named failure and still releases the root", () => {
    const { root, home } = isolatedRoot();
    const handle = openHome(homeIdentity(home));

    const handoff = closeAndRelease(
      {
        ...handle,
        close: () => {
          handle.close();
          throw Object.assign(new Error("EIO: close failed"), { code: "EIO" });
        },
      },
      root,
      new Error("diagnostic assertion failed"),
    );

    expect(handoff.close).toContain("EIO: close failed");
    // No retention evidence: the root's ordinary disposal authority is unchanged.
    expect(handoff.release).toEqual({ ok: true, retained: false, cleanup: [], recovery: [] });
    expect(existsSync(root)).toBe(false);
  });

  it("releases the root when no descriptor is held", () => {
    const { root } = isolatedRoot();

    const handoff = closeAndRelease(undefined, root, undefined);

    expect(handoff.close).toBeUndefined();
    expect(handoff.release).toEqual({ ok: true, retained: false, cleanup: [], recovery: [] });
    expect(existsSync(root)).toBe(false);
  });
});
