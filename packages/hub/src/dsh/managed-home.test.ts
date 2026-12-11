import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import { basename, dirname, join, parse } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accountHome, HomeOpenError, openHome, type HomeHandle } from "./snapshot.ts";
import {
  MANAGED_HOME_MARKER,
  MANAGED_HOME_MARKER_TEXT,
  ManagedHomeError,
  openManagedHome,
  resolveManagedHome,
  type ManagedHomeCode,
  type ManagedHomeResolution,
  type OwnershipReadSeams,
} from "./managed-home.ts";

let base: string;
let stateDir: string;

/** Mode 0o000 does not deny a root process; report those cases as skipped, never as passed. */
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

/** The refusals must leave the controlled fixture exactly as found; the live account home is not evidence. */
function world(): unknown {
  return { base: readdirSync(base).sort(), mtime: statSync(base).mtimeMs };
}

/** The account home's alternate-cased spelling where this filesystem folds case, else undefined. */
function foldedAccountHome(): string | undefined {
  const home = accountHome();
  const segment = basename(home).replace(/[a-z]/gi, (letter) =>
    letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase(),
  );
  const variant = join(dirname(home), segment);
  if (variant === home) return undefined;
  try {
    const spelled = statSync(variant);
    const real = statSync(home);
    return spelled.dev === real.dev && spelled.ino === real.ino ? variant : undefined;
  } catch {
    return undefined;
  }
}

