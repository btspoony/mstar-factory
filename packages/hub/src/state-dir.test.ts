import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TOKEN_FILE, ensureStateDir, resolveStateDir } from "./state-dir.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mstar-hub-state-"));
  dirs.push(dir);
  return dir;
}

async function modeOf(path: string): Promise<number> {
  return (await stat(path)).mode & 0o777;
}

describe("hub state dir", () => {
  it("takes an absolute path as given", () => {
    expect(resolveStateDir("/var/lib/mstar/hub")).toEqual({ ok: true, dir: "/var/lib/mstar/hub" });
  });

  it("normalizes equivalent spellings to the same absolute path", () => {
    expect(resolveStateDir("/var/lib/mstar/hub/")).toEqual({ ok: true, dir: "/var/lib/mstar/hub" });
    expect(resolveStateDir("/var/lib/mstar/./hub/../hub")).toEqual({ ok: true, dir: "/var/lib/mstar/hub" });
  });

  it("refuses the filesystem root", () => {
    const resolved = resolveStateDir("/tmp/..");

    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.code).toBe("HUB_STATE_DIR_INVALID");
    expect(resolved.message).toContain("below the filesystem root");
  });

  it.each([undefined, "", "relative/dir", "."])(
    "refuses %s with HUB_STATE_DIR_INVALID",
    (value) => {
      const resolved = resolveStateDir(value);

      expect(resolved.ok).toBe(false);
      if (resolved.ok) return;
      expect(resolved.code).toBe("HUB_STATE_DIR_INVALID");
      expect(resolved.message).toContain("absolute path");
    },
  );

  it("names the token beside the lease DB", () => {
    expect(TOKEN_FILE).toBe("hub.token");
  });
});

describe("hub state directory creation", () => {
  it("creates a missing directory 0700", async () => {
    const dir = join(await tempDir(), "state");

    await ensureStateDir(dir);

    expect(await modeOf(dir)).toBe(0o700);
  });

  it("tightens an existing permissive directory to 0700", async () => {
    const dir = await tempDir();
    await chmod(dir, 0o777);

    await ensureStateDir(dir);

    expect(await modeOf(dir)).toBe(0o700);
  });

  it("refuses a path that is not a directory", async () => {
    const dir = await tempDir();
    const file = join(dir, "state");
    await writeFile(file, "");

    await expect(ensureStateDir(file)).rejects.toThrow();
  });

  it("refuses a linked directory before creating or tightening its target", async () => {
    const parent = await tempDir();
    const target = join(parent, "target");
    await mkdir(target, { recursive: true });
    await chmod(target, 0o755);
    await writeFile(join(target, "keep.txt"), "keep\n");
    const link = join(parent, "state");
    await symlink(target, link);

    await expect(ensureStateDir(link)).rejects.toThrow("HUB_STATE_DIR_UNSAFE");

    expect(await modeOf(target)).toBe(0o755);
    expect(await readFile(join(target, "keep.txt"), "utf8")).toBe("keep\n");
  });
});
