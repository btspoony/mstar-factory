import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { join, parse } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accountHome } from "./snapshot.ts";
import {
  MANAGED_HOME_MARKER,
  MANAGED_HOME_MARKER_TEXT,
  resolveManagedHome,
  type ManagedHomeCode,
} from "./managed-home.ts";

let base: string;
let stateDir: string;

/** The refusals must leave the account home and the temp root exactly as found. */
function world(): unknown {
  return { account: readdirSync(accountHome()).sort(), base: readdirSync(base).sort(), mtime: statSync(base).mtimeMs };
}

function expectRefused(value: string | undefined, code: ManagedHomeCode): void {
  const before = world();
  expect(resolveManagedHome(value, stateDir)).toMatchObject({ ok: false, code });
  expect(world()).toEqual(before);
}

beforeEach(() => {
  base = mkdtempSync(join(os.tmpdir(), "dsh-managed-"));
  stateDir = join(base, "state");
  mkdirSync(stateDir);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("resolveManagedHome refusals", () => {
  it("refuses an undefined, empty, relative or parent-spelled value", () => {
    expectRefused(undefined, "DSH_HOME_INVALID");
    expectRefused("", "DSH_HOME_INVALID");
    expectRefused("relative/dsh", "DSH_HOME_INVALID");
    expectRefused("../dsh", "DSH_HOME_INVALID");
  });

  it("refuses the account home and canonical ~/.dsh", () => {
    expectRefused(accountHome(), "DSH_HOME_FORBIDDEN");
    expectRefused(join(accountHome(), ".dsh"), "DSH_HOME_FORBIDDEN");
    expectRefused(join(accountHome(), ".dsh", "profiles"), "DSH_HOME_FORBIDDEN");
  });

  it("refuses the state directory, its children and its ancestors", () => {
    expectRefused(stateDir, "DSH_HOME_ALIASES_STATE_DIR");
    expectRefused(join(stateDir, "managed"), "DSH_HOME_ALIASES_STATE_DIR");
    expectRefused(base, "DSH_HOME_ALIASES_STATE_DIR");
    expectRefused(parse(base).root, "DSH_HOME_ALIASES_STATE_DIR");
  });

  it("refuses a differently cased spelling of the state directory where the filesystem folds case", () => {
    const variant = join(base, "STATE");
    let folded = false;
    try {
      const spelled = statSync(variant);
      const state = statSync(stateDir);
      folded = spelled.dev === state.dev && spelled.ino === state.ino;
    } catch {
      // A case-sensitive filesystem has no differently cased alias to refuse.
    }
    if (!folded) return;

    expectRefused(variant, "DSH_HOME_ALIASES_STATE_DIR");
    expectRefused(join(variant, "managed"), "DSH_HOME_ALIASES_STATE_DIR");
  });

  it("refuses a symbolic link in the final position", () => {
    const target = join(base, "target");
    const alias = join(base, "alias");
    mkdirSync(target);
    symlinkSync(target, alias);

    expectRefused(alias, "DSH_HOME_SYMLINK");
  });

  it("refuses a final entry that is not a directory", () => {
    const file = join(base, "file");
    writeFileSync(file, "not a home");

    expectRefused(file, "DSH_HOME_NOT_DIRECTORY");
  });

  it("refuses a non-empty directory without the ownership marker", () => {
    const foreign = join(base, "foreign");
    mkdirSync(foreign);
    writeFileSync(join(foreign, "x"), "x");

    expectRefused(foreign, "DSH_HOME_NOT_MANAGED");
  });
});

describe("resolveManagedHome acceptance", () => {
  it("accepts a directory carrying the ownership marker", () => {
    const owned = join(base, "owned");
    mkdirSync(owned);
    writeFileSync(join(owned, MANAGED_HOME_MARKER), MANAGED_HOME_MARKER_TEXT);

    expect(resolveManagedHome(owned, stateDir)).toEqual({ ok: true, path: join(realpathSync(base), "owned") });
  });

  it("accepts an absent path and returns its canonical spelling", () => {
    expect(resolveManagedHome(join(base, "managed"), stateDir)).toEqual({
      ok: true,
      path: join(realpathSync(base), "managed"),
    });
  });
});