function expectRefused(value: string | undefined, code: ManagedHomeCode, reads: OwnershipReadSeams = {}): void {
  const before = world();
  expect(resolveManagedHome(value, stateDir, reads)).toMatchObject({ ok: false, code });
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
  it("refuses an undefined, empty, relative or parent-spelled value", async () => {
    expectRefused(undefined, "DSH_HOME_INVALID");
    expectRefused("", "DSH_HOME_INVALID");
    expectRefused("relative/dsh", "DSH_HOME_INVALID");
    expectRefused("../dsh", "DSH_HOME_INVALID");
  });

  it("refuses the account home and canonical ~/.dsh", async () => {
    expectRefused(accountHome(), "DSH_HOME_FORBIDDEN");
    expectRefused(join(accountHome(), ".dsh"), "DSH_HOME_FORBIDDEN");
    expectRefused(join(accountHome(), ".dsh", "profiles"), "DSH_HOME_FORBIDDEN");
  });

  it("refuses ancestors of the account home", async () => {
    expectRefused(dirname(accountHome()), "DSH_HOME_FORBIDDEN");
    expectRefused(join(accountHome(), ".."), "DSH_HOME_FORBIDDEN");
    expectRefused(parse(accountHome()).root, "DSH_HOME_FORBIDDEN");
  });

  it("refuses a differently cased account home and default dsh home where the filesystem folds case", (ctx) => {
    const variant = foldedAccountHome();
    if (variant === undefined) return ctx.skip();

    expectRefused(variant, "DSH_HOME_FORBIDDEN");
    expectRefused(join(variant, ".DSH"), "DSH_HOME_FORBIDDEN");
    expectRefused(join(variant, ".DSH", "profiles"), "DSH_HOME_FORBIDDEN");
  });

  it("still allows a new child of the account home", async () => {
    expect(resolveManagedHome(join(accountHome(), "mstar-managed-home-probe"), stateDir)).toMatchObject({
      ok: true,
      ownership: "absent",
    });
  });

  it("refuses an oversized marker without holding it to the marker text", async () => {
    const oversized = join(base, "oversized");
    mkdirSync(oversized);
    writeFileSync(join(oversized, MANAGED_HOME_MARKER), "x".repeat(64 * 1024));

    expectRefused(oversized, "DSH_HOME_NOT_MANAGED");
  });

  it("refuses the state directory, its children and its ancestors", async () => {
    expectRefused(stateDir, "DSH_HOME_ALIASES_STATE_DIR");
    expectRefused(join(stateDir, "managed"), "DSH_HOME_ALIASES_STATE_DIR");
    expectRefused(base, "DSH_HOME_ALIASES_STATE_DIR");
    // The root contains the account home too, and that forbidden-home check runs first.
    expectRefused(parse(base).root, "DSH_HOME_FORBIDDEN");
  });

  it("refuses a differently cased spelling of the state directory where the filesystem folds case", (ctx) => {
    const variant = join(base, "STATE");
    let folded = false;
    try {
      const spelled = statSync(variant);
      const state = statSync(stateDir);
      folded = spelled.dev === state.dev && spelled.ino === state.ino;
    } catch {
      // A case-sensitive filesystem has no differently cased alias to refuse.
    }
    if (!folded) return ctx.skip();

    expectRefused(variant, "DSH_HOME_ALIASES_STATE_DIR");
    expectRefused(join(variant, "managed"), "DSH_HOME_ALIASES_STATE_DIR");
  });

  it("refuses a symbolic link in the final position", async () => {
    const target = join(base, "target");
    const alias = join(base, "alias");
    mkdirSync(target);
    symlinkSync(target, alias);

    expectRefused(alias, "DSH_HOME_SYMLINK");
  });

  it("refuses a final entry that is not a directory", async () => {
    const file = join(base, "file");
    writeFileSync(file, "not a home");

    expectRefused(file, "DSH_HOME_NOT_DIRECTORY");
  });

  it("refuses a non-empty directory without the ownership marker", async () => {
    const foreign = join(base, "foreign");
    mkdirSync(foreign);
    writeFileSync(join(foreign, "x"), "x");

    expectRefused(foreign, "DSH_HOME_NOT_MANAGED");
  });

  it("reports an unreadable existing home as unwritable, not invalid or unowned", async () => {
    const foreign = join(base, "foreign");
    mkdirSync(foreign);
    writeFileSync(join(foreign, "x"), "x");

    for (const code of ["EACCES", "EPERM", "EIO", "EMFILE"]) {
      expectRefused(foreign, "DSH_HOME_UNWRITABLE", {
        openDir: () => {
          throw Object.assign(new Error(`${code}: read failed`), { code });
        },
      });
    }
  });

  it("keeps ENOENT and ENOTDIR from the populated-directory read as ownership outcomes", async () => {
    const foreign = join(base, "foreign");
    mkdirSync(foreign);
    writeFileSync(join(foreign, "x"), "x");

    for (const code of ["ENOENT", "ENOTDIR"]) {
      expectRefused(foreign, "DSH_HOME_INVALID", {
        openDir: () => {
          throw Object.assign(new Error(code), { code });
        },
      });
    }
  });

  it("reports an unreadable marker as unwritable, not unowned", async () => {
    const owned = join(base, "owned");
    mkdirSync(owned);
    writeFileSync(join(owned, MANAGED_HOME_MARKER), MANAGED_HOME_MARKER_TEXT);

    expectRefused(owned, "DSH_HOME_UNWRITABLE", {
      lstatMarker: () => {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      },
    });
    expectRefused(owned, "DSH_HOME_UNWRITABLE", {
      openMarker: () => {
        throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
      },
    });
    expectRefused(owned, "DSH_HOME_UNWRITABLE", {
      readMarker: () => {
        throw Object.assign(new Error("EIO: i/o failure"), { code: "EIO" });
      },
    });
  });

  it("keeps a missing or non-directory marker an ownership conflict", async () => {
    const populated = join(base, "populated");
    mkdirSync(populated);
    writeFileSync(join(populated, "x"), "x");

    for (const code of ["ENOENT", "ENOTDIR"]) {
      expectRefused(populated, "DSH_HOME_NOT_MANAGED", {
        lstatMarker: () => {
          throw Object.assign(new Error(code), { code });
        },
      });
    }
  });
});

describe("resolveManagedHome acceptance", () => {
  it("accepts a directory carrying the ownership marker", async () => {
    const owned = join(base, "owned");
    mkdirSync(owned);
    writeFileSync(join(owned, MANAGED_HOME_MARKER), MANAGED_HOME_MARKER_TEXT);

    expect(resolveManagedHome(owned, stateDir)).toMatchObject({
      ok: true,
      path: join(realpathSync(base), "owned"),
      identity: { path: join(realpathSync(base), "owned") },
      ownership: "marked",
    });
  });

  it("records an existing empty directory as empty ownership", async () => {
    const empty = join(base, "empty");
    mkdirSync(empty);

    expect(resolveManagedHome(empty, stateDir)).toMatchObject({
      ok: true,
      path: join(realpathSync(base), "empty"),
      ownership: "empty",
    });
  });

  it("accepts an absent path and returns its canonical spelling", async () => {
    expect(resolveManagedHome(join(base, "managed"), stateDir)).toEqual({
      ok: true,
      path: join(realpathSync(base), "managed"),
      ownership: "absent",
    });
  });
});

/** Both the error class and its code are the contract callers branch on. */
async function expectCode(run: () => unknown | Promise<unknown>, code: ManagedHomeCode): Promise<ManagedHomeError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(ManagedHomeError);
    expect((error as ManagedHomeError).code).toBe(code);
    return error as ManagedHomeError;
  }
  throw new Error(`expected ${code}, the call returned`);
}

function resolved(name: string): ManagedHomeResolution {
  const result = resolveManagedHome(join(base, name), stateDir);
  if (!result.ok) throw new Error(result.message);
  return result;
}

describe("openManagedHome", () => {
  it("creates an absent home 0700 with a 0600 marker", async () => {
    const home = await openManagedHome(resolved("home"));
    try {
      expect(statSync(home.identity.path).mode & 0o777).toBe(0o700);
      const marker = join(home.identity.path, MANAGED_HOME_MARKER);
      expect(statSync(marker).mode & 0o777).toBe(0o600);
      expect(readFileSync(marker, "utf8")).toBe(MANAGED_HOME_MARKER_TEXT);
    } finally {
      home.close();
    }
  });

  it("tightens an existing 0777 directory and writes the marker", async () => {
    const dir = join(base, "open");
    mkdirSync(dir);
    chmodSync(dir, 0o777);

    const home = await openManagedHome(resolved("open"));
    try {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(readFileSync(join(dir, MANAGED_HOME_MARKER), "utf8")).toBe(MANAGED_HOME_MARKER_TEXT);
    } finally {
      home.close();
    }
  });

  it("preserves the marker bytes and mtime of an already managed home", async () => {
    const dir = join(base, "owned");
    mkdirSync(dir);
    const marker = join(dir, MANAGED_HOME_MARKER);
    writeFileSync(marker, MANAGED_HOME_MARKER_TEXT);
    const old = new Date("2020-01-01T00:00:00Z");
    utimesSync(marker, old, old);
    const before = statSync(marker).mtimeMs;

    const home = await openManagedHome(resolved("owned"));
    try {
      expect(readFileSync(marker, "utf8")).toBe(MANAGED_HOME_MARKER_TEXT);
      expect(statSync(marker).mtimeMs).toBe(before);
    } finally {
      home.close();
    }
  });

  it("binds the same identity for a second open of the same resolution", async () => {
    const resolution = resolved("home");
    const first = await openManagedHome(resolution);
    const second = await openManagedHome(resolution);
    try {
      expect(second.identity).toEqual(first.identity);
    } finally {
      second.close();
      first.close();
    }
  });

  it("refuses a held descriptor that names a different inode", async () => {
    const dir = join(base, "owned");
    mkdirSync(dir);
    writeFileSync(join(dir, MANAGED_HOME_MARKER), MANAGED_HOME_MARKER_TEXT);
    const resolution = resolved("owned");
    const other = join(base, "other");
    mkdirSync(other);
    const fd = openSync(other, "r");
    let closed = false;

    await expectCode(
      () =>
        openManagedHome(resolution, {
          open: (approved): HomeHandle => ({
            identity: approved,
            fd,
            close: () => {
              closed = true;
              closeSync(fd);
            },
          }),
        }),
      "DSH_HOME_CHANGED",
    );
    expect(closed).toBe(true);
  });

  it("keeps the classification when the mismatched descriptor fails to close", async () => {
    const dir = join(base, "owned");
    mkdirSync(dir);
    writeFileSync(join(dir, MANAGED_HOME_MARKER), MANAGED_HOME_MARKER_TEXT);
    const resolution = resolved("owned");
    const other = join(base, "other");
    mkdirSync(other);
    const fd = openSync(other, "r");
    let closes = 0;

    const failure = await expectCode(
      () =>
        openManagedHome(resolution, {
          open: (approved): HomeHandle => ({
            identity: approved,
            fd,
            close: () => {
              closes += 1;
              closeSync(fd);
              throw Object.assign(new Error("close refused"), { code: "EIO" });
            },
          }),
        }),
      "DSH_HOME_CHANGED",
    );

    expect(closes).toBe(1);
    expect(failure.cleanup).toEqual([`${resolution.path} (held descriptor): close refused`]);
  });

  it("refuses a marked directory whose marker was removed after resolution", async () => {
    const dir = join(base, "owned");
    mkdirSync(dir);
    chmodSync(dir, 0o777);
    const marker = join(dir, MANAGED_HOME_MARKER);
    writeFileSync(marker, MANAGED_HOME_MARKER_TEXT);
    const resolution = resolved("owned");
    rmSync(marker);

    expectCode(async () => openManagedHome(resolution), "DSH_HOME_NOT_MANAGED");
    expect(existsSync(marker)).toBe(false);
    expect(statSync(dir).mode & 0o777).toBe(0o777);
  });

  it("refuses a directory marked after resolution observed it empty", async () => {
    const dir = join(base, "open");
    mkdirSync(dir);
    const resolution = resolved("open");
    writeFileSync(join(dir, MANAGED_HOME_MARKER), MANAGED_HOME_MARKER_TEXT);

    expectCode(async () => openManagedHome(resolution), "DSH_HOME_NOT_MANAGED");
  });

  it("refuses a resolved directory that was renamed before it was opened", async () => {
    const dir = join(base, "home");
    mkdirSync(dir);
    writeFileSync(join(dir, MANAGED_HOME_MARKER), MANAGED_HOME_MARKER_TEXT);
    const resolution = resolved("home");
    renameSync(dir, join(base, "moved"));

    expectCode(async () => openManagedHome(resolution), "DSH_HOME_CHANGED");
    expect(existsSync(dir)).toBe(false);
  });

  it("refuses a symlink replacement without mutating through it", async () => {
    const dir = join(base, "home");
    mkdirSync(dir);
    chmodSync(dir, 0o777);
    const resolution = resolved("home");
    const moved = join(base, "moved");
    renameSync(dir, moved);
    symlinkSync(moved, dir);

    expectCode(async () => openManagedHome(resolution), "DSH_HOME_CHANGED");
    expect(statSync(moved).mode & 0o777).toBe(0o777);
    expect(existsSync(join(moved, MANAGED_HOME_MARKER))).toBe(false);
  });

  it("refuses a resolved empty directory that gained foreign content without chmodding it", async () => {
    const dir = join(base, "open");
    mkdirSync(dir);
    chmodSync(dir, 0o777);
    const resolution = resolved("open");
    writeFileSync(join(dir, "foreign"), "x");

    expectCode(async () => openManagedHome(resolution), "DSH_HOME_NOT_MANAGED");
    expect(existsSync(join(dir, MANAGED_HOME_MARKER))).toBe(false);
    expect(statSync(dir).mode & 0o777).toBe(0o777);
  });

  it("refuses a marker replaced with other bytes after resolution without chmodding it", async () => {
    const dir = join(base, "owned");
    mkdirSync(dir);
    chmodSync(dir, 0o777);
    const marker = join(dir, MANAGED_HOME_MARKER);
    writeFileSync(marker, MANAGED_HOME_MARKER_TEXT);
    const resolution = resolved("owned");
    writeFileSync(marker, "not ours\n");

    expectCode(async () => openManagedHome(resolution), "DSH_HOME_NOT_MANAGED");
    expect(readFileSync(marker, "utf8")).toBe("not ours\n");
    expect(statSync(dir).mode & 0o777).toBe(0o777);
  });

  it("refuses a foreign directory that appeared at an absent resolved path", async () => {
    const resolution = resolved("home");
    const dir = join(base, "home");
    mkdirSync(dir);

    expectCode(async () => openManagedHome(resolution), "DSH_HOME_CHANGED");
    expect(existsSync(join(dir, MANAGED_HOME_MARKER))).toBe(false);
  });

  it("refuses a path replaced immediately after the staging rename", async () => {
    const resolution = resolved("home");
    const moved = join(base, "moved");

    await expectCode(
      () =>
        openManagedHome(resolution, {
          rename: (from, to) => {
            renameSync(from, to);
            renameSync(to, moved);
            symlinkSync(moved, to);
          },
        }),
      "DSH_HOME_CHANGED",
    );
    expect(existsSync(join(moved, MANAGED_HOME_MARKER))).toBe(false);
  });

  it("refuses a final path that disappeared after the staging rename", async () => {
    const resolution = resolved("home");
    const dir = join(base, "home");

    await expectCode(
      () =>
        openManagedHome(resolution, {
          rename: (from, to) => {
            renameSync(from, to);
            rmSync(to, { recursive: true });
          },
        }),
      "DSH_HOME_CHANGED",
    );
    expect(existsSync(dir)).toBe(false);
  });

  it("reports a rename that loses to a foreign entry as changed", async () => {
    const resolution = resolved("home");

    await expectCode(
      () =>
        openManagedHome(resolution, {
          rename: () => {
            throw Object.assign(new Error("rename refused"), { code: "ENOTEMPTY" });
          },
        }),
      "DSH_HOME_CHANGED",
    );
    expect(existsSync(resolution.path)).toBe(false);
  });

  it("reports an ordinary rename failure as unwritable", async () => {
    const resolution = resolved("home");
    const failure = await expectCode(
      () =>
        openManagedHome(resolution, {
          rename: () => {
            throw Object.assign(new Error("rename refused"), { code: "EACCES" });
          },
        }),
      "DSH_HOME_UNWRITABLE",
    );
    expect(failure.cleanup).toBeUndefined();
  });

  it("reports a staging directory removed before its open as changed and keeps the residue", async () => {
    const resolution = resolved("home");
    let staging = "";

    const failure = await expectCode(
      () =>
        openManagedHome(resolution, {
          open: (approved) => {
            staging = approved.path;
            rmSync(staging, { recursive: true, force: true });
            return openHome(approved);
          },
          remove: () => {
            throw Object.assign(new Error("cleanup refused"), { code: "EIO" });
          },
        }),
      "DSH_HOME_CHANGED",
    );

    expect(failure.message).toContain("HOME_CHANGED");
    expect(failure.cleanup).toEqual([`${staging}: cleanup refused`]);
  });

  it("reports a descriptor-open failure on a stable home as unwritable", async () => {
    const dir = join(base, "owned");
    mkdirSync(dir);
    writeFileSync(join(dir, MANAGED_HOME_MARKER), MANAGED_HOME_MARKER_TEXT);
    const resolution = resolved("owned");

    const failure = await expectCode(
      () =>
        openManagedHome(resolution, {
          open: (approved) => {
            throw new HomeOpenError(approved.path, Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" }));
          },
        }),
      "DSH_HOME_UNWRITABLE",
    );
    expect(failure.message).toContain("EMFILE");
  });

  it.skipIf(isRoot)("reports an unreadable stable home as unwritable, not changed", async () => {
    const dir = join(base, "owned");
    mkdirSync(dir);
    writeFileSync(join(dir, MANAGED_HOME_MARKER), MANAGED_HOME_MARKER_TEXT);
    const resolution = resolved("owned");
    chmodSync(dir, 0o000);
    try {
      const failure = await expectCode(async () => openManagedHome(resolution), "DSH_HOME_UNWRITABLE");
      expect(failure.message).toContain("EACCES");
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it("reports an unreadable marker during revalidation as unwritable, not not-managed", async () => {
    const dir = join(base, "owned");
    mkdirSync(dir);
    writeFileSync(join(dir, MANAGED_HOME_MARKER), MANAGED_HOME_MARKER_TEXT);
    const resolution = resolved("owned");

    const failure = await expectCode(
      () =>
        openManagedHome(resolution, {
          lstatMarker: () => {
            throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
          },
        }),
      "DSH_HOME_UNWRITABLE",
    );
    expect(failure.message).toContain("EACCES");
    expect(readFileSync(join(dir, MANAGED_HOME_MARKER), "utf8")).toBe(MANAGED_HOME_MARKER_TEXT);
  });

  it("reports an unreadable empty home during revalidation as unwritable", async () => {
    const dir = join(base, "open");
    mkdirSync(dir);
    const resolution = resolved("open");

    await expectCode(
      () =>
        openManagedHome(resolution, {
          openDir: () => {
            throw Object.assign(new Error("EIO: i/o failure"), { code: "EIO" });
          },
        }),
      "DSH_HOME_UNWRITABLE",
    );
  });

  it("keeps a vanished empty home an ownership conflict during revalidation", async () => {
    const dir = join(base, "open");
    mkdirSync(dir);
    const resolution = resolved("open");

    await expectCode(
      () =>
        openManagedHome(resolution, {
          openDir: () => {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          },
        }),
      "DSH_HOME_NOT_MANAGED",
    );
  });

  it("reports a binding that changes during acquisition as changed", async () => {
    const dir = join(base, "owned");
    mkdirSync(dir);
    writeFileSync(join(dir, MANAGED_HOME_MARKER), MANAGED_HOME_MARKER_TEXT);
    const resolution = resolved("owned");
    const moved = join(base, "moved");

    const failure = await expectCode(
      () =>
        openManagedHome(resolution, {
          open: (approved) =>
            openHome(approved, {
              open: () => {
                renameSync(approved.path, moved);
                throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
              },
            }),
        }),
      "DSH_HOME_CHANGED",
    );
    expect(failure.message).toContain("HOME_CHANGED");
  });

  it("leaves no final marker when publication fails and a fresh retry succeeds", async () => {
    const resolution = resolved("home");

    await expectCode(
      () =>
        openManagedHome(resolution, {
          link: () => {
            throw Object.assign(new Error("publication refused"), { code: "EIO" });
          },
        }),
      "DSH_HOME_UNWRITABLE",
    );
    expect(existsSync(join(resolution.path, MANAGED_HOME_MARKER))).toBe(false);
    expect(readdirSync(resolution.path)).toEqual([]);

    const home = await openManagedHome(resolved("home"));
    try {
      expect(readFileSync(join(resolution.path, MANAGED_HOME_MARKER), "utf8")).toBe(MANAGED_HOME_MARKER_TEXT);
    } finally {
      home.close();
    }
  });

  it("discloses temporary-marker residue when cleanup fails", async () => {
    const resolution = resolved("home");
    const failure = await expectCode(
      () =>
        openManagedHome(resolution, {
          link: () => {
            throw Object.assign(new Error("publication refused"), { code: "EIO" });
          },
          remove: () => {
            throw Object.assign(new Error("cleanup refused"), { code: "EACCES" });
          },
        }),
      "DSH_HOME_UNWRITABLE",
    );
    expect(failure.cleanup?.[0]).toContain(MANAGED_HOME_MARKER);
    expect(readdirSync(resolution.path).some((name) => name.endsWith(".tmp"))).toBe(true);
  });

  it("keeps a published home open with its temporary-marker residue", async () => {
    const resolution = resolved("home");
    const home = await openManagedHome(resolution, {
      remove: () => {
        throw Object.assign(new Error("cleanup refused"), { code: "EACCES" });
      },
    });
    try {
      expect(home.cleanup?.[0]).toContain(MANAGED_HOME_MARKER);
      expect(readFileSync(join(resolution.path, MANAGED_HOME_MARKER), "utf8")).toBe(MANAGED_HOME_MARKER_TEXT);
      expect(readdirSync(resolution.path).some((name) => name.endsWith(".tmp"))).toBe(true);
    } finally {
      home.close();
    }

    (await openManagedHome(resolved("home"))).close();
    (await openManagedHome(resolution)).close();
  });

  it("verify() refuses a path that no longer names the bound directory", async () => {
    const home = await openManagedHome(resolved("home"));
    try {
      renameSync(join(base, "home"), join(base, "moved"));
      await expectCode(() => home.verify(), "DSH_HOME_CHANGED");
    } finally {
      home.close();
    }
  });

  it("close() is idempotent and releases the descriptor once", async () => {
    mkdirSync(join(base, "open"));
    let closes = 0;
    const home = await openManagedHome(resolved("open"), {
      open: (approved) => {
        const handle = openHome(approved);
        return {
          ...handle,
          close: () => {
            closes += 1;
            handle.close();
          },
        };
      },
    });

    home.close();
    home.close();
    expect(closes).toBe(1);
  });

  it("keeps a failed close retryable until the descriptor is released", async () => {
    mkdirSync(join(base, "open"));
    let closes = 0;
    const home = await openManagedHome(resolved("open"), {
      open: (approved) => {
        const handle = openHome(approved);
        return {
          ...handle,
          close: () => {
            closes += 1;
            if (closes === 1) throw Object.assign(new Error("close refused"), { code: "EIO" });
            handle.close();
          },
        };
      },
    });

    expect(() => home.close()).toThrow(/close refused/);
    home.close();
    home.close();
    expect(closes).toBe(2);
  });

  it("labels a cleanup close failure as a held descriptor", async () => {
    const dir = join(base, "open");
    mkdirSync(dir);
    const resolution = resolved("open");
    writeFileSync(join(dir, "foreign"), "x");
    const fd = openSync(dir, "r");
    let closes = 0;

    const failure = await expectCode(
      () =>
        openManagedHome(resolution, {
          open: (approved) => ({
            identity: approved,
            fd,
            close: () => {
              closes += 1;
              closeSync(fd);
              throw Object.assign(new Error("close refused"), { code: "EBADF" });
            },
          }),
        }),
      "DSH_HOME_NOT_MANAGED",
    );

    expect(closes).toBe(1);
    expect(failure.cleanup).toEqual([`${resolution.path} (held descriptor): close refused`]);
  });

  it("refuses a directory whose marker holds other bytes, leaving its mode alone", async () => {
    const foreign = join(base, "foreign");
    mkdirSync(foreign);
    chmodSync(foreign, 0o777);
    writeFileSync(join(foreign, MANAGED_HOME_MARKER), "not ours\n");

    expect(resolveManagedHome(foreign, stateDir)).toMatchObject({ ok: false, code: "DSH_HOME_NOT_MANAGED" });
    expect(statSync(foreign).mode & 0o777).toBe(0o777);
  });
});
